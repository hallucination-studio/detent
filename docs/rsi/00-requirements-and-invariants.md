# 00 · Detent 通用 RSI 运维与交付运行时｜需求、共享契约与硬不变量

Detent 接受一次性调查或长期业务委托，把反复验证过的经验固化成团队可复用的组件。用户决定业务目标、授权范围和可承受的影响。宿主对每次取证、晋升、切源和外部变更负责。
本文是 01–06 的共同验收依据。C1–C9、E1–E6、字段名和提交边界均为目标契约。源码锚点标明现有实现，验收表给出目标行为。
换源或重启后，宿主必须能按原业务键查明已发生的事实、尚缺的证据、已有的决定，以及可能已派发的动作。

## 1. 产品定位与三大业务场景

### S1 · 大规模发布看护与换 CI 自演化

- **委托。** 成熟发布流每日 30,000–50,000 个 MR，峰值 500–1,000 events/s。负责人在 Hub 领域控制单委托“以后帮我盯着发布，只有真正需要我拍板时才叫我”。同一委托重投返回同一 Mission。
- **看护。** MR、发布票、CI 和环境变更按发布实体归集。正常事件只推进事实与条件。必要检查持续失败且发布票仍阻塞时，唤醒一次 Investigation 查票与 CI，保存判断和证据。
- **演化。** 多次独立调查发现同类阻塞后，Agent 编写此前不存在的 QuickJS-Wasm `release-blocker-watcher`。候选经历史留出集和实时流量影子压测，合格版本连同验证摘要、拓扑进入 Hub Git，宿主零打扰热晋升。
- **换 CI。** 对在途发布逐项核对逻辑检查、SHA、制品和双源水位。新源覆盖完整后一次切换路由，重接下游提醒，排空并撤销旧监听。宿主核验新 CI 的运行证据，用 `ReleaseAttestation` 接续 MR 合并、Tag 发版与环境交接。
- **验收。** R17 尚无 Tag 时建决定并答复，建 Tag 后带待验检查切源。延迟返回旧 CI 结果，核对原发布、历史条件、答复 ID 及新源后续事件。换源本身不触发新一轮投票。

### S2 · 数百至数千服务的即席排障、跨源关联与巡检

- **即席。** 用户问“排查下支付链路 Kafka 服务有没有 lag”。无 Mission 也能建有期限的 Investigation，沿服务、消费组、集群和资产关系，经现有 JMS `exec` 只读账号取证，在原入口回复。
- **关联。** 输出消费组、采样区间、lag 变化、覆盖缺口，并关联近期发布与环境变更。只有时间重合时登记相关关系。消费速率、流量迁移和受影响范围等独立证据可支持因果判断。
- **按需复用。** 同意图、同输入契约的 3 次独立成功调查触发候选生成，验证后将诊断组件提交 Hub Git。无人调用 `on_demand` 组件时，定时器、后台租约、JMS 请求均为零。
- **常驻与换源。** 纳入有读授权和额度的领域 Mission 后，系统自主晋升为 `standing` 巡检。同权限的发布看护、告警和调查共享一次采集。换接 Prometheus/Kafka Exporter 前核对组身份、单位、窗口和缺失值语义。
- **验收。** 保持一项调查和一个依赖告警在途，换源后沿用原调查、阈值和订阅，历史可追溯，旧 JMS 样本不能覆盖新结果。无数据输出“未知”，不能按零 lag 消警。

### S3 · 数百至数千服务的上下线与环境变更

- **覆盖。** 服务上线、滚动升级、扩缩容、路由、限流、配置变更及安全下线，共用版本化 Workflow。每步声明前置条件、冻结输入、作用对象、现场成功条件、超时和允许的补偿。
- **下线。** 核实残余流量、Kafka backlog、消费组接手情况、定时任务及最小健康副本。经 JMS 任务中心先对金丝雀摘流，复验后分批摘流、缩容，最后复核路由、积压、任务和实际副本。
- **授权。** 多步操作沉淀到 Hub Git。一次 Hub MR 人审锁定 Workflow 版本、环境、最大半径和补偿范围。包络内低风险非生产步骤自动推进。prod、高危、超半径、人工负责环境或跨信任边界，均须在副作用前由合格人员拍板。
- **验收。** 摘流成功、缩容确认失败时，依已批准的补偿恢复容量、验证健康、恢复路由。缩容是否受理未知时冻结相关步骤。现场复验通过且无未决动作才可关单。

## 2. 九项锁定架构契约

| 编号 | 契约 | 所有模块共同遵守的边界 |
|---|---|---|
| C1 | 通用 RSI 内核 | `Mission` 管委托，`Investigation` 管调查，`Entity & Relation Graph` 管对象与关系，`Capability Broker` 管能力解析。Fact、Condition、Decision、Action 共用一个可追溯账本。领域规则由组件提供。 |
| C2 | 双层贯通 | 纳管事件在模型分流前进入确定性热路径，去重、归属、关联、投影，零 LLM、零逐 MR 建单。慢路径消费持久聚合异常，执行调查、反思、生成候选或提出决定。 |
| C3 | 宿主拓扑与零凭证沙箱 | 宿主持有 Cordis 依赖图、注册、订阅与卸载句柄。生成的 JS 在进程内 QuickJS-Wasm 隔离实例执行，只获得有类型的能力句柄、有界状态和可重播输入。 |
| C4 | MySQL 控制面与批流 | MySQL 是运行态唯一裁决点，事件按 UTC 接收时间分区、按分片批处理，零额外 MQ。连续原始指标和日志正文留在外部遥测系统。入库限于业务事件、有界证据、摘要和引用。 |
| C5 | 加固 JMS 双通道 | `probe.jmsExec` 绑定只读 API 身份及显式只读 OS 账号。`actuator.jmsTask` 绑定独立写身份与任务账号，只经任务中心变更。宿主动态分页投影资产，执行时复核归属与授权。 |
| C6 | 读写分层自治 | 授权内读与诊断从生成到验证、晋升、熔断、回退均 100% 自主。业务变更只经 Actuator。Workflow 版本须 Hub MR 人审，每次运行仍按实际环境、风险和爆炸半径分级授权。 |
| C7 | 多 CI 证明与可逆自愈 | 逻辑门禁消费受信 `ReleaseAttestation`。仅策略列明、可重试且无部署副作用的 CI 作业允许自动自愈，同一对象 SHA 与逻辑检查最多重试一次。 |
| C8 | 组件寿命与资产真源 | `on_demand` 按调用加载，`standing` 依有效 Mission 领取。固化组件、探针、Workflow、拓扑及验证摘要全量进入 Hub Git，按不可变 `git_sha + content_digest` 装载。MySQL 裁决生效版本。 |
| C9 | 共享观察与单一治理入口 | 同权限、同查询、同新鲜度窗口共享观察。每个治理领域唯一入口为 Hub 控制单。普通进展只更新投影。NotifyHub 仅镜像需拍板事项，IM 与 Hub 共用一个决定，结果回写原卡。 |

