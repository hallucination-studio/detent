# 01 · 通用领域内核与纯 MySQL 分区数据面

一次发布经历多少个 CI run，内核都按同一发布实体记账。一次输入何时可以 ACK、哪个 Pod 可以推进投影、删掉哪一日事件仍能恢复，由下述三个 MySQL 协议裁决。目标负载为每日 50,000 MR × 20 事件、持续 500 events/s、峰值 1,000 events/s。本文的数值是实施与验收目标。[共享契约](./00-requirements-and-invariants.md)

## 1 · 表所有权与宿主接口

| 调用方（见 [00 §7](./00-requirements-and-invariants.md#7-下游模块导航)） | 内核端口 | 调用方负责 |
|---|---|---|
| 02 · 拓扑、Broker 与沙箱 | `StreamPort`、同连接 `ProjectionTx` | `BrokerRegistry` 管路由与观察，`StateProjection` 参与 E4 提交。 |
| 03 · 经验与 Git | `DomainPort.readTrace/readFacts`、片游标、`ProjectionTx`、`RetentionPort` | `commitShadowBatch` 是唯一影子写入口，`sealReport` 封存跨片切面，发布器交付已核验资产。 |
| 04 · JMS、Workflow 与多 CI | `ingest/resolveEntity/stagePage/finishScan` | `listAssetPage` 适配目录，`verifyGate` 核证明，`actuator.jmsTask` 按批准派发、对账。 |
| 05 · 决策与人工控制 | `putMission/openInvestigation`、同连接入箱和唯一输出意图 | `propose/vote`、`PermissionGate`、`NotifyHub` 管决定、授权与通知。 |
| 06 · 迁移与验收 | `readFacts`、逐片水位与保留屏障 | 迁移编排提交 `SealedBarrierRef`，驱动 `TopologyCoordinator.activate/drain` 并核对真实效果。 |

01 拥有 `rsi_scopes`、`rsi_missions`、`rsi_investigations`、`rsi_investigation_trace`、`rsi_entities`、`rsi_relations`、`rsi_facts`、`rsi_fact_evidence`、`rsi_conditions`、`rsi_condition_history`、`rsi_outbox`，并管理下文的扫描、批流、域调度和归档表。
内核只给宿主注册的适配器、投影器和治理服务注入相应端口。身份从已鉴权入口取得，所有读、写、外键解析均核对 scope、主体可见范围、领域与授权版本。guest 仅经 BrokerRegistry 的受限能力桥访问。

```ts
type UUID = string            // 带连字符小写 UUIDv4
type Digest = string          // 64 位小写 hex
type U64 = string             // 无前导零十进制串，0…18446744073709551615，按 bigint 运算
type UTC = string             // RFC 3339 UTC。bucket 固定格式见下
type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Access = { scope: UUID, domain: string, principal: UUID, grant_revision: U64,
  policy_revision: U64, policy_digest: Digest }
type Scoped = { scope: UUID }
type Stream = Scoped & { source_id: UUID, stream_shard: number }
type Position = Stream & { bucket: UTC, seq: U64 }
type Route = Scoped & { domain: string, service_key: string, slot: string,
  registration_id: UUID, epoch: U64 }
type Lease = Stream & Pick<Access, 'grant_revision' | 'policy_revision' | 'policy_digest'> & { consumer_generation: UUID, lease_owner: UUID, lease_until: UTC,
  last_committed_seq: U64, next_seq: U64, virtual_at: UTC, route: Route, namespace: UUID,
  pod_instance: UUID, dependencies: Route[] }
type Input = Scoped & { source_id: UUID, native_event_key: string, partition_key: string,
  source_format: Digest, kind: string, observed_at: UTC, evidence_digest: Digest, payload: Json }
type SourceEvent = Position & Input & { received_at: UTC, payload_digest: Digest }
type OutputIntent = Scoped & { effect_key: Digest, kind: string, subject_id: UUID, payload: Json }
declare const projectionTxBrand: unique symbol
interface ProjectionTx { readonly [projectionTxBrand]: true, readonly access: Readonly<Access> }
type LiveDelta = { mode: 'live', facts: FactContribution[], conditions: Condition[],
  states: StateChange[], held_inputs: HeldInput[], intents: OutputIntent[], dependencies: Route[] }
type InboxResult = 'inserted' | 'existing_same' | 'conflicting_payload' | 'target_unavailable'
type Receipt = { status: 'accepted' | 'duplicate', position: Position }
  | { status: 'conflict', native_event_key: string, stored_digest: Digest }
interface StreamPort {
  ingest(a: Access, rows: readonly Input[]): Promise<Receipt[]>
  head(a: Access, s: Stream): Promise<U64>
  claim(a: Access, generation: UUID): Promise<Lease | null>
  renew(a: Access, l: Lease): Promise<Lease | null>
  readBatch(a: Access, l: Lease, limit: number): Promise<readonly SourceEvent[]>
  advanceCursor(tx: ProjectionTx, l: Lease, end: U64, virtual_at: UTC): Promise<void>
  commitBatch(a: Access, l: Lease, end: U64, delta: LiveDelta): Promise<void>
}
interface RetentionPort {
  pin(a: Access, holder: UUID, s: Stream, last_committed_seq: U64): Promise<'online' | 'archive'>
  advance(a: Access, holder: UUID, s: Stream, last_committed_seq: U64): Promise<void>
} // 该保留者从 next_seq = last_committed_seq + 1 读取
```

## 2 · 业务键、关系与条件

```ts
type Mission = Scoped & { mission_id: UUID, domain: string, mission_key: string,
  control_session_id: UUID, principal: UUID, selector: Json, grant_revision: U64,
  expires_at: UTC, budget: Json, revision: U64, state: 'ACTIVE' | 'PAUSED' | 'REVOKED' | 'EXPIRED' }
type Investigation = Scoped & { investigation_id: UUID, origin_key: Digest,
  mission_id: UUID | null, domain: string, principal: UUID, grant_revision: U64,
  expires_at: UTC, revision: U64, state: 'OPEN' | 'WAITING_EVIDENCE' | 'CLOSED' }
type Entity = Scoped & { entity_id: UUID, kind: string, authority: string,
  native_key: string, display_name: string, attrs: Json, revision: U64 }
type Relation = Scoped & { from_id: UUID, type: string, to_id: UUID, provenance: Digest,
  valid_from: UTC, valid_to: UTC | null, generation: U64, evidence_digest: Digest }
type Fact = Scoped & { fact_key: Digest, entity_id: UUID, predicate: string, value: Json }
type FactContribution = { fact: Fact, evidence_digest: Digest, evidence_ref: string,
  observed_at: UTC, input: Position | null }
type Condition = Scoped & { subject_id: UUID, logical_condition: string, revision: U64,
  value: 'MET' | 'BLOCKED' | 'UNKNOWN', basis: Digest[], policy_digest: Digest }
type AttemptDetail = { observation_id: UUID, attempt_id: UUID, supersedes_attempt_id: UUID | null } & (
  { kind: 'INTENT', service_key: string, op_digest: Digest, redacted_params: Json }
  | { kind: 'DISPATCH_STARTED', started_at: UTC }
  | { kind: 'RESULT', sampled_at: UTC, unit: string, window: Json, coverage: Json,
      answer: { value: Json } | { error_code: string } })
type TraceDetail = AttemptDetail | { kind: 'FINDING' | 'HYPOTHESIS' | 'EXCLUSION', reason: string }
  | { kind: 'CONCLUSION', summary: string }
type Evidence<D extends TraceDetail = TraceDetail> = { detail_version: 1, detail: D, request_key: Digest, observed_at: UTC,
  parent_ordinal: U64 | null, access_scope: Digest, entity_ids: UUID[], evidence_refs: string[] }
type TraceItem = Evidence & Scoped & { investigation_id: UUID, ordinal: U64 }
type Conclusion = Scoped & { investigation_id: UUID, note: Evidence<Extract<TraceDetail, { kind: 'CONCLUSION' }>> }
interface DomainPort {
  putMission(a: Access, m: Mission, expected_revision: U64 | null): Promise<Mission>
  openInvestigation(a: Access, i: Investigation): Promise<Investigation>
  resolveEntity(a: Access, e: Pick<Entity, 'kind' | 'authority' | 'native_key'>): Promise<Entity>
  appendEvidence(a: Access, investigation_id: UUID,
    e: Evidence<Exclude<TraceDetail, { kind: 'CONCLUSION' }>>): Promise<U64>
  closeInvestigation(tx: ProjectionTx, expected_revision: U64, conclusion: Conclusion,
    next_work: readonly OutputIntent[]): Promise<void>
  enqueueSessionInbox(tx: ProjectionTx, session_id: UUID, intent: OutputIntent): Promise<InboxResult>
  readTrace(a: Access, investigation_id: UUID, after: U64, limit: number): Promise<TraceItem[]>
  readFacts(a: Access, entity_id: UUID, after_key: string | null, limit: number): Promise<Fact[]>
  readFactEvidence(a: Access, fact_key: Digest, after_digest: Digest | null, limit: number): Promise<FactContribution[]>
}
```

- `scope` 的登记唯一键为 (tenant_uid, git_instance_uid, hub_project_id)。业务字符串以二进制相等。复合 native_key 编码为规范元组。H 是 SHA-256(JCS 的 UTF-8 字节)，SQL 摘要为 BINARY(32)。数据库整数 ID 在摘要元组中使用无前导零十进制串。
- Mission 唯一 (scope,domain,mission_key)。校验绑定的域控制单、授权及预期修订后更新，收窄、暂停、恢复保留 ID。新建 ID 由宿主分配，重复创建读胜方。过期、撤销或修订变化即时围栏领取与提交。
- Investigation 唯一 (scope,origin_key)，键取原请求或规则、对象和异常轮次，即席请求可无 Mission。`appendEvidence` 从已读调查修订导出待写 ordinal，将调查与轨迹键统一预锁后 CAS 分配 ordinal、递增 revision。唯一轨迹 `rsi_investigation_trace` 以 (scope,investigation_id,ordinal) 保存有版本的 typed detail、同调查父笔记、适用/可见范围及证据。旧版 detail 用对应 reader 解码，读取先裁剪权限。发现、假设、排除各有稳定 request_key。
- 每次采样获不可变 attempt_id。Broker 在共享观察下按 (scope,attempt_id,phase) 幂等追加 `INTENT → DISPATCH_STARTED → RESULT`。仅赢得开始 CAS 者在提交后发包。调查轨迹按原 attempt 引用同一证据，阶段在本调查内按 (attempt_id,phase) 唯一，其他笔记按 (request_key,kind) 唯一。同键同内容返回原 ordinal，异内容隔离。
- 恢复时仅有 INTENT 可续领原尝试，已开始且无 RESULT 保留原时刻和未知缺口。重采另取 attempt_id、真实采样时刻，以 supersedes_attempt_id 回链。有界、脱敏的 RESULT 先持久化再交付。`closeInvestigation(tx, expected_revision, conclusion, next_work)` 按当前调查修订 CAS，同连接追加结论和证据、登记唯一后续待办、置 CLOSED 并递增修订。重投比对已提交的结案内容与待办键，提交后才展示或计入独立 episode。
- Entity 唯一 (scope,kind,authority,native_key)。JMS 用实例、组织与资产 UUID，消费组用集群与 group ID。发布根 `release_root_id` 是 entity_id，按源仓权威身份和稳定发布发生键登记一次。发布级条件、决定始终引用此根。
- `mr_head`、`app_commit`、`tag_build`、`config_merge` 分作 subject。以有证据的有效期关系记录 head、完整 SHA、Tag 及 CI/配置变更。R17 在无 Tag 时可答复，换 head、建 Tag 或切 CI 后沿用根、条件历史与答复 ID。多个 Tag 指向同一 SHA 不自动合并发布。
- 边以 (scope,from_id,type,to_id,provenance,generation) 唯一，有效期为左闭右开。provenance 绑定权威源、目录与可见域。保留双向索引 (scope,from_id,type,valid_to) 及 (scope,to_id,type,valid_to)。时间相交只产生相关边，因果边须有独立证据。
- `rsi_facts` 的 U(scope,fact_key) 标识一次发生，fact_key=H([entity_id,predicate,业务发生键])。`rsi_fact_evidence` 的 U(scope,fact_key,evidence_digest) 标识一次来源贡献。双源重叠保留两条证据，条件、独立 episode 和告警只数一次发生。同键业务内容冲突隔离。`readFacts` 按业务发生分页，`readFactEvidence` 按 evidence_digest 分页读取该次发生的获权来源与原位置。Condition 唯一 (scope,subject_id,logical_condition)，有效变化同事务追加历史 revision 与依据，撤销可重阻塞，缺观测为 UNKNOWN。
- 每个条件指定唯一归并分片。跨片/跨源贡献先经持久派生流按 subject 分配，以源位置、逻辑检查和证据去重，按规则裁决先后。多来源 seq 只表达各自分片进度。过期权限、旧路由、旧 attempt 不覆盖当前权威。
- `decision_key` 表示选择语义，投票与答复绑定 `(decision_key,generation)`。`approval_id` 仅许可一次冻结动作，调查/ASK/PLAN 票止于裁决。Workflow 按 (scope,request_key) 固化 run、版本与目标。outbox 唯一 (scope,effect_key)，索引 (state,due_at,id)。`propose` 消费待决意图，Actuator 按批准预占并对账。

## 3 · 1,000+ 服务的增量目录

```ts
type ScanKey = Scoped & { authority: string, catalog: string, visibility_digest: Digest }
type AssetPage<T> = { items: T[], next_cursor: string | null }
type Page = { collection: string, cursor: string | null, next_cursor: string | null,
  evidence_digest: Digest, entities: Entity[], edges: Relation[] }
interface CatalogPort {
  beginScan(a: Access, k: ScanKey, source_boundary: string): Promise<U64>
  stagePage(a: Access, k: ScanKey, generation: U64, p: Page): Promise<void>
  finishScan(a: Access, k: ScanKey, generation: U64): Promise<'COMPLETE' | 'INCOMPLETE'>
}
```

1. `listAssetPage(query,cursor)` 由 JMS 适配器解码原生页，统一返回 `AssetPage{ items, next_cursor }`。保留交互式 `listAssets` 契约。遍历获权节点及资产页，只将合法续页参数送回原实例、组织、端点、筛选器和身份。循环、跳转、截断和超限使集合不完整。
2. 节点 ID/资产 UUID 在脱敏展示前形成身份。Git 服务目录按稳定项目/服务 ID 与配置提交，CI 按 installation、项目和原生环境 ID，环境目录按稳定环境 ID 提交差异。逐源持久保存 revision/水位，漏订阅时从水位补读或开完整代。
3. `rsi_catalog_scans` 以 ScanKey 加 generation 唯一，盘点声明的 collection 集和起始 revision。`rsi_catalog_pages` 按代、collection、规范 cursor 键唯一，首游标有显式编码。页内容暂存、末页标志和续页同提交。跨页重复用稳定端点/来源去重，同页重试异摘要作变动处理。
4. 新观察可增补有证据的实体属性和正向边。代内缺项只入待核清单。变更流按源 revision 幂等记录，封代时补齐起始边界后的变化。实体/边写入携带最后源 revision，较老扫描结果不能覆盖更新的增量增删。跨源只经显式目录映射连接实体。
   例如先用 (git_instance,project_id,service_uid) 定位服务，用目录记录的 (ci_installation,environment_id) 生成服务到环境的边，再用环境配置中绑定的 JMS 原生 ID 生成部署边。节点、标签和项目路径用于筛选，端点有多个匹配就暂存候选及证据。
5. `finishScan` 提交前在事务外取得稳定成员清单、变更日志，或点查拟消失项并用日志补齐新增项。短事务将实体、关系和扫描行纳入全局有序锁集，复核 ScanKey 当前代、权限、源修订、选择器、根集合、页链与增量连续性。缺稳定切面即 INCOMPLETE。
6. 同一提交推进 last_complete_generation、激活暂存差集、为已确认缺失的本来源边写 valid_to。失去一个来源仅结束它的贡献。分页中断、节点 404 兼容降级、过期游标、凭据变更均保留上一完整代，从同切面断点续扫或另开代。
7. 授权收窄即时撤掉旧范围的可见性及领取权，旧边保留审计。新授权空间独立建代。重复服务名、多个候选 owner、环境未覆盖都记录歧义和受影响对象。Git/CI 名称相同不能自动合并。
8. Actuator 执行前重查目标 UUID、黑名单、当前组织/账号权限、完整归属与环境选择器，任一命中 prod 走生产审批。归属无法确定时冻结写意图。01 向诊断返回范围、采样时间和缺口，`propose` 接收需拍板的实质选择。

## 4 · 流表物理契约

以下为 MySQL 8.0/InnoDB 迁移模板。UUID 用 BINARY(16) 按原字节编码，无 UUID 字节重排。接收时间与 SQL 会话均用 UTC。source_id 用宿主登记的 UUID 标识一个独立原生键空间。默认日桶，DTO 序列化为 `YYYY-MM-DDT00:00:00Z`。小时安装用 UTC 整点并更换分区上界。所有业务唯一键非空。

```sql
CREATE TABLE rsi_source_events (
  bucket DATETIME NOT NULL, scope BINARY(16) NOT NULL, source_id BINARY(16) NOT NULL,
  stream_shard INT UNSIGNED NOT NULL, seq BIGINT UNSIGNED NOT NULL,
  received_at DATETIME(3) NOT NULL, observed_at DATETIME(3) NOT NULL,
  native_event_key VARBINARY(512) NOT NULL, partition_key VARBINARY(512) NOT NULL,
  source_format BINARY(32) NOT NULL, kind VARBINARY(96) NOT NULL, payload JSON NOT NULL,
  payload_digest BINARY(32) NOT NULL, evidence_digest BINARY(32) NOT NULL,
  PRIMARY KEY(bucket,scope,source_id,stream_shard,seq),
  KEY shard_seq(scope,source_id,stream_shard,seq,bucket)
) ENGINE=InnoDB PARTITION BY RANGE COLUMNS(bucket) (
  PARTITION p20261208 VALUES LESS THAN ('2026-12-09 00:00:00'),
  PARTITION p20261209 VALUES LESS THAN ('2026-12-10 00:00:00')
);
CREATE TABLE rsi_event_receipts (
  scope BINARY(16) NOT NULL, source_id BINARY(16) NOT NULL, native_event_key VARBINARY(512) NOT NULL,
  payload_digest BINARY(32) NOT NULL, bucket DATETIME NOT NULL, stream_shard INT UNSIGNED NOT NULL,
  seq BIGINT UNSIGNED NOT NULL, PRIMARY KEY(scope,source_id,native_event_key)
) ENGINE=InnoDB;
CREATE TABLE rsi_stream_heads (
  scope BINARY(16) NOT NULL, source_id BINARY(16) NOT NULL, stream_shard INT UNSIGNED NOT NULL,
  last_committed_seq BIGINT UNSIGNED NOT NULL DEFAULT 0, PRIMARY KEY(scope,source_id,stream_shard)
) ENGINE=InnoDB;
CREATE TABLE rsi_batch_cursors (
  consumer_generation BINARY(16) NOT NULL, scope BINARY(16) NOT NULL, source_id BINARY(16) NOT NULL,
  stream_shard INT UNSIGNED NOT NULL, domain VARBINARY(128) NOT NULL, namespace BINARY(16) NOT NULL,
  service_key VARBINARY(160) NOT NULL, slot VARBINARY(64) NOT NULL, registration_id BINARY(16) NOT NULL,
  epoch BIGINT UNSIGNED NOT NULL, last_committed_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  pod_instance BINARY(16), lease_owner BINARY(16), lease_until DATETIME(3) NOT NULL,
  next_due DATETIME(3) NOT NULL, virtual_at DATETIME(3) NOT NULL,
  PRIMARY KEY(scope,consumer_generation,source_id,stream_shard),
  KEY due(scope,domain,next_due,lease_until), KEY expired(lease_until)
) ENGINE=InnoDB;
CREATE TABLE rsi_partition_archive (
  stream_name VARBINARY(64) NOT NULL, bucket DATETIME NOT NULL, partition_name VARBINARY(64) NOT NULL,
  phase ENUM('OPEN','SEALED','COPYING','VERIFIED','DROPPING','DROPPED') NOT NULL,
  watermarks JSON, archive_ref VARBINARY(512), copy_after JSON, row_count BIGINT UNSIGNED,
  archive_owner BINARY(16), lease_until DATETIME(3),
  archive_digest BINARY(32), verified_at DATETIME(3), PRIMARY KEY(stream_name,bucket),
  UNIQUE KEY part(stream_name,partition_name), KEY work(phase,bucket)
) ENGINE=InnoDB;
```

- 所有分区唯一键包含 bucket。事件表不设外键。跨日 receipt 和 head 永久独立于事件分区。分区名和上下界由 UTC 日历生成，预建未来 7 天。首分区的隐含下界不能代替入流的 OPEN 检查。[MySQL 分区唯一键规则](https://dev.mysql.com/doc/refman/8.0/en/partitioning-limitations-partitioning-keys-unique-keys.html)
- 每源登记不可变格式目录（`source_format` → codec/schema/reader 摘要），逐事件写格式代，在线与归档按该代解码。旧格式沿用固定 reader，显式迁移只发新代。`partitioner_digest` 固定键 schema、分片函数与 N（例 32），H([partition_key]) 前 8 字节按大端无符号数 mod N。重分片走新来源及迁移屏障。
- 外部适配器并发采集时只缓存有界微批，DB 回压直接传至入口。不可补读源先持久接收再 ACK。事件只接纳受信业务边沿、状态变化和有界摘要。payload 的 JCS 上限 16 KiB，超限在适配器提取有界证据或拒收。Prometheus 原始样点、日志正文、Kafka 分区连续时序留在外部。拒收原因可计数，不镜像原文。
- E4、E3、拓扑、审批不在热流行中。控制行查询走主库，mysql2 以字符串读取 BIGINT、SQL 层做加法并检查溢出。禁止以 JS Number 比较 seq、epoch 或 topology_revision。

## 5 · 从接收到投影的两个提交点

所有多表操作统一经过 [00 §5.1 全局 MySQL 锁序](./00-requirements-and-invariants.md#51-mysql-的四个原子边界)，包括扫描、入流、调度、调查、入箱、保留、投影、封报告、切换和撤权。宿主将已鉴权的 Access、预声明写集、目标代/片绑定到当前连接，只向命名写入器注入有效期至事务结束的 ProjectionTx。预列读写集，仅取所需子序列。同级按表名字节及完整 PK 升序（数值按大小），首次即取最终模式，校验 FOR SHARE、修改 FOR UPDATE。动态发现遗漏锁时回滚重算。死锁按原键重试整个纯 SQL 事务。Broker/Git/JMS/IM、网络 ACK 及点查均在事务和重试闭包之外。

**入流。** 先验签、来源、格式与 schema。稳定原生键缺失时登记可复算的发生键。payload_digest=H([source_format,kind,partition_key,observed_at,evidence_digest,payload])，排除传输重试、接收时刻与路由代次。

1. 按源/片组织有界短批，按实际就绪量提交，按原序返回逐项 receipt。500–1,000/s 在 10 ms 内平均只有 5–10 项。10 项均匀落入 32 片，每个非空片约 1.15 项。单热键集中到同一 head，只能串行分配。按 §7 实测选择缓冲上限与等待时间，受理延迟计入测量。
2. 开事务以 DB UTC 采接收时刻，取 bucket 行 FOR SHARE 直到提交。遇已封桶则回滚重入，以重新受理的时刻入桶。已提交的重投直接返回 receipt 原位置。缺少当前 OPEN 分区时回压，不 ACK。每个子批共用一次入库受理时刻，保留该时刻与业务发生时刻的差值供延迟核对。
3. 批内按原键归并并保留首次摘要，再按完整 receipt PK 排序取写锁/插入占位（seq=0）。同键异 partition_key 仍竞争同一非分区 receipt。同键同摘要读回原位置，异摘要记下待隔离项。
4. 仅有新占位时锁该片预置的 head FOR UPDATE，读 h=last_committed_seq，按批内接收序赋 h+1…h+n。按 PK 写事件、回填已锁 receipt、推进已锁 head，再按键写隔离项 (scope,source_id,native_event_key,payload_digest)。逐项返回冲突。提交丢答依原键查证。
5. 只有一个受控写入口可见 seq=0，提交前断言所占行全已回填。head 锁至 COMMIT，竞争者之后才能取得 h+n。分配、数据与水位同生效。ACK 在提交成功或主库查证原 receipt 后发送。无需逐事件锁 Mission。源事件超长 native_event_key 在受理前拒绝或由适配器依据已登记的无歧义编码映射，存储层禁止按列宽截断。
6. 已纳管事件先入上述流，常规 MR 只算事实和条件。明确绑定既有会话的双投在入流事务追加唯一转送意图。Hub 控制事件沿原入口。接收前的 bot/事件筛选须保留已纳管业务边沿，避免合法输入提前返回。

**消费。** scope 内每个 consumer_generation 固定一套投影和一个 namespace，每 (consumer_generation,source_id,stream_shard) 一个游标，每 (namespace,source_id,stream_shard) 一份活动基线。批只含一片。新游标与 pin 同建，last_committed_seq 取 0 或经核验的交接前缀，next_seq 恒为其加 1。例如 B_prefix=40 时 next_seq=41，已配对的 42 仍按序经过。影子与换状态空间的业务投影分别建代。每秒从持久 head、到期项及租约重建就绪集合。

1. 先按 (scope,domain) 分配批工位，再按 `work_class` 分配业务投影（business_projection）、到期探针（due_probe）、影子/标签（shadow_label）。调度配额行在域层按域、类稳定排序，持久保存各类最早可领 `due_at`、轮次和剩余额度。每次批边界按正权重轮转，每个有积压类每轮至少一份服务，优先兑现最早到期的欠额，类内按 due_at、片轮转。空闲份额可借，下一批边界归还。不得在重试时重置等待时刻。`claim` 只发当轮获配类别的租约，请求指定 generation 也须占用该类份额。调度槽与片租约同事务依 00 §5.1 领取，过期释放。
2. 混合来源用有界快速归属投影，按冻结领域/目标键写持久派生流（唯一键含原位置和目标）。调度按派生域领取。单个共享原始分片保持连续处理。超额或归属未知的慢查询仅挂所属域，不阻塞接收。
3. 依全局锁序核路由、策略、授权、注册、Pod 就绪与调度配额，再以到期 CAS 领本片。lease_owner 每次新建，租期 8 s、每 2 s 续租，过期不得续原租约。冻结租约的 last_committed_seq、next_seq 以及 head.last_committed_seq。每批至多 2,000 条，低量可短批，计算目标 1 s。切批不改变逐窗语义。
4. 用 shard_seq 扫 `WHERE scope=? AND source_id=? AND stream_shard=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?`。跨桶按 seq 归并，断言首项等于 next_seq、相邻差 1。遇缺口停批、按封存清单补读并核摘要。绝不凭 MAX(seq) 跳过中间输入。
5. 事务外按 seq 计算冻结输入、规则、虚拟时钟与证据带。只向宿主投影器交规则结果，宿主验证并构造 `LiveDelta`，异常轮次首次成立才建慢路径意图。实际末项为 t。参与器通过受限 `ProjectionTx` 使用同一连接及预编译操作。
6. `commitBatch` 预锁域 head、所有实际依赖路由（租约与调用日志并集）、策略、授权、注册、就绪、所需证据修订及游标，再按 00 §5.1 锁实体、事实、条件、状态等写集，outbox 最后。核 registration_id/epoch、grant_revision、policy_revision/policy_digest、当前资格、连续范围、基线与 owner。影子批共享锁 run，仅独占本片累计与游标。封报告独占 run 后按序固定各片。
7. 写入事实与来源贡献、条件边沿（含批内中间变化）、E4 和唯一意图。`advanceCursor` 在已锁游标上按完整 PK 比较 `last_committed_seq=lease.last_committed_seq`、有效 owner、Pod、注册及 epoch，CAS 到 t，同写 virtual_at 并释放租约。行数须为 1，否则整批回滚。毒键的未结输入须按 `StateProjection` 隔离协议持久交接。
8. `commitShadowBatch` 独占影子结算，只写该代 E3/E4、待标注与游标。`sealReport` 固定各片末位、标签修订与必需源覆盖交集。外发者另领唯一意图、复核授权/路由。切换后以原 effect_key 核准未派发意图，已发未知动作按原 approval_id 认领。

**投递与消费。** `session_inbox.event_id = effect_key`（直接写 64 位十六进制，不再散列），同一 (session_id,event_id) 比较 scope、目标及规范负载摘要。事务按 00 §5.1 锁定目标、inbox、outbox，先核已有消息。仅 `inserted` / `existing_same` 同连接提交入箱确认及 outbox 已交接。`conflicting_payload` 隔离，目标缺失或关闭且无同消息时返回 `target_unavailable`，保留原待办。busy 只改 next_due，重开仍用原消息 ID。逐项查证结果取代布尔行数，提交后才唤醒。[现有入箱写入](../../packages/core/src/db/repository.ts#L470)
消费 ACK 独立于入流 ACK 和入箱交接。以原消息 ID 去重，在同一消费事务提交结论、后续待办和消费 ACK。提交丢答重读原结算，可能已发的外部效果沿原 effect_key/批准对账。

## 6 · 封桶和可重入归档

1. 结束的 UTC 桶以 FOR UPDATE 等待所有持 SHARE 的入流事务退出，提交 OPEN→SEALED。封后事件集不可变。逐 (scope,source_id,stream_shard) 计算该桶最大 seq，按规范顺序存 watermarks，空桶用空向量。水位为 NULL 表示清单未完成，重启应从封闭数据重算。
2. 所有仍依赖在线前缀的消费者、影子、迁移、E4 重播均登记持久保留行（持有者、Stream、最后已无需在线读取的 seq）。扫描所有已注册保留者，每片每个适用屏障均须 ≥ 该片封存水位。暂停、Pod 心跳过期不释放屏障。缺登记或缺覆盖证明时停止删除。
3. COPYING 按完整事件主键顺序分块写同一 MySQL 独立归档 schema 的不可变行，归档主键同源。归档库使用同实例 InnoDB，块写入与 copy_after 更新同事务。锁清单行并比较 phase、archive_owner、当前租期与预期 copy_after，失败整块回滚。租约到期后新 owner 接续，重试核对同键内容。固定按事件 DDL 列序将每行编码为数组，UUID、摘要、UTC、U64 用线上格式，VARBINARY 按入口规定的 UTF-8 解码。
4. 逐行流式计算 SHA-256(串接每行的 8 字节大端长度及 JCS 字节)。独立读回归档与封桶原表，核 count、摘要及水位，记录 archive_ref、row_count、archive_digest、verified_at 后进 VERIFIED。E1 依据、E4 回放输入/录带、长期 receipt 与效果唯一键各自保留。
5. 归档与新 reader 注册/回退共锁 retention 控制行。再查全部屏障后提交 DROPPING，发布该桶的在线读取禁令。按最老封桶顺序处理，按片的连续在线下界只跨过已证连续的完整归档前缀。后注册的历史 reader 从已核验归档补读，先固定归档保留引用。不得重新给该桶签发在线 pin。
6. 维护进程以同一专用连接持 schema 命名锁，按字典核表、分区名、范围与清单，短 metadata lock 超时后让出重试。独立执行 `ALTER TABLE rsi_source_events DROP PARTITION pYYYYMMDD`，重查字典后记 DROPPED。DDL 会隐式提交。进程死在 DDL 后时，凭 DROPPING、已核验副本及分区确已消失补记完成。[MySQL 隐式提交](https://dev.mysql.com/doc/refman/8.0/en/implicit-commit.html)

每份恢复清单逐片绑定 namespace、source_format（跨代时为逐段映射）、partitioner_digest、runtime_digest、状态 schema/fold、last_committed_seq 与在线加归档的连续前缀证明。以已核验清单、行数、摘要及无缺号输入推导 proven_prefix_end，先证 `snapshot.seq <= last_committed_seq <= proven_prefix_end`，再核键目录、快照摘要及后缀连续性。保留未结毒键的输入/录带引用。无法举证时回到可验证基线重播或停领。

## 7 · 杀 Pod 恢复与交付验收

| 故障注入点 | 接管路径 | 外部可核对的判据 |
|---|---|---|
| 收包后、ACK 前 | COMMIT 前无 receipt，发送方重送。COMMIT 后丢答按原键取回 bucket/seq。隔离项始终返回冲突。 | 跨日重投也只有一个成功 receipt、一行对应事件。新 Pod 可交付下一批。 |
| 分配 h+1…h+n 后事务失败 | InnoDB 同时撤销 head、占位、事件。竞争者从 h 续分配。结果未知先读主库。 | 暂停第一个写者，第二个无法先提交同片后缀。释放后可见前缀连续。 |
| 批计算中杀 Pod | 按 last_committed_seq 与可证 E4 前缀重算，丢答先查本片已提交位置。 | 冻结输入与共同覆盖内逐窗派生值一致，旧 owner CAS 为 0。 |
| 归档复制、验证或 DROP 中重启 | 维护进程按 phase 与字典续办。数据消费者独立读取在线或已核验归档。摘要不符保留原分区。 | 每阶段重启均能续消费。校验材料完整，归档清单只完成一次。 |
| E1 三个阶段分别重启，入箱后、执行后、消费 ACK 前杀进程，另测 busy 与关闭后重开 | 读取原 attempt、原消息与唯一结算，重采回链。 | 原时刻与缺口可查，只有一次有效结论和后续待办，无提前交接或重复外部效果。 |

- 按 [00 §6](./00-requirements-and-invariants.md#6-非目标与可证伪的验收基线) 在额定负载、目标 MySQL/schema 可用、基线可证且 Git 或校验缓存可取时，预置输入。单 Pod 冷启与双 Pod 接管均从故障计到**每个受影响片下一批有效 COMMIT** ≤30 s，含全部必要装载。缺前提记真实耗时及原因，毒键隔离另计。
- MySQL 持久卷及提交刷盘，已提交 E1–E6 的 RPO=0。冻结输入/覆盖内逐业务键比派生值，真实端点按业务键比次数与归属，真实故障按片记录缺口、重采值和处置。压测、故障及外部效果的执行由迁移验收模块负责。
- W2.load_archive 装载 50,000 MR × 20 事件，另跑 500 events/s × 15 min 与 1,000/s × 60 s。分别测均匀、单热键、断线重送、双源重叠，记录实际行数/事务、每热片 head 锁等待、receipt 冲突、提交延迟、死锁重试、影子写放大及逐片追平耗时。
- 持续段全局及每域入流 COMMIT→投影可见 p99 均 ≤5 s。热域三类哨兵同时到期，每域每类最早 due_at→获配的最大等待 ≤5 s，低量异域哨兵每 5 s 至少推进一次。真实 MySQL 双连接交错影子提交、封报告与切换，核对一次有效提交，单列 SQL 重试次数。

| Detent 现有锚点 | 拟落点与必过测试 |
|---|---|
| [入口 ACK](../../packages/core/src/gitlab/webhook.ts#L193) · [日志接收](../../packages/core/src/gitlab/webhook-journal.ts#L30) · [慢分流](../../packages/core/src/router/triage-dispatcher.ts#L91) | 在 Core 装配接入拟建 `packages/core/src/rsi/contracts.ts`、`repository.ts`、`mission-tools.ts`。纳管业务无 triage 调用，显式协作双投丢答仍只唤醒一次。 |
| [schema 命名锁](../../packages/core/src/db/mysql.ts#L27) · [同连接事务](../../packages/core/src/db/repository.ts#L612) · [既有 webhook 租约](../../packages/core/src/db/repository.ts#L252) | 新 `rsi/schema.ts` 迁移及 `rsi-mysql.test.ts` 用真实 MySQL 两连接验跨日重投、死锁重试、跨桶取批、DDL 前后崩溃、旧 owner 和旧 epoch 拒写。 |
| [节点翻页](../../packages/delivery/src/jumpserver/client.ts#L269) · [资产页解码](../../packages/delivery/src/jumpserver/client.ts#L106) · [环境筛选](../../packages/delivery/src/jumpserver/tools.ts#L171) | JMS 适配器扩 client，目录投影在 `rsi/catalog.ts` 存代次。1,001 个服务、跨页重复、改名、offset 漂移、撤权和中断夹具，比较权威边全集，半扫误删数为零。 |
| [现有后页节点测试](../../packages/delivery/tests/jumpserver-contract.test.ts#L438) · [生产交集判定](../../packages/delivery/src/jumpserver/tools.ts#L108) | 复用夹具扩资产续页。同名跨组织不合并，停采旧范围立即不可读，prod 双归属阻断低风险派发。 |
