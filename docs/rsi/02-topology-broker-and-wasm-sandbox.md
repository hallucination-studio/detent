# 02 · Cordis 拓扑、稳定能力 Broker 与 QuickJS-Wasm 状态恢复

一次安装有一个 registration_id，一次权威路由切换产生一个新 epoch。宿主按这两者核验每次输出。组件的滑窗另按逻辑组件与输入分片存入 MySQL。因此旧 CI 调用可以排空，新版本也能接着处理同一次发布的下一条输入。[共享契约](./00-requirements-and-invariants.md) · [01 批流与提交点](./01-kernel-entity-and-data-plane.md)

## 1 · 所有权与宿主 API

拓扑协调器维护域修订、注册和就绪。`BrokerRegistry` 管共享观察、配额、订阅与录带。`StateProjection` 通过数据面的 `ProjectionTx` 将 E4 与游标同提交。UUID、U64、Access、Stream、Route、Lease 等沿用数据面定义。U64 在线上是无前导零的十进制字符串。service_key 依 00 §3.1 使用区分大小写的逻辑名及契约 major。
经验闭环提供候选、签发报告及核验后的 Git 资产。JMS/Workflow/CI 适配器提供 `probe.jmsExec`、`actuator.jmsTask` 与门禁，`PermissionGate` 核授权。迁移编排提交屏障并驱动唯一切换入口。模块分工见 [00 §7](./00-requirements-and-invariants.md#7-下游模块导航)。

```ts
type SchemaRef = { name: string, major: number, digest: Digest }
type Capability = { service_key: string, input: SchemaRef, output: SchemaRef,
  mode: 'read' | 'actuate', trust_domain: string, binding: 'direct' | 'broker' }
type Bounds = { max_heap_bytes: number, max_stack_bytes: number, cpu_ms: number,
  output_bytes: number, bridge_bytes: number, max_calls: number }
type StateSpec = { state_version: number, schema: SchemaRef, partition_key: string,
  state_key_fields: string[], max_bytes: number, window_ms: number, max_events: number,
  initial: Json, timer_limit: number, max_keys_per_shard: number, max_dimension_bytes: number,
  max_key_bytes: number, max_batch_keys: number, max_batch_bytes: number }
type ComponentManifest = { format: 1, component_id: UUID, kind: 'component'|'probe'|'workflow'|'topology',
  slug: string, version: string, runtime: 'spec'|'quickjs', mode: 'on_demand'|'standing'|'workflow',
  input: SchemaRef, output: SchemaRef, requires: Capability[], provides: Capability[],
  trust_domain: string, selector: Json, effects: 'read'|'intent', state: StateSpec | null,
  budgets: Bounds, health: { slo_ms: number }, previous_compatible_version: string | null }
type CandidateArtifact = { candidate_id: UUID, code_digest: Digest, manifest: ComponentManifest,
  blob_refs: readonly string[], toolchain_digest: Digest }
type PublishedAsset = { candidate_id: UUID, git_sha: string, path: string, content_digest: Digest, report_digest: Digest }
type Installation = { mode: 'shadow', asset: CandidateArtifact } | { mode: 'live', asset: PublishedAsset }
type RequestGrant = Access & { mission_id: UUID | null, investigation_id: UUID | null,
  auth_scope_digest: Digest, expires_at: UTC }
type Ticket = { route: Route, dependencies: Route[], call: CallContext, grant: RequestGrant,
  call_id: Digest, op_digest: Digest, caller_wait_until: UTC, operation_hard_deadline: UTC }
type CallContext = { kind: 'window', lease: Lease, position: Position, ordinal: number, mode: 'live'|'shadow' }
  | { kind: 'observation', observation_id: UUID, attempt_id: UUID, claim_token: UUID }
  | { kind: 'subscription', subscription_id: UUID, intent_revision: U64 }
type ResourceId = { registration_id: UUID, pod_instance: UUID, ordinal: number }
type SubscriptionIntent = Scoped & { subscription_id: UUID, intent_revision: U64, subscriber_id: UUID,
  service_key: string, filter: Json | null }
type TapedAnswer = { kind: 'value', value: Json, evidence_digest: Digest, observed_at: UTC }
  | { kind: 'recorded_error', code: string } | { kind: 'gap', reason: string } | { kind: 'access_denied' }
type Observation = { observation_id: UUID, status: 'READY'|'PENDING'|'UNKNOWN', observed_at: UTC | null,
  valid_until: UTC | null, value: Json, coverage: Json, evidence_refs: string[] }
type PodReady = { registration_id: UUID, pod_instance: UUID, view_digest: Digest, runtime_digest: Digest,
  expires_at: UTC } & ({ mode: 'shadow', code_digest: Digest } | { mode: 'live', content_digest: Digest })
type HostProvider = { contract: Capability, subscriptions: 'coexisting'|'exclusive',
  invoke(t: Ticket, op_digest: Digest, args: Json): Promise<Json> }
type Slot = Omit<Route, 'registration_id'|'epoch'>
type SlotBinding = Slot & { registration_id: UUID | null, epoch: U64 }
type ResolvedGraph = Scoped & { domain: string, topology_revision: U64, parent_revision: U64 | null,
  nodes: { registration_id: UUID, asset_ref: Pick<CandidateArtifact, 'candidate_id'|'code_digest'> | PublishedAsset,
    view: CommittedView }[],
  target_slots: SlotBinding[], graph_digest: Digest }
type SealedBarrierRef = Scoped & { migration_key: Digest, target_revision: U64, graph_digest: Digest,
  binding_generation: UUID, cuts: (Stream & { side: 'old'|'new', last_committed_seq: U64,
    baseline_generation: UUID })[], obligation_generation: UUID, obligations_ref: string, obligations_digest: Digest, barrier_digest: Digest }
type CutoverProof = { expected_revision: U64, graph: ResolvedGraph, barrier: SealedBarrierRef,
  grant_revision: U64, policy_revision: U64, policy_digest: Digest, report_revision: U64,
  evidence_revision: U64, ready: Extract<PodReady, { mode: 'live' }>[] }
interface BrokerRegistry {
  bind(a: Access, r: UUID, provider: HostProvider): Promise<void>
  requestObservation(grant: RequestGrant, service_key: string, query: { op_digest: Digest, params: Json },
    freshness: Json): Promise<Observation>
  resolveTicket(grant: RequestGrant, service_key: string, op_digest: Digest, call: CallContext): Promise<Ticket>
  invokeRead(t: Ticket, params: Json): Promise<TapedAnswer>
  setSubscriptionIntent(scope: UUID, subscriber_id: UUID, service_key: string, filter: Json | null,
    expected_revision: U64 | null): Promise<SubscriptionIntent>
  attach(t: Ticket, intent: SubscriptionIntent): Promise<ResourceId>
  detach(resource: ResourceId): Promise<void>
}
interface TopologyCoordinator {
  stage(a: Access, install: Installation, graph: ResolvedGraph): Promise<UUID>
  activate(a: Access, asset: PublishedAsset, expected: SlotBinding[], proof: CutoverProof): Promise<U64>
  revoke(a: Access, expected: SlotBinding[], reason: Digest): Promise<U64>
  drain(a: Access, registration_id: UUID): Promise<'PENDING'|'RETIRED'|'FAILED'>
}
type Snapshot = { ver: number, seq: U64, val: Json }
type StateKey = Stream & { domain: string, component_id: UUID, namespace: UUID, state_key: Digest }
type HeldInput = { position: Position, state_key: Digest, reason: string, retention_refs: string[] }
type StateChange = { key: StateKey, before: { ver: number, seq: U64, val_digest: Digest } | null, after: Snapshot }
interface StateProjection {
  load(keys: StateKey[], lease: Lease): Promise<ReadonlyMap<Digest, Snapshot>>
  apply(tx: ProjectionTx, lease: Lease, changes: StateChange[], held_inputs: HeldInput[]): Promise<void>
}
type FrozenRun = { lease: Lease, view_digest: Digest, runtime_digest: Digest, grant: RequestGrant, virtual_at: UTC }
type ReadTape = { source_tape_id: UUID, capture_tape_id?: never }
type WriteTape = { capture_tape_id: UUID, source_tape_id?: never }
type LiveRun = FrozenRun & { mode: 'live', asset: PublishedAsset, tape: WriteTape | ReadTape }
type Cohort = 'historical_replay' | 'live_paired_capture'
type ShadowRun = FrozenRun & { mode: 'shadow', asset: CandidateArtifact } & (
  { cohort: 'historical_replay', tape: ReadTape } | { cohort: 'live_paired_capture', tape: WriteTape | ReadTape })
type WindowInput = { position: Position, source_format: Digest, state_key: Digest, observed_at: UTC,
  received_at: UTC, entity_id: UUID, payload: Json }
type Prediction = { cluster_key: Digest, member_key: Digest, input: Position, evidence_refs: string[] } & (
  { status: 'predicted', predicted: boolean } | { status: 'unavailable', reason: string })
type ShadowEvaluation = { mode: 'shadow', label_cohort: Cohort, predictions: Prediction[],
  states: StateChange[], held_inputs: HeldInput[], dependencies: Route[], tape_digest: Digest }
type WindowArgs = [inputs: readonly WindowInput[], prior: ReadonlyMap<Digest, Snapshot>]
interface SandboxRuntime {
  preload<M extends Installation['mode']>(install: Installation & { mode: M }, registration_id: UUID):
    Promise<Extract<PodReady, { mode: M }>>
  evaluate(run: LiveRun, ...window: WindowArgs): Promise<LiveDelta & { tape_digest: Digest }>
  evaluate(run: ShadowRun, ...window: WindowArgs): Promise<ShadowEvaluation>
  cancel(lease_owner: UUID): Promise<void>
}
```

- 宿主 catalog 按 (scope,kind,slug) 唯一取得 component_id，(component_id,version) 锁定一个 content_digest。manifest 用严格 schema 校验未知键、slug、正整数、状态上界、允许的 selector/操作和 mode 组合。运行所需定义全部进入 manifest_semantics。
- `stage/preload/evaluate` 的影子分支读取冻结的 CandidateArtifact。按 [00 §3.2](./00-requirements-and-invariants.md#32-资产身份与安装围栏) 从受限不可变 blob 重算 toolchain_digest、code_digest。首次预测无需报告或 Git 坐标。草稿、影子、发布意图共享带保留期的文件清单。报告签发后发布，按 scope 的 Hub 项目、完整 git_sha 与 path 独立回读，重算 code_digest、content_digest、report_digest 并核受信 ref/MR 及候选身份。
- 发布核验成功才可预装生产安装。生产就绪凭据绑定最终 content_digest，影子就绪绑定 code_digest。两者分别绑定本次安装、引擎与视图。新装、替换和回退分配独立 registration_id。宿主 `evaluate` 的 live 分支把规则输出校验为事实、条件、E4 与意图。shadow 分支只交预测、证据成员、标签所属 cohort 与隔离状态。独立标签及其修订由 `commitShadowBatch` 连接，每 cluster_key 一票。
- FrozenRun 固定输入格式、工具链/引擎、视图、授权、namespace、last_committed_seq、虚拟钟与带。一个 evaluate 批仅处理租约所指源/片。宿主导出 StateChange 的完整 key、ver、seq 和 before，guest 只返回受限值。
- `on_demand` 结束释放，无请求时后台租约、计时器和采样均为零。`standing` 领取、提交及续领核有效 Mission、当前报告与证据修订。`workflow` 使用已评审版本与权限包络，动作派发须经 PermissionGate。

## 2 · coeffects、持久视图与安装状态机

把 provides 看作带信任域的服务出口，requires 看作调用上限。新安装从目标拓扑解析依赖。一旦开始安装，已选身份固定到最后一个清理步骤。后端轮换时，下游可持续持有宿主的稳定 Broker。这两类绑定在视图中显式区分。Cordis 两种视图

1. 编译器预分配安装 ID，从 manifest 的 requires/provides 与目标槽选择解析 direct、broker 及其传递边，按依赖拓扑排序。规划替换任一槽先展开同域旧注册的全部活动槽，为每槽指定获权接替者或显式撤销，再生成目标修订。每个 (consumer_registration_id,service_key) 只许一个 slot，多槽、歧义、缺边、自环或环均编译失败。规范排序节点、绑定与槽，对含父/目标修订的图体（排除自摘要）取 H 得 graph_digest。`stage` 认领此图中的新安装 ID。
2. 键 major 和输入/输出 schema 主版本逐项相容。同 major 默认要求 schema digest 相同。允许已核验的兼容映射时，须证明 provider 接受消费者全部输入、消费者接受 provider 全部输出，并固定映射摘要。拒绝未经登记的结构推断。
3. 将信任域展开为受信策略中的主体/资产/后端集合，消费者请求范围必须为 provider 允许范围的子集，读声明不能链接写入口。授权交集为空、跨域未获批、常驻依赖靠临时即席授权均拒装。guest 请求 actuator 只能声明受审工作流意图。
4. 每个 slot 的根稳定 Broker 也有宿主 registration_id。普通订阅记 service_key 与过滤器，committed view 固定该 Broker 身份。调用时另冻结当前后端身份。直接绑定固定具体 provider，后端变化须为这些消费者建立新安装。

| 02 数据表 | 非空键与关键内容 |
|---|---|
| `rsi_topology_heads / rsi_topology_revisions` | head PK(scope,domain)，持 next_revision，独占 applied_revision。修订 PK(scope,domain,topology_revision)，持不可变图、资产坐标、策略与父修订。修订号在 head 行锁下单调分配，失败可留未生效修订。 |
| `rsi_registrations` | PK(registration_id)，索引 (scope,domain,state)。存 component_id、资产、topology_revision、realm、状态、committed_view JSON、view_digest、失败原因。一次注册只属于一个 scope/domain，各 Pod 共享此行，禁止跨域路由引用。 |
| `rsi_dependency_edges` | PK(scope,consumer_registration_id,service_key)，反向索引 (scope,provider_registration_id,consumer_registration_id)。与视图同提交。保存至消费者完成清理，用于 relied 检查。 |
| `rsi_broker_routes` | PK(scope,domain,service_key,slot)，索引 (scope,domain,registration_id,service_key,slot) 支持整注册反查。存当前注册（可空）、epoch、last_changed_revision。初次启用 epoch=1，撤销保留墓碑。域 head 与所有槽在同一数据库快照解引用。 |
| `rsi_pod_loads / rsi_resources` | 就绪 PK(registration_id,pod_instance,runtime_digest)，保存图修订、分模式摘要、视图、容量与到期。仅跨进程/需远端清理的资源在获取前登记 ResourceId、唯一获取键、阶段、期限及恢复参数。 |
| `rsi_inflight_calls / rsi_subscription_intents` | 跨进程调用 PK(scope,call_id,lease_owner)，记安装、Pod、发送/取消/终止凭据和硬截止。意图按 (scope,subscriber_id,service_key) 唯一，保存稳定 subscription_id、过滤器、intent_revision 与有效状态。安装句柄另归资源 owner。 |
| `rsi_cutovers` | U(scope,migration_key)，保存图与屏障摘要、预期路由、覆盖、报告、各源片水位与回退材料。同键重投须核原输入。 |

committed_view 的序列化结构如下。bindings 按 service_key 字节序排列。direct 项记录固定 provider。broker 项中的 provider 是稳定 Broker。完整视图和反向边在首次获取资源前落盘，安装和清理始终读取该版。

```ts
type CommittedView = { scope: UUID, domain: string, topology_revision: U64,
  registration_id: UUID, grant_revision: U64, policy_revision: U64, policy_digest: Digest, bindings: {
    service_key: string, slot: string, binding: 'direct'|'broker',
    provider: { registration_id: UUID }, input_digest: Digest, output_digest: Digest,
    grant_digest: Digest, trust_domain: string }[] }
```

| 当前状态 → 新状态 | 前置条件与线性化点 |
|---|---|
| 创建 → PENDING | `stage` 在独立 realm、独立资源名与 owner 下预装，远端订阅须可与现任并存。候选权限不能 revoke/detach 活动句柄。后端声明 exclusive 时用稳定宿主转发器复用远端订阅，或走显式停机迁移。 |
| PENDING → ACTIVE | 仅生产安装经 `activate` 同事务核已核验 PublishedAsset、报告/证据修订、就绪与屏障后取得权威。影子注册仅接受验证领取。 |
| PENDING → RETIRED | 影子完成或取消后停领，依旧图收尾并释放该安装。生产预装另用新注册。 |
| PENDING → FAILED | 半装失败先停领，等待在途获取结束，逆序清理自己的成功前缀。保留未清依赖和清理凭据。 |
| ACTIVE → DRAINING | 同一切换/撤销事务已处理该注册全部活动槽。任何活动槽仍指向它时，拒绝此转换并回滚整笔。 |
| DRAINING → RETIRED / FAILED | 完成四阶段排空且依赖占用归零后 RETIRED。失败保留占用与可认领的收尾任务。 |

### 切换、排空与 Pod 接管

1. `sealReport` 固定各片末位、标签修订、覆盖交集与独立簇统计。按 00 §5.2 分别验历史/实时、镜像时长、正负例及误漏报门槛。改标/合并成员同事务递增 evidence_revision、使旧报告失效并写唯一复核项。注册的激活、续领和批末均比较当前 report_revision、evidence_revision，失格停领。
2. 根据 ResolvedGraph 按 provider 在前预装新注册及受影响的直接消费者，复核注册与候选身份。双 Pod 要求单个故障后仍有就绪容量。冷 Pod 按活动修订回读已发布包及视图。预装或第二项依赖失败时，旧业务入口仍须能处理新事件直至提交。
3. 迁移编排在短事务登记逐片切点与义务代，此后新增义务记入持久待分类后缀。`SealedBarrierRef` 对绑定代、双源各片前缀、E4 基线代、旧源须跟完的 obligation 及接收者清单内容取 H。固定引用指向不可变内容。逐对象验连续前缀、重叠去重、后缀可补读及接收者。缺必需边沿返回具体义务，待分类项阻塞相关决定。
4. `activate` 仅接受已核验 PublishedAsset。持域 head 写锁，按当前已提交路由从每个预期旧注册反查**全部活动槽**，将整组纳入目标修订。涉及的每个被替换注册都取闭包。核调用者有整组变更权限。按完整路由 PK 预锁，目标必须逐槽给出匹配旧身份/epoch 的接替或显式撤销。遗漏、并发漂移、未发布的目标节点均拒绝。首次启用核空槽或墓碑。
5. 全部事务遵循 [00 §5.1 全局 MySQL 锁序](./00-requirements-and-invariants.md#51-mysql-的四个原子边界)。切换按其所需子集依序锁域 head、路由、策略、授权、注册、Pod 就绪、配额、证据修订、run/片、游标、迁移/绑定指针、保留与业务行。预取最强模式，同级按表名及完整 PK，禁止升级或回头补锁。Git、Broker、JMS 等网络 I/O 在事务外，死锁仅重试整笔 SQL。
6. 锁内核同一代 graph_digest、barrier_digest、独立核验的发布行/报告、策略内容及修订、授权修订、就绪/容量与逐片 last_committed_seq。业务末批超出基线则回滚追平。一次提交整组路由与 last_changed_revision、各变更槽 epoch+1、域 applied_revision、交接游标与 E4 指针、新 ACTIVE。事务内再查旧注册零活动引用才置 DRAINING。其他注册的无关槽保留 epoch。
7. 改状态空间时提前在新业务代逐片建立并追平已核验基线。业务代从 next_seq 续领，影子代保持隔离。撤销整组槽并增加 epoch，回退 A/7→B/8→A′/9 用新注册、新修订。提交丢答查 migration_key 与域 head。已受理的动作沿原 approval_id 对账。
8. `setSubscriptionIntent(scope,subscriber_id,service_key,filter,expected_revision)` 由已鉴权宿主创建/更新，取消以空过滤器墓碑 CAS 加代。按**当前**有效意图与授权重算连接集合，新安装 attach 返回 ResourceId，detach 只释放所属安装句柄。所有回调校验 (subscription_id,intent_revision,registration_id) 及 epoch，按原票据标源。切前可并存接收并写 receipt，按交接前缀派送。最后一个消费者取消后按需采样、计时器与配额随实际调用收尾归零。

**旧注册的四阶段排空**（依旧 committed 图，收尾可与下一次切换并行）。

1. **停止准入。** 路由与注册受同一锁序保护。关闭旧投递，冻结旧图反向依赖闭包，新调用只进当前注册。
2. **取消在途。** 发取消给已接任务、计时回调与远端调用，远端取消意图先持久化，保留依赖引用与最后的审计写入器。
3. **等待完成或验证隔离。** 按叶到根等待每个 owner 显式 `await` 实际 Promise、迟到回执和审计写回。abort、超时、租约消失都不能单独证明结束。若任务仍可运行，须证明已与业务写入和待释放资源隔离，且独立 owner 已接管剩余回执/审计。
4. **释放依赖。** owner 完成收尾才关监听及连接。只在已提交反向依赖全部释放后销毁 provider。逐项收集清理结果，一项失败保留其依赖并登记重试，独立项继续。远端订阅/已发调用在 SQL 留获取意图与可认领的唯一键或硬 TTL。纯本地 timer、Wasm handle、listener 和 retiring Promise 由 owner 的内存集合管理。确认进程退出后按 SQL 意图和 committed 图重建当前句柄。Forge 等待退役调用 (`deepseek-harness/packages/experimental/forge/tests/lifecycle.spec.ts#L168`)

## 3 · 共享观察、虚拟时间与能力桥

- `requestObservation` 以主体、角色、Mission/即席授权、Hub 策略、后端账号和资产权限交集构键，返回带状态、覆盖和缺口的 Observation。`resolveTicket` 冻结依赖路由、grant_revision、policy_revision、policy_digest、操作和期限，`invokeRead` 执行获准的类型化读取，Broker 负责录带。缓存命中和回放交付前再次鉴权。
- Broker 独占物理键 `rsi_observations U(scope, auth_scope_digest, service_key, query_digest, window_key)`。同一观察的采样尝试独立留存。auth_scope_digest 覆盖信任域、后端、账号、获权操作/字段及可见资产集。visible_digest 仅是适配别名。query_digest 冻结 op_digest、契约 major、规范参数和单位，window_key 固定新鲜度区间。每键一名采集者，跟随者共享 observation_id。结果绑定采样时刻、覆盖、证据与原 registration_id/epoch，复用前复核权威。
- `rsi_probe_slots(quota_scope, slot_no, claim_token, hard_deadline)` 以头两列为 PK。领取先核路由及授权，再按 global → 可选 tenant → domain → 可选 backend → node → asset 及各层完整槽键预锁，最后 CAS 观察行，预占与领取同提交。失败整笔回滚。caller_wait_until（2 s）只结束调用方等待。operation_hard_deadline（JMS 最长 10 s）写入槽的 hard_deadline，按原 token 直到受强制的硬截止或已确认实际终止才归还。
- 每次采样独立 attempt_id，先记 INTENT，只有 DISPATCH_STARTED CAS 胜者提交后能发包，RESULT 先脱敏持久化再交付。仅有意图可续办原尝试，已开始无回执保留原未知。重采另给 ID 与时刻，supersedes_attempt_id 回链。晚到答案仅能归原尝试，当前结果更新仍需核 claim_token、权限、注册及 epoch。
- JMS 只读操作由独立 API 身份和显式只读 OS 账号提供，变更仅走任务中心。每个 `op_digest` 固定参数、可返回字段与错误码白名单。先验/裁剪参数、成功值、超时、截断及错误，再交 guest、写录带或任何日志。拒绝未登记操作，丢弃原始正文、堆栈、后端标识等未获准字段。
- 能力桥用四字节大端长度前缀和 UTF-8 JCS 帧，宿主按 schema 生成具名 stub。sync 只读冻结快照、常量或录制答案，async 创建 guest deferred Promise。宿主绑定输入位置、call_id、ordinal、service_key、op_digest 和模式，完成按逻辑轮次交付。
- 单次窗口最多 8 次调用、4 个未决 Promise。双向 bridge 合计 ≤128 KiB，每帧先检长度与 schema 再分配。未声明的逻辑键、错误 call_id、重复/越序帧、跨域引用或额外字段使本窗口失败。宿主句柄只在当前 context 可用。
- 按 seq 处理时，对每个输入计算 virtual_at=max(上一个 virtual_at, received_at)，发生时间另供业务判断。Date 构造/调用、Date.now、UTC 时区与定时器共用此钟。空闲期需触发的 standing 定时器由宿主写持久 tick 输入，以状态键、deadline、代次去重。
- PRNG v1 取 seed=H([scope,source_id,stream_shard,seq,component_id,调用路径])。第 i 次 Math.random 取 H([seed,十进制串 i]) 的最高 53 位除以 2 的 53 次方，i 从 0 起。定时器以 (due_virtual_time,创建序号) 排序。跨输入 timer 保存声明式 handler 键与参数于 E4。回放显式推进虚拟时间和触发次序。跨批时以游标 virtual_at 恢复时钟下界。宿主 timer 意图与 E4 同批提交，时刻相同按规范序裁决。
- 历史 cohort（historical_replay）只读已封存 source_tape_id。实时配对（live_paired_capture）在授权及独立额度内采新旧后端，向独立 capture_tape_id 只追加。每对保存 provider、真实观测时刻、容差、权限、证据及所在簇。历史缺新源或实时缺配对记 unavailable，留在原 cohort 分母。分别报告缺口、失败率、有效覆盖，实时样本不能补历史。
- `rsi_evidence_tape` 帧按 (scope,tape_id,input_key,frame_index) 唯一。input_key 绑定原位置与逻辑窗口。按类型记录逻辑轮次 turn、虚拟钟、调用序号/摘要与交付顺序，回答帧另记原路由、授权范围及 TapedAnswer。有界、已裁剪回答区分 value、recorded_error、gap、access_denied。超时记已知错误或缺口。以 (scope,namespace,component_id,逻辑窗口,计划版本) 找回原捕获带，重投核验已写前缀。交付前落带。结束帧固定总帧数、逐窗摘要与封带摘要。
- live、捕获及 replay 执行同一调度规则。每轮只交付一个外部结果、tick 或 cancel，然后逐个 `executePendingJobs(1)` 直至可运行微任务队列为空，才开始下一轮。初始求值后亦先排空。记录/比对轮次内每次调用、交付及轮末边界。sealed capture 可作为新的只读 source。按同一 ABI、引擎、输入和虚拟钟回放，仅消费已封存帧，禁止重新发起后端 I/O，各窗须摘要相等。少调、多调、帧缺失/错序、结束有余帧均为 `GAP`，实际看门狗超时另计资源故障。

## 4 · QuickJS-Wasm Worker 执行边界

1. `packages/core/src/sandbox/` 内由 Node worker_threads 运行锁定的 quickjs-emscripten 同步 Wasm 构建。主线程持 DB、授权、Broker 和看门狗。每 Worker 同时仅执行一个租户窗口，按域限额、公平出队。至少保留可供其他域前进的容量。
2. 启动先编译/实例化 Wasm 模块并预热空上下文和内置 ABI，缓存校验过的执行文件。每次调用新 runtime/context、洁净全局与句柄表。结束逐一 dispose handles、context、runtime。硬终止整 Worker 后异步补位。
3. 只读校验包内 JS。TS 用锁定工具链离线无插件转译并比对执行摘要。模块加载仅接受已封包白名单。Wasm imports 固定为必需内存/ABI 和虚拟时间/确定性熵。guest 无 Node/宿主模块、process/env、凭证、FS、网络、真实时钟或随机源。
4. 引擎时间/时区与熵入口亦接虚拟实现，启动自检 Date 零参数、字符串转换、Math.random 和 timer 重播。构建时禁用宿主 I/O 和未受控模块加载。以 env={}、execArgv=[] 和专用消息端口启动受信 Worker 包装层。Worker 只收到有界数据，无 secret 环境或后端连接。宿主跨边界仅复制 schema 允许的值。初始值/状态 schema、信任域、模式及 phase 均由宿主传入，只允许缩紧资源额度。
5. 每 runtime `setMemoryLimit(16*1024*1024)`、`setMaxStackSize(512*1024)`。在锁定构建的 Wasm memory 中声明并在加载时核验 maximum（预算示例 64 MiB/实例）、宿主消息缓冲、Worker V8 heap 和总池 RSS。跨 Worker 在分配前按信任域和全池统一预占排队帧、Wasm 内存、宿主复制/在途缓冲与并发。额度不足回压，实例退出确认后归还。严格故障隔离部署可将 worker 池放入独立内存上限的无凭证进程，仅用有界 IPC 对接 Broker。[QuickJS 资源接口](https://github.com/justjake/quickjs-emscripten#runtime) · [Node Worker 资源限制](https://nodejs.org/api/worker_threads.html#new-workerfilename-options)
6. 每个输入窗口累计 50 ms CPU，计入 guest 初始化、求值、序列化及 Promise jobs。进入同步运行片段前取宿主单调时钟，退出扣除片段时间，等待 I/O 另设 deadline。保守地用执行片段墙时约束 CPU，上下文切换也扣预算。
7. `setInterruptHandler` 在每次检查读取剩余预算与取消位，另设可复算的检查次数上限。次数不能换算精确指令数。每个微任务单步执行，直至本轮排空，沿用同一余额。每次交回结果前复查，超额一律丢弃。[QuickJS Promise 调度](https://github.com/justjake/quickjs-emscripten#promises)
8. Worker 进入 guest 片段前由外部调度器设绝对单调 deadline，并在武装后放行。超时即拒收该调用结果、作废 ticket，由主线程 `worker.terminate()`，等待 exit 后释放容量。墙钟看门狗触发记资源故障，与逻辑重播 GAP 分列。调用方等待和后端执行槽分别遵循 §3 两个期限。心跳与 guest 消息不能延长硬期限。
9. 返回值（含 facts、intents、状态和诊断）每窗口 JCS 总计 ≤64 KiB。在 guest 内有界编码，宿主绑定先检查 Wasm 中缓冲区长度和调用余量，只复制限长字节再校验，禁止无界 dump 到 Node。并发/字节预算跨同窗口调用累计。暂时故障撤销未提交差量。确定性超限或永久错误依 §5 隔离。
10. 单测分开量预热后 newContext 至可执行 p95 ≤20 ms、单次纯计算 p95 ≤10 ms。另报冷启动、排队、I/O、桥接和重建耗时。用不同规模批次检查每窗口产出摘要相等，批大小不进入种子/时间或证据身份。先按时间/序号分出确定性业务窗口，再将多个窗口合并传输，单窗口预算保持独立。

## 5 · E4 快照、原子提交与有界重建

每个逻辑窗口只接受固定 Stream 的输入。state_key=H([state_key_fields 对应的有序 entity_id/维度值])，scope、domain、component_id、namespace、来源与分片列单独进主键。输入 Position 带 UTC 接收 bucket，窗口跨日继续使用连续 seq。跨片聚合由 StreamPort 先写按目标键路由的持久派生流。

```sql
CREATE TABLE rsi_component_state (
  scope BINARY(16) NOT NULL, domain VARBINARY(128) NOT NULL, component_id BINARY(16) NOT NULL,
  namespace BINARY(16) NOT NULL, source_id BINARY(16) NOT NULL, stream_shard INT UNSIGNED NOT NULL,
  state_key BINARY(32) NOT NULL, ver INT UNSIGNED NOT NULL, seq BIGINT UNSIGNED NOT NULL,
  val JSON NOT NULL, val_digest BINARY(32) NOT NULL,
  PRIMARY KEY(scope,domain,component_id,namespace,source_id,stream_shard,state_key)
) ENGINE=InnoDB;
```

- ver 固定状态 schema，snapshot.seq 为该键最后结算的输入位置。所有输入、回答、initial 及每次更新的 val 统一进行规范 JSON 编码后再由同一 decoder 解码。**只有解码值**可进入 live、本批下一窗及 replay。编码前对纯数据按自有数据描述符遍历，拒绝 getter/setter、非数据属性、会被 JSON 忽略的属性或值、宿主/代理对象、环、重复键、稀疏数组、-0、非有限数及有损整数。大整数用十进制字符串。状态深度 ≤16，JCS 的 UTF-8 ≤min(max_bytes,32 KiB)。固定 QuickJS 构建、ABI、decoder 和 fold 身份，跨构建须重新验证。
- 准入先量哈希前各原始维度和整个键的规范 UTF-8 字节，再核单值、每片键数、窗口成员/时长与 timer。每批限制不同键总数及总编码字节（键、值、暂存差量和输出），超出累计预算先切出能独立提交的有界前缀。窗口上一告警位、连续次数与去抖截止均进快照。缺数按 schema 保持 UNKNOWN。
- 永久错误或单键越限按 `(scope,consumer_generation,source_id,stream_shard,seq,reason)` 唯一隔离。宿主保留键、原有窗口、未结输入位置、输入/录带保留引用及重算进度。该键的后续输入也顺序入待办。隔离记录与前缀游标同提交，不产生该键的事实、成功 ACK 或输出。宿主校验 HeldInput 对应的租约、位置、原因及保留引用。仅对分区键、依赖读写集和输出互不影响的键继续结算。无法有界辨认受影响键或证明独立性时暂停该依赖范围。恢复按原序补算，CAS 消费隔离记录、更新状态与唯一意图后释放 pin。
- 一个 consumer_generation 绑定一个 namespace，每 (consumer_generation,source_id,stream_shard) 一行游标，每 (namespace,source_id,stream_shard) 单独登记活动基线。StateProjection.load 只接受与当前 lease 匹配的完整 StateKey，才可在片内用摘要寻址。新键须以键目录证明尚未出现才可从 initial 开始。删除留墓碑至保留屏障通过。不得用 namespace 单一位置覆盖多片。
- 在一致性读中解引用恢复清单，逐片绑定 source_format（含格式代区间与固定 reader）、partitioner_digest、runtime_digest（引擎构建、ABI、decoder、代码/fold）、schema、游标、键目录根、快照与在线加归档前缀证明。先验 `snapshot.seq <= last_committed_seq <= proven_prefix_end`，再核摘要、后缀每个 seq 的连续性。稀疏键须证中间无遗漏更新或有完整未结隔离记录。同 ver 不同 fold、已知键缺失、错片或前缀断裂均拒载。旧格式须走固定 reader，迁移输出另建代。
- 在 `[next_seq,t]` 顺序求值，宿主按键折叠状态、保留中间条件边沿。投影事务借用同一连接的 ProjectionTx，没有独立 commit 或 I/O。提交前算出完整读写集。独立键可并行算，按输入序归并。

```text
BEGIN
  按 00 §5.1 预取全部所需锁：域 head→路由→策略→授权→注册→就绪→所需证据/影子行→本片游标
  续取所需保留行、实体→事实→条件→成员→状态→其余业务行→outbox；各级依规范 PK 顺序及最终模式
  核全部 route/epoch、报告资格、授权、owner、namespace、before.{ver,seq,val_digest} 和已锁游标
  按模式写本批业务差量或影子结算、E4、隔离及意图；在已锁游标 CAS last_committed_seq 到 t，同写 virtual_at 并释放租约
COMMIT
```

- live 由宿主投影器提交。影子由 `commitShadowBatch` 独占，在自己的 namespace、游标内同批写入 E4、预测、独立 label_revision、coverage_interval 和片内累计。改标减旧贡献再加新贡献。影子无业务 outbox。上述 CAS 任一失败全部回滚，预录证据按恢复保留屏障回收。
- 冷启先验域 head、PublishedAsset、当前就绪与权限，按本片 last_committed_seq 装载可证快照，从 next_seq 继续。首批按字节限制装载，持久 tick 与快照恢复定时器。
- 基线生成取同一读视图的游标与 E4，按 (scope,namespace,source_id,stream_shard,基线末位,块号) 写不可变块及清单，独立复读核根后才换代。损坏/缺键回到较早可证基线，私有 namespace 仅沿已证连续输入和封带重播。无法证明到达当前 last_committed_seq 时保留缺口、停领，不凭 head 或 MAX(seq) 推定前缀。
- state_version 改变时冻结新 schema、算法与逐片基线，在独立 namespace 从已验证中性边界或可读基线重播。只有能证明更早输入不影响下一次输出时才可用 initial。
- 重建三连高值加去抖的规则时，回放须覆盖最近三个样本和完整去抖时间。若上一告警锁存位可能早于回放窗口，须带独立可核验的告警/清除边沿基线或从有界重置点重建。遇录带缺失、未知旧语义或超出界限时标 GAP，原权威继续服务。
- 重建固定输入、虚拟时钟、seed、完成次序与录带。按 RetentionPort.pin 固定 输入/归档，输出仅作比对。对齐各片业务 last_committed_seq 后双跑同一后续输入，比较窗口值、告警次数与输出摘要。换语义时按新规则的独立对照验收。核准后在切换事务随业务游标改指针。
- 回退也从 B 已提交水位对齐旧逻辑，以已保留的基线/录带重建 A′。禁止直接启用停在 A/7 的过时窗口。跨源状态须核组身份、单位、时间窗、缺失值和双水位。语义未对齐则保留原源或冻结该域，原决定和真实派发历史可查。
- 最小恢复夹具令高值阈值为 100、连续三次首次报警。第 41、42 条为 120、130，保存 `{"ver":1,"seq":"42","val":{"streak":2,"alarm":false}}`。换 Pod 后第 43 条为 150，应同批保存 streak=3、alarm=true、一条稳定告警意图和 last_committed_seq=43。重送第 43 条时零新增意图。

## 6 · 熔断、落点与故障判据

| 触发 | 宿主动作 | 验收观察 |
|---|---|---|
| 关键漏报、跨域误归属、越权或影子外发 | 影子故障停候选、保留现任。权威实例故障则在同一裁决事务撤销领取资格并递增 epoch，拒用其未提交差量，持久记失败依据。在合格旧资产/状态就绪后以新 epoch 回退。 | 旧 ticket 的权威写入数为零，其他域继续提交。无可授权回退版本则受影响域停领、入流继续。 |
| 连续两个 5 min 窗口错误率 >1% 或 p99 >2×SLO | 按域和 code_digest 持久计数，CAS 一次熔断。切换前重新验 Git 坐标、授权、覆盖与 E4。 | 多 Pod 同时触发只产生一次权威切换。告警次数、事实和已答 (decision_key,generation) 在同输入/覆盖下与对照一致。 |
| OOM、栈超限、CPU 卡死、输出或桥接超限 | 中断/硬杀该 Worker，作废调用票据与 owner 资格，预算错误持久化。同输入只在合格版本或受控恢复后重算。 | 返回 64 KiB 边界、超 1 字节、未决 Promise、看门狗触发均覆盖。其他域 worker 与其快照继续前进。 |
| 在途杀 Pod、提交丢答、Git 暂不可用 | 验活动修订、资产/缓存、逐片基线与就绪。E6 按原 run/步骤/批准对账。 | 按 00 §6 在额定负载且 MySQL/schema、可证基线与 Git 或缓存可用时，双 Pod 接管与单实例冷启到每个受影响片下一批有效 COMMIT 均 ≤30 s。缺前提记实际时间和原因。 |
| W5 零 Git 坐标候选。报告失效发生于发布或续领时 | 走影子预测→封报告→独立回读→激活。 | 未发布不可激活，候选首次预测成功。过期报告不能激活或续领。 |
| A 同时服务 X/Y，只请求切 X。在 A 排空时再切 B→A′ | 目标修订补齐全部槽，否则整笔拒绝。闸住 A 最后一次审计写。 | Y 连续有效提交，A′ 可用，A 的写入器在闸住时仍在，旧结果仅留审计。 |
| A 离开到 B 到达之间取消 I42。探针等待先于后端结束 | 从意图重算 attach，按 token 归还槽。 | 仅告警重挂，I42 迟到回调无效。调用方返回后执行槽仍占用至硬截止或实际终止。 |
| 并发 Promise 间插入 continuation，比较同批两窗及拆批重启 | 各轮排空并核完整带，状态每次编码再解码。历史缺 B、稍后才实时配对。 | 逐窗状态/输出摘要一致，错帧、余帧均 GAP。历史缺口保留原 cohort，物理超时单列。 |
| 快照/游标 43 而已证前缀 42，或归档缺一行、同 ver 异 fold、跨片同名键 | 拒用不可证基线，核键目录与后缀。分片独立恢复。 | 错基线接受数为零。合法最长键可提交，超一字节、整批超额和永久错误分别验证。单计隔离耗时及原片独立键恢复提交时间。 |
| 合成 canary 注入成功、超时、截断、错误路径，同时压满一个信任域 | 核 guest、带及日志的允许字段与其他域资源份额。 | 三处 canary 命中均为零，另一域仍有有效提交。 |

| 现有 Detent 源码 | 拟实施与必过测试 |
|---|---|
| [Core 装配](../../packages/core/src/app.ts#L26) · [启动](../../packages/core/src/app.ts#L77) · [排空入口](../../packages/core/src/app.ts#L87) | 新 `packages/core/src/rsi/topology.ts`、`broker-registry.ts` 接生命周期。记录每次获取/清理顺序，覆盖环、信任越界、第二项安装失败、consumer 先退、重复 dispose、A→B→A′。 |
| [Hub 能力读取](../../packages/core/src/workflows/hub-capabilities.ts#L28) · [轮次工作树](../../packages/core/src/workspace/ephemeral-sandbox.ts#L285) | 新 `packages/core/src/sandbox/{pool,worker,bridge,replay}.ts` 以定版包执行。宿主计数验证无凭证/FS/网络/实钟，录带重演异步逆序完成，测试冷池和热池延迟分布。 |
| [Delivery 注入](../../packages/delivery/src/index.ts#L35) · [现有共用身份](../../packages/delivery/src/hub-config.ts#L63) · [exec 写分支](../../packages/delivery/src/jumpserver/tools.ts#L222) | JMS 适配器注入具名 provider，Core 不导入 Delivery。跨 Pod 同权限同窗口仅一次采样，不同可见集不共享。撤权后缓存、旧回调和旧写批准均拒用。 |
| [派发前钩子](../../packages/core/src/agent/permission-gate.ts#L165) · [每批准唯一执行](../../packages/delivery/src/db/audit.ts#L84) | 双 Pod 重放旧 Promise/旧 owner、切换后旧 outbox 和远端丢回执。验证 UNCONFIRMED 进入原批准对账且外部受理次数为一。 |
| [现有连接事务](../../packages/core/src/db/repository.ts#L615) | 新 `rsi/state-projection.ts` 用真实 MySQL 逐点杀 Pod。输入两次高 lag，重启后再输入一次高 lag，恰好触发一次。在 E4 写后 cursor 写前断连须整批回滚。版本变更、缺带、跨片同名键、跨源双水位均与独立对照核验。 |