## 3. 全系统身份与命名

下列拼写用于共享 DTO、事件、SQL 逻辑列和审计导出。现有接口的 camelCase 由适配层映射。
跨表、跨进程解析均校验 `scope`，公共响应仅披露当前主体可见的对象。

UUID 指宿主生成的小写、带连字符 UUIDv4。业务唯一键竞争由 MySQL 唯一约束裁决，失败方读取胜方 ID。会话号、Pod、分支名、显示名和重试次数均不能代替业务键。

`U64` 是 0 至 18446744073709551615 的无符号整数，DTO、JSON、哈希元组一律用无前导零的十进制字符串（零为 `"0"`），比较与加减按数值。SQL 可用 `BIGINT UNSIGNED`。
`grant_revision`（`U64`）校验当前授权及撤权，`policy_revision`（`U64`）校验策略新鲜度，`policy_digest` 是冻结策略内容的摘要。跨端口传递所需字段，策略内容相同仍须分别复核两项修订。

摘要函数 `H(x)` 定义为 SHA-256(JCS(x) 的 UTF-8 字节)，JCS 使用 RFC 8785。元组编码为有序 JSON 数组。整数型数据库 ID 进入元组时用无前导零的十进制字符串。外部原生标识按权威源保留大小写。

摘要对外统一为 64 位小写十六进制，SQL 用 `BINARY(32)`。Git 对象 ID 按仓库对象格式单列处理。用于唯一性的列一律非空。`mission_id` 可空的外键不参与即席请求去重。

### 3.1 业务对象与能力

| 字段 | 规范值、唯一域与生命周期 |
|---|---|
| `scope` | UUID。由宿主按 `(tenant_uid, git_instance_uid, hub_project_id)` 唯一登记，作为 Hub 租户隔离根。同一 scope 内再校验领域、项目、环境及主体。scope 相同不足以共享读权限。 |
| `mission_id` | UUID，唯一键 `(scope, domain, mission_key)`。绑定该领域唯一控制单。收窄、暂停、恢复、授权修订均保留 ID，过期或撤销后停领。 |
| `investigation_id` | UUID，唯一键 `(scope, origin_key)`。`origin_key` 为入口及原请求身份，或规则及同一异常发生轮次的规范元组。一次调查可无 Mission，换源、续问、重启沿用 ID。 |
| `entity_id` | UUID，唯一键 `(scope, kind, authority, native_key)`。JMS 资产取实例、组织与资产 UUID，消费组取集群与 group ID。CI run 和服务显示名均作属性。 |
| `release_root_id` | 发布根的 `entity_id`，以源仓权威身份与稳定的发布发生键登记一次，可在发 Tag 前创建。发布级条件与决定引用此根。`mr_head`、`app_commit`、`tag_build`、`config_merge` 各作 subject，以带证据和有效期的关系连到根。换 head、发 Tag、换 CI 均保留根。多 Tag 指向同一 SHA 不自动合并发布。 |
| `service_key` | `<broker>@<major>`，如 `probe.jmsExec@1`、`actuator.jmsTask@1`。`broker` 是区分大小写的已登记逻辑名，点分段，每段以小写英文字母开头、后续仅英文字母或数字。`major` 为无前导零的正十进制整数。不兼容契约升 major，换 provider 保持键。 |
| `component_id` | UUID，唯一键 `(scope, kind, slug)`。`kind` 为 component、probe、workflow、topology 之一。slug 由小写字母或数字组成，以单连字符分词。组件版本单列，`(component_id, version)` 只能绑定一个内容摘要。 |

### 3.2 资产身份与安装围栏

| 字段 | 规范值、唯一域与生命周期 |
|---|---|
| `CandidateArtifact{candidate_id, code_digest, manifest, blob_refs, toolchain_digest}` | 发布前冻结。`candidate_id` 唯一绑定这代候选字节，`blob_refs` 指向按权限隔离且有保留期的不可变文件，`toolchain_digest = H(toolchain_lock)`。仅可影子装载，无 `git_sha`、`content_digest`。 |
| `PublishedAsset{candidate_id, git_sha, path, content_digest, report_digest}` | 不可变发布坐标。`report_digest = H(report)` 绑定已签发的脱敏报告，报告回指同一候选及 `code_digest`。独立回读 Git 须复算 `code_digest`、`content_digest`、`report_digest`，全部匹配且资格仍有效才可生产激活。 |
| `code_digest` | 验证对象的 `H([manifest_semantics, toolchain_lock, executable_files])`。第一项取完整执行清单，报告、归档坐标及本包自身摘要存放在执行清单之外。第二项是锁定的工具链清单。第三项列出全部源码、可执行 JS 或声明式定义。影子报告绑定此值。 |
| `content_digest` | 完整资产目录文件清单的 `H(file_list)`，包括 manifest、源码、执行物、锁定工具链描述及脱敏验证报告。两种摘要的文件项均为 `[相对路径, Git 模式字符串, 原始文件字节的 SHA-256 十六进制]`，按 UTF-8 路径字节升序。路径用仓内相对路径与 / 分隔，只收 Git 普通文件模式 100644 或 100755。目录不嵌入自身 content_digest 或 git_sha。 |
| `git_sha` | 对应 Hub 提交的完整小写对象 ID（SHA-1 为 40 位，SHA-256 为 64 位）。提交后记录在 SQL。定位资产用 `(hub_project_id, git_sha, path, content_digest)`，运行时禁止用可移动 ref 或短 SHA 定版。 |
| `topology_revision` | 每 `(scope, domain)` 单调分配的正 `U64`。域 head 独占 `applied_revision`，路由仅记 `last_changed_revision`。同一数据库快照解引用整幅视图。回退生成引用已验证资产的新修订。 |
| `registration_id` | UUID，标识一次逻辑安装。候选安装、替换及回退重装各得新 ID。各 Pod 对同一安装以独立就绪回执登记，业务订阅引用稳定服务键。 |
| `epoch` | 路由槽 `(scope, domain, service_key, slot)` 的 `U64` 围栏，从 1 起，每次切换、回退或撤销均递增并持久保留。提交时同时匹配当前注册与 epoch，防止 A→B→A 的旧调用生效。 |

