# 03 · RSI 六层经验闭环、可恢复影子验证与 Hub Git 发布

**已提交经验的 RPO 为 0。** 入流提交后 ACK，观察结果持久化后才交给 Agent，结论提交后才展示，切换提交后新版才可领取。重启从已提交边界接续。已开始且无回执的采样保留原时刻的未知结果。

## 1. 所有权与六层恢复地图

03 负责 E1–E3 经验闭环、影子结算和 E5 发布。`DomainPort`、`StreamPort`、`RetentionPort`（01）提供账本与同连接事务。`BrokerRegistry`、`SandboxRuntime`、`StateProjection` 和 `TopologyCoordinator.activate`（02）负责能力、执行、E4 和切换。JMS、Workflow 与 CI 证据来自执行面（04），治理、授权及通知归决策门（05），迁移编排与故障验收归 06。[共享契约与模块分工](./00-requirements-and-invariants.md#L240)

| 层 | 持久位置与提交时刻 | 清空 Pod 后首先读取什么 |
|---|---|---|
| E1 · 观察与轨迹 | `DomainPort.appendEvidence` 追加有版本的 `rsi_investigation_trace`，按序保存采样阶段与有界证据 | 按 `scope + investigation_id` 回读已知、排除、待查与原始采样时间 |
| E2 · 反思与负知识 | MySQL 的 `rsi_pattern_clusters`、成员表、`rsi_hypotheses` 与反例表。反思结论和 Git 归档意图同提交 | 按模式、适用前提取有效假设及禁试项，再处理未归档意图 |
| E3 · 影子进度 | 每片持久化输入游标、精确成员、原始覆盖段与累计值，`sealReport` 封存跨片切面 | 按原 run、cohort 和分片恢复计数、缺口、待标注与重播位置 |
| E4 · 组件窗口 | 02 的 `rsi_component_state`。权威窗口、事实、输出意图与业务游标同事务，影子快照随 E3 提交至独立命名空间 | 验证 `{ver, seq, val}`，装入新的 QuickJS-Wasm 实例再消费下一输入 |
| E5 · 固化资产 | Hub 的 `rsi/{components,probes,workflows,topologies}/`。SQL 先存发布意图，回读后存不可变坐标。02 最后提交 `applied_revision` | 按 SQL 当前修订装载指定 Git 对象或已核验缓存，复核授权与就绪 |
| E6 · 在途业务 | 迁移编排（06）保存切点与义务，执行面（04）保存 run/step/action，决策门（05）保存卡槽、票与发送意图 | 按 `workflow_run_id`、`(decision_key, generation)`、具体动作的 `approval_id` 对账。可能已受理的动作保持 `UNCONFIRMED` |

下文是目标表与接口。UUID、`H`、文件模式和业务键采用 00 §3。SQL 摘要为 `BINARY(32)`，时钟为 UTC，租期以数据库时间裁决。所有唯一键成员非空，所有跨表读写校验 `scope`。源原生 ID 保留大小写，数据库整数 ID 入哈希前转十进制字符串。 `U64` 在 DTO/哈希中为无前导零的十进制字符串。`grant_revision` 校验当前授权，`policy_revision` 校验策略新鲜度，`policy_digest` 固定策略内容。

01 的 receipt、连续分片 head、分区行一次提交。输入地址为 `(bucket,scope,source_id,stream_shard,seq)`。`bucket` 取 UTC 接收桶，`seq` 按源和片跨桶连续。重送只返回原位置。同键异内容隔离。日志正文和连续原始指标保留在来源系统。

## 2. E1/E2 · Episode 与 Reflection Ledger

### 最小可恢复记录

| 表及唯一约束 | 内容与写入方 |
|---|---|
| `rsi_investigation_trace`，PK `(scope,investigation_id,ordinal)` | 01 的同一行保存 `detail_version` 与按 kind 解码的 detail。含parent_ordinal、request_key、entity_ids、access_scope、observed_at、evidence_refs。采样 detail 按阶段携 attempt_id、可空 supersedes_attempt_id，以及 INTENT 的 service_key/op_digest/脱敏参数、开始时刻或 RESULT 的真实采样时刻、值及覆盖，发现项携结论或排除理由及其证据引用 |
| `rsi_pattern_clusters`，PK `(scope,pattern_key)` | 规范意图、输入契约、适用域、聚类规则版本、独立成功数、末次反思水位与单调 `evidence_revision`。索引 `(scope,state,next_due)` |
| `rsi_pattern_members`，PK `(scope,pattern_key,episode_key)` | 主调查、可复核的成功结论、独立事故根、证据索引。其余关联调查保留引用。一个独立成员最多贡献一次 |
| `rsi_hypotheses`，U `(scope,pattern_key,premise_digest,claim_digest)` | 适用前提、被检验规则、预测、支持/反驳证据、状态、被替代假设、可空的候选 `code_digest` 和失败 run |
| `rsi_counterexamples`，U `(scope,hypothesis_id,case_digest)` | 冻结输入及录制回答引用、期望与实际输出、独立标签来源、错误类型、影响、适用前提和最小可复现窗口 |

调查沿用 `OPEN → WAITING_EVIDENCE → OPEN → CLOSED`，即席 `mission_id` 可空。`appendEvidence` 锁调查分配 ordinal，递增调查修订，按 detail_version 选择 reader。调查内采样阶段键为 `H([request_key,attempt_id,phase])`，其余笔记键为 `H([request_key,kind])`。同键同内容返回原行，异内容隔离。

Broker 为共享观察的每次实际采样分配不可变 `attempt_id`。先提交 `INTENT`，再 CAS 追加 `DISPATCH_STARTED`，唯有开始记录的胜者在提交后发包。`RESULT` 固化原时刻、单位、窗口、有界值或错误、覆盖与来源后才能交付。多项调查引用同一尝试及阶段证据。

只有意图时接续原尝试。开始后未收回执时保存该次的未知结果。重投读取原记录，新采样另取 ID 和时间，以 `supersedes_attempt_id` 指回原缺口。迟到响应留在原尝试审计中。

`FINDING`、`HYPOTHESIS`、`EXCLUSION` 引用具体 ordinal。`closeInvestigation(tx, expected_revision, conclusion, next_work)` 在同连接 CAS 调查修订，原子追加结论及证据索引、唯一反思/续办待办并置 CLOSED。重投校验原结案内容。

恢复接口 `readEpisode(scope, investigation_id, principal)` 按序返回已证实事实、已排除假说及理由、缺口、下一未结查询、适用反例。先裁剪权限，再构造 Agent 上下文。Claude 对话内存、压缩摘要和 JSONL 均可清空。

### 怎样识别三次独立成功

1. 先按非分区 receipt 去 webhook 重投，再按 `(scope,fact_key)` 取业务发生。同一发生的多个 `evidence_digest` 只作来源贡献。按发布或消费组的独立事故根归簇。
2. `pattern_key = H([domain, trust_domain, intent_kind, input_schema_digest, applicability])`。意图和适用条件来自有版本的结构化分类。同义问法可归一，单位、输入契约或授权边界不兼容则分组。
3. 发布的 episode_key 取稳定的 `release_root_id` 与独立事故根。消费组取集群/组 `entity_id` 与异常发生轮次。异常从健康进入到权威恢复为一个轮次。未恢复连续采样、跨会话追问、同事故波及多个组以共同根合并。
4. 即席非事故调查按独立请求、互不重叠的业务窗口及权威结果归属。同一次发布或组事故优先按事故根去重。归属不明留在待关联队列。成功须有可复核结果、覆盖说明及已结案调查。
5. 锁 cluster，尝试插入成员。仅首次有效成功成员递增计数。第三次独立成功时与候选生成意图一起提交，意图 U `(scope,pattern_key,premise_digest,generation)`。并发、重启、重扫集合均不会多触发。
6. 迟到合并或权威改标时，按 00 §5.1 先锁证据修订，校正成员与独立数，递增 `evidence_revision`。同一事务使引用旧证据的报告指针失效、递增各 `report_revision`，按 `U(scope,run_id,report_revision)` 写唯一复核待办。按报告记录的模式键及修订定位受影响集合，重投同一更正不再递增。生成、调参和反例簇从留出集排除。

**负知识的执行位置。** 假设按 `PROPOSED → TESTING → SUPPORTED | REFUTED` 记账。样本不足保持待验。证伪时同事务记录禁试前提、反例和下一反思意图。有候选及报告时一并引用，调查本身也可独立证伪假设。

例如已告警的消费组出现空采样，候选错误地返回 lag=0 并消警。保存消费组窗口、空响应、预期“未知、保留告警”、实际“健康、解除告警”，以及独立账本证实积压仍在的证据。后续没有完整样本就消警的规则在相同前提下禁试。

候选登记先按结构化规则和前提查禁试项，再强制回放适用反例。改名、换版本和重写同一判断不能跳过。确有新证据改变前提时，另立假设，链接旧假设、证据差量和旧反例的回归结果。

反思结论与 `reflection_archive` 意图同事务提交。该意图只要求冻结的脱敏笔记、访问范围与 `content_digest`，按稳定 request_key 归档到逻辑 slug 的 `_evidence/`。无候选、无 `code_digest`、无通过报告的失败假设可直接归档。完整反例保留在原权限域。

### 从假设生成可恢复的候选

候选生成器消费第三次成功调查提交的意图。输入包绑定假设版本、可见 E1/E2 证据、反例、允许的 service_key 和预算。Agent 可提交新的源码或声明定义，宿主负责构建和能力校验。

`rsi_candidate_drafts` 以 `(scope,request_key)` 绑定 component_id、版本提案、假设、工作代与清单引用。宿主在按 scope 及访问范围隔离的不可变 blob 存储写入限量文件。文件清单记录路径、模式、字节摘要与引用，revision CAS 更新草稿指针。每次读验权限及散列。

宿主用锁定工具链构建 dist，核对入口、依赖、读写分类及反例回归。冻结事务生成 `CandidateArtifact{candidate_id, code_digest, manifest, blob_refs, toolchain_digest}`，其中 `toolchain_digest = H(toolchain_lock)`。同代 candidate_id 唯一绑定这些字节、影子 run 与输入保留点，然后确认生成待办。

`TopologyCoordinator.stage` 的 shadow 分支与 `SandboxRuntime.preload/evaluate` 读取同一 CandidateArtifact，按清单重算 toolchain_digest 和 code_digest。首次预测即可在无 Git 坐标、无最终 content_digest 的隔离 realm 中运行。影子安装使用独立资源名和可并存订阅，失败按逆依赖序清理自身句柄。后端无法并存时用稳定宿主转发器或显式停机迁移。生产激活的输入见 §6。

草稿、影子与 STAGED 共用 blob 和不可变文件清单。封报告后仅增加脱敏报告 blob 与最终目录清单。保留引用覆盖重领、回读和反例复核期，直到所有使用方释放。冻结前接续最后草稿，冻结后按清单恢复，改变字节必须新建候选。

## 3. E3/E4 · 可断点续跑的影子引擎

### 输入、时间和分母

run 冻结 `scope, component_id, candidate_id, code_digest, policy_digest, dataset_digest, run_key`、依赖视图、ABI/引擎构建、状态 schema、标签规约、必需源及覆盖规则。历史按整簇留出并排除训练集。实时旁路镜像，两组独立 namespace。跨组重复簇只按预定归属计票，并披露剔除数。

| 样本标记 | 可用输入及计量 |
|---|---|
| `historical_replay` | 只读历史窗口冻结的 `source_tape_id`。旧带缺 B 回答即记该历史样本不可用，禁止用实时读数回填。 |
| `live_paired_capture` | 仅在获权、有独立额度的当时窗口配对新旧后端，复用合格的主请求。绑定双方 provider、观测时刻、容差、授权范围、证据引用，追加至 `capture_tape_id`。 |
| `unavailable` | 保留原 cohort、窗口/位置、缺少的一侧及原因。分别报告历史与实时的总分母、可用数、失败数/失败率、缺口及待标注数。不可用不计成功、矩阵或有效覆盖。 |

Broker 将每次调用与交付录为 `value / recorded_error / gap / access_denied`，记录调用序、逻辑轮次、虚拟时间及交付序。超时记相应错误或缺口。实时捕获封带后只读重播。输入、随机种子、ABI 与引擎固定，跨构建重新验证。封存的 capture 作为只读 source 重播，核结束帧、总帧数和逐窗输出摘要。

live、同批下一窗和 replay 均先检查属性描述符，再把规范编码后由同一 decoder 解码的值送入 guest。拒绝 `-0`、getter/setter、非有限数、稀疏数组和有损整数。每轮仅交付一个外部结果、tick 或取消，用 `executePendingJobs(1)` 逐个排空可运行微任务（初始求值后也先排空），再交付下一轮。少调、多调、次序不符或余帧均为 `GAP`。墙钟看门狗超时单列资源失败。

`SandboxRuntime.evaluate` 在 shadow 只返回预测和状态差量。独立标签来自权威终态或复核，延迟标签进待办，关键窗口未决不得放行。live 的事实、条件与业务输出由宿主投影器提交。影子无业务游标、发卡、通知或 Actuator 写权。

每个 `cluster_key` 一票，冻结窗口内合并预测的规则，遗漏必需边沿计错。`member_key` 仅标识证据。相关输入和晚到标签先按事故根归属同一持久片。未证独立的窗口合并。

| MySQL 目标表 | 身份、持久字段与约束 |
|---|---|
| `rsi_shadow_runs` | PK `(scope,run_id)`，U `(scope,code_digest,policy_digest,dataset_digest,run_key)`。绑定候选、策略、输入/依赖清单、归属 pattern_key 与运行状态。 |
| `rsi_shadow_cursors` | 只读视图。run/cohort 对应一个 consumer_generation，一个 generation 一个 namespace。`(consumer_generation,source_id,stream_shard)` 各有一个权威游标与租约，`(namespace,source_id,stream_shard)` 各有一份 E4 基线。 |
| `rsi_shadow_members` | PK `(scope,run_id,cluster_key)`。记录 cohort、归属片、prediction、独立标签及 label_revision、原计数桶或待标注、member_key 证据引用与反例。精确键裁决，Bloom 阳性回表。 |
| `rsi_shadow_stats` | PK `(scope,run_id,cohort,source_id,stream_shard)`。保存本片 TP/FP/TN/FN、待标注、零容忍错误、有界延迟分布、重播数及前 K 反例。按严重度与稳定 case_key 排序。 |
| 原始 `coverage_interval` | 逐片按源、连接代和输入范围幂等记录起止/心跳、水位、时段与缺口。终点至最后已证覆盖点，断连另起段。原始证据随片事务提交。 |
| `rsi_shadow_reports` | `U(scope, run_id, evaluation_revision)`。不可变报告固定 candidate_id、code_digest、归属 pattern_key 的 evidence_revision、切面、覆盖、两组统计与门槛。另存当前资格指针及其 report_revision、旧评估到新评估的 `superseded_by` 关系。 |

片内保留每簇贡献及可撤销的明细，支持更正后重算受影响片的前 K。只有 `sealReport` 在固定切面生成 run 汇总，合并计时分布再求分位数。封报告时在各必需源内按连接代和连续水位合并同片重叠段，对必需片取交集形成该源的覆盖，再对必需源取交集，量出重叠时间一次。运行期间不维护跨片汇总或区间并集表。

停机、断源、限流或无调用的空窗显式记 gap。停机段内的积压可作补读验证，不能补成在线镜像分钟。无 Mission 的时段仅来自已授权的实际请求，允许跨调用累计。

### 批结算与接管

`commitShadowBatch(run, cohort, input_range, claim_token, registration_id, epoch, delta)` 是唯一影子批写入口，由 03 在同一 `ProjectionTx` 内调用游标原语和 `StateProjection.apply`。claim_token 绑定本次片租约的 lease_owner。每批一片、最多 2,000 行，从 `next_seq = last_committed_seq + 1` 扫连续前缀。沙箱与标签源只交材料。

每条差量携输入位置、cluster_key、member_key、`prediction`、独立标签/`label_revision`、`coverage_interval`、计时/重播结果、证据及 E4 变更。无标签显式记待标注。批外计算，事务内按 00 §5.1 首次取足所需锁模式，同级按表及完整 PK 排序。

```text
BEGIN    先锁域 head、依赖路由、策略/授权、注册/就绪、所需配额及证据修订，核代码/视图与票据
LOCK     shadow_run FOR SHARE 验版本与批类型 → 本片累计行 FOR UPDATE
         → 本片 batch_cursors FOR UPDATE。核 last_committed_seq、租约、token、registration_id + epoch
APPLY    锁精确成员。新簇保存预测及未标注/已标注贡献，重投同版同值净增量为零
         首标从待标注转入矩阵桶。更高 label_revision 同事务减旧桶、加新桶。同版异值隔离
UPDATE   写原始覆盖段、片累计/反例、E4 快照及影子输出，CAS 游标到批末
COMMIT   任一围栏失败整批回滚。死锁按原键重试整个 SQL 事务，网络读写均在事务外
```

更正亦为持久输入。对影响已签报告的更正，先按 §2 锁证据修订，原子提交失效、唯一复核项与更正水位。同片改标由 `commitShadowBatch` 在该事务撤销旧桶并计入新桶，保持一簇一票。跨片成员合并通过带修订的复核输入由各片撤销重复贡献，复核全部追到更正水位才能重新封报告。旧评估及其字节一直可审计。

E4 按 `(scope,domain,component_id,namespace,source_id,stream_shard,state_key)` 取基线。验 `snapshot.seq ≤ last_committed_seq ≤ proven_prefix_end`、归档连续性、格式、分片函数、运行时与 schema。稀疏键另验键目录/墓碑。缺损从有效快照、录带与固定 reader 重播，不兼容时建新代。

**第 18 分钟杀 Pod。** 已提交批按片末位续办，未提交批重播。恢复读取片内贡献与原始区间。连续 18 分钟已证、断连 2 分钟、恢复再覆盖 12 分钟时，有效镜像为 30 分钟。丢 ACK 重投没有新增票或时长。

调度按域再按 `work_class` 分配业务投影、到期探针、影子/标签最低份额。每类保存最早可领 `due_at`，批间按等待时长让渡空闲份额。低量可提交未满批，漏唤醒依持久待办及 head 补领。

## 4. 晋升门槛、寿命与回退

| 门槛 | 宿主的可执行判定 |
|---|---|
| 实时代表性 | 有效镜像 ≥30 分钟且 ≥2,000 个独立业务窗口。独立标注正负各 ≥300。历史留出单列矩阵、覆盖与误差，禁止用历史量补实时缺额 |
| 分类质量 | FNR 用 FN/(TP+FN)，FPR 用 FP/(TN+FP)。分别计算单侧 95% 精确二项上界。各须 ≤1%。历史与实时分别验质量，不能合并分母掩盖退化 |
| 零容忍 | 权威标注关键漏报、跨域误归属、越权、影子外发、预算违规均为 0。缺数须输出未知。后端变更还验单位、窗口、阈值两侧和覆盖 |
| 重播与性能 | 同输入、虚拟时钟及 Broker 录制回答重播，逐窗输出摘要 100% 一致。预热纯计算 p95 ≤10 ms。队列、桥接与外部 I/O 单列，峰载热投影 p99 ≤5 s |

对分母 n、错误数 k，`k=n` 时上界为 1，`0≤k<n` 时取 `BetaInv(0.95,k+1,n-k)`，n=0 为证据不足。300 个独立正例零漏报给出约 0.994% 上界。报告保留 k、n、算法和未舍入值。

`sealReport` 依全局锁序先锁证据修订及当前资格指针，再独占 `shadow_run`，按序锁全体片累计行，最后按序锁全体游标。这是唯一需要 run 排他锁的影子结算操作。固定各片 `last_committed_seq`、标签修订/待办、原始覆盖与更正水位。检查所有必需输入已追平后，在这一切面生成两组矩阵、覆盖交集、时长及反例。同一切面重试核预期 evaluation_revision，已签发则复用原报告和待办。样本不足保留 COLLECTING。

`COLLECTING → EVALUATING → PASSED | FAILED`。同事务签发不可变评估、更新当前报告指针并递增 `report_revision`。已封 run 的原切面保持冻结，后续更正进入复核评估。复核按更正后的成员重新验独立性与全部门槛，`evaluation_revision` 单调递增，在独立关系中将旧报告的 `superseded_by` 指向新报告。内容或策略改变另起 run。失败写原因、反例及反思待办，通过才登记唯一 `artifact_publish` 待办。

候选只有经 §6 发布及回读 VERIFIED 后才交付 `PublishedAsset{candidate_id, git_sha, path, content_digest, report_digest}`。激活及已 ACTIVE 的 `standing` 续领都比对当前 PASSED 指针的 report_revision 和所绑模式的 evidence_revision，核报告、候选与注册所绑版本。任一不符即停领、拒旧提交，进入复核或安全回退。

无 Mission 只登记 `on_demand`，按实际调用授权装载，空闲时定时器、后台租约和 JMS 请求均为 0。有效 Mission 覆盖 selector、能力、环境及成本时可自主晋升 `standing`。默认 TTL 24h，上限为授权/委托到期时间。续领同时核指派、预算和健康，暂停或撤权即时停领。

监控绑定版本与路由槽，随已授权调用持续更新 5 分钟滑窗的样本、错误率和 p99。在每个有新数据的评估时点 t 检查 [t−10min,t−5min) 与 [t−5min,t)，两窗均错误率 >1% 或均 p99 >2×SLO 触发回退。一次关键漏报、错归属或越权立即熔断，不等满窗。

`TopologyCoordinator.activate` 按整组路由回退到资格仍有效的预装安全版。没有合格版本则封槽停领。每次回退生成新 topology_revision、registration_id，保留旧版任内事实、原决定及未对账动作。

## 5. E5 · Hub Git 目录与文件身份

模板根为 `examples/hub-workspace/rsi/`，安装后的 Hub 以仓库根的 `rsi/` 保存资产。版本目录写入一次，后续修订使用新目录。

```text
rsi/
  components/<slug>/<version>/     manifest.json  toolchain.lock.json  src/  dist/  shadow.json
  probes/<slug>/<version>/         manifest.json  toolchain.lock.json  src/  dist/  shadow.json
  workflows/<slug>/<version>/      manifest.json  toolchain.lock.json  workflow.json  shadow.json
  topologies/<domain>/<revision>/  manifest.json  toolchain.lock.json  graph.json  bindings.json  shadow.json
  {components,probes,workflows}/<slug>/_evidence/<request_key>/reflection.json
```

| 文件 | 写入的契约 |
|---|---|
| `manifest.json` | 执行语义含 kind、slug、component_id、version、runtime、允许模式、输入输出、requires/provides、读写类别、信任域、selector、状态 schema/上限、资源预算与健康条件 |
| `src/`、`dist/`、`toolchain.lock.json` | 完整源码、锁定构建的实际入口 JS 或 spec、编译器/QuickJS ABI 与依赖锁。loader 核对清单与实际文件，拒绝未声明可执行物 |
| `workflow.json` | 版本化步骤、前置/后置条件、冻结目标、Actuator 能力、风险包络、补偿及未知受理分支。运行实例、批准和现场结果由 E6 保存 |
| `graph.json`、`bindings.json` | 节点、方向、依赖、稳定 service_key、槽与不可变依赖坐标。全部传递能力参与读写分类。凭证由宿主解析 |
| `shadow.json` | candidate_id、code_digest、run/evaluation_revision、evidence_revision、冻结策略/数据集、历史与实时各自统计和覆盖、重播与性能、脱敏反例。`report_digest = H(report)` 取该已签发的脱敏报告。Git 只收 Hub 读者均可见内容 |
| `reflection.json` | 结构化前提、结论、失败模式、证据摘要、受权解析的引用。保留 `_evidence` 前缀供异步归档，loader 排除该前缀 |

`code_digest = H([manifest_semantics,toolchain_lock,executable_files])`，覆盖全部源码、执行 JS 或声明定义（含影响执行的 bindings）。报告及本包归档坐标位于执行清单外。影子引擎先固定此摘要。

`content_digest = H(file_list)`，目录中每个文件进入清单，包括脱敏报告。两种文件清单的项均为 `[仓内相对路径,Git模式字符串,原始字节的SHA-256小写hex]`，路径按 UTF-8 字节升序。H 对 JCS 序列化后的 UTF-8 字节取 SHA-256。

只允许普通 Git 文件 100644/100755，拒绝越界路径、符号链接、子模块和路径规范化碰撞。目录不得嵌入本包的 content_digest 或 git_sha。最终坐标为 `(hub_project_id,git_sha,path,content_digest)`，提交 SHA 按对象格式为完整 40/64 位小写 hex。

## 6. 从 STAGED 到多 Pod 生效

| 持久记录 | 键与作用 |
|---|---|
| `rsi_components`、`rsi_component_versions` | U `(scope,kind,slug)`、U `(component_id,version)`。一次绑定 content_digest。保存准入模式、报告及实际 Git 坐标 |
| `rsi_publications` | U `(scope,request_key)`。意图类型、publication_revision、目标路径与受信 ref、冻结清单引用、期望父提交、状态、实际 OID 和治理凭据。按 `(state,next_attempt)` 续办。 |
| `artifact_publish` / `reflection_archive` | 前者另绑候选、版本占位、当前 PASSED 报告及 report_revision。后者只绑定冻结笔记、访问范围与内容摘要，共用运输和回读，无可执行版本占位及报告前置条件。 |
| 02 的 `rsi_pod_loads` | PK `(registration_id,pod_instance,runtime_digest)`。与注册行按 scope 校验，绑定 topology_revision、content_digest、view_digest、就绪容量、健康与 expires_at。进程重建更换 pod_instance |

**发布权限。** 专用宿主身份在受保护 `rsi/learned` 仅快进追加只读组件、探针、只读拓扑及其受限摘要。路径白名单与执行图双校验，普通工作树和 Agent 无推送凭证。禁止强推、删 ref 和改旧版本。

Workflow、含 Actuator 的拓扑及信任/半径策略经 Hub MR。治理端（05）核验独立人审身份、合并后的最终内容和风险包络，评审后改动须重审。执行面（04）派发具体动作前另经 `PermissionGate` 核准。归档写入前按目标仓读者范围裁剪笔记。

1. **STAGED。** 绑定 request_key、意图类型、目标与不可变清单。可执行资产将 PASSED 报告加入最终清单，记录 code_digest、content_digest、report_digest 与期望 report_revision。归档只封存笔记清单、访问范围与 content_digest。同键同内容返回原意图，异内容记冲突。
2. **Git 写入。** 提交 SQL 后在事务外按路径与受信 ref 快进，附稳定请求标记。明确非快进且可证未写成时核对远端，路径无冲突才可基于新父提交重试。同版同内容可进入回读，同版异内容记 CONFLICT。已发布目录不因更正报告被改写。
3. **发后失联。** 沿受信 ref 历史、请求标记、路径及内容查原提交，MR 查原提案、合并与评审。远端不可查询时保持 STAGED 待核，不盲推。HEAD 后续前移或一次查无记录均不足以重新发送。
4. **独立回读。** loader 用独立读身份验证可达性并按完整 OID 读树。可执行资产复算 code_digest、content_digest、report_digest，核工具链、candidate_id、报告、路径、来源、评审与当前授权。归档只验冻结笔记、受众与内容摘要。
5. **VERIFIED CAS。** 按 00 §5.1 锁所需行，核预期 `publication_revision`、目标 path、受信 ref 和仍为空的 OID。资产还须匹配当前 `report_revision`、evidence_revision 与有效 PASSED 指针。首次成功原子锁定实际 OID，递增发布修订。只有资产分支构造 PublishedAsset。失败方读取胜方 OID，以独立读身份核同内容、治理凭据及可达性后复用。若回读期间报告失效，CAS 失败且不产生发布资格，已有 OID 仅保留审计。已绑定版本不换摘要。新报告导致目录内容变化时走新版本冻结、验证与发布。受保护 ref 保留生效及可回退提交。
6. **预装与激活。** 在独立安装预装 PublishedAsset，探活后按 Pod 身份、依赖视图和容量登记 TTL。`TopologyCoordinator.activate` 按 00 §5.1 持域 head 反查旧注册全部活动槽，核旧 applied_revision、注册及 epoch、策略/授权、资产、当前报告及证据修订、就绪、ResolvedGraph 与 06 提交的 SealedBarrierRef。同事务更新整组路由、域 head 的 applied_revision、各变更槽的 epoch 和 last_changed_revision、逐片交接水位、E4 基线及新旧注册状态。仍有活动槽指向旧注册就禁止 DRAINING。
7. **切后。** 按稳定 service_key 与当前授权的订阅意图重接，只向已就绪实例派发。旧注册停止领取、取消在途工作，沿原图从叶至根等待真实写回或隔离，再释放依赖。迟到结果只留审计。每次权威提交或动作预占复核注册与 epoch。

Git webhook 只唤醒协调器。启动及周期核对按 SQL 扫 STAGED、待评审、VERIFIED 与未满足容量的注册。Git 已写而 SQL 未切时旧版继续服务。轮次临时 clone、分支名或短 SHA 均不能作为执行坐标。

切源时对在途 entity_id 逐项核对旧前缀、重叠去重键和新后缀的持久位置，分别保存两源的分片水位。缺少必需的中间边沿则保留原权威，禁止以最新快照或另一源的 seq 推断已覆盖。

只读发布成功时将组件目录和拓扑目录一起绑定到修订清单。图跨提交引用依赖时逐项验完整坐标。loader 用可信发布者、受保护 ref 和回读树裁决，提交消息中的请求标记只用于查找。

设部署要求每片可接管且保留一个 Pod 故障余量。切换检查移除任一就绪实例后，剩余未过期实例仍覆盖所有所需槽及最低并发。单 Pod 部署显式按单机冷启目标核验。调度器只向 SQL 认可的就绪实例派发。

Git 中断时，已核验缓存匹配 SQL 完整坐标且授权仍有效的 Pod 可继续服务。缓存未命中排队待装。失效版本仅可回退至仍获权、已预装的安全提交，并重新过容量与状态屏障，否则暂停相关槽，保留已收输入。

E1–E4 保留水位与最早可重播快照，E5 保留生效及回退对象，E6 保留业务幂等键。所有消费者、影子和迁移越过封存水位且归档行数、摘要验证成功后，01 才可清理在线分区。

## 7. 源码接点与故障验收

拟在 `packages/core/src/rsi/` 新增 `reflection-ledger.ts`（成员、反例与草稿）、`shadow-engine.ts`（影子批与报告）、`hub-publisher.ts`（意图与远端对账）和 `artifact-loader.ts`（只读回验）。最后一个模块只向 02 交付已核验的 PublishedAsset 及有效报告。SQL 写路由权留在 02 的切换事务。

| 当前仓内行为 | 实施落点 |
|---|---|
| 轮次 transcript 可由 SQL 还原，轮末有扩展钩子 | 在 01 证据事务追加 E1/反思待办，轮末钩子只提示扫描。重启直接按 investigation_id 重建工作集。[历史水合](../../packages/core/src/agent/transcript-hydrator.ts#L25) · [轮末钩子](../../packages/core/src/orchestrator/session-orchestrator.ts#L347) |
| Core 启动建库、既有 journal 启动补扫 | 在宿主装配 E2/E3 协调器、独立 loader，按 DB 租约分片。沿用 schema 初始化锁及故障接管测试。[宿主装配](../../packages/core/src/app.ts#L24) · [schema 锁](../../packages/core/src/db/mysql.ts#L27) · [journal 补扫](../../packages/core/src/gitlab/webhook-journal.ts#L22) |
| 当前 copyHub 读默认分支，工作树工具推特性分支 | 在 Core 新增按提交装载、独立宿主发布。普通 Hub 路径保护扩至 rsi/。[默认分支 clone](../../packages/core/src/workspace/ephemeral-sandbox.ts#L285) · [特性分支工具](../../packages/core/src/workspace/mcp-tools.ts#L171) · [治理路径](../../packages/core/src/workspace/hub-paths.ts#L5) |
| 安装器已有候选提交、升级 MR 与重取机制 | 模板提供目录与 schema。常态发布另行核验最终树、独立人审与引用可达性。[候选提交](../../scripts/bootstrap.ts#L319) · [升级 MR](../../scripts/bootstrap.ts#L326) |

按 00 §6 用真实 MySQL、两个独立 Pod 与真实外部端点验三项。① 输入、执行物、策略、带、标签及有效覆盖相同时，按业务键精确比对事实、条件边沿、E3 成员/矩阵/晋升结论、逐窗 E4 与输出意图。② 独立查询 Git、Hub/IM、CI、JMS，按业务键比真实效果次数和归属。③ 真实故障须留下源/片、时段、原因、受影响键及处置，新采样保留真实时间和值，E3 只在共同有效覆盖比较。

在额定负载、MySQL/schema 可用、基线可证、资产可由 Git 或已验缓存取得时，单实例冷启和双 Pod 接管均从故障计至**每个受影响片下一批有效输入 COMMIT** ≤30 s。缺前提记录原因及实际耗时，隔离毒键单独计时。[已有 MySQL 租约测试](../../packages/core/tests/mysql-invariants.test.ts#L28)

| 故障注入 | 必须从持久状态或外部系统取得的结果 |
|---|---|
| E1 三个采样阶段及结案提交前后杀 Pod | 仅 INTENT 可续原尝试。已开始无结果保留原时刻缺口。已提交 RESULT 可重用。新采样回链，结论、关闭与下一待办全有或全无 |
| W5 从没有 Git 版本的候选开始，冻结后换构建机 | 02 首次预测成功，生产激活拒绝候选。PASSED 后推送并由独立身份读回同一 code_digest 和三项匹配摘要，才允许激活 |
| 同一事故十万次重投，三次独立成功并发结案，激活后才合并或改标。另有纯失败假设 | 同事故计一票，第三次独立成功只建一项候选。更正提交即阻旧报告激活与 standing 续领，复核待办唯一，新评估回链。只有笔记的假设也可归档并独立回读 |
| 两片并发、sealReport 与切换交错，第 18 分钟提交成功丢 ACK。断连无心跳、迟到改标 | 真实 MySQL 双连接记录锁等待与整事务重试。封存固定两片末位，仅算必需源交集。逐簇核减旧加新、待标注、前 K 与 E4，重投净增量为零 |
| 同批两窗对两批间重启。两个 Promise 交付间有可运行微任务。历史只有 A、B 晚到 | 规范解码后的逐窗值与调用轨迹一致，错帧、少调及余帧均 GAP。历史保留缺 B，实时样本独立入分母。实时 299 个正例或关键漏报均不获晋升 |
| W4.git_publish 推成丢回执后 ref 连进两笔、并发同内容异 OID、回读期间报告撤销 | 查真实树、保护 ref、评审和 SQL。只绑定首个核验 OID，输家回验复用。远端不可查保持待核。失效报告与同版异内容均无法激活 |
| W4.hot_swap 第二依赖装载失败，就绪过期，A 排空时 B→A′ | 经旧入口送新事件并等有效提交。只切一槽且会遗下其他槽时拒绝退役。回退 epoch 递增，旧回调零权威写，撤权后停领 |
| W2.load_archive 热域三类工作同时积压，注入低量异域哨兵 | 500/s × 15 分钟及 1,000/s × 60 秒。持续段入流至业务可见全局及每域 p99 ≤5 s，每域每类最早 due_at 至获配最大等待 ≤5 s。低量哨兵每 5 s 有推进，峰后逐片追平。记录实际批量、热片锁等待、影子写放大与死锁重试 |
