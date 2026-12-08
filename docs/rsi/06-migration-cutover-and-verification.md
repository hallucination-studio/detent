# 06 · 在线换源、分批交付与端到端验收

**切换生效点是一次 MySQL COMMIT。** 源连接、预装和读回可以重试。任何观察者只能读到旧或新的一整套路由、绑定和水位。R17 的检查与决定、I42 的证据与告警窗、已预占的外部动作各自保留身份。本章给出协议及验收设计，W1–W9 是待注册的黑盒用例。
迁移编排持有迁移阶段、覆盖证明和验收矩阵，驱动 `TopologyCoordinator.activate` 与 `drain`。`DomainPort` / `StreamPort`（01）提交账本和水位，拓扑/Broker（02）独占路由切换，经验与发布（03）交付验证报告及 Git 资产。JMS、Workflow 与多 CI 执行（04）提供义务、批准执行凭据和现场复验。`propose`、`vote`、`PermissionGate` 与 `NotifyHub`（05）负责裁决、许可和原卡回写。[共享契约 §7](./00-requirements-and-invariants.md#7-下游模块导航) · [执行接口](./04-jms-and-multi-ci-execution-plane.md)

## 1. 双源的持久契约

**输入。** 领域控制单已有有效委托或有期限的调查授权。请求含 `scope,domain,migration_key`、请求替换的槽及预期 `registration_id + epoch`、域 head 的 `applied_revision`、目标 `topology_revision`、`ResolvedGraph` 与已核验 `PublishedAsset`。图摘要固定直接、Broker 及传递依赖，同一消费者为同一服务多选槽时编译失败。按权威旧注册展开全部活动槽，调用者须有整组变更权限。
只读换源在原信任域、授权和预算内自主进行。扩大信任、写能力或半径时经 `propose` 与 `PermissionGate` 核验评审及当前影响。按原 `(decision_key,generation)` 读答复，具体动作另领 `approval_id`。`grant_revision` 核撤权，`policy_revision` 核新鲜度，`policy_digest` 核冻结内容。修订、epoch 和 seq 用 `U64` 无前导零十进制串。`U(scope,migration_key)` 重投异输入摘要报冲突。

| 持久对象 | 物理键、值与恢复责任 |
|---|---|
| `rsi_cutovers`（迁移编排/E6） | U `(scope,migration_key)`，含输入摘要、阶段、基线路由、候选注册、策略、双源向量、绑定清单根摘要、阻塞原因、回退坐标、租约与 CAS 版本。新安装/回退各取新 `registration_id`。 |
| 覆盖明细（执行、订阅和治理端提供，经账本持久化） | PK `(scope,migration_key,manifest_generation,obligation_key)`。每项锁业务身份、逻辑条件/窗口、证据链、两侧位置、状态转换规则与后继接收者。汇总必需项、缺口、已证项数。清单封存后只读。 |
| 在途绑定 | `release_root_id`、`investigation_id`、`subscription_id` 等业务键连到逻辑槽。切点前的绑定代固定例外、待验 attempt、窗口及旧尾项责任人，后缀另有持久接收者。SQL 活动指针在同一快照解引用。 |
| 路由和注册（拓扑/E5） | 域 head 独占 `applied_revision`。路由 PK `(scope,domain,service_key,slot)`，存 `registration_id,epoch,last_changed_revision`。在同一数据库快照读 head 与整幅视图。每次安装另取注册 ID。 |
| 流与状态 | 每个消费代绑定一个 namespace，各 `(consumer_generation,source_id,stream_shard)` 分别记 `last_committed_seq` 与 `next_seq`（后者等于前者加一）。`(namespace,source_id,stream_shard)` 定位基线。UTC 接收桶的行位置与 E4 `{ver,seq,val}` 均按源、片核验。 |
| 动作与治理（执行端与治理端/E6） | 保留 `workflow_run_id`、原步骤/代、`approval_id`、决定与卡槽、投票、通知发送预占和远端回执。来源切换不能重新取得一次派发资格。 |

### 1.1 语义对齐证明

| 证明项 | A · GitLab CI → GitHub Actions | B1 · JMS 只读采样 → Prometheus/Kafka Exporter |
|---|---|---|
| 业务键 | `release_root_id` 标识源仓内不可变发布发生。根可先于 Tag 建立，`mr_head`、`app_commit`、`tag_build`、`config_merge` 分别以带证据及有效期的关系连根。逐 subject 核仓、SHA、逻辑检查和适用 MR/ref/制品/环境。 | 同 Kafka 集群稳定 ID、group ID、topic/分区集合与服务授权范围。同名跨集群消费组分别建实体。 |
| 口径 | 固定 issuer/installation/执行仓映射、workflow 身份/版本、必需检查集合、重跑/撤销/取消定义。两边签名或官方 API 证据另存。只共享已验证的业务事实。 | 约定每分区 log-end offset 减 committed offset，单位为消息数。锁定 offset 取值时刻、分区聚合（如求和）、采样周期、对齐窗口、阈值、连续次数与去抖。重置、重分配和负差按策略显式标记。 |
| 重叠证明 | 同一发布、相同制品和等效判据逐项比对。保留源内 attempt 链及重新阻塞边。构建未产出制品的义务保持待验，不能用另一 run 的绿色终态补足。 | 比对完整分区覆盖、单位、窗口边界/最大采样偏移、容差和阈值两侧的判定。新旧结果只能在策略时差/容差内对齐。容差跨越告警边界仍属缺口。 |
| 缺证 | 源仓映射不唯一、跨 fork 共 SHA、少一个 required job、只剩当前状态而缺失败→重跑边，阻塞有关交接。 | 部分分区缺样、陈旧、NaN、断流或无法匹配窗口均记 UNKNOWN。沿用自有告警状态/缺口规则，不能折算零 lag 或消警。 |
| 须由旧源跟完的义务 | 已发原供应商专属 build、重试及其 attempt/制品凭据由原实例查完。新 CI 不继承旧 run ID 或冒认其完成。 | 已发 JMS 查询的现场时点无法重造，保存原调查未回证项。旧窗口缺必需边沿由旧源补齐。已派 JMS 变更仍由原作业账本跟完。 |

逐项分类 `TRANSFERABLE`、`PINNED_OLD`、`GAP`。`PINNED_OLD` 必须记录可用的原实例、受限回查身份、对象和完成谓词，且证明与可转移义务隔离。需要旧结果才能决定新初态时，先在旧权威下跟完。无可执行的续办人或必要边沿缺失时保持 `GAP`。
切后留存的旧作业可由**当前**协调器用专用回查句柄取证并结算原义务。退役监听器及旧回调只记审计。只有该义务的专用接收者能将核验结果交回原账本，例外清单不得授予旧 provider 通用业务写权限。

### 1.2 独立水位与覆盖屏障

定义 `A_prefix[s]` 为旧源各片已接收且已投影到切点的连续 seq。`B_prefix[t]` 为新源各片已证明可复用的连续前缀，`B_head[t]` 为已持久接收末位。每项都含 `scope,source_id,stream_shard` 与定位 `bucket`。外部补读断点按供应商独立保存。源端完整性须有可复读的审计历史、高水标或封闭集合的全页清单。只有宿主 seq 连续、外部历史可能漏边时不能置 READY。
只在同一源/片比较 seq。两家 CI 的 run ID、编号、attempt、发生时间或 webhook 到达时间均不能建立跨源顺序。指标窗口时间只用于口径对齐。跨源顺序由业务边沿及权威证据确定。

1. **隔离预装。** B 在独立 realm、资源名和可并存远端订阅中按 `ResolvedGraph` 安装，无法释放 A 的活动句柄。不能并存时用稳定宿主转发器或显式停机迁移。先持久订阅/补读断点，再取历史。入流 COMMIT 后 ACK，重投沿用原位置。
2. **登记切点。** 短屏障登记事务按 00 §5.1 与义务写入者串行，固定每源每片切点、绑定及义务代，登记持久后缀和负责接收的消费代。义务写者取同一绑定指针，切点后的所有新增/变更（含 R17 的重跑、撤销）随业务事务追加到持久后缀。崩溃后沿同一代续办。
3. **核封存前缀。** 从固定边界的一致性视图/保留日志在事务外枚举有限前缀及在途对象，计数并校验摘要。A 的旧代只提交至该界，越界批拆回连续前缀，后到输入继续接收。逐项证明移交或登记 `PINNED_OLD` 的回查人和终态条件。取消屏障时 A 从自己的 `next_seq` 续办全部后缀。
4. **核对重叠。** 用业务对象、逻辑条件/窗口与发生轮次配对。`(scope,fact_key)` 唯一计业务发生，`(scope,fact_key,evidence_digest)` 保留各源贡献。失败及重跑后的恢复各算一条边。
5. **建立 B 基线。** 在隔离空间从相容快照或冻结带重播。只越过已覆盖的连续 `B_prefix`，记录逐片 E4 基线代、schema、两端位置及证明。洞后的配对项保留 receipt 和去重键。
6. **证明后缀。** 验后缀接收者已授权、可领、容量足够且可从切点持久重放，对登记时固定的 `(B_prefix,B_head]` 逐片查连续记录、源端完整性、保留期和补读凭证。后续 head 增长只追加后缀。缓冲超预算时回报受影响片/义务，保持旧权威及持久输入。后到未分类义务保留原业务键，阻塞依赖它的决定，直到其接收者结算。
7. **签出屏障。** `SealedBarrierRef` 以摘要绑定登记事务的逐片切点、义务/绑定代、固定清单、E4 基线代、旧源责任人及后缀接收者。切换只核冻结前缀与接收资格。持续热写无需重封整域。在迁移期限内切换成功，或返回具体片、义务键与所缺证据并保留旧权威。

```text
READY =
  policy_current && verified_assets && shadow_pass && takeover_capacity_ready
  && all_old_prefixes_projected && frozen_obligations_accounted && no_required_prefix_gap
  && overlap_accounted && each_new_suffix_durable_or_replayable
  && state_schema_compatible && sealed_barrier_verified && pinned_readers_authorized && suffix_consumer_ready
```

旧片 0 在 seq=812 封前缀。新片 0 中 40、42 已配对，41 仍待处理，故 `B_prefix=40, last_committed_seq=40, next_seq=41`。41 是必需边沿且不可补读就拒绝切流。可补读时先处理 41，再顺序经过 42，按原事实键去重后才能结算至 42。
`B_head` 记录已入流末位。生产提交只推进连续的 `last_committed_seq`。可补读后缀需有固定断点，保留期覆盖最坏恢复时间。旧源迟到输入先持久化，当前获权协调器核对来源及责任。

### 1.3 短事务、排空与反向切换

跨源配对须能重建发生轮次。例如同一制品的同一构建证明可合并一次业务事实。两次“失败”之间若经历过重跑则为两条边。同一指标窗口仅在组身份、分区覆盖和判定相同且容差合格时去重。冻结前缀缺少轮次依据时保留双方证据并指出阻塞义务，后缀缺口按原业务键阻塞相关决定。

阶段为 `PREPARING→MIRRORING→BARRIER_READY→DRAINING→DONE`。前置失败进 `BLOCKED` 并保持旧权威。可用同迁移键续补。`BARRIER_READY→DRAINING` 的提交就是切流，后续清理独立重试。
所有写者经 00 §5.1 同一入口取所需锁。域 head → 排序的路由 → 策略 → 授权 → 注册 → Pod 就绪 → 配额 → 证据修订 → `shadow_run` → 影子片 → `batch_cursors` → 域控制/会话槽 → 迁移/绑定指针 → 保留控制/桶/receipt/分片 head/事件 → 实体/事实/条件/成员/状态/决定/批准/执行冲突集/执行/其余业务表 → inbox → outbox。同级按表名字节及完整 PK 排序，数值按大小。
首次即取最强所需模式，校验用共享锁，变更用排他锁。`commitShadowBatch` 共享锁 run 并独占本片，`sealReport` 独占 run 后固定各片。两条真实 MySQL 连接交错影子提交与切换，记录死锁重试数及唯一有效提交。死锁按原键整事务重试，网络 I/O 全在事务外。失效递增持久修订，事务以 DB 时钟核 TTL。

```text
BEGIN
  lock domain head and enumerate every active slot referencing each retiring registration_id
  require target group covers this complete set and lock required rows in §5.1 order
  require current lease, expected domain applied_revision and all expected (registration_id,epoch)
  require current grant_revision/policy_revision/policy_digest, verified PublishedAsset and ResolvedGraph
  require current evidence_revision/report_revision, valid report/code_digest, ready Pod TTL and capacity
  require READY and same SealedBarrierRef, frozen prefix positions/baselines and live suffix consumer
  update every replaced slot: new registration_id, epoch = old epoch + 1, last_changed_revision = target
  switch domain head applied_revision, binding manifest, per-shard last_committed_seq and E4 baselines
  record A_prefix, B_prefix, B_head, suffix owner, pinned responsibilities and rollback coordinates
  require zero active slots reference any retiring registration
  mark B ACTIVE, A DRAINING, cutover DRAINING
COMMIT
```

- 只持锁切换整组及有界指针。遗漏任何原注册的活动槽，整笔回滚。仍有活动槽引用时禁止 `ACTIVE → DRAINING`。无关注册的槽保留 epoch 与 `last_changed_revision`，按自身依赖继续提交。预期值相同的两个 Pod 只有一个成功，丢 ACK 按迁移键回读。
- `setSubscriptionIntent(scope,subscriber_id,service_key,filter,expected_revision)` 保持逻辑 `subscription_id`，每次变更/取消递增 `intent_revision`。安装级 `attach` 返回 `ResourceId`，`detach` 只释放该句柄。换源、重启及 provider 返回按当前获权意图重算，回调核 `(subscription_id,intent_revision,registration_id)` 与 epoch。最后一个按需消费者取消后停止新采样并撤定时器，在途调用实际终止或到 `operation_hard_deadline` 才归还执行槽。
- A 停止新准入并取消已接调用，B 从每片 `next_seq` 处理后缀。沿 A 的旧 committed 图从叶到根，owner 逐项等待实际任务写回完成或已确认隔离后再释放依赖。abort/超时本身不算隔离。审计 writer 保留到收尾完成。独立资源继续清理，失败项可重领。仅跨进程/远端效果和必要回查人需持久登记，本地句柄由安装 owner 收尾。
- 入口标记原安装的 webhook 绑定。不能识别代次的公共 webhook 只触发当前授权回查。旧 Promise 保留调用时的 `registration_id + epoch`。写事实/条件、E4、inbox/outbox、告警、动作预占前事务校验路由。旧值仅入 stale 审计。已发副作用另走 E6。
- B 半装失败逆依赖清理自己的句柄。通过 A 的旧业务入口提交一条新事件，以新事实和连续位置的有效 COMMIT 证明其仍能服务。B 生效后一次关键漏报、错归属或越权立即隔离。连续两个 5 分钟窗口错误率 >1% 或 p99 >2×SLO 亦熔断。停 B 新副作用，保留接收。
- 反向交接以 B 为当前权威重新做同一屏障。在受信、已预装的 A 版本上分配新注册 A′、新 `topology_revision` 和更大 `epoch`。无覆盖/无安全容量则暂停相关处理并保留输入。B 任内已提交事实、D10、已答卡、远端动作及新窗口全部接续。
- 重启按 SQL 阶段/租约、受信 Git 提交及 E3/E4 断点装载。生效前清理/续补候选。已生效从 B 水位续领和排空。禁止扫描“最新 ref”自行上线，或复用退役 epoch。

## 2. 同一协议的两条端到端时序

| 观察点 | 场景 A · R17 换 CI | 场景 B1 · I42 换 Kafka 指标源 |
|---|---|---|
| 原始请求 | 负责人在 Hub 领域单委托 M1。无 Tag 时登记 R17 的 `release_root_id`，MR/票/CI 关联其有效 subject，持续阻塞才产生一次调查，正常事件零模型/零建单。 | “排查支付 Kafka lag”在原入口创建 I42，无 Mission 也可读。按服务→组→集群→授权资产取证，记录窗口/缺口，在原入口答复。 |
| 积累与晋升 | 重复调查产生新 `release-blocker-watcher`，留出集/实时影子过门槛，提交 Hub、按摘要装载。在根上答复 D9 并保存答复 ID，随后建 Tag 及有效关系，一个必需检查仍待验。 | 三次独立成功调查产生内容寻址探针，验证后 `on_demand` 空闲零租约/调用。后来控制单授权 `standing`。同权限的发布与告警共享一次采集。 |
| 安装 B | 将可信 GitHub 安装接入候选槽，缓冲新 run。记录旧 GitLab 未决 attempt 和源仓/制品映射。 | I42 与依赖告警保持活动。Exporter 在独立读预算下平行采样，记录阈值两侧、有数据与无数据窗口。 |
| 屏障 | 对照每个检查与制品，旧专属 run 登记回查。若缺取消/重试边沿，A 保持权威。 | 锁集群和组、窗口状态 schema、连续 lag 次数与去抖。缺中间窗口、分区或权限无法对齐时停在屏障。 |
| 提交 | A/7→B/8 保留 M1、R17、已达条件和 D9。原 watcher 重接，B 后缀接续。新实质生产窗口选择才生成 D10。 | A/7→B/8 原子切换绑定与 E4 基线，按当前订阅意图重接观察与告警。保留 I42 历史、阈值和订阅。缺采样记未知。 |
| 排空、交付 | 旧失败 webhook 仅审计。新 CI 接续 MR、已建 Tag/制品及配置合并的各自门禁，再按站批准、派发与现场验收。逐站关联同一根、条件历史及 D9 原答复 ID。 | 延迟的旧 JMS 样本仅审计。Exporter 随业务积压变化产生预期告警/消警。发布/路由与 lag 仅时间相邻记相关，另有消费速率和影响范围证据才提升为因果。 |
| 切后退化 | A′/9 接管并保留 B 任内的成功、撤销、D10 与已派发批准。 | 回退仍获授权的 JMS 版本，用新注册/epoch 续算 B 的末窗。对照同输入未中断轨迹核告警次数与调查身份。 |

## 3. 故障、负载与恢复的测量口径

每项实验保存带 `scope` 的输入带/信任映射、逻辑时钟、批准与远端回执索引。两组从同一初始快照派生，按稳定业务键配对各自独立的外部资源。基准组用同输入不中断运行。故障组用两个独立进程共享真实 MySQL 8。对照稳定业务键与规范化证据摘要，保留每次独立采样的真实时间。外部成功一律从被测端点回读。
同步点放在事务提交、外部受理和回执持久化的前后。测试控制器收到“已到达”才释放/断连/杀 Pod。按持久状态等待，禁止用固定 sleep 假定竞态已命中。

### 3.1 W7 · 四个可独立选择的竞态窗口

| 窗口与锁闩 | 注入和释放顺序 | 必须在独立端点和 SQL 同时成立 |
|---|---|---|
| ① A/7 在途与整组切换 | 挂住 A 的读取，屏障两侧投事件，两 Pod 抢 CAS。A 同时提供 X、Y 时先申请只切 X，再切全组。另让独立注册提供无关 Y，在切 X 前、中、后从 Y 入口连续投新事件。R17 在封存后持续产生新义务。 | 漏槽 CAS 全回滚，A 仍 ACTIVE，X/Y 均能提交。整组切换只成功一次，逻辑 Y 的切前/切后新事件均有效提交且无缺口。独立注册的 Y 在 X 切换期间也持续 COMMIT，自己的 epoch 不动。热域在期限内完成或报出具体缺证义务。核对后缀、R17、D9，释放 A 后仅见 stale 审计。P7a 复核 I42 的窗口。 |
| ② 半装 / 重入排空 | 第二依赖失败后经 A 的旧入口投真实新事件。另让 B/8 生效并提交事实，闸住 A 最后一笔审计写，在 A 尚 DRAINING 时因关键错误或双坏窗切 B→A′/9。 | 半装资源清零且 A 提交了该新业务事实。保持闸门关闭，A′ 可接新事件并有效 COMMIT，A 的 writer 仍可用。开闸后 A 写完审计才释放依赖，按原注册逐表核对，A 对事实、条件、状态、告警及动作等业务表的迟到写为 0。B 任内事实与决定完整。 |
| ③ ACK / IM 回执 | 入流 COMMIT 前后断连重投。另在入箱后、首次消费执行后、消费 ACK 前杀 Pod，注入 busy、同键异载荷、目标关闭后重开。真实 IM 收卡而发送回执未存时杀 sender，Hub/IM 相反投票。 | 入流仅一 receipt/seq。`event_id=effect_key`，`enqueueSessionInbox` 的 `inserted` / `existing_same` 确认同连接交接，`conflicting_payload` 隔离，`target_unavailable` 待办。busy 只改 `next_due`。消费 ACK、结论及后继同事务一次生效。独立查各目标送达一次，未知回执保留，原 Hub 同轮仍可完成首票。 |
| ④ 迟到 webhook + 未知作业 | B/8 已接受新事实并生成 D10，真实 JMS 受理后截断响应。重放 A 的失败 webhook、旧批准回调并接管。 | D9 不重发、D10 一张有效卡。原 `approval_id` 只对应一次实际 JMS 受理。对账前重发/补偿/关单数均为 0，唯一认领后复验。歧义保持冻结。 |

W7 的第四窗依赖 JMS 作业认领器。P6a 复用真实 `jms_job` 发送与占位，在执行表增加准备 ID、不可逆发送边界、原实例/水位证据、对账租约与认领 CAS。P7b 复跑同窗，加入 Workflow 依赖与补偿。③ 复用 `NotifyHub` 按目标预占和 `vote` 的轮次 CAS。[当前通知发送与回执窗口](../../packages/notify/src/hub.ts#L240) · [当前 JMS 预占](../../packages/delivery/src/jumpserver/tools.ts#L323)

### 3.2 E1–E6 · 杀 Pod 验收

额定负载下要求 MySQL 及目标 schema 可用、基线可证、资产可从 Git 或已验缓存取得，并为每个受影响分片预置有效输入。单实例冷启和双 Pod 接管分别计时，清空死进程内存。从故障到**每个受影响分片下一批有效输入 COMMIT**（含装载）逐片均 ≤30 s。另记毒键隔离完成时间及健康片/同片已证独立键的有效提交时间。Git 与缓存均不可用等缺前提时记缺项和实耗。
入口先提交才 ACK，批外计算、批末同时校验有效租约、预期 `last_committed_seq`、注册/epoch 及授权，写事实、条件、有界状态、outbox 和新 `last_committed_seq`。对未提交批整批重放。每个注入点均复跑“提交前/后、回执丢失”适用分支。

| 保证 | 精确断点 | 恢复后与对照组比对 |
|---|---|---|
| E1 原始观察 | 同一 I42 分别在 `INTENT`、`DISPATCH_STARTED`、`RESULT` 后杀 Pod，删外部日志夹具再查轨迹。 | 只在意图阶段续办原 `attempt_id`。已开始无回执保留原时刻和缺口，新采样用 `supersedes_attempt_id` 回链并保留真实 lag。已提交的参数、范围、证据、推断及排除理由可按序复核。 |
| E2 反思记忆 | 第三个独立 episode 后、归档前杀 Pod 并重投。迟证合并已激活候选的两个事故成员。另归档仅有失败假设的笔记。 | 重投不加票。合并在同一事务更新 `evidence_revision`、计数，失效旧报告并产生唯一复核待办。激活与已生效注册续领均拒绝旧资格。`reflection_archive` 无执行物也可按冻结笔记、权限和摘要一次归档。 |
| E3 影子进度 | 第 18 个有效镜像分钟，两片并发提交、提交后丢 ACK、断连无心跳、迟到改标与封报告交错。 | `commitShadowBatch` 同片结算 prediction、标签修订、覆盖区间、旧桶减/新桶加、E4 与连续末位。`sealReport` 固定各片末位、标签修订及必需源覆盖交集。重启后按相同有效区间逐簇比较成员、矩阵、延迟、反例和晋升判定，停机不计镜像分钟。 |
| E4 Wasm 窗口 | 两窗同批与分批重启逐窗差分。注入快照与连续末位同时超出可证源前缀、归档缺一行、同 ver 不同 fold、跨片同名键。 | 先证 `snapshot.seq ≤ last_committed_seq ≤ proven_prefix_end`，核格式代、分片函数、runtime、schema、稀疏键和连续后缀。拒绝坏基线，按已验快照和录带重播。逐窗值、去抖及告警一致。 |
| E4 输入与隔离（R6） | 测合法最长原始键、状态多一 UTF-8 字节、整批键/总字节超限及永久错误。并发 Promise 的两次交付间安排微任务，加入负零、getter、稀疏数组及乱序键。 | 合法边界通过，有损输入在编码前拒绝，live/同批下一窗/replay 只用规范解码值。每逻辑轮先耗尽微任务，少调、多调、余帧均为 GAP。毒键的原因、未结输入和保留点持久化，只有已证独立键可绕行。隔离耗时与有效提交分计。 |
| E5 Hub 资产 | 推成丢回执后 ref 再进两笔，并发不同父提交的发布者，另在回读时撤销报告、清空 clone。 | `VERIFIED` CAS 核 `publication_revision,report_revision`、路径与受信 ref，只固定首个回验胜出的实际 OID。输家核内容、人审和可达性，远端不可查继续待核。撤销阻断激活，已验资产可重装。 |
| E6 在途状态 | 在切流前/后、已投票未回写卡、JMS 已受理未写 ID、补偿已预占等点杀 Pod。 | 恢复原双水位、run/step/代、卡槽/已答决定、批准、outbox、`UNCONFIRMED`。查原作业后一次认领，未知时无并行补偿与关单。 |

已提交 E1–E6 的 RPO=0。运行间按稳定业务键配对，运行内核对原对象 ID 连续性。每个用例都须通过 00 §6 的三项判据。

1. **派生结果。** 两组冻结输入、执行物、运行时、策略、录带、标签修订，取共同有效覆盖。精确比对事实/条件边沿、E3 成员/矩阵及晋升结论、逐窗 E4 和输出意图。E3 镜像时长按实际覆盖交集计。
2. **真实效果。** 独立回读 Git、Hub/IM、CI run/attempt、JMS 与现场，逐业务键比较次数及归属，包括决定轮次、批准、目标及回执。重复卡、重复受理、未授权效果、关键漏报及遗漏义务均为 0。
3. **故障缺口。** 对断连、停机、缺配对和重新采样逐项导出源/片、时段、原因、受影响键与处置。真实重采 lag 可改变时间和值，保留原缺口和新样本，未知副作用保留待核。

### 3.3 真实 MySQL 吞吐、公平与归档

1. 两 worker 共用独立 MySQL 8。固定种子生成 50,000 MR × 20 个唯一业务事件＝1,000,000 条，核验每个 MR 含预期的 20 项。另注入重复投递、同键异摘要、跨 UTC 日迟到及同片两个事务提交反序竞争。
2. 分别跑均匀、单热键、断线重送和双源重叠四种负载。每种以开放环持续 500 events/s × 900 s，再以 1,000 events/s 峰值运行 60 s。热域同时投普通 MR、到期 standing 探针、影子/标签，异域低量 Mission 每秒投一哨兵。统一时基记录入流 COMMIT、首次投影可见及各类最早 `due_at`。
3. 每个持续段等全部输入可见再计算，要求全局 p99 ≤5 s **且每域各自 p99 ≤5 s**。域内按 `work_class` 给最低份额，分别核从最早 `due_at` 到获配的最大等待 ≤5 s，记录每类连续最长停顿。低量异域哨兵每 5 s 至少推进一次。峰后每片追平。
4. 每种负载逐片记录实际行数/事务、分片 head 锁等待、receipt 冲突、提交延迟、死锁重试、影子写放大（每个输入对应的影子写行数）和峰后追平耗时。覆盖 500、2,000 条及未满批，一批一片。丢唤醒、长事务、跨日重投及冲突均须保持连续提交。普通 MR 零模型/建单，预热 Wasm 纯计算 p95 ≤10 ms，排队与 I/O 分列。
5. 用第 1 日 23:59 和第 2 日 00:00 的接收边界封桶，业务发生时间单存。事件表按 `RANGE COLUMNS(bucket)`、唯一索引含 `bucket`。非分区 receipt 和长期业务幂等键留存。并行迟到输入写当前接收桶。
6. 将业务片及影子片的 `last_committed_seq`、迁移覆盖项和重播保留点依次扣在旧桶，尝试归档清理均须拒绝删除。全部越界后核封存计数、各片末位、稳定顺序行摘要与可恢复归档位置。独立读回校验条数和 SHA-256。
7. 归档状态机 `OPEN→SEALED→COPYING→VERIFIED→DROPPING→DROPPED`。在维护锁下复核无新保留者，执行 `DROP PARTITION`，中断后查数据字典续办，避免把 MySQL DDL 与业务事务视作同一次提交。归档重播应得到原事实/E4 摘要。再投跨日旧事件仍返回原 receipt。

## 4. W1–W9 黑盒索引与夹具隔离

现有 runner 仅登记 core/resilience/security/extensibility/autonomy/promotion。新增 `blackbox/suite-rsi.ts` 导出 W 用例，并在 `suites`、帮助及选择器中登记。准备 `npm run e2e:up`、`npm run e2e:serve` 后，从 `npm run e2e -- --case=W7` 等正常入口执行。每栈一个 driver 串行，双 Pod 竞态在同一用例内构造。[suite 选择器](../../scripts/e2e/run-e2e.ts#L22) · [串行驱动](../../scripts/e2e/run-e2e.ts#L203)
W2、W4、W9 以表列数字 ID 选择子例，并列的稳定名称与 00 §6.1 指向同一用例。单批只报告本批子例。全组所需真实端点与子例均通过才记整项通过。

| 用例 | 正常入口与操作 | 独立可核验的放行结果 |
|---|---|---|
| W1 委托 | 合格用户在真实 Hub 控制单创建/重复提交/暂停/恢复 Mission，杀 Pod 后 `/status`。用跨项目用户、撤权/失指派者重放。 | 同 `mission_id`、一张领域控制单，越权者不可读/不可领。恢复需新授权版本。 |
| W2.1 · `W2.single_source` | P1b。从两个独立发布发生建真实 Tag、关联 MR/票/CI，重送、重启后提出一次实质延期。 | 两个根的历史独立，普通 MR 零模型/建单，一个选择一张原卡。回归真实 Watch 与会话连续性。[R5](../../scripts/e2e/blackbox/suite-resilience.ts#L122) |
| W2.2 · `W2.load_archive` | P2a。运行 §3.3 的百万事件、四负载、同域各类与低量异域哨兵、归档重播，同权限同窗并发读。 | 各段全局及每域延迟、各类最大等待与归档摘要全部达标。同观察键真实采集一次。 |
| W3 · 决定轮次（X3） | A→B→A，原具体批准过期。旧卡与新卡重投，相反 Hub/IM 首票并发，在异步身份查询期间撤权。 | 锁内重读事项、授权、槽与代。A 需重裁时新 generation，旧票及过期批准实际派发 0，撤权者无写入。合格首票 CAS 一次，具体动作才另签许可。 |
| W3 · 送达未知（X4） | IM 先于发送回执投票，再恢复真实消息 ID。另令首次 Hub 建卡长驻 `PUBLISHING`、结果永久 `UNKNOWN`，同时排入下一项。 | IM 回执按最新决议只编辑原 ID。保留未知发送占位，合格人员在已有领域 Issue 按同一 `(decision_key,generation)` 完成裁决，无需 note ID。胜票同事务释放槽使下一项可见，迟到卡无票权。独立查实际消息数，重复卡与重复批准均为零。 |
| W4.1 · `W4.hot_swap` | P3b。B 的第二项依赖安装失败并清理后，从 **A 的旧业务入口** 发送有新业务键的真实事件。另测迟到 Promise、ABA、沙箱满载与 canary。 | 用新事件的事实、连续位置及 COMMIT 回读证明旧入口仍有效。旧输出为 0，独立域可提交。成功/超时/截断/错误在 guest、录带及日志中均无 canary，预算仅在真正退出后归还。 |
| W4.2 · `W4.git_publish` | P4a。运行 E5 并发推送、丢回执、报告撤销及清缓存重启。 | 独立回验真实 Git、最终 OID 和报告，SQL 激活前旧版可提交。 |
| W5 · 首次预测与发布（R1） | 从原 Agent 入口生成此前不存在的 JS。仅给 `CandidateArtifact{candidate_id,code_digest,manifest,blob_refs,toolchain_digest}`，无 Git 坐标或最终 content_digest。先用 stage/preload/evaluate 算出影子预测，坏候选被拒。 | 按时序查预测、签发报告、Git 发布和独立回读。未发布候选不能激活，回读核验 `code_digest,report_digest,content_digest` 后仅 `PublishedAsset` 可激活。 |
| W5 · 双样本集与撤销（审计 W3/R3） | `historical_replay` 只读冻结 `source_tape_id`。`live_paired_capture` 用独立读预算记入 `capture_tape_id`，保留双方 provider、时刻、容差、权限及证据。激活后合并事故簇或改标。 | 各报分母、失败率、缺口和有效覆盖。历史缺证标 `unavailable` 并留在原集，实时成功不能回填。封带重播耗尽帧且逐窗输出一致。报告按 `(scope,run_id,evaluation_revision)` 不可变，替代报告以 `superseded_by` 关联。失效事务递增证据与报告修订，唯一复核待办，旧注册停止续领。 |
| W5 · 晋升门槛 | 按事故簇留出，注入停机、资源超限及迟到标签。 | 有效实时 ≥30 min、≥2,000 独立窗口，正负各 ≥300，FP/FN 率的单侧 95% 精确上界各 ≤1%。关键漏报、越权、跨域、影子外发均为 0。样本不足继续验证。 |
| W6 第二 CI | 受控 GitHub 仓运行真实 workflow 与真实 GitLab 发布并存，丢一段 webhook，从 API 分页补读。再制造不可补读边沿。 | 能回证 issuer、安装、仓、SHA、workflow、attempt 和制品。只有覆盖完整的对象可交接。错签/同 SHA 错仓/旧绿新红全部停门禁。经 `verifyGate` 逐目标回读 MR、Tag 和环境配置，`observation_only`、缺保护或不可查均不能取得严格 Pass。实际受理竞态见 W8。 |
| W7 在线竞态 | 按 第 3.1 节 四窗分别控制两个 Pod、真实 JMS/IM/CI 端点及回执，另在事务边界杀 Pod。 | SQL 只有一个权威，迟到零提交。外部计数、决定、原义务和 B 任内已提交事实逐项吻合。 |
| W8 · R17 无 Tag 与交付（C1） | 无 Tag 的 R17 在 `release_root_id` 上建决定并答复，记录根、条件及答复 ID，再建 Tag，带待验检查换 CI。另跑新 CI 的 MR、Tag、Handoff v2、dev/pre/prod、v1 重播和自愈。 | 换源后同根、原条件历史及同轮答复 ID，迟到旧 CI 无业务写。同 SHA 多 Tag 不自动并根。独立查 run/attempt、MR/Tag、作业、配置 SHA、部署制品与健康，错误制品停站，自愈 ≤1。[C4 部署接力](../../scripts/e2e/blackbox/suite-core.ts#L124) |
| W8 · 固定 SHA 的三站竞态（X1） | MR 合并、Tag 创建、部署/JMS 分别闸住最后一次绿灯与远端提交之间，在 SHA 不变时启动新 attempt 并置红，再放行发送。各站用同目标、同身份的绿灯对照先证明可实际受理，另测保护移除、绕过身份和受理后撤销。 | 每站核实际目标的条件提交或不可绕过原生检查。比较 Pass 的检查集、权威路由、attempt 集修订与远端受理记录，三个翻红子例各自拒绝，受理数为 0。后置撤销保留既成效果并阻断下一站。 |
| W9.1 · `W9.asset_read` | P3a。真实只读 OS 账号、1,000+ 服务、跨节点翻页及中断，重放旧写批准、双 Pod 争额度，调用方先于硬截止退出。 | 目录半代误删 0、旧写请求 0。核实际账号、同窗一查，执行槽只在真实终止或硬截止后归还。 |
| W9.2 · `W9.diagnosis` | P7a。制造并消除 Kafka 积压，三次调查→按需→常驻→Exporter。I42 与告警共享订阅，A 离开、B 到达之间取消 I42，最后取消告警。 | 核报告 Git 提交、现场 lag 与缺口。只重接仍获权告警的当前意图，I42 历史仍可读、旧回调有效写为 0。最后取消后采样、定时器及额度归零。 |
| W9.3 · `W9.workflow`（X2） | P7b。拒绝未评审版本。在真实非生产环境执行金丝雀，分别于上传/非即时定义已确认、不可逆发送边界和受理丢回执时接管。缩容确认失败后补偿，另一 run 同时改同服务/环境容量，闸住补偿受理回执。 | 准备续用原 ID。补偿用独立 `approval_id`，失联置 `UNCONFIRMED`。旧 sender 未封死、水位不足、0/多命中均冻结，竞争 run 在补偿全链结算前的实际变更为 0。按原补偿批准唯一认领，复核容量、健康、路由、组及最小副本后才可释放冲突集。竞争 run 须重验现场，补偿失败阻断。缺合格 prod 批准实际变更 0。 |

### 4.1 动态 Hub 快照与复原

当前 `hubFiles` 是静态列表，`snapshotFiles` 固定在 main 按文本恢复。`finally` 先恢复 Hub 再回收夹具。W 组需扩展为递归路径和 ref 级恢复。[静态列表](../../scripts/e2e/run-e2e.ts#L80) · [现有快照](../../scripts/e2e/gitlab-driver.ts#L105) · [清理入口](../../scripts/e2e/run-e2e.ts#L173)

- 每例建立独占临时 Hub 副本、受控测试项目及 namespace。记录原默认分支、`refs/heads/rsi/learned`、候选/拓扑分支、受信保留 ref、相关 tags、保护/权限策略和 SQL 生效指针。区分“原本不存在”与空树。
- 按每个基线完整 SHA 递归分页列出 `rsi/{components,probes,workflows,topologies}/**`，以及 `capabilities.json,users.json,notify.json`、角色/skill 与原静态清单。保存路径、Git mode、blob OID/字节摘要及 ref→OID，生成用例专属 manifest。运行中登记新建 ref、MR、外部作业/订阅。
- 成败/中断均先停止该例的消费者、发布者和定时器，保留脱敏证据。释放回调闸后，等在途写和外部任务终结或转可核对记录。恢复前核预期 tip 的所有权，发现第三方提交报冲突，保留现场。
- 在独占副本将原有 ref 恢复到已快照的 OID，删除用例创建的 ref 和随后新增路径，复原保护配置与策略，清理本例 SQL 路由/预装、外部订阅及测试组。用原授权身份重列 refs/树逐项比摘要。不可回退的受保护 ref 通过回收整份临时 Hub 并由基线重建核对。共享常驻 Hub 只接受逐路径有条件的补偿提交，禁止强制移动共享 ref。
- 启动时回收异常退出的本例资源，清理失败整例失败并隔离该栈。`--keep` 仅保留诊断副本/证据。缺真实 GitHub、JMS、IM、Kafka 或 Exporter 的相应用例登记“未验收”，不以 mock 或插入通过记录代替。

## 5. 13 批实施路线图

预算含产品、测试、驱动、文档、规则和 Hub 资产，同一路径去重。每批同步契约三件 `docs/DESIGN.md`、`docs/IMPLEMENTATION_PLAN.md`、`.opencodereview/rule.json`。入口/门禁还同步根规范与相关角色。每批从隔离域红测起步，以表内可从正常入口观察的结果验收。P1a + P1b 构成单源 MVP。原批次与范围

| 批次 | 文件数 | 实施单元 | 合入门槛/依赖 |
|---|---:|---|---|
| P1a | 20 | 委托、唯一控制单、Watch 逐目标授权、评论 `/plan` | 下节三红转绿，W1 重启及撤权。 |
| P1b | 18–20 | 分区流/receipt/游标、实体/条件、GitLab 确定性分流、异常调查及原卡 | P1a 后跑 W2.1 + R5，ACK 丢失与双 worker 重放只结算一次。 |
| P2a | 13–17 | 分片批调度、公平、共享观察、归档 | P1b 后跑 W2.2，按 第 3.3 节 核数据和延迟。 |
| P2b | 13–17 | 单卡槽、决定、通知预占/回查、Hub 与 IM 首票 | P1b 后跑 W3，收卡丢回执、撤权重放无二次送达/派发。 |
| P3a | 16–20 | JMS 配置/工具/传输拆权、旧批准封闭、资产全量分页、四级读额度 | 依赖 P1a/P2a。W9.1 核跨页资产及真实 OS 账号，两 Pod 验额度，变更任务计数 0。 |
| P3b | 15–19 | Cordis 注册/围栏、QuickJS-Wasm 桥、资源预算、E4 断点 | P2a 后跑 W4.1。半安装逆清理、ABA、超限中断、同输入重播及无关域可用。 |
| P4a | 14–18 | Hub 发布意图、受限快进、MR 读回、Pod 预装、动态资产/夹具 ref | P3b 后跑 W4.2 及 E5。并发同版本异摘要不能替换生效版。 |
| P4b | 14–18 | E2/E3、独立样本验证、按需/常驻晋升与熔断 | P4a 后跑 W5。第 18 分钟接管、坏候选与缺证样本均有可复核结论。 |
| P5 | 14–18 | 第二 CI、受信安装映射、attestation store/API、逐对象覆盖屏障 | P4b 后跑 W6。验证不完整页、旧绿新红及双源独立水位。 |
| P6a | 12–16 | 原子迁移、清单切代/排空/回退，接既有 JMS 真作业最小未知认领 | P5 + P2b + P3a 后跑全 W7。四窗均查外部事实，重启不释放占位。 |
| P6b | 15–19 | MR/Tag/Delivery 门禁、Handoff v2、兼容 v1、限额 CI 自愈 | P6a 后跑 W8 + C4，实际部署与制品相符。保护拒绝保持阻塞。 |
| P7a | 13–17 | Kafka 领域图、类型化探针、Exporter、调查/告警切源 | P3a + P4b + P6a 后跑 W9.2 与 E1/E4，含缺失语义及近阈值窗口。 |
| P7b | 16–20 | Workflow/run/step/action、冻结审批、E6 认领/补偿及现场复验 | P6b + P7a 后跑 W9.3 与 W7④，复核 W9.1/W9.2 凭据。含未知、漂移、补偿失败及生产拒绝。 |

### 5.1 P1a 精确 20 个文件

以 Detent 根目录为基准。编号是本批文件预算，左/右两列各十个。“新”表示拟新增文件。V2 开工清单

| # | 路径与职责 | # | 路径与职责 |
|---:|---|---:|---|
| 1 | `packages/core/src/rsi/contracts.ts`（新）Mission DTO/范围 | 11 | `packages/core/tests/rsi-mysql.test.ts`（新）三项真实库不变量 |
| 2 | `packages/core/src/rsi/schema.ts`（新）唯一键/租约版本 | 12 | `scripts/e2e/blackbox/suite-rsi.ts`（新）W1 |
| 3 | `packages/core/src/rsi/repository.ts`（新）争用受理/暂停/恢复 | 13 | `packages/core/tests/watch-engine.test.ts` 整批鉴权 |
| 4 | `packages/core/src/rsi/mission-tools.ts`（新）有权控制单工具 | 14 | `packages/core/tests/e2e-flow.test.ts` 评论与恢复路径 |
| 5 | `packages/core/src/db/mysql.ts` 接入 schema 初始化 | 15 | `scripts/e2e/run-e2e.ts` 注册 W 组及选择器 |
| 6 | `packages/core/src/app.ts` 装配仓储、工具与生命周期 | 16 | `docs/DESIGN.md` 身份/权限契约 |
| 7 | `packages/core/src/extensions.ts` 声明主体与扩展上下文 | 17 | `docs/IMPLEMENTATION_PLAN.md` 批次与验收 |
| 8 | `packages/core/src/gitlab/client.ts` 复用项目/端点权限级别 | 18 | `.opencodereview/rule.json` 审查命中范围 |
| 9 | `packages/core/src/orchestrator/watch-engine.ts` 先授权再读取、同步、登记 | 19 | `AGENTS.md` 入口及门禁 |
| 10 | `packages/core/src/orchestrator/session-orchestrator.ts` 评论拒绝及控制单路由 | 20 | `examples/hub-workspace/.claude/agents/code-delivery.md` 工具可见性与职责 |

### 5.2 前三条红测及 L1/L2/L3

用 `DETENT_TEST_MYSQL=1` 和隔离的 MySQL 8 库运行。分别保留改动前的失败断言和改动后的持久数据差异。无数据库时标记未验。真实 repository、独立数据库连接和可计数外部边界覆盖正式入口。[现有真实库开关](../../packages/core/tests/mysql-invariants.test.ts#L8)

1. **无权评论 `/plan`。** 给有待决卡的空闲控制单投递无权限评论，并在持租、待批准、同事件重放时复测。红点在权限仅决定 stop、随后仍可 withLease。绿点在命令入口提前拒绝。比较原批准仍 PENDING、principal、permission mode、租约和 inbox 全不变，runner、停止旧轮次、回卡次数均为 0。[实际控制流](../../packages/core/src/orchestrator/session-orchestrator.ts#L723)
2. **混合授权 Watch。** 一批含一个 Reporter 可见 MR、另一个未授权目标。红点在 normalize 后先查 live state。绿点在任何业务读取前完成整批主体和逐目标授权。断言详情查询、MR 同步、hook 探测、watch 行、唤醒均为 0。环境/部署按 Developer、hooks 按 Maintainer，空主体拒绝，恢复和披露再验。[Watch 顺序](../../packages/core/src/orchestrator/watch-engine.ts#L238) · [端点等级](../../packages/core/src/gitlab/client.ts#L158)
3. **同一委托双写。** 两连接在同一锁闩同时以同一控制单及 `(scope,domain,mission_key)` 建委托。初版缺受理/约束则失败。绿点为两调用返回同一 UUID、库仅一行、域绑定只一项。暂停后，持旧 `grant_revision` 或已失指派者领用均为 0，恢复复核权限，跨域不暴露 ID。

**P1a 出口。** 从真实 Hub 单创建 → 杀 Pod → `/status` 找回同一 Mission → 撤权后停止领取。由正常装配暴露工具。不直接向表内写入最终成功状态。

| 审查关口 | 执行与退出条件 |
|---|---|
| L1 · 每次提交 | `npm run prepare` 启用 hook，`npm run check` 依次执行 tsc、knip、lint-guard、vitest。另运行该批真实 MySQL 及目标 E2E，保留数据/端点证据。 |
| L2 · 开发与调试 | `ocr delegate preview` 按仓规则合成专项规则，用 delegate 审完整差异。被默认排除的 Markdown、测试、锁文件补读。修复后重跑受影响断言。 |
| L3 · 合入前按需一次 | 单测和目标黑盒通过，由合入者在干净分支核最终 diff/与 main 的比较范围。按需运行一次原生 OCR，处理 Critical、High 和合理 Medium，再跑 L1。 |

归档每批红/绿断言、运行环境与耗时、独立端点记录、规范业务键差异和未验项。以目标黑盒结果作为开放下一阶段对应能力的依据。[仓库三级审查规则](../../AGENTS.md#L11)