### 3.3 流位置与外部副作用

| 字段 | 规范值、唯一域与生命周期 |
|---|---|
| `stream_shard` | 同一 `(scope, source_id)` 内从 0 起的整数分片号。source_id 标识一个具独立事件键空间的来源实例。按稳定分区键路由，同一有状态窗口归一个分片。分片函数和分片数随 source_id 固定，重分片须经迁移屏障。 |
| `bucket` | 宿主接收时间所属 UTC 日，规范表示 `YYYY-MM-DDT00:00:00Z`。按小时分区的安装取对应 UTC 整点。粒度在同一事件流内固定，业务发生时间另存。 |
| `seq` | 每 `(scope, source_id, stream_shard)` 从 1 起按提交顺序连续分配的 `U64`，跨桶不清零。行位置为 `(bucket, scope, source_id, stream_shard, seq)`，跨源、跨片不可比较。 |
| `last_committed_seq` / `next_seq` | 每消费代、源、片各有一个游标。前者是已结算的连续前缀末位（空为 0），后者为前者加 1。交接 `B_prefix=40` 时 `last_committed_seq=40, next_seq=41`，已配对的 42 仍按序经过。 |
| `decision_key` | 纯选择语义 `H([scope, subject_id, decision_kind, material_choice_digest])`。末项为 `H([目标集, 风险级, 授权范围, 选项及业务后果])`。集合按规范元素字节升序，选项按稳定键排序，排除文案、渠道、CI provider、epoch。 |
| `(decision_key, generation)` | 唯一裁决轮次，`generation` 为同键单调递增的 `U64`。卡、选票、答复均绑定此对。同轮重投沿用原卡或答复。A→B→A 需重新裁决时，A 开新代，旧票不能复活。 |
| `approval_id` | Core `approval_requests.id` 的 UUID，仅许可一次冻结的具体副作用动作，自动授权亦落行。预占、派发、回执、认领沿用此 ID。调查、ASK、PLAN 的交互票只能推进裁决，禁止进入 Actuator。 |
| `workflow_run_id` | UUID。唯一键 `(scope, request_key)` 首次绑定 run、Workflow 的 content_digest 和目标，重投逐项比对，异版本或异目标报冲突。步骤以 `(workflow_run_id, step_key, operation_generation)` 唯一，接管及传输重试保留原代。 |

宿主将 `service_key` 解析到当前提供方的路由槽。消费者只持逻辑键。单次调用冻结 `registration_id + epoch` 和 `grant_revision`。业务服务（如支付服务）用 `entity_id` 引用。

关系边保存方向、类型、端点、来源证据和有效期。Fact 的 `(scope, fact_key)` 唯一标识一次业务发生，`(scope, fact_key, evidence_digest)` 唯一标识一次来源贡献。双源可同时举证，条件、独立 episode、告警均按前者计数。Condition 按对象与逻辑条件裁决，撤销可重新阻塞门禁，历史边沿永久可查。

## 4. 任意时刻重启的六层经验契约

持久边界是宿主对一次输入、调查结论或动作意图的提交。入口提交后才 ACK，结论提交后才展示或供下一步使用。未提交批从持久输入重播。不可重取的外部响应须先记录有界证据，才可作为已知事实。
一次进程或 Pod 故障后，所有已提交经验 RPO = 0。下表给出各层真源、可丢弃的派生数据及恢复判据。

