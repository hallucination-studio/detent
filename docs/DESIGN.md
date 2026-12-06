# Detent 架构设计

Detent 以中心 GitLab Hub Issue 作为会话入口。MySQL 8 保存事件、会话、工作树检查点、审批和执行账本。同一事件跨 Pod 重投、人工投票与进程重启均从这些持久化记录继续。

## 一、模块职责

| 包 | 职责 |
| --- | --- |
| @detent/core | GitLab Webhook、租约与台账、Hub 工单、工作树、Git/MR 工具、审批网关及运行器契约 |
| @detent/claude-code-bridge | Claude SDK、Hub 角色、权限钩子、增量 JSONL 和只读分流 |
| @detent/delivery | 装配能力包、环境负责人、资产校验、JumpServer、执行审计与回调 |
| @detent/notify | 身份映射、渠道路由、卡片协议和投递重试 |

Core 通过 AgentRunner、DetentExtensionTool、DetentCapabilityPack、DetentInteractionExtension 等公共接口接入运行器与能力。凭证留在父进程，向 SDK 展示按轮次选择的能力。Core 的会话表和工作树模型独立于 JumpServer 或 Ansible。

## 二、Webhook、分流与恢复

GitLab 入站校验共享密钥、载荷与事件类型。WebhookJournal 以投递标识幂等写入 webhook_events，持久化成功后返回 202。数据库错误可由 GitLab 重试。相同资源按到达顺序领取，工作者续租；失败退避，超过重试上限保留 FAILED。外部项目的 push 按项目和分支归并，首个到达事件开启 4 秒窗口，可用 DETENT_PUSH_DEBOUNCE_MS 配置。其他事件立即调度。WebhookJournal 启动即扫描持久队列，并独立按低频间隔补领到期事件。关闭会话 Watchdog 时，事件重试仍运行。

扩展 Webhook 使用 webhook.match 在入站时选择持久化的 route。恢复调度将 route、原事件与 AbortSignal 交给 webhook.handle，已匹配的事件由对应扩展处理。

TriageDispatcher 先处理 Hub Issue 命令和审批，匹配已登记的 Watch、工单关联 MR 和流水线。匹配资源直接投递原会话；位置型讨论保留 discussion_id、作者与位置。外部独立 MR 受理条件包括显式指派或点名 Bot。无确定性归属的事件防抖后交只读 triage。输入来自 Hub 默认分支的 AGENTS.md、.claude/agents/triage.md、skills/triage/SKILL.md 和当批事件。父进程校验结构化的 ignore、notify、append_to_issue、open_issue 决策，验证项目归属并以来源键及 Bot 回链串行创建或复用工单。

来源键由 Core 的 source-key 模块编解码。分支治理按项目和角色复用工单，MR 助理绑定 MR IID，其他分流工单绑定事件或 ref 摘要。发布接力绑定项目、根会话、完整 SHA、Tag 摘要和环境，环境运维绑定会话与环境。

## 三、单一会话与无状态沙箱

SessionOrchestrator 在 Hub Issue 上处理模型轮次、审批、重开、取消指派与关闭。Issue 和多个 MR 通过 session_merge_requests 关联。所有方案、问题与工具审批回到 Hub 原卡或绑定的 Notify 卡；对 MR 的技术反馈使用原讨论串。TurnRuntime 统一维护租约、进度评论、工作树、JSONL 和清理。关闭和取消指派在持租后实时读回 GitLab。重开需核验当前状态与发言人权限，复用历史并先交付排队评论。

新的普通 Issue 允许在沙箱开发；显式 /plan 切换方案模式。用户答复澄清问题或提交方案修改意见后，继续生成待审批方案。角色同时具备 Write 和 ExitPlanMode 时通过 SDK 方案文件提交，缺少任一工具时用最终正文生成同类审批卡。轮次提示与写入拦截都指向该角色可用的提交方式。/mode ask、auto、turbo 按 Hub 权限调整外部写审批。/abort 清理队列、审批与监听返回 IDLE，裸 /reset 另清 transcript 和恢复点，带新任务的 /reset 从干净历史开始。

