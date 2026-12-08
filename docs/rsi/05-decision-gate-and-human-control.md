# 05 · 共享观察、Hub 领域控制单与双端决策门

每日 5 万个 MR 的状态变化进入事实账本。一个领域只绑定一张 Hub 控制单。只有需要人选择、且现有答复不能解决的事项占用卡槽。Hub 与 IM 指向同一项决定，任何渠道先取得有效答复，都由同一个 MySQL 事务裁决。

## 1. 跨模块接入契约

05 拥有领域治理、决策轮次、动作授权和 NotifyHub。01 提供领域账本及同连接事务，02 提供拓扑、Broker、沙箱与 E4，03 负责经验、影子与 Git 核验，04 负责 JMS、Workflow 和 CI 的执行与对账。06 编排迁移并从真实入口验收。[模块边界](./00-requirements-and-invariants.md#L240)

| 来源 → 接收者 | 交付数据 | 接收方承诺 |
|---|---|---|
| `DomainPort / StreamPort`（01）↔ 领域控制单 | scope、mission_id、investigation_id、entity_id、授权及事实/条件修订 | 原业务身份、输入位置与租约贯穿换源。控制单核治理授权，DomainPort 以 revision CAS 提交委托。 |
| 经验发布（03）→ `SandboxRuntime / TopologyCoordinator`（02） | 影子接收 CandidateArtifact 及 code_digest。生产只接收 VERIFIED 的 PublishedAsset 及其 git_sha、content_digest | 对同一 component_id 验有效报告、证据修订及容量，按 topology_revision、registration_id、epoch 激活。读授权内晋升静默。 |
| `verifyGate`（04）→ 账本及 `propose` | ReleaseAttestation/v1、应用/配置 SHA、制品、逻辑检查、阻断事实及实质选择 | 04 核最新 attempt、撤销和逐目标强制条件。换 CI 保留 release_root_id，人工答复不能越过发布或部署门禁。 |
| Workflow（04）→ `propose / vote / PermissionGate`（05）→ Actuator（04） | workflow_run_id、步骤、目标、风险及效果 → 本轮答复，仅具体动作携 approval_id | 执行面预占批准，在派发前复核授权，回写作业与现场结果。NotifyHub 按原消息 ID 同步，迁移验收（06）核对真实效果。 |

命名、H、非空唯一键沿用 00 §3。H 对 JCS 的 UTF-8 字节取 SHA-256，摘要存 BINARY(32)。所有查询、关联、缓存、外部坐标先限定 scope，再验证主体的领域、项目、资产与环境授权。 `U64` 对外用无前导零的十进制字符串。`grant_revision` 围栏撤权，`policy_revision` 围栏策略变化，`policy_digest` 绑定冻结内容。

## 2. Shared Observation Plane · 一次取证、按权限复用

业务入口调用 `requestObservation(grant, service_key, query, freshness)` 取得带状态和覆盖的 Observation。`BrokerRegistry.resolveTicket` 冻结路由、`registration_id + epoch` 与授权，`invokeRead(ticket, params)` 返回 `TapedAnswer`，Broker 裁剪答案并录带。JMS 与 CI 的只读 provider 由执行面（04）注册。

| MySQL 表或键 | 字段与约束 |
|---|---|
| `rsi_observations` | 复用 Broker（02）定义的物理键 `U(scope, auth_scope_digest, service_key, query_digest, window_key)`，PK `(scope,observation_id)`。保存当前尝试引用、授权/路由、可见结果和覆盖、新鲜度、领取状态及 next_due。`visible_digest` 仅为适配别名。 |
| `auth_scope_digest` | H([信任域、后端实例、API/OS 账号身份、有效角色/操作与可见字段、规范化可见资产/项目/环境集、授权策略版本])。取主体、Mission 或即席授权、Hub、后端权限交集。权限等价的两个主体才可共用 |
| `service_key, query_digest` | 登记的 `<broker>@<major>` 按大小写匹配。query_digest 固定操作及契约 major、目标 entity_id 集、规范参数、单位、窗口统计与缺数语义。集合按规范字节排序。 |
| `window_key` | 编码新鲜度策略、窗口宽度和 UTC 对齐的半开区间 [start,end)。查询数据所属时间另存。实时与历史窗口、不同新鲜度要求分别建键 |
| `rsi_probe_slots(quota_scope, slot_no, claim_token, hard_deadline)` | PK `(quota_scope,slot_no)`，按全局 → 可选租户 → 域 → 可选后端 → 节点 → 资产的顺序预占所需槽。仅原 token 可归还。 |

共享键绑定观察，新旧尝试各有不可变 `attempt_id`。Broker 保存每次尝试的开始、结束、结果/缺口。调查通过 `DomainPort.appendEvidence` 将阶段及证据引用记入版本化 `rsi_investigation_trace`。同一窗口复用已获权的观察，不覆盖历史尝试。

返回 `{observation_id, observed_at, valid_until, status, value, coverage, evidence_refs}`。覆盖按可见请求目标给出已观测与缺数原因。内部 lease_owner、订阅者、原始后端输出及其他调用者的 Mission 对用户不可见。

1. 授权通过后构造键，首次 INSERT 持久占位为 DUE。命中 READY 时重验当前读权限、结果有效期和注册/epoch 后交付。其余请求者等候同一 observation_id，超时返回待取证与覆盖缺口。
2. 到期由单一领取者依 00 §5.1 取所需锁、预占配额，创建 `attempt_id` 并持久记录 `INTENT`。重投沿用原尝试。以当前 token/授权 CAS 追加 `DISPATCH_STARTED`，唯有开始记录的胜者提交后可调用 `invokeRead`。
3. `caller_wait_until`（2 s）只结束调用方等待。JMS 的 `operation_hard_deadline`（最长 10 s）写入槽的 hard_deadline。仅实际执行终止有据或后端强制硬截止到达，才按原 token 释放。失租、HTTP 超时及跟随者退出均不释放执行额度。
4. 在结果事务中核尝试、token、grant_revision、registration_id 与 epoch。先持久化有界 `RESULT`、时刻与 E1 引用，再使 READY 对获权者可见。仅有 INTENT 可接续原尝试。有开始而无回执，保留原时刻的未知结果。允许重采时另建 ID/时间，以 `supersedes_attempt_id` 指回原次。失效的迟到答复仅留审计，缺数保持未知。
5. 撤权使旧 grant 停领、旧票据停读。行 ID、当前观察、证据回链与缓存命中均再次过同一权限过滤。先按可见实体裁剪图的两端，再计数、分页和生成摘要。拒绝响应不暴露存在性、名称、边、原始输出或他域数量。
6. 主体私有结果只在原入口私域可见。Hub 评论、群卡和 `/status` 的内容按读者与发布目标受众共同可见范围生成。无法证明受众权限时仅给无敏感信息的入口，由宿主鉴权后展示详情。

常驻采样只执行已核验操作和类型化参数，每样本零模型/零 Jev。执行面绑定显式只读 JMS API 与 OS 账号。独立写身份只经任务中心派发。`listAssetPage` 返回 `AssetPage{items,next_cursor}`，账本按权威资产身份解析 entity_id，去掉跨页重复，同名异资产分开，完整扫描代才可确认消失。撤权立即裁剪。

跨源订阅经 `setSubscriptionIntent(scope, subscriber_id, service_key, filter, expected_revision)` 持久化 subscription_id/intent_revision。仅安装级 `attach` 返回 ResourceId，`detach` 释放句柄。重启或 provider 返回时按现行获权意图重算，回调验 `(subscription_id,intent_revision,registration_id)` 及 epoch。I42 取消后只重挂仍有效的告警。最后一名消费者取消后，按需定时器、采样与配额在在途工作终止后归零。

## 3. 一张领域控制单与静默轮次

`rsi_domain_controls` 以 `(scope,domain)` 为 PK，绑定唯一 Hub project/IID，`control_session_id` 非空且 `UNIQUE(control_session_id)`。该行保存负责人、指派、生命周期与授权修订，并独占当前 `decision_key / generation / slot_revision`。空槽时键与代均空，槽修订单调递增。Mission 按 `(scope,domain,mission_key)` 唯一，一张控制单可承载多项委托。

| 操作 | 条件、事务与外部可见结果 |
|---|---|
| 创建或认领 | 在已验证的 Hub 控制入口确认领域及 Hub/目标权限，抢唯一域行，绑定提交委托的原 Issue。若需系统建单，先落同键意图，按远端标记查已有 Issue 后绑定。发后失联先认领原单，不能另建 |
| 范围收敛 | CAS 预期 revision，保存新 selector、权限交集、预算、有效期及原因。停掉超范围订阅，作废相关未派发批准。扩权须由合格人员在原单重新授权 |
| 暂停/恢复 | ACTIVE → PAUSED 停新领取、拒迟到提交。恢复须实时核验负责人、指派、范围、预算并升 revision。沿原 mission_id 和水位接续 |
| 交接 | 原单核验交接权限与新负责人可承接的范围，记录双方及授权变化。未完成承接时保持暂停。旧 principal/租约即时失效，重核合格后恢复 |
| 撤权/过期/关单 | 更新授权版本，撤销在途读票据、冻结受影响的卡与未派发动作。停领但保留证据、过往决定和未知作业，仍按原批准对账 |
| `/status` | 用户主动查询时聚合可见 Mission、范围、负责人、停领原因、预算、采样时间/缺口、待决原卡、排队数及执行单链接。按权限过滤后统计，普通进度只更新 SQL 投影 |

Webhook 入流由 01 对 receipt、head 与 `(bucket,scope,source_id,stream_shard,seq)` 单事务提交后 ACK。批扫描每片最多 2,000 条，按域及域内 work_class 最低份额调度。热路径先归属实体、去重并更新条件，再处理持久聚合异常。

`TriageDispatcher.dispatch` 在调用 Watch 唤醒、slow 列表及 runner.triage 之前分类。Hub 指令/投票保留受权入口。已有显式交付协作用幂等分支。需双投时同事务落两个唯一投递意图，各自确认。

纳管域的普通 MR、CI 和遥测仅进确定性投影，直接结束本分支。它们不会进入模型 triage、open_issue、append 或 notify。未纳管事件沿既有入口。域配置暂不可证实时挂起重查，不以模型分流兜底。

告警以有界异常的业务发生轮次开 Investigation。一次即席只产生有期限的调查，在原入口回答采样时间、覆盖和关联变化。持续治理才绑定 Mission。独立交付执行单与领域控制单双向回链。

R17 在发 Tag 前即可按 `release_root_id` 关联失败证明。重复 CI 证据只给同一事实增加来源，账本只结算一次条件边沿。`verifyGate` 仍阻塞时可唤醒调查。仅策略允许且无部署副作用的作业可由 CI Actuator 按 scope、仓、SHA、逻辑检查至多自愈一次。只有延后发布或缩小范围等选择才入卡槽。

### TurnRuntime 的两种输出目标

`executeTurn` 的 start/result 改为可区分的联合类型。内部目标由宿主从已领取的调查/反思待办构造，模型无权把轮次切换成公开输出。

```ts
type Delegation =
  | { purpose: 'investigate', investigation_id: UUID }
  | { purpose: 'reflect', pattern_key: Digest, evidence_refs: EvidenceRef[] }
type TurnTarget =
  | { kind: 'issue', session_id: UUID }
  | { kind: 'delegated', turn_id: UUID, scope: UUID,
      work: Delegation, grant_revision: U64 }
type ProgressTarget =
  | { kind: 'issue', note_id: number, streamer: NoteStreamer }
  | { kind: 'delegated', turn_id: UUID, progress: LedgerWriter }
```

内部轮用 `rsi_delegated_turns`，U `(scope,work_key)`，存 owner、claim_token、lease_until、阶段、checkpoint、关联 E1/E2 笔记和失败原因。工作键绑定异常/反思代，已提交进展按 `(turn_id,progress_no)` 追加。

入流 ACK 仅确认事件已提交。交接时固定 `session_inbox.event_id = effect_key`，沿用 `UNIQUE(session_id,event_id)`。宿主在同一 MySQL 连接的事务中调用 `DomainPort.enqueueSessionInbox(tx, session_id, intent)`，按 00 §5.1 先锁目标及 inbox，再锁 outbox，重验原意图，提交后才唤醒。返回值有四种。

| 入箱结果 | 当前事务 |
|---|---|
| `inserted` | 持久化原消息 ID 和冻结载荷，将同一 effect_key 的 outbox 标为已交接。两项一起提交或回滚。 |
| `existing_same` | 按原会话和事件键核 scope、目标及规范载荷摘要，复用原消息 ID，幂等确认交接。已消费的身份及载荷摘要仍可查。 |
| `conflicting_payload` | 原键异载荷，保留原消息，隔离冲突，不确认交接。 |
| `target_unavailable` | 目标不存在或已关闭且无原消息，保留待办。重开后以原 effect_key 重试。 |

消费是另一笔事务。busy 只更新 `next_due`。start、进展及 checkpoint 以原消息/工作键和租约围栏写账本。消费完成时在同连接 CAS 原消息 ID，提交结论、唯一下一待办及消费 ACK。若该轮结案，在此事务调用 `closeInvestigation(tx, expected_revision, conclusion, next_work)`。执行后丢 ACK 从原 checkpoint 与已提交动作凭据接续，重投已完成消息返回原结论。

内部轮使用独立 runner 上下文与授权，不改控制单 permission_mode、principal、状态标签或 active_note_id，不构造 GitLab note ID。错误、Watch 分组进度、兜底 createNote 和轮末回调也走 DB。公开进度评论数为 0。

在控制单等方案或生产审批时，内部反思可独立落库。需要人决议时内部轮只写语义提案，交 `propose` 排队。模型不持控制单租约等答复。外部交互轮继续使用真实 Issue note 与 NoteStreamer。

## 4. 语义决策门与单槽仲裁

入口 `propose(scope, subject_id, decision_kind, material, evidence_refs, expected_subject_revision)` 读取 DomainPort 的当前条件、`verifyGate` 证明与 Workflow 动作状态。按当前授权及策略判断是否可取证、在包络内受控执行、复用本轮有效答复，或须重新裁决。

需拍板的事项包括互斥业务后果、扩大授权/半径、prod、高危、人工负责环境或跨信任域操作。生产另核 `prod_approver` 与适用负责人。版本人审与按次批准分别持久化。已受理未知的动作只允许对账。

```text
material_choice_digest = H([目标集, 风险级, 授权范围, 选项及业务后果])
decision_key           = H([scope, subject_id, decision_kind, material_choice_digest])
```

集合按规范元素字节升序，选项按稳定键排序。subject_id 取发布根、调查、Workflow 步骤或独立事项的稳定身份。文案、渠道、会话、CI provider/run 及 epoch 不参与摘要。

`decision_key` 唯一描述选择语义。`(decision_key, generation)` 标识一次具体投票轮次，Hub/IM 卡、票和答复均绑定该对。`approval_id` 是 Core `approval_requests.id`，只许可一个冻结的具体副作用。调查、ASK_USER、PLAN 票只推进调查/决定，禁止进入 Actuator。

| 表与索引 | 内容与不变量 |
|---|---|
| `rsi_decisions`，PK `(scope,decision_key,generation)` | 每轮冻结 subject_revision、选项、后果、目标、授权包络、证据、有效期、状态及原答复。以 `(control_session_id,state,priority,created_at)` 排队。 |
| `rsi_domain_controls` | 当前轮次与 slot_revision 在域行上一并 CAS。独立事项的历史轮次和原答复保留在 decisions。 |
| Core `approval_requests` 与 `rsi_outbox` | 只有具体动作可签发 approval_id，自动授权也落行。入箱续办、原卡发送及编辑各自使用稳定 effect_key。 |
| `rsi_card_projections`，PK `(scope,decision_key,generation)` | Hub project/IID、可空真实 note ID、发送标记、槽修订、期望正文及已应用投影修订。固定 note 可服务连续轮次，每次绑定都保留历史。 |

**排队事务。** `propose` 按 00 §5.1 锁授权、域控制行及必要的会话租约，重读事项和授权。按当前事项修订匹配本轮，重复提案返回该轮卡或仍有效的答复。独立选择进 QUEUED，不发卡。需新裁决时在域行锁内按同一 decision_key 的历史最大 generation 加一（U64，首代 1），双 Pod 只分配一轮。

空槽按生产风险、时限、同级 FIFO 和稳定 ID 选首项。重核后同事务 CAS 槽、递增 slot_revision，把所选轮次置 PENDING 并写发布 outbox。发送进度由 outbox 负责。轮次 PENDING 即可经已有 Issue 访问，Hub note 尚未绑定也有治理入口。

`InteractionGateway.openInteraction` 与 `createApprovalRequest()` 的 PLAN、ASK_USER、TOOL_USE 和领域提案共用该仲裁，移除无条件 expirePending。迁移时认领已有 PENDING 与其真实 note，交互记录须显式限制为交互用途。多张历史待决先核对。恢复、重置、关单均按域行及同轮 CAS。

事项实质改变时以 subject_revision CAS 将旧轮标 SUPERSEDED，过期未派发的旧动作许可并登记原卡更新。A→B→A 再次需要授权时，为 A 开更高 generation。原答复可展示，旧票或已过期批准均不能派发。批准过期而当前策略仍需人工时，同样开新轮。换 CI 或改文案只刷新证据与投影。

首屏给出谁决定、影响、风险、推荐项及 2–3 个业务选项。优先按修订更新已绑定的固定 Hub note，按钮/评论引用显式绑定轮次及槽修订。否则用稳定 send_key 且可回查的幂等创建适配器。按 Hub/Issue、Bot 作者及请求标记认领唯一回执，再镜像 IM。

首次 Hub 创建永久 `UNKNOWN` 时保留该发送占位，禁止补建或换渠道再发同轮卡。合格人在**已有领域 Issue** 以 `/status` 查询待决轮次、选项及风险，以 `/vote <decision_key> <generation> <option_key>` 直接送同一 `vote`。宿主核 project/IID、指派、身份及本轮，无需 note ID。旧 PUBLISHING 记录在域锁内核对同一轮后转为 PENDING，发送行保持 UNKNOWN，即可接受治理票。

胜票事务结算并释放槽。若有合格排队项，同事务将队首及其轮次设为可见并登记渲染意图，保留 UNKNOWN 发送行继续对账。原 note 迟到只绑定旧轮作回写，新轮占用固定 note 时按新槽修订渲染，旧按钮不得归到当前轮。

卡槽压力的观测值用 SQL 计算，包括最高优先级事项的队龄、各状态数量与待核实送达数。普通进展只在授权的 /status 展示。高优先级事项到期仍在排队时冻结所涉步骤，保持在办原卡可答。

## 5. NotifyHub 的投递预占与同一张选票

领域订阅只镜像已有可寻址 Hub 卡的 PENDING 轮次。按 Hub 的用户/组/角色及渠道配置展开、去重，固定路由快照与获权受众。同一收件人优先互动渠道，纯通知渠道只给原卡链接。普通 MR、探针和轮次进度不进入发送队列。

| 目标表 | 非空业务键及持久内容 |
|---|---|
| `rsi_outbox` 发送行，`U(scope, send_key)` | 每轮、每渠道目的地由该行独占发送权。发送行取 effect_key = send_key，复用唯一约束 `(scope,effect_key)`。存轮次、渠道实例、target_hash（kind/平台租户/目的地）、路由组、claim_token、硬截止、发送阶段、render_revision、错误与核对时间。 |
| `notify_deliveries`，现有 PK `(id, external_message_id)` | 对该发送令 id = send_key。按真实外部消息 ID 保存送达、已应用修订、编辑回执及历史。回执和发送行状态同连接提交。多 ID 全部保留并标记歧义，转 UNKNOWN 待核。 |

| 状态 | 允许的转换与恢复动作 |
|---|---|
| READY | outbox 尚有发送权。短事务核卡、路由组和授权，CAS 至 IN_FLIGHT。唯有提交成功的胜者可在事务外发送。 |
| IN_FLIGHT | 明确回执与 CONFIRMED 同提交。只有已证旧 sender 终止且未受理才可退 READY 或按授权 fallback。超时、失租或 Pod 消失进入核对。 |
| CONFIRMED | 唯一真实消息已绑定。重投读取回执，决议后只编辑同一 ID。新发现第二个 ID 时保存所有回执并转 UNKNOWN。 |
| UNKNOWN | 不可查、歧义或可能仍在途，保留发送键。唯一认领原消息后可 CONFIRMED。只有证实未受理且旧尝试终止才可回 READY。未知期间不盲发或换渠道补发。 |

恢复查询绑定平台租户、渠道实例、目的地与 send_key。暂查无记录或租约到期均不足以重发。并发目标可能共用 fallback，必须也预占其唯一目的地。路由组若有未决投递不得另选渠道补发给同一目标。

send_key 取 H([scope,decision_key,generation,channel_instance,target_hash])，同目标跨 Pod 唯一。适配器支持原生幂等键时原样传入。出站前校验该尝试仍有发送资格和硬截止。无法证明旧 sender 已终止时保持 IN_FLIGHT/UNKNOWN。同一 outbox 行保留初始发送阶段，后续编辑意图以原消息 ID 和期望修订去重，只执行编辑。

替换现有 deliver 返回的布尔值为 `accepted(receipt) | definitely_unsent(reason) | indeterminate`。不支持消息查询的适配器显式声明能力。丢回执时保留 Hub 原卡可投票，通知 UNKNOWN 不阻塞合法 Hub 决议。

IM 票可能先于发送回执。已认证的交互事件若携可验证的轮次、目标与 send_key，可由平台事件认领原消息并投票，无需等待本地 CONFIRMED。无法证明绑定时返回已有领域 Issue。落回执时重读最新轮次，已决即安排该 ID 的编辑。迟到 opened 事件静默结束。

### 入站身份、CAS 与远端回写

1. Hub 原卡验真实 webhook/reaction、项目/IID、note、actor 与所指轮次。原 Issue 治理命令走 §4 的显式键/代入口。IM 验签名、防重放、渠道实例和平台租户。自由文本只解析显式引用且可唯一绑定该轮的原消息与选项，固定 note 跨轮有歧义时须显式指定键与代。
2. IM 每次重读默认分支渠道配置及 users.json，以渠道外部身份唯一映射活跃 Hub 用户，再解析真实非 Bot GitLab user ID。Hub 原生入口也按该当前人类主体裁决。已停用、重绑、重名歧义、群成员代投或仅有收件人身份均不能据此授权。
3. 两端使用 `vote(scope, decision_key, generation, option_key, actor, source, receipt)`。核入口绑定、合法选项、当前 Hub/目标权限、Mission、指派、包络、有效期与生产角色。策略或目录不可用时保留待决。投票入口不接收调用方指定的动作批准。
4. 网络身份查询在事务外。取得短期身份证明后，按 00 §5.1 依次预取所需锁，域 head/路由（如需）→ 策略/授权 → 域控制/会话租约 → 事项/条件 → 决定 → 具体动作批准 → inbox/outbox。锁内重读事项及 subject_revision、当前授权及 grant_revision、槽及 slot_revision、decision_key 和 generation。查询期间关单、换代或撤权立即拒绝。DSH action-cards 的关单竞态回归 (`deepseek-harness/packages/interaction/action-cards/tests/act.spec.ts#L125`)

授权目录更新与投票共锁本地 grant_revision。远端 GitLab 成员变更和本地事务没有共同的事务提交点。现场读失败或已知失权即拒绝，外部操作发包前再实时查验。带撤权水位的源须证实已追到水位，禁止用旧角色缓存代替这次查询。

```text
BEGIN   在上述锁内核验授权、事项未关闭、有效期、域行当前键/代及槽修订
CAS     本轮 PENDING 且 subject_revision 匹配 → ANSWERED，保存首票 actor、选项、来源及回执
APPLY   调查/ASK/PLAN 仅登记唯一续办。拒绝不签发动作许可
        具体动作获选且 PermissionGate 通过，才绑定该动作的 approval_id 与一次派发意图
WRITE   写原卡期望态。已有真实 ID 才登记编辑。CAS 释放槽、递增 slot_revision，使合格队首可见
COMMIT  所有比较均须命中。抢输、过期、撤权或失租整笔回滚
```

MySQL 的提交时刻决定胜票。两路同时到达仅一项答复生效。败方获经授权可见的已决结果。远端 GitLab/IM 不能加入 SQL 事务，事务内同步写入原卡期望态与编辑意图，提交后按原 note/message ID 收敛。

编辑器按 note/message ID 串行应用完整正文，发送前核当前绑定、slot_revision 与 projection revision，记录实际回执。固定 note 换轮时丢弃旧编辑，迟到回执按最新期望修正。编辑重试不能再释放槽、发新卡或触发派发。

动作许可绑定具体步骤、主体、目标、SHA、制品、环境、半径及补偿范围。执行面按唯一动作键及 `approval_id` 预占，在派发前实时复核 PermissionGate、注册围栏与适用门禁。JMS/CI 受理未知记 E6 `UNCONFIRMED`，按原批准对账，冻结相关步骤。原卡分别呈现受理、完成和现场复验。

## 6. 接入前的两处代码修复

### WatchEngine.registerWatches · 整批逐目标、逐端点前置鉴权

现入口仅接收 session，归一化后立即并发读取 live 状态。读取已关闭或合并的 MR 可调用 syncMr 更新本地 MR。登记后还会二次读状态并探测 hooks。预先满足条件也能直接返回摘要。[登记与首次读取](../../packages/core/src/orchestrator/watch-engine.ts#L238) · [MR 同步](../../packages/core/src/orchestrator/watch-engine.ts#L159) · [可选 hooks](../../packages/core/src/orchestrator/watch-engine.ts#L264)

1. 将公共签名改为 `registerWatches(ctx: AuthorizedWatchContext, request)`，宿主注入已核验 principal、scope、grant_revision、授权端点读取器。由当前发言人或可追溯的有效委托解析主体，空主体、Bot 凭证单独出现均拒绝。所有代表的主体都要满足权限。[现上下文](../../packages/core/src/extensions.ts#L76)
2. 先纯校验整批输入，仅做最小项目 ID 解析（路径只取身份映射，数值 ID 无需读取项目详情）。编译每一目标可能用到的实际端点，包括 MR/approvals、pipeline 详情/列表/失败 jobs、Issue、tag 列表、部署/环境与事件类别。错误统一脱敏。
3. 对整个端点集合预检，用 GitLabClient.apiScope 的 GET 路由分级与有效主体。普通 MR/Issue/tag/pipeline/jobs ≥Reporter(20)，部署/环境 ≥Developer(30)，hooks 等敏感管理读 ≥Maintainer(40)。具体嵌套路径按实际 route 判级。通用 webhook 也绑定可见事件类别及字段。可选 hook 检查权限不足时省略。[端点分级](../../packages/core/src/gitlab/client.ts#L158) · [逐主体校验](../../packages/core/src/gitlab/client.ts#L269)
4. 只有全部必需目标与端点通过才执行 live 读。拆出纯读取结果与待同步 MR 变化，登记/同步/已满足返回前再核 grant_revision。后查、对账扫描、事件命中、超时唤醒及结果披露复核订阅主体。撤权停止对应领取与交付。[事件匹配](../../packages/core/src/orchestrator/watch-engine.ts#L294) · [重启扫描](../../packages/core/src/orchestrator/watch-engine.ts#L316)
5. detent_watch、MR 合并等待和 release pipeline 回调均通过该公共入口。历史 Watch 没有可证明的创建主体时先暂停并在原域重新授权。已经触发的 pipeline 只补登原 ID 的 Watch。[工具入口](../../packages/core/src/orchestrator/watch-engine.ts#L383) · [MR 内部调用](../../packages/core/src/workspace/mr-tools.ts#L83) · [Release 内部调用](../../packages/core/src/workspace/release-tools.ts#L114)

红测混合一个允许目标与一个拒绝目标，三条入口均断言业务详情 GET、syncMr、Watch 写入、结果披露与唤醒为 0。另验 Reporter 可登记普通监听且 hook 请求为 0。授权撤销后的旧轮询无输出。[现有立即满足测试](../../packages/core/tests/watch-engine.test.ts#L81)

登记后的每次 GET 也必须经过绑定主体和端点集合的读取器，含 404 诊断的列表查询与失败 jobs 查询。权限变更后中止剩余请求，丢弃尚未披露的结果。独立的受信 MR 投影仍由入流围栏结算。

### SessionOrchestrator.handleSessionCommand · 评论 /plan 在抢占之前拒绝

开单正文用 Hub 权限决定是否进入 PLANNING。评论入口只统一预检 RESET/ABORT。命令内的 PLAN 权限只参与计算 interrupt，之后仍会进入 withLease、expire、setPrincipal、stagePlanningInput、run。[正文判断](../../packages/core/src/orchestrator/session-orchestrator.ts#L239) · [评论分流](../../packages/core/src/orchestrator/session-orchestrator.ts#L518) · [命令与抢占](../../packages/core/src/orchestrator/session-orchestrator.ts#L723)

在受信评论解析后，handleUserIntent 将 PLAN 纳入 Hub 管理命令的提前拒绝。将同一守卫封装到 handleSessionCommand 的入口，供直接/恢复调用。成功校验可传递绑定 actor、Hub、命令的短期凭据。校验失败或权限源不可用立即 return，不发公开提示。

守卫先于 planEvent 去重、stop、withLease、竞争回调与任何业务写。获权后按真实 note 身份去重，再执行抢占。租约内复核权限、指派、事件与授权版本，重复 note 不再次切模式。拒绝不可退回普通 PROMPT。

```ts
// handleSessionCommand 的首个分支。mayPlanNow 读取实时权限，校验失败返回 false。
if (intent.type === 'PLAN' && !(await mayPlanNow(s, intent))) return
const planEvent = planningEventKey(intent, eventId)
if (planEvent && await this.repo.hasInboxEvent(s.id, planEvent)) return
// 仅通过上述判断的 PLAN 可进入原 stop / withLease 分支。
```

| 未授权评论到达时 | 必须逐项对照调用前后 |
|---|---|
| 空闲 | 不取租、不改 principal/permission_mode/status、不入 inbox，runner 次数不变 |
| 本 Pod 或别 Pod 持租 | stop/cancel、抢占回调与续租次数不变，原 owner 和截止仍有效 |
| 等待方案或生产审批 | 原卡、槽、审批、派发及 watch 原样，无 expire、标签或评论写入 |
| 重放已见/未见 note，或合法发送者已撤权 | 先拒绝再返回，既无 stagePlanningInput 也无重启 runner。已授权重复 note 仅处理一次 |

## 7. Agent 工具总表与接线验收

`packages/core/src/rsi/observations.ts` 接 `BrokerRegistry`。`domain-control.ts` 和 `decision-gate.ts` 实现本模块的治理入口，复用 Core repository 与 InteractionGateway。NotifyHub 经 interaction bridge 回到 `vote`，`packages/notify/src/store.ts` 在同连接写回执。Delivery 提供只读 provider、执行适配与角色资格证据。

以下是 Agent 可见的业务契约。工具返回版本化事实、覆盖、约束和可行选择。角色/Skill 只声明目标及验收条件。授权、幂等、重试、降级由宿主实现。[DESIGN 第九章](../../docs/DESIGN.md#L120)

| 工具 | 输入 → 结构化输出 | 强制边界 |
|---|---|---|
| `detent_mission` | 控制单、业务意图、selector、操作及期望 revision → mission_id、范围、状态、预算、未决事项 | 领域控制单复核指派与授权，DomainPort CAS。 |
| `detent_topology_observe` | 域/实体、问题、时间窗 → 依赖、共享证据、变化、缺口与在途影响 | BrokerRegistry 与 DomainPort 只返回获权子图及可见计数。 |
| `detent_component_preview` | 源码/规格、manifest、范围 → 诊断、依赖、预算、影子报告及可晋升性 | SandboxRuntime 隔离计算，commitShadowBatch 结算。Workflow 只出预审材料。 |
| `detent_topology_apply` | PublishedAsset、期望 topology_revision、报告 → applied_revision、排空/回退状态 | TopologyCoordinator.activate 验 Git 回读、有效报告与证据修订、容量及围栏。写拓扑由治理端核验人审。 |
| `detent_probe_run` | entity_id、诊断意图或探针版本、时间窗 → 有界值、采样时间、覆盖、关联与可信度 | probe.jmsExec 逐目标只读，requestObservation 共享采集与配额。即席不建后台订阅。 |
| `detent_workflow_plan` | 目标、版本、范围 → 冻结计划摘要、差异、金丝雀、补偿、半径与决策需求 | Workflow（04）只读规划。运行按动作消费具体批准，生产、跨域与未知作业分别受门禁约束。 |

通过既有 ASK_USER/PLAN/TOOL_USE 适配语义提案，人工选票仅从真实 Hub/IM 身份进入。跨单 Handoff 携版本、冻结产物、目标、证据、授权及缺口。PermissionGate 保留显式 ask、plan 和 Hub deny。[模式守卫](../../packages/core/src/agent/permission-gate.ts#L310)

| 精准仓内落点 | 集成与验收 |
|---|---|
| [热分流入口](../../packages/core/src/router/triage-dispatcher.ts#L46) · [模型调用](../../packages/core/src/router/triage-dispatcher.ts#L106) · [公开轮次起点](../../packages/core/src/orchestrator/turn-runtime.ts#L113) | 50,000 MR/天 × 20 事件，500 events/s 持续 15 分钟及 1,000/s 峰值 60 秒。持续段全局及每域投影 p99 ≤5 s，域内各 work_class 自最早 due_at 至获配最大等待 ≤5 s，普通事件的模型调用、逐 MR 建单、公开进度数均为 0 |
| [Core 装配](../../packages/core/src/app.ts#L27) · [既有状态查询](../../packages/core/src/orchestrator/session-orchestrator.ts#L514) | 1,000+ 服务、两 Pod 并发同窗只采一次。其他 scope 或不同可见集互查已知 ID、图、计数及缓存全部无泄露。暂停后旧租约不可提交 |
| [建卡网关](../../packages/core/src/orchestrator/interaction-gateway.ts#L78) · [现有替卡](../../packages/core/src/db/repository.ts#L767) · [未绑定 note 的现有恢复](../../packages/core/src/orchestrator/session-orchestrator.ts#L192) | 换 CI、重启、润色及双 Pod 提同一选择只有一张真实卡。生产卡在槽时独立事项排队。发卡后杀 Pod 认领原 note。首次 Hub 创建永久 UNKNOWN 时，在原 Issue 查同一键及代、投票并见下一项，保留原发送行，迟到原卡零票权。风险改变回写原卡 |
| [IM 映射](../../packages/notify/src/hub.ts#L120) · [发送点](../../packages/notify/src/hub.ts#L240) · [回执写入](../../packages/notify/src/hub.ts#L250) | 在 adapter.send 成功后丢回执，再从另一 Pod 重放。查平台真实消息，同代同目标重复卡为 0。不可查则 UNKNOWN、fallback 为 0，Hub 仍可答 |
| [Core 投票](../../packages/core/src/orchestrator/session-orchestrator.ts#L604) · [现有 SQL CAS](../../packages/core/src/db/repository.ts#L824) · [生产资格](../../packages/delivery/src/agents/profiles.ts#L255) | Hub/IM 同时给相反答案，SQL 一次生效、最多一项派发。核原评论、IM 原消息及真实作业。身份核实中撤权或关单零业务写。A→B→A 开新轮，过期票与批准无效。IM 先投后回执只编辑原 ID，调查/ASK 胜票的 Actuator 执行数为 0 |
| [现有入箱接口](../../packages/core/src/db/repository.ts#L470) · [收件箱唯一键](../../packages/core/src/db/mysql.ts#L50) | 双连接覆盖四种入箱结果。分别在入箱提交后、首次执行后、消费 ACK 前杀 Pod，另注入 busy、目标关闭再重开。同一消息身份只结算一次，未入箱不可标已交接。 |
| [真实消息回执主键](../../packages/notify/src/store.ts#L42) | 两 Pod 只取得一次发送权。注入同键两个真实消息 ID，保留两份及编辑回执，标歧义并禁止另发。 |
| Broker 断在 INTENT、DISPATCH_STARTED、RESULT，I42 与告警共订阅 | 原尝试及缺口可查，新采样有真实时刻与回链。调用者 2 s 离开后槽仍在。硬截止或实际终止后释放。撤销 I42、换源、再取消告警，逐项验晚到回调围栏与空闲时零采集。 |