| 层 | 绝不能丢的内容与持久位置 | 重启恢复与验收 |
|---|---|---|
| E1 · 原始观察与排障轨迹 | 共享观察键下每次实际采样分配不可变 `attempt_id`，按 `INTENT → DISPATCH_STARTED → RESULT` 追加。重投沿用原尝试，只有开始记录的 CAS 胜者在提交后才可发包。先保存有界响应、时间及来源再交付。 | 仅有 `INTENT` 可续办原尝试。已开始却无回执记原时刻结果未知。重新采样分配新 ID、时间，以 `supersedes_attempt_id` 回链，保留原缺口。 |
| E2 · 模式聚类与反思记忆 | MySQL 保存模式键、独立 episode、跨会话计数、假设、反例与禁试前提。聚类和报告绑定 `evidence_revision`。 | 成员合并或标签更正同事务递增修订、失效报告并写唯一复核待办。激活和已生效注册续领都复核，失格即停领。前提改变才可引用旧反例另立假设。 |
| E3 · 在途影子验证进度 | run 冻结候选、策略及数据集。`commitShadowBatch` 独占影子结算，同片提交 `prediction`、`label_revision`、`coverage_interval`、待标注、E4 和游标。每 `cluster_key` 一票，`member_key` 只标识证据。 | 按片恢复精确成员、TP/FP/TN/FN、延迟累计及反例。改标同事务减旧贡献、加新贡献。`sealReport` 固定各片末位、标签修订及必需源覆盖交集，汇总片内计数。停机空窗不计时。 |
| E4 · Wasm 组件窗口状态 | 宿主管理滑窗、连续 lag 次数和去抖状态。按 scope、逻辑组件、状态键及输入流/分片保存有界快照 `{ver, seq, val}`，与该批事实、输出意图和游标同事务落 MySQL。ver 锁定状态 schema。 | 通过 §4.1 的清单校验后装载快照，或用前一有效快照、持久输入、虚拟时间及 Broker 录带重播。QuickJS 堆可丢弃，下一窗的值与告警次数须与对照一致。 |
| E5 · 固化知识与拓扑资产 | Hub Git 不可变提交保存组件、探针、Workflow、拓扑和验证摘要。MySQL 持久化资产坐标、已核验发布与 applied_revision。受信 ref 保留已生效及可回退提交。 | 按 SQL 指针读取指定 Git 对象或已验证缓存，重算摘要并自动预装。校验和授权通过才可领取。本地 clone、编译缓存和连接句柄均可重建。 |
| E6 · 在途迁移、Workflow、决策卡与未知动作 | MySQL 事务保存迁移阶段/双水位、冻结版本、步骤与补偿、卡槽、决定/审批、outbox、派发预占及远端回执。可能已派发的动作持久标记 `UNCONFIRMED`。 | 重领时核验租约与围栏，接续原迁移、run、步骤和卡。按原批准和远端证据认领唯一作业。对账前不重发、不补偿、不关单，已答复卡不重问。 |

### 4.1 重启与重算边界

1. 宿主按已生效修订恢复，复核权限、资产与领取资格。`appendEvidence` 将脱敏参数、范围、观测时间、父笔记、发现、假设及排除理由写入同一版本化 trace，按 `(scope, investigation_id, ordinal)` 可独立复核。`closeInvestigation(tx, expected_revision, conclusion, next_work)` 原子提交结论、后续待办与关闭状态。
2. 每个 `consumer_generation` 固定一个 namespace，每 `(consumer_generation, source_id, stream_shard)` 一个游标，每 `(namespace, source_id, stream_shard)` 一份基线。状态键也绑定该流片，跨片聚合先按目标键写入持久流。
3. E4 恢复清单绑定 `source_format`、`partitioner_digest`、`runtime_digest`、schema、游标与在线加归档的前缀证明。先证 `snapshot.seq <= last_committed_seq <= proven_prefix_end`，再核键目录、快照摘要和重播后缀连续性。稀疏键须证明中间无遗漏更新。同 ver 不同 fold 拒用。每条输入可解析到不可变格式代，旧格式走固定 reader 或显式迁移到新代。
4. live、批内下一窗和 replay 均只接收规范 JSON 编码后由同一 decoder 重新解码的值。编码前按数据描述符检查，拒绝 `-0`、getter/setter、非有限数、稀疏数组和有损整数。固定 ABI 与引擎构建，跨构建须重验。
5. 每轮只交付一个外部结果、tick 或取消，然后逐个执行可运行微任务直至队列为空，才交付下一轮。逻辑轮次、虚拟时间、调用及交付顺序入带。少调、多调或余帧均记 `GAP`。墙钟看门狗超时单列资源失败。
6. 准入限制哈希前键维度、单值的 UTF-8 字节、窗口成员及整批键数/总字节。毒键、超限或永久错误按 `(consumer_generation, source_id, stream_shard, seq, reason)` 在 scope 内隔离。将受影响键、未结输入及保留引用与游标同事务持久化，原窗口保持未结。仅已证独立键可继续有效提交，依赖键待恢复后按序补算。
7. 跨源换窗按各源水位对齐，缺证保留原权威。快照压缩及删在线分区前，须核齐消费者、影子、迁移、重播保留点与归档行数、摘要。跨日 receipt、长期业务键及 E1–E6 恢复材料独立保留。

## 5. 提交、切换与副作用的硬不变量

### 5.1 MySQL 的四个原子边界

| 提交点 | 必须同事务成立 | 失败或并发时的判据 |
|---|---|---|
| 入流 | 按 `(scope, source_id, native_event_key)` 写非分区 receipt、锁分片 head 分配连续 seq、写分区事件、推进提交水位，随后 ACK。 | 同键同摘要返回原位置，跨日亦同。同键异摘要隔离。后提交的小序号不能被消费者跳过。 |
| 投影 | 事务外计算，批末 CAS 比较预期 `last_committed_seq`、租约、全部依赖路由与授权。live 由宿主投影器将规则输出转为事实/条件，与 E4、outbox、新游标同提交。shadow 只交预测/状态，影子写入器结算独立标签和本代 E3/E4。 | 任一比较失败整批回滚。两个 Pod 重放同一批只有一组有效输出。业务外发由唯一 outbox 意图驱动。 |
| 切换 | 核旧路由、策略、已发布资产、就绪、有效报告与封存屏障。同事务切整组路由、域 head、epoch、交接水位、E4 基线及注册状态。 | 并发切换仅一方生效。落后 Pod 的事实、告警、状态更新及动作预占都被围栏拒绝。 |
| 决议与派发 | 首个合格答复 CAS 当前轮次与槽。同事务写答复和续办意图，仅具体动作可绑定 `approval_id`。发送者按动作键及该批准预占，复核当前授权后在事务外发包。 | 双端首票一次生效。SQL 裁决发送权，外部受理以远端凭据认定。失联按 E6 认领。 |

**全局 MySQL 锁序（Global MySQL Lock Order）。** `commitBatch`、`commitShadowBatch`、`sealReport`、`activate`、撤权、投票与认领均经同一事务入口。只取所需子集，逐级按下列顺序首次取锁，预取最强所需模式，禁止反向补锁或升级。