每轮临时工作区载入 Hub 规范、已登记工作树、脱敏 transcript。Git 操作传播 AbortSignal。写入工作树后保存基线与差异。小补丁内联保存，大补丁和未推送的 Git bundle 分块存入 session_worktree_chunks，同一事务在有效租约下提交清单和全部数据。恢复按清单复核字节数。沙箱始终在 finally 清除。水合直接按 seq 拼接已脱敏 JSONL，持久化只追加新增行。PostToolUse 仅允许主线程交付热消息。

审批回写不明的 UNCONFIRMED 阻止后台重放。项目成员核对执行记录并显式 /reset 后，保留 UNCERTAIN_RESET 审计记录，再接受新任务。只读关单能力由扩展显式授予。跨工单派发需要一个可核验的发起人，首站读取标签流水线。

编码轮次可检出新分支，未推送时远端快照的 commitSha 和 protected 均为空。允许 Bash 的 Linux 轮次必须先通过 turn-bash.sh 探测。容器需安装 bubblewrap，宿主内核、seccomp 和 LSM 须允许非特权 user namespace、挂载 namespace 和私有 procfs。工作区根、Git 元数据和治理文件只读，授权工作树与临时目录可写。探测失败时轮次显式报错。macOS 使用 SDK Seatbelt。部署示例见 [安装说明](../INSTALL.md#local-bash-sandbox)。

## 四、MySQL 状态与租约

| 表 | 键、转移与恢复 |
| --- | --- |
| webhook_events | 投递标识唯一，资源队列、arrival、领取者、到期时间、次数及结果持久化 |
| issue_sessions | Hub 项目和 Issue IID 唯一。轮次所有者使用 Pod ID 加随机令牌，数据库时钟裁决到期 |
| session_inbox | 会话和事件去重。PENDING → CLAIMED(owner) → CONSUMED；旧租约的 CLAIMED 可再领取，写入 transcript 检查点或免模型处理完成后确认 |
| session_messages | (session_id, seq) 追加；记录原始脱敏行、类型与 UUID |
| session_worktrees / session_worktree_chunks / session_merge_requests | 一个会话可有多个工作树及多个关联 MR。记录合并 SHA 和流水线。外部合并发生在持租期间时，archive_after_lease 延迟归档；交还租约的事务保留最后一次检查点，并复核同一树上的开放 MR |
| approval_requests | PENDING 经 CAS 批准、拒绝或过期。批准的派发另记 QUEUED → IN_FLIGHT → COMPLETED 或 UNCONFIRMED |
| session_watches | 按资源、触发状态、any/all 组合等待。同一会话的独立监听按资源和触发状态集合复用首次登记的期限及 ID，组合监听独立结算。超时和终态释放监听 |
| delivery_executions | 每个 approval_id 唯一，预写、已发作业 ID、状态、next_poll_at 与回调完成状况 |
| delivery_inspections | 成功的只读巡检记录会话、环境、目标资产和起止时间，用于核验部署后的巡检与派单顺序 |
| notify_deliveries | 每个渠道目标的投递、决议快照、刷新次数和下次刷新时间 |

取消 Bot 指派时持久化 handed_back，清理监听和收件项。自动路由重用派单工单前读回其当前指派。重新指派后才恢复自动派单。项目成员的 /plan 可中止正在执行的编码轮次，交还租约后切入只读方案阶段。

MySQL 连接和会话均固定 UTC。状态、增量消息、检查点与归属写入在 SQL 中检查所有者和有效期，校验失败抛 LeaseLostError。持锁事务内建立 PENDING 卡并切 WAITING_PLAN 或 WAITING_TOOL。批准时在同事务登记待派发，执行前持租推进 IN_FLIGHT。恢复只重试尚未发包的 QUEUED；对 IN_FLIGHT 的 Tag、Release、MR 先实时对账，其余保留待人工核对。历史 MR 会话保留审计关联，活动会话只使用 Hub Issue。

方案指令按 GitLab 评论 ID 去重。批准或退回方案时，持租事务同时保存下一轮输入、权限模式和审批派发状态。交接投票前保存 SDK 最后的工具状态，恢复使用工作树检查点及收件箱签收记录。

## 五、角色、权限与生产门禁

role::<name> 对应 Hub 默认分支 .claude/agents/<name>.md。tools 与 extension_tools 分别限制原生工具和扩展工具，account 可指定执行账号。缺失或冲突的角色阻断轮次。新仓的建库和接入归 onboarding，配置交付及主机变更归对应环境的工单。普通无标签工单沿用研发工具并可列举主机、执行只读巡检。显式指定 code-delivery 时仅加载其声明的工具。skills/ 提供环境拓扑、Helm、Ansible、MR 与分流约定。

| 角色 | 边界 |
| --- | --- |
| triage / audit | 分流无写工具，巡检只读，指派 Bot 且角色声明关单工具时可在验收后关闭本工单 |
| code-delivery / onboarding | 研发交付与仓库接入各自挂载所需工具；治理变更走 Hub MR |
| branch-sync / branch-promote | 核对受保护的默认分支与开发分支两端 SHA 后回流，按仓库单活跃工单拆分、CI、原生 OCR 并按序合并 |
| mr-assist | 访问已登记 MR；跨 Fork 推送绑定源仓、源分支和 Bot Developer 权限 |
| release | 指定完整 SHA 定版、产物构建与派发 dev |
| env-rollout / env-ops | 写操作绑定本工单环境，巡检可按前置环境的资产范围读取验收证据 |

PermissionGate 先检查根守卫和角色白名单，再交 SDK 日常规则与 PermissionRequest。外部 MCP 审批绑定原始工具名以及规范化传输类型、URL；always_approve 强制人工卡。人类发言触发的工作树、仓库搜索及 CI 日志读取校验发言人在目标仓至少 Reporter。受控回调通过 session_inbox.continues_turn 标记，在租约下承继 issue_sessions.continuation_speaker_ids 中的发言人集合，执行时复核每个人的当前权限。重置会清空身份。沙箱内普通变量作校验参数时由审批模式裁决，间接执行与破坏性命令保留人工审批。治理文件由父进程保护，GitLab 管理写需生产审批。

自动写入先检查失败熔断、轮次额度、生产目标或等级、人工审批策略与发言人权限。在 auto 或 turbo 模式下，只有 Bot 独自负责的非生产环境可确定性放行配置 MR 合并、合法的下一站派单和已核验资产的作业。父进程在执行前写入审批台账。其余 auto 请求由 Jev 裁决。ask 使用人工卡，plan 保持只读。含人类负责人的环境和生产环境保留人工门禁，Bot 无权投任何人工卡。Bash 根规则按命令位置、引用和参数展开识别间接执行、运维写操作和解释器。

环境角色可用 detent_read_hub_issue 读取同一 Hub 被引用工单的正文与近期公开评论。调用须核验发言人及当前项目读权限，交接引用保留完整 Hub 工单引用和发布源项目路径。

## 六、MR、分支与定版工具

detent_merge_mr 经唯一 verifyAndMergeMr 执行。核验已登记 MR、审批源/目标分支、当前状态、draft、冲突、完整 diff 与新旧路径；当前 head 流水线及按 live.sha 查询的最新流水线必须符合条件。生产分支或文件须人工合并。最终以预期 SHA 调 GitLab。409 建 MR 竞争只复用带当前工单标记且作者为 Bot 的 MR。detent_update_mr 只更新已登记 MR 标题和标签。detent_get_mr_diff、detent_list_mr_discussions、detent_reply_mr_discussion 在已登记资源上工作。

detent_sync_branch 验证来源工单与项目，抓取受保护的项目默认分支和 DETENT_DEVELOPMENT_BRANCH 指定的开发分支（默认 develop），按最新两端创建干净合并树。第一父提交为开发分支原提交，第二父提交为默认分支提交。移动或冲突须重验。branch-promote 可使用 promote-splitter、code-reviewer、bug-fixer，把 CI、OCR 和修复证据留在同一工单。OCR 的 skipped 要求所有变更路径已显式排除，否则按错误处理。

detent_create_release 原子创建 Tag；同名 Tag 必须已经指向请求 SHA。随后根据已有 Tag 创建 Release。服务端关闭发版能力后 Hub 配置不能重新启用。detent_spawn_issue 在出卡前和派单时核对定版源项目中 Tag 指向的完整 SHA，并将项目、原发布会话、完整 SHA 和环境绑定为稳定来源键，依次派发 dev、pre、prod。每站分别记录配置 MR、执行与健康验收。

环境角色可读取本工单配置 MR 的讨论，并经审批在原讨论串答复修复提交。

## 七、执行审计与通知

JumpServer 发包前按审批 ID 唯一预写 UNCONFIRMED。准备期的已知失败写 FAILED；发包后超时或断连保留 UNCONFIRMED。拿到作业 ID 后登记异步轮询，按 next_poll_at 分批领取。日志读取失败时立即登记终态并派发回调，按持久化的 log_retries_left 最多补查三次日志。对已关工单的回调补写评论后确认。关单检查全部在途、待核对和待回执记录，以及最新执行的有效结果。环境接力还需核对成功部署的审批参数、已登记并合并的配置 MR、应用项目、发布提交、Tag 和本环境。

资产必须满足本环境规则，黑名单取服务端与 Hub 的并集。生产写操作核对当前人类负责人及 prod_approver 身份。执行使用已合并的 MR SHA，覆盖生产文件的 MR 保留人工合并。JumpServer 批量巡检返回真实退出码。Playbook 包装器为仓库根 main.yml 保留原路径语义。

InteractionGateway 负责建卡、授权裁决与决议回写。每个入站动作独立返回 CAS 结果，出站事件携带项目路径。NotifyHub 保存投递回执，对失败刷新执行有界退避，点击旧卡时查询已存决议并立即刷新。详见 [通知设计](NOTIFY_DESIGN.md)。

JumpServer 的 intent=inspect 只使用只读判定及凭证，无法判定时直接拒绝。intent=change 走当前环境的审批与写执行账本。既有审批保持原参数的执行语义。Job Center 的即时终端作业使用服务端会话 ID 关联审计。部署接力验收同时核对成功部署、后继工单创建前成功的只读巡检以及集群的实际版本和就绪副本。

工具审批在轮次检查点和 GitLab 原卡持久化后，可并行中断模型与同步标签。外部通知按同一审批 ID 顺序发送，应用正常退出时等待投递完成。

## 八、安装与验证

Hub 初始化把已安装模板的原始内容记录在受保护的 .detent-template-baseline.json。后续 bootstrap 以固定的默认分支提交为起点，将官方变更与团队修改三方合并，提交升级 MR。旧安装从模板种子提交恢复基线。冲突由维护者处理。

bootstrap 为目标群组授予 Developer，保留已有推送订阅和本地自定义环境项。服务端变量见 [.env.example](../.env.example)。真实 MySQL 8 测试覆盖 UTC、租约围栏、两阶段收件箱、审批派发与作业轮询。实现与验收索引见 [实施计划](IMPLEMENTATION_PLAN.md)。

## 十、 产品交互与用户体验准则（User-First Principles）

Detent 的交互界面就是 GitLab（Issue、评论、审批卡、MR 与标签）。所有面向人类的文案、提问、审批卡渲染、Hub 模板与黑盒 E2E 验收均须遵守以下 **7 条硬准则**：

1. **已知上下文绝不反问（Zero Dumb Questions）**：
   - 凡 GitLab 与系统上下文已掌握的事实——包括**当前工单发起人/发言人的 `@username`**、项目路径、分支列表、现网版本、已关联 MR/Issue——必须自动注入并默认解析。
   - 用户说“我 / 把我 / 给我”时默认指代当前发言人 `@username`，**严禁反问“你的 GitLab 用户名是什么？”**（只需在方案或确认卡中直接写出 `@username` 供一眼核对）。能通过只读工具查出的事实须先查后问。
2. **人话优先，严禁暴露内部字段与行话（Plain Language First）**：
   - 面向用户的提问、审批卡、错误提示和进度汇报中，**严禁**出现底层配置字段名、内部工具名或实现术语（如 `target_branches`、`approval_mode`、`gitlab_ci: if_present`、`promotion_gate`、`mr_iid`、`jms_job`、`Worktree`、`ASK_USER`）。
   - 所有配置决策必须翻译为业务人话（例如用“往哪些分支提 MR 时由我自动审查并合并”替代“自动合并的目标分支怎么定”）。
3. **先给推荐方案 + 选项化确认，拒绝开放式连环考题（Recommend First, Easy to Confirm）**：
   - 需要用户决策时，优先给出 **1 套开箱即用的推荐方案**，并配 2–3 个带人话后果说明的编号选项（明确标注 `(推荐)`），允许用户只需回复“按推荐来”或选项编号即可继续。
   - `AskUserQuestion.recipient` 可传单个或多个收件人。GitLab 用户名（可带 @）在评论中提及，经 Hub 默认分支的 `users.json` 映射为稳定的 `user:<id>` 投递私信。显式 user/group/role 引用直接传递，收件人选择不改变审批授权。Claude 原生工具使用已有字段，例如 `metadata.source = "recipient:@alice,group:qa"`，bridge 在发卡时转换为 Core 的 recipient。
   - `AskUserQuestion` 渲染器必须完整展示结构化 `options`（编号、标题与说明），严禁丢弃选项只输出光秃秃的问句。
4. **审批卡三秒可读原则（3-Second Approval Card）**：
   - 任何审批卡（方案 / 发版 / 生产执行 / 外部 MCP / 仓库接入）在折叠区之前必须一眼回答 3 个问题：① **要做什么**（一句话业务摘要）；② **影响范围与风险**（仓库/环境/主机/命名空间、是否影响生产）；③ **谁来批、点 👍 后会发生什么**（点名审批人/角色及真实副作用）。GitLab 管理写入展示中文动作、解析后的仓库路径或命名空间及原因，推送与 MR 展示分支和提交说明或标题。命中根规则的 Bash 在首屏展示高危标记、完整命令和触发原因。外部 MCP 展示能力包、工具与 SDK 提示。调用参数 JSON 脱敏后折叠在「调用参数」中。
5. **单卡片唯一性与明确结果兜底（Single Active Card & Clear Closure）**：
   - 同一 Issue 任意时刻**最多只存在 1 张**有效待决审批卡；新卡发出、`/reset`、`/abort` 或人工强行跳过时，旧 `PENDING` 审批卡必须自动作废并回写 GitLab 原评论。
   - 执行失败、被 👎 拒绝或 MR 被人工关闭时，首行必须明确告知 **“当前是否产生了真实变更（如：目标环境未做任何修改）”** 及下一步可选操作。
6. **跨仓双向可追溯（Bidirectional Traceability）**：
   - Hub Issue 必含目标 MR / 执行作业 / Release 的可点击链接；目标仓库 MR 描述必由代码层自动附带来源 Hub Issue 的跨仓引用（`hubPath#iid` 或完整 URL），杜绝指向错误仓库的裸 `#1`。
7. **零系统内部碎屑泄漏（Zero Internal Leakage）**：
   - 面向用户的任何评论、MR、审批卡与报错中，严禁出现沙箱绝对路径（整个 `turn-<uuid>` 目录树，含 `/workspace`、`/home` 及根路径）、密钥/Token 变体、残留的 `⏳ 执行中…` 或未折叠的长堆栈。


### 阶段一的持久化与运行时约定

- `issue_sessions.reset_at` 标记最近一次重置。在同一事务中清理会话消息、重置消息游标、过期当时未消费的收件项。裸 `/reset` 进入待命，带新指令的重置直接开始新轮次。后续提示词、重新指派与重新开单都沿用该边界。
- 创建审批时锁定会话行，在同一短事务中过期旧卡并创建新卡。提交后回写旧评论，保留审批审计记录。重置、中止及新指令替代原审批时也回写失效原因。
- GitLab 评论与创建提问卡使用同一会话行锁排序。卡片发布前的补充进入收件箱；发布后的回答按评论 ID 定位问题并重新校验发言人。卡片 ID 尚未落库时，Webhook 日志保留该事件重试。系统回调只走收件箱。
- 角色可提供已读取的 `issueAuthor`。交付扩展通过 `describeAgent` 按实际启用能力提供菜单描述，工具可用 `rejectionMessage` 明确被拒后的实际影响和下一步。