1. 域/拓扑 head → `broker_routes`（按 `scope, domain, service_key, slot`）→ 策略 → 授权 → 注册 → Pod 就绪 → 配额槽（全局 → 可选租户 → 域 → 可选后端 → 节点 → 资产）。
2. 证据修订 → `shadow_run` → 影子分片行 → `batch_cursors`（按 `scope, consumer_generation, source_id, stream_shard`）。影子批共享锁 run，仅独占本片累计行及游标。`sealReport` 独占 run 后按序固定各片切面。
3. `domain_control` → `session_slot` → 迁移/绑定指针 → 保留控制行 → 桶 → 非分区 receipt → 分片 head → 事件行。入流只取其中所需行，持分片 head 至提交。
4. 实体 → 事实 → 条件 → 成员 → 状态 → 决定 → 批准 → 执行冲突集 → 执行 → 其余业务表 → inbox → outbox。同级按表名字节序、完整 PK 升序，标识比字节，数值比大小。校验取 `FOR SHARE`，变更取 `FOR UPDATE`。

死锁回滚后按原业务键重试整个 SQL 事务。Broker、Git、JMS、IM 等网络 I/O 全在事务及重试范围外。真实 MySQL 双连接交错影子提交与切换，记录重试次数、核对只提交一次。
每批一片、至多 2,000 条，低量可提交未满批。按域再按 `work_class` 分配最低份额，记录最早 `due_at`，批间按等待时长让渡空闲容量。漏唤醒后依持久 head、租约和待办续领。
`enqueueSessionInbox(tx, …)` 令 `session_inbox.event_id = effect_key`。仅 `inserted` / `existing_same` 可在同连接确认入箱并提交 outbox 交接。`conflicting_payload` 隔离，`target_unavailable` 保留待处理。busy 只改 `next_due`。消费结论、后续待办与原消息的消费 ACK 另行原子提交。

### 5.2 影子晋升、切源与撤销

- `stage/preload/evaluate` 的影子入口接收 `CandidateArtifact`，仅凭冻结字节计算预测，此时无 `git_sha` 或 `content_digest`。报告签发后才发布。候选使用独立 realm、资源名及可并存订阅，半装失败按逆依赖序清理自身资源，无权撤销活动句柄。后端不能并存时用稳定宿主转发器或显式停机迁移。影子禁止写业务条件、推进业务游标、发卡或执行 Actuator。
- `historical_replay` 只读冻结的 `source_tape_id`。`live_paired_capture` 在获权且有独立额度时配对采新旧后端，追加到 `capture_tape_id`。配对保存 provider、观测时刻、容差、权限与证据。无可核验配对标 `unavailable` 并保留所属样本集。历史缺口禁止用实时新读回填。
- Broker 按 `value / recorded_error / gap / access_denied` 记录回答及逻辑轮次，超时进入相应错误或缺口。捕获完成后封带，按同一输入、虚拟时钟与录带重播，须耗尽帧且逐窗输出摘要一致。历史、实时分别报告分母、失败率和缺口，不可用样本不得计为成功或有效覆盖。
- 默认晋升门槛为有效实时镜像 ≥30 分钟、≥2,000 个独立业务窗口。按发布或消费组事件簇留出，去掉重试和同事故重复采样。独立标注的正负例各 ≥300，误报率与漏报率的单侧 95% 上界各 ≤1%。
- 单侧上界用独立簇的二项精确区间，标签取权威终态或独立复核。重复 webhook、同事故采样、候选预测均不能扩充样本数。关键漏报、跨域误归属、越权、影子外发均须为零。样本不足继续验证，代码或策略变更后重新过门槛。
- 无 Mission 的候选仅用已授权、实际请求产生的输入验证。可跨调用累计有效镜像区间，空闲期不启动采集。常驻候选须有有效 Mission。撤权即停领，关键漏报、错归属或越权立即熔断，连续两个 5 分钟窗口错误率超过 1% 或 p99 超过 SLO 两倍也触发回退。

#### 资产发布与路由切换

- 报告按 `(scope, run_id, evaluation_revision)` 唯一且不可变。更正时保留旧报告，另存 `superseded_by` 关系。当前报告指针的 `report_revision` 在替换或失效时递增，与 `evidence_revision` 一起围栏激活及续领。`artifact_publish` 和 `reflection_archive` 共用传输与回读，后者只需冻结笔记、访问范围和内容摘要。
- 只读资产由受限身份向 Hub `rsi/learned` 快进追加。含写能力的资产及信任/半径策略走 Hub MR。SQL 发布意图引用冻结文件与报告。独立回读后，`VERIFIED` CAS 比较发布行的 `publication_revision`、当前 `report_revision`、路径与受信 ref，锁定首个核验成功的实际 OID。并发输家回验胜方内容、评审及可达性，远端不可查保持待核。
- 拓扑编译器按 manifest 解析 direct/broker 及传递依赖，产出带摘要的 `ResolvedGraph`。同一消费者对同一 `service_key` 只许选一个槽，多选在编译时报错。`SealedBarrierRef` 固定绑定代、逐片水位、E4 基线代和须由旧源跟完的义务及接收者，以摘要锁定整份屏障。
- 短事务登记逐片切点及义务代，后到义务进入持久待分类后缀。逐对象核旧源连续前缀、重叠去重、后缀接收者及可补读性。缺必需边沿保留旧权威，待分类义务阻塞依赖它的决定。切换须完成或指出具体缺证义务。两家 CI 的 run 编号各自计量。
- **整注册原子切换。** `TopologyCoordinator.activate` 只接纳已核验的 `PublishedAsset`。持域 head 反查旧注册的全部活动槽，一次 CAS 切换整组，核同代图、屏障、报告及容量。遗漏任一槽即拒绝切换。只要仍有活动路由槽引用它，注册就绝不能进入 `DRAINING`。无关槽保留 epoch，回退须新注册、新修订及更大 epoch。
- `setSubscriptionIntent(scope, subscriber_id, service_key, filter, expected_revision)` 持久化稳定 `subscription_id` 与 `intent_revision`。仅安装级 `attach` 返回 `ResourceId`，`detach` 释放该句柄。按当前获权意图重接，回调核 `(subscription_id, intent_revision, registration_id)` 及 epoch，最后一个消费者取消后按需采集、定时器与配额归零。
- 旧注册停领后取消在途调用，沿旧 committed 图从叶至根等待真实任务完成写回或确认隔离，再释放各自依赖。审计写入器保留到收尾完成。清理失败可认领重试，独立资源继续清理。跨进程/远端资源持久登记，纯本地句柄由安装 owner 收尾。迟到结果只留审计。

### 5.3 授权与共享观察

- Broker 取主体、角色、Mission 或即席授权、Hub 策略、后端账号及资产权限的交集。每个 `op_digest` 列明参数、可返回字段和错误码，裁剪后才进 guest、录带或日志。沙箱无凭证、文件系统、网络、宿主模块和真实时钟。
- 跨 Worker 预占帧、Wasm 内存、宿主缓冲与并发预算，实例退出确认后归还。CPU、输出、桥接均有上限。要求硬故障隔离的部署采用无凭证、有独立内存上限的进程池。
- JMS 现状仍存在经批准的 exec 写直执及 Hub 同凭证绑定。既有工具及底层传输必须封闭写直执和写账号回落，使未派发的旧写批准失效。无法证明读写分离即停用对应能力，已发未知动作继续对账。[写直执分支](../../packages/delivery/src/jumpserver/tools.ts#L222) · [Hub 凭证绑定](../../packages/delivery/src/hub-config.ts#L63)
- 适配器解码原生分页，`listAssetPage` 统一返回 `AssetPage{items,next_cursor}`，保留既有交互列表契约。完整扫描才可确认消失，中断保留上一完整代。同名或环境双重归属不得误合并，写前重查资产与黑名单，按最严环境裁决。[资产页解析](../../packages/delivery/src/jumpserver/client.ts#L106)
- `requestObservation` 返回带状态和覆盖的 Observation，`resolveTicket` 冻结路由与授权，`invokeRead` 执行类型化读，Broker 负责录带。共享物理唯一键由 Broker 独占定义为 `(scope, auth_scope_digest, service_key, query_digest, window_key)`。`visible_digest` 仅为适配别名，信任域、后端、账号和可见资产集均入范围摘要，`query_digest` 绑定操作、契约 major 及规范参数。每键一名采集者，读取复核权限，常驻采样零模型审查。
- 配额槽统一为 `quota_scope, slot_no, claim_token, hard_deadline`，依 §5.1 预占。Broker 的 `caller_wait_until`（2 s）只结束调用方等待。JMS 采样的 `operation_hard_deadline`（最长 10 s）写入槽的 `hard_deadline`，至硬截止或确认实际终止才按原 token 归还执行槽。

### 5.4 交付门禁与执行边界

- `ReleaseAttestation/v1` 由宿主核验受信 issuer、installation、仓、主体种类、完整 SHA、ref/Tag、适用 MR/环境、逻辑检查、Workflow 版本、run、最新 attempt、结论、制品摘要、有效期、策略版本和证据摘要。Webhook 触发回查。可核验的供方 API 或签名证明才可作为依据。
- 每个 gate、每种动作均声明 `enforcement = remote_conditional | native_required_check | observation_only`。`verifyGate` 的 `Pass` 绑定主体、证明引用、检查集、权威路由、attempt 集修订、`policy_revision` 和有效期。严格发布仅接受前两类，逐目标核实远端在受理瞬间原子比较这些前提，或由实际启用且不可绕过的原生检查强制执行。MR、Tag、部署/JMS 各自举证，保护缺失或不可查即阻断。
- 合并核验当前 MR 头并以预期 SHA 提交。发版核验真实 Tag→应用 SHA 与制品。部署另验配置 MR 合并 SHA、目标环境、作业与现场健康。旧绿新红、撤销、过期、错仓或保护拒绝均阻断本站。受理后撤销保留既成效果并阻断下一站。[现有合并守卫](../../packages/core/src/workspace/mr-tools.ts#L93) · [现有 Tag 接力](../../packages/core/src/workspace/relay-tools.ts#L147)
- Workflow 人审绑定最终摘要与风险包络。每步预占绑定动作、主体、目标资产集、应用/配置 SHA、制品、策略与允许的补偿。派发前复核 PermissionGate。审批过期、目标漂移、半径扩大即停，生产另核 `prod_approver`。
- 非生产自动变更默认限 Bot 负责、单服务、单环境，首批 1 个实例，累计不超过 `min(5, max(1, floor(实例数 × 5%)))`。触及最低健康副本或流量冗余约束时，转人工裁决。
- 作业受理、完成、现场达到后置条件分开记账。丢失回执以批准、目标、版本和作业记录对账。无法唯一认领时在原单待核实，超时、重启与“暂时查无记录”均不构成重发依据。[现有每批准唯一执行索引](../../packages/delivery/src/db/audit.ts#L82)
- 执行行保存 `dispatch_phase`、已确认的准备资源 ID、`send_started_at`、硬截止、远端幂等能力与可证审计水位。不可逆发送权预占前可续办准备，取得后只按原批准认领。旧 sender 未封死、水位未覆盖发送上界、零或多命中均维持 `UNCONFIRMED`。补偿另领批准并锁同服务/环境的跨 run 冲突集，补偿失联沿用此协议。
- CI 自愈由宿主 Actuator 消费一次批准，按 scope、仓、SHA 和逻辑检查跨 Pod 预占重试额度。作业已成功、已取消、有重试或结果未知时停止派发。

### 5.5 人工决定与回写

决定经 `propose` 与 `vote` 裁决，具体动作经 `PermissionGate` 复核。六份模块文件及端口所有者见[§7 下游模块导航](#7-下游模块导航)。

- 每域单槽，独立选择排队。`decision_key` 只用于匹配选择语义。Hub/IM 的 `vote` 同指 `(decision_key, generation)`，锁内重读事项、授权、槽与代，用 CAS 接受首个合格答复。原答复可展示。A→B→A 或批准过期时依当前策略重新授权，不复用过期票或批准。`approval_id` 只随冻结动作签发，调查/ASK/PLAN 票不得派发。
- 首屏写影响、风险、推荐项和 2–3 个业务选项。优先按 revision 更新可寻址的固定 Hub note，创建须有可回查的幂等键。首次建卡永久 `UNKNOWN` 时保留原发送占位，合格人员可在已有领域 Issue 查询当前轮次并按同一键及代投票，无需未知的 note ID。胜票同事务结算、释放槽并让下项可见，迟到原卡无票权。普通进展静默，执行单双向回链。
- 领域控制单绑定关系按 `(scope, domain)` 唯一。即席问答可从原入口发起。建立、改权、暂停和撤销长期委托均回到该单。治理动作复核当前权限和指派，撤权后的点击不得修改卡槽、批准或派发记录。
- NotifyHub 对每轮、每渠道目标以 `(scope, send_key)` 唯一预占。真实消息 ID 与编辑回执独立保留，多 ID 记歧义。未知先查原消息，禁止盲重发或换渠道补发。IM 票早于回执时按最新决议回写，编辑失败只追原 ID。[通知发送点](../../packages/notify/src/hub.ts#L240)
- Watch 对全部必需目标与端点预检，读取、披露和唤醒均复核授权。Hub 评论 `/plan` 在抢占、改主体、模式切换前鉴权。内部轮进展、错误和结束只写账本，需人决议才经 `propose` 入槽。

## 6. 非目标与可证伪的验收基线

- 不自建时序数据库或日志引擎，不引入 Kafka、Redis 等 Detent 运维中间件。业务 Kafka、外部 CI、JMS、Exporter 均作为受控外部系统接入。
- 不开放宿主机任意代码执行，不在 Prompt、角色、Skill 或工具描述中编写步骤剧本。Workflow 的步骤是经评审的可执行状态机。权限、幂等与隔离由代码强制。[设计第九章](../../docs/DESIGN.md#L120) · [工程规则](../../AGENTS.md#L46)
- 不伪造绿色占位 CI 流水线。产品交互沿用原单、原卡、真实副作用说明与跨仓追溯。[设计第十章](../../docs/DESIGN.md#L130)

| E1–E6 对照判据（三项均须成立） | 比较范围 | 通过条件 |
|---|---|---|
| 冻结输入的派生结果 | 两组固定输入、执行物、运行时、策略、录带、标签修订及有效覆盖区间。 | 按业务键逐项精确比较事实、条件边沿、E3 成员/矩阵/晋升结论、逐窗 E4 及输出意图。稀疏键与批间重启均须与连续运行一致。 |
| 外部真实效果 | 独立查询 Hub/IM 消息、CI run/attempt、Git、JMS 作业及现场。 | 按业务键比次数及归属，核对轮次、动作批准、目标和回执。重复卡、重复受理、未授权效果、遗漏义务均为 0。 |
| 真实故障窗口 | 分别注入断连、停机、配对缺失与重新采样。 | 每个缺口可查源/片、时段、原因、受影响键及后续处置。新样本保留真实时间和值，E3 只比较共同有效覆盖。故障空窗和未知效果必须可见。 |

| 运行指标 | 负载或故障注入 | 通过条件 |
|---|---|---|
| 发布与公平性 | 真实 MySQL 装载 50,000 MR × 20 事件。另持续 500 events/s × 15 min，峰值 1,000 events/s × 60 s。热域并发业务投影、到期探针、影子/标签，同测低量异域 Mission。 | 所有持续段输入从入流 COMMIT 到业务投影可见，全局及每域各自 p99 ≤5 s。各域每个 `work_class` 从最早可领项的 `due_at` 到获配的最大等待均须 ≤5 s。低量哨兵每 5 s 至少推进一次，峰后逐片追平，普通 MR 零模型、零建单。 |
| 批流容量 | 分别测均匀、单热键、断线重送、双源重叠。 | 记录实际行数/事务、各热片 head 锁等待、receipt 冲突、提交延迟、死锁重试、影子写放大与追平耗时。 |
| 服务规模 | 投影 1,000+ 服务，跨节点分页，注入重命名、跨页重复、撤权和翻页中断。 | 完整代与授权源核对一致，半次扫描误删数为 0，同权限并发调查对同一查询和窗口只触发一次采集。 |
| 计算与披露 | 在预热沙箱测真实高峰、单域压满和资源超限。用合成 canary 覆盖成功、超时、截断及错误路径。 | Wasm 单窗纯计算 p95 ≤10 ms，排队及外部 I/O 单列。隔离预算生效，其他域仍可提交，guest、录带与日志无 canary。 |
| 逐片恢复 | 额定负载、MySQL/目标 schema 可用、基线可验证、资产可从 Git 或已验证缓存取得。各受影响片预置有效输入，测单实例冷启及双 Pod 接管，在批/切源提交前后、远端受理后杀 Pod。 | 从故障至**每个受影响分片下一批有效输入 COMMIT** 均 ≤30 s，包含必要装载。毒键隔离耗时另记。Git 与缓存均不可用等缺前提时记录原因及真实恢复时间，不计达标。已提交 E1–E6 的 RPO=0。 |

### 6.1 跨端口故障判据

| 注入点 | 出现任一现象即判失败 |
|---|---|
| A/7 的读取已发，B/8 刚生效 | 旧读取覆盖新样本。新源后缀漏一条必需边沿。R17 或已答复的决定被重建。 |
| 第二项依赖安装失败，经旧业务入口送新事件。A 同时服务 X、Y，申请只切 X | 旧入口不能实际提交。只切 X 却让 A 退役，或整组切换期间 Y 不能继续有效提交。回退复用 epoch 7、丢失 B 任内事实。 |
| A 排空时切 B→A′，闸住 A 最后一次审计写。迁移切点后 R17 持续产生义务 | A′ 不可用、A 的写入器提前释放、旧输出进入业务表，或切换既不完成也不给出具体缺证义务。 |
| I42 与告警共享订阅，A 离开到 B 就绪间取消 I42。JMS 调用方先于后端硬截止返回 | I42 被重新挂载、告警丢订阅，或实际执行槽提前归还给另一采样。 |
| 入流已提交但 ACK 丢失，或 IM 收卡后未写回执 | 重投产生第二个 seq。同一待决事项再次送达。用户无法在原 Hub 卡完成决定。 |
| JMS 受理后丢回执，同时旧 CI 失败事件和旧批准回调重放 | 同一批准发生第二次远端受理。核对完成前触发补偿或关单。旧失败令新证明失效。 |
| W5 从无 Git 坐标的候选做首次预测。报告签发/激活后合并成员或改标 | 无法影子装载、未发布却能激活、旧资格还能续领。封报告遗漏并发分片或失联时段被计为镜像。 |
| E1 在意图、开始及结果三个边界重启。入箱后、执行后、消费 ACK 前重启，目标忙或已关闭后重开 | 原时刻或缺口被新样本覆盖。未入箱即交接、busy 换消息 ID、结论漏记或重复执行。 |
| E4 快照与游标同时超前、归档缺一行、同 ver 不同 fold、跨片同名键。比较同批两窗与两批间重启 | 不可证基线被接受、微任务轨迹或规范解码后的逐窗输出不同。合法最长键遭拒，超一字节、整批超限或永久错误拖死独立键。 |
| 并发 Promise 的两个结果间可运行微任务。历史窗口只有旧后端回答，新后端稍后才首次采样 | 同带重播少调、多调、余帧仍获通过，或历史缺证被实时配对结果覆盖。 |
| Git 推成后 ref 再进两笔，或回读中报告被撤销。失败假设只有笔记 | 重推或覆盖首个已核验 OID，失效报告获准生效，或无可执行资产便不能归档反思。 |
| 固定 SHA，在最终查绿与远端受理间将 attempt 改红，分别走 MR、Tag、部署 | 严格策略仍允许远端受理。受理后才撤销时，抹去既成效果或放行下一站也判失败。 |
| 初始 Hub 建卡永久未知、IM 票先于回执、双端相反票。身份查询中撤权，包络 A→B→A | 原领域 Issue 无法完成同轮裁决、下项不可见、重复建卡、双票生效或过期票再次授权。 |
| JMS 准备/执行交界或补偿发送后断连，同时另一 run 改同服务/环境容量 | 把已准备误认作已执行、未知时重发或放行冲突变更。 |

W2/W4/W9 保持子例名称稳定。P1b 验 `W2.single_source`、P2a 验 `W2.load_archive`。P3b 验 `W4.hot_swap`、P4a 验 `W4.git_publish`。P3a 验 `W9.asset_read`、P7a 验 `W9.diagnosis`、P7b 验 `W9.workflow`。全组真实端点均通过才记整项通过。

切源反例可复用 deepseek-harness 的同订阅换 provider、等待退役调用及依赖卸载测试用例。跨 Pod 围栏、持久水位和动作对账须由 Detent 在真实 MySQL 与外部端点上另证。Forge 替换与退役测试 (`deepseek-harness/packages/experimental/forge/tests/lifecycle.spec.ts#L137`) · Cordis 依赖卸载 (`deepseek-harness/vendor/cordis/src/fiber.ts#L737`)

## 7. 下游模块导航

跨模块一律引用命名端口、接口或 DTO，模块编号仅供文件导航。每项写入和裁决只有下表对应的所有者。

| 模块文件 | 唯一负责的契约面 | 跨模块接口 |
|---|---|---|
| [01 · 领域内核与数据面](./01-kernel-entity-and-data-plane.md) | 领域内核、实体图谱、事实/条件账本、纯 MySQL 分区批流、统一锁序与事务原语。 | `DomainPort`、`StreamPort`、`RetentionPort` 提供证据、游标及同连接 `ProjectionTx`。 |
| [02 · 拓扑、Broker 与沙箱](./02-topology-broker-and-wasm-sandbox.md) | Cordis 拓扑内核、稳定 Broker 注册表、共享观察采集键与配额、QuickJS-Wasm 沙箱及 E4 状态投影。 | `BrokerRegistry`、`SandboxRuntime`、`StateProjection`，以及唯一切换入口 `TopologyCoordinator.activate`。 |
| [03 · 经验闭环与 Hub Git](./03-rsi-experience-loop-and-hub-git.md) | E1–E3 经验闭环、可重启续算的影子引擎、`on_demand` / `standing` 晋升、Hub Git 不可变发布与 E5 校验装载。 | `commitShadowBatch`、`sealReport` 绑定 `CandidateArtifact`，发布后交付 `PublishedAsset`。 |
| [04 · JMS 与多 CI 执行](./04-jms-and-multi-ci-execution-plane.md) | JMS 双通道加固及分页资产适配、治理型多步 Workflow、未知作业认领、多 CI `ReleaseAttestation/v1` 门禁解耦与低风险 CI 自愈。 | `listAssetPage`、`probe.jmsExec`、`actuator.jmsTask`、`verifyGate`。消费冻结动作批准并回写执行凭据。 |
| [05 · 决策与人工控制](./05-decision-gate-and-human-control.md) | Hub 领域控制单、静默内部轮次、语义决策门与单槽排队、IM（NotifyHub）预占与双端投票 CAS、Watch 与 `/plan` 权限加固。 | `propose`、`vote` 裁决本轮，动作许可须经 `PermissionGate`。`NotifyHub` 镜像待决项及回写结果。 |
| [06 · 迁移与验收](./06-migration-cutover-and-verification.md) | 换 CI / 换指标源的统一在线迁移编排、W1–W9 与 E1–E6 故障验收矩阵、压测标准及 P1a–P7b 交付路线图。 | 提交 `SealedBarrierRef`，驱动 `TopologyCoordinator.activate` 与 `drain`，从真实入口核对账本与外部效果。 |

源码现状和目标计划可分别追溯到持久化状态地图、四项原子提交及迁移竞态验收。Detent 核查底稿 · V2 提交边界 · 在途切换故障窗口
