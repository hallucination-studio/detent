# Detent 架构设计

Detent 以中心 GitLab Hub Issue 作为会话入口。MySQL 8 保存事件、会话、工作树检查点、审批和执行账本。同一事件跨 Pod 重投、人工投票与进程重启均从这些持久化记录继续。

## 一、模块职责

| 包 | 职责 |
| --- | --- |
| @detent/core | GitLab Webhook、租约与台账、Hub 工单、工作树、Git/MR 工具、审批网关及运行器契约 |
| @detent/claude-code-bridge | Claude SDK、Hub 角色、权限钩子、增量 JSONL 和只读分流 |
| @detent/delivery | 装配能力包、环境负责人、资产校验、JumpServer、执行审计与回调 |
| @detent/notify | 身份映射、渠道路由、卡片协议和投递重试 |

Core 通过 AgentRunner、DetentExtensionTool、DetentCapabilityPack、DetentInteractionExtension 等公共接口接入运行器与能力。凭证留在父进程，向 SDK 展示按轮次选择的能力。Core 管理通用会话与工作树；Delivery 管理主机巡检和作业记录。

## 二、Webhook、分流与恢复

GitLab 入站校验共享密钥、载荷与事件类型。WebhookJournal 以投递标识幂等写入 webhook_events，持久化成功后返回 202。数据库错误可由 GitLab 重试。相同资源按到达顺序领取，工作者续租；失败退避，超过重试上限保留 FAILED。外部项目的 push 按项目和分支归并，首个到达事件开启 4 秒窗口，可用 DETENT_PUSH_DEBOUNCE_MS 配置。其他事件立即调度。WebhookJournal 启动即扫描持久队列，并独立按低频间隔补领到期事件。关闭会话 Watchdog 时，事件重试仍运行。

扩展 Webhook 使用 webhook.match 在入站时选择持久化的 route。恢复调度将 route、原事件与 AbortSignal 交给 webhook.handle，已匹配的事件由对应扩展处理。

TriageDispatcher 先处理 Hub Issue 命令和审批，匹配已登记的 Watch、工单关联 MR 和流水线。匹配资源直接投递原会话；位置型讨论保留 discussion_id、作者与位置。外部独立 MR 受理条件包括显式指派或点名 Bot。其余受理事件交只读 triage。输入来自 Hub 默认分支的 AGENTS.md、.claude/agents/triage.md、skills/triage/SKILL.md 和当批事件。父进程校验结构化的 ignore、notify、append_to_issue、open_issue 决策，验证项目归属并以来源键及 Bot 回链串行创建或复用工单。

来源键由 Core 的 source-key 模块编解码。分支治理按项目和角色复用工单，MR 助理绑定 MR IID，其他分流工单绑定事件或 ref 摘要。发布接力绑定项目、根会话、完整 SHA、Tag 摘要和环境，环境运维绑定会话与环境。

## 三、单一会话与无状态沙箱

SessionOrchestrator 在 Hub Issue 上处理模型轮次、审批、重开、取消指派与关闭。Issue 和多个 MR 通过 session_merge_requests 关联。所有方案、问题与工具审批回到 Hub 原卡或绑定的 Notify 卡；对 MR 的技术反馈使用原讨论串。TurnRuntime 统一维护租约、进度评论、工作树、JSONL 和清理。关闭和取消指派在持租后实时读回 GitLab。重开需核验当前状态与发言人权限，复用历史并先交付排队评论。

普通 Issue 从沙箱开发开始。具备 Hub 规划权限的开单人可在正文开头单独写 `/plan`，同一行或下一行接需求。首轮以工单标题和余下正文直接进入 PLANNING。用户答复澄清问题或提交方案修改意见后，继续生成待审批方案。角色可提供已读取的 `issueAuthor` 作为发起人上下文。角色同时具备 Write 和 ExitPlanMode 时通过 SDK 方案文件提交，缺少任一工具时用最终正文生成同类审批卡。轮次提示与写入拦截都指向该角色可用的提交方式。`/mode ask|auto|turbo` 按 Hub 权限调整审批模式，回执说明本地执行、非生产写与人工审批的适用范围。/abort 清理队列、审批与监听返回 IDLE，裸 /reset 另清 transcript 和恢复点，带新任务的 /reset 从干净历史开始。

等待操作审批或用户确认时，进度评论依次展示下一张卡的指引、已流式发布的分析正文和工具轨迹。普通轮末以最终答复收口。IDLE 工单使用 `detent::idle` 标签。`/status` 在有待决监听时显示“等待外部条件”并列出关联资源，其他待命工单提示用户直接回复。

开单、审批续跑和会话指令在持租时记录本轮主体。收件箱冷出队从本批输入形成主体，热出队保留本轮已有的人类 ID 与绑定范围限制。标有 `continues_turn` 的系统回调可继承 `issue_sessions.continuation_speaker_ids`。纯人类或可继承的轮次保存人类 ID 列表；含未绑定输入的轮次和裸重置保存空列表。

每轮临时工作区载入 Hub 规范、已登记工作树、脱敏 transcript。Git 操作传播 AbortSignal。写入工作树后保存基线与差异。小补丁内联保存，大补丁和未推送的 Git bundle 分块存入 session_worktree_chunks，同一事务在有效租约下提交清单和全部数据。恢复按清单复核字节数。沙箱始终在 finally 清除。水合直接按 seq 拼接已脱敏 JSONL，持久化只追加新增行。PostToolUse 仅允许主线程交付热消息。

审批回写不明的 UNCONFIRMED 阻止后台重放。项目成员核对执行记录并显式 /reset 后，保留 UNCERTAIN_RESET 审计记录，再接受新任务。

执行隔离轴限定工具可触及的资源。每轮载入登记工作树，编码轮次可检出新分支，首次推送前远端快照的 commitSha 和 protected 均为空。原生文件工具可读取工作区，普通写入限当前会话的活动工作树与轮次临时目录。路径守卫同时核对输入路径与解析后的目标，保护工作区根、Hub 治理文件、Git 与 Agent 元数据。轮末清理工作区和临时目录。

本地 Bash 离线执行。Linux 在联系模型前以实际轮次包装器探测 bubblewrap，使用独立网络、用户、挂载和 PID 命名空间及私有 procfs。macOS 使用 SDK Seatbelt，工作区根只读，按登记目录授予工作树写入权，网络策略拒绝出站连接。隔离启动失败即阻断执行。模型访问和携带服务端凭证的外部工具调用由父进程处理。兼容网关上的 SDK 续跑在顶层发送本轮完整工具清单。消息转发保留工具结果，清理与有效内容并列的空文本块。计数端点返回 400、404、405 或 501 时，桥接层按请求字节数估算输入 token。主请求错误保留上游状态码并脱敏记录。部署条件见[安装说明](../INSTALL.md#local-bash-sandbox)。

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

取消 Bot 指派时持久化 handed_back，清理监听和收件项。自动路由重用派单工单前读回其当前指派。重新指派后才恢复自动派单。项目成员发送 `/plan` 时，`issue_sessions.plan_stop_owner` 将切换请求绑定到当前持租者。原进度评论说明已切换至方案阶段，交还租约后启动规划轮次。显式 `/abort` 的原评论提示本轮已中止。

MySQL 连接和会话均固定 UTC。状态、增量消息、检查点与归属写入在 SQL 中检查所有者和有效期，校验失败抛 LeaseLostError。锁定会话行后，在同一短事务中过期前卡、创建 PENDING 卡并切 WAITING_PLAN 或 WAITING_TOOL。事务提交后在原评论回写替换、重置或中止的原因，并保留审批记录。批准时在同事务登记待派发，执行前持租推进 IN_FLIGHT。恢复只重试尚未发包的 QUEUED；对 IN_FLIGHT 的 Tag、Release、MR 先实时对账，其余保留待人工核对。MR 的历史关联用于审计。

`issue_sessions.reset_at` 记录最近重置时刻。重置事务清理消息、重置游标并过期未消费的收件项；后续提示词、重新指派与重开均使用这一边界。

GitLab 评论和提问卡按同一会话行锁排序。发卡前的补充进入收件箱，发卡后的回答按评论 ID 定位问题，并复核发言人权限。卡片 ID 待落库时，WebhookJournal 保留事件重试。系统回调走收件箱。方案指令按 GitLab 评论 ID 去重。批准或退回方案时，持租事务同时保存下一轮输入、权限模式和审批派发状态。交接投票前保存 SDK 最后的工具状态，恢复使用工作树检查点及收件箱签收记录。

## 五、角色、权限与生产门禁

`role::<name>` 对应 Hub 默认分支的 `.claude/agents/<name>.md`。`tools` 与 `extension_tools` 分别限制原生工具和扩展工具，account 可指定执行账号。缺失或冲突的角色阻断轮次。新仓的建库和接入归 onboarding，配置交付及主机变更归对应环境的工单。普通无标签工单沿用研发工具并可列举主机、执行只读巡检。显式指定 code-delivery 时仅加载其声明的工具。skills/ 提供环境拓扑、Helm、Ansible、MR 与分流约定。

| 角色 | 边界 |
| --- | --- |
| triage | 仅根据事件及 Hub 规范输出分流决定，工具清单为空 |
| audit | 只读巡检；工单指派给 Bot 且扩展授予关单能力时可在验收后关单 |
| code-delivery / onboarding | 研发交付与仓库接入各自挂载所需工具；治理变更走 Hub MR |
| branch-sync | 核对受保护的默认分支与开发分支两端 SHA 后回流 |
| branch-promote | 每仓一个活跃晋级工单，拆分变更、核验 CI 和原生 OCR，按依赖顺序合并 |
| mr-assist | 访问已登记 MR；跨 Fork 推送绑定源仓、源分支和 Bot Developer 权限 |
| release | 指定完整 SHA 定版、产物构建与派发 dev |
| env-rollout | 写操作绑定派单环境与版本；dev、pre 验收后可派发下一站 |
| env-ops | 独立处理单个环境的运维变更与回滚 |

交互审批轴决定调用由谁授权。每次本地调用先检查角色工具集、模式、服务端凭证和文件路径。Bash 还检查命令类型、disableBash 和强制沙箱。Bridge 将通过根守卫的调用交给 SDK 求值 Hub deny、ask 与受限路径。恢复的单次授权只消费匹配的工具和参数，Bash 同时绑定命令与执行选项。

| 模式 | 本地文件与 Bash | workspace 工作树、候选分支与 MR 协作 | write 外部受控写 |
| --- | --- | --- | --- |
| ask | 按次发人工卡，高危 Bash 在卡上标注原因 | 人工审批 | 人工审批 |
| auto | 编码阶段通过根守卫和 Hub 规则即执行 | 通过硬门禁后扣减一次写额度并放行 | 符合条件的非生产交付确定性记账，其余可自动审批的写请求由 Jev 裁决 |
| turbo | 本地执行、Hub ask 与 deny 同 auto | 同 auto | 通过硬门禁的可自动审批请求记账执行 |
| plan | 只读分析，可在本轮私有方案目录编写并提交方案，禁用 Bash | 禁用 workspace 写 | 按角色开放只读工具及既定的审批收口动作 |

两类受控写共享 writeBlocker，检查三次连续失败熔断、autoWriteLimit、生产目标与等级、人工审批策略和发言人权限。命中门禁转人工。workspace 涵盖 detent_commit_and_push、detent_create_mr、detent_git_integrate、detent_close_worktree，以及本工单已登记开放 MR 的 detent_reply_mr_discussion 和 detent_update_mr。角色工具清单决定可用操作。研发角色可在原讨论串回复或更新标题、标签，环境角色执行这两项操作需人工审批。候选分支推送须核对登记的仓库与源分支。普通工单禁止直推默认或基线分支，向跨 Fork MR 的源分支推送须额外核对源仓 Developer 权限。workspace 的自动放行只扣轮次额度。原生文件工具和离线 Bash 使用独立的本地门禁。

write 涵盖 MR 合并、发版、派单，以及 GitLab API、外部 MCP 和 JumpServer 的受控写。Bot 独自负责的非生产环境可对合法配置 MR 合并、下一站派单和已核验资产的作业确定性记账。auto 的其余可自动审批请求须同时满足 Jev 的 safe_reversible、配置概率阈值和 0 至 1.2 的 impact，判定失败转人工。自动审批以 detent:auto 或 detent:turbo 记入账本。生产及人类负责环境的受控变更须人工审批，人工卡限获授权的人类投票。外部 MCP 的 always_approve 与 jms_exec 显式变更要求人工审批。外部 MCP 审批绑定工具原名、传输类型和 URL。

访问工作树、仓库搜索结果及 CI 日志时，`TurnPrincipal.userIds` 中每个人在目标项目均须有 Reporter 权限。含未绑定输入（`boundOnly`）或缺少人类 ID 时，读取还限于 Hub、来源项目、活动工作树、关联 MR 和监听项目。自动写需要纯人类或可继承的主体，且每个人均具备 Hub 写权限。需要明确发起人的工具从该主体取得人类 ID；绑定范围受限时取得空列表。GitLab 管理写需生产审批。

扩展工具的权限策略与本地工作树需求独立。人工批准后仅标记 `requiresSandbox` 的检出、归档、Git 整合、推送、分支回流和 OCR 工具恢复工作树。API 与数据库工具直接执行，客户端缺少文件 API 时仅检出 Hub 读取 deny 规则。角色查询工具策略仅访问内存。获批执行默认以结果继续会话，`jms_job` 选择 handoff 并释放租约等待回调。

环境角色可按前置环境的资产范围只读核验，并用 detent_read_hub_issue 读取同一 Hub 被引用工单的正文与近期公开评论。调用须核验发言人及当前项目读权限，交接引用保留完整 Hub 工单引用和发布源项目路径。

## 六、MR、分支与定版工具

detent_merge_mr 经唯一 verifyAndMergeMr 执行。核验已登记 MR、审批源/目标分支、当前状态、draft、冲突、完整 diff 与新旧路径；当前 head 流水线及按 live.sha 查询的最新流水线必须符合条件。生产分支或文件须人工合并。最终以预期 SHA 调 GitLab。跨仓建 MR 时写入完整 Hub 工单链接，工具回执返回关联工单地址。409 建 MR 竞争只复用带当前工单标记且作者为 Bot 的 MR。detent_update_mr 只更新已登记 MR 标题和标签。detent_get_mr_diff、detent_list_mr_discussions、detent_reply_mr_discussion 在已登记资源上工作。环境角色经审批在本工单配置 MR 的原讨论串答复修复提交。

detent_sync_branch 验证来源工单与项目，抓取受保护的项目默认分支和 DETENT_DEVELOPMENT_BRANCH 指定的开发分支（默认 develop），按最新两端创建干净合并树。第一父提交为开发分支原提交，第二父提交为默认分支提交。移动或冲突须重验。branch-promote 可使用 promote-splitter、code-reviewer、bug-fixer，把 CI、OCR 和修复证据留在同一工单。OCR 的 skipped 要求所有变更路径已显式排除，否则按错误处理。

detent_create_release 原子创建 Tag；同名 Tag 必须已经指向请求 SHA。随后根据已有 Tag 创建 Release。发版能力受服务端开关和 Hub 配置共同约束。派单须核验发起人，首站读取标签流水线。detent_spawn_issue 在出卡前和派单时核对定版源项目中 Tag 指向的完整 SHA，并将项目、原发布会话、完整 SHA、Tag 摘要和环境绑定为稳定来源键，依次派发 dev、pre、prod。部署单在派单出卡前、实际派单和关单时共用同一验收判定。当前站最近一次成功部署须对应已批准的作业和已合并的配置 MR。同一会话须有一条成功只读巡检记录，开始时间大于或等于该部署的完成时间，环境为空或等于当前站，资产完整覆盖该次部署目标。

## 七、执行审计与通知

JumpServer 发包前按审批 ID 唯一预写 UNCONFIRMED。准备期的已知失败写 FAILED；发包后超时或断连保留 UNCONFIRMED。拿到作业 ID 后登记异步轮询，按 next_poll_at 分批领取。日志读取失败时立即登记终态并派发回调，按持久化的 log_retries_left 最多补查三次日志。对已关工单的回调补写评论后确认。关单检查全部在途、待核对和待回执记录，以及最新执行的有效结果。环境接力还需核对成功部署的审批参数、已登记并合并的配置 MR、应用项目、发布提交、Tag 和本环境。

资产必须满足本环境规则，黑名单取服务端与 Hub 的并集。生产写操作核对当前人类负责人及 prod_approver 身份。执行使用已合并的 MR SHA，覆盖生产文件的 MR 保留人工合并。JumpServer 批量巡检返回真实退出码。Playbook 包装器为仓库根 main.yml 保留原路径语义。

远端主机上的 jms_exec 以 requiresShellApproval(cmd, true) 逐条快筛 intent=inspect，再由 Jev 判定只读诊断，无法核验时拒绝。intent=change 经环境人工审批与写执行账本派发。既有审批保持原参数的执行语义。Job Center 的即时终端作业使用服务端会话 ID 关联审计。部署接力验收同时核对成功部署、后继工单创建前成功的只读巡检以及集群的实际版本和就绪副本。

交付扩展通过 `describeAgent` 描述实际可用能力。工具通过 `rejectionMessage` 说明工具被拒后的影响与下一步。InteractionGateway 负责建卡、授权裁决与决议回写。每个入站动作独立返回 CAS 结果，出站事件携带项目路径。NotifyHub 保存投递回执，对失败刷新执行有界退避，点击旧卡时查询已存决议并立即刷新。工具审批在轮次检查点和 GitLab 原卡持久化后，可并行中断模型与同步标签。外部通知按同一审批 ID 顺序发送，应用正常退出时等待投递完成。详见[通知设计](NOTIFY_DESIGN.md)。

## 八、安装与验证

Hub 初始化把已安装模板的原始内容记录在受保护的 .detent-template-baseline.json。后续 bootstrap 以固定的默认分支提交为起点，将官方变更与团队修改三方合并，提交升级 MR。缺少基线清单的安装从模板种子提交恢复基线。冲突由维护者处理。

bootstrap 为目标群组授予 Developer，保留已有推送订阅和本地自定义环境项。服务端变量见 [.env.example](../.env.example)。真实 MySQL 8 测试覆盖 UTC、租约围栏、两阶段收件箱、审批派发与作业轮询。实现与验收索引见 [实施计划](IMPLEMENTATION_PLAN.md)。

## 十、 产品交互与用户体验准则（User-First Principles）

GitLab Issue、评论、审批卡、MR、Hub 模板及黑盒 E2E 共用以下验收条件。

1. **用已知上下文确认目标。** 从 GitLab 注入发起人、当前发言人、项目、分支、现网版本及关联资源。用户说“我”时指当前发言人，在方案或卡片展示其 `@username`。先用只读工具查询可得事实。
2. **用业务语言呈现决策。** 提问、进度和错误描述用户要决定的动作及后果，例如“向哪些分支提 MR 时启用自动审查”。首屏使用项目、分支、环境与操作名称；经脱敏的调用参数可在审批详情中查看。
3. **每张提问卡解决一个选择。** 给出推荐方案与 2–3 个编号选项，完整展示标题、后果和推荐标记。用户可回复编号或“按推荐来”。`AskUserQuestion.recipient` 支持单个或多个收件人。评论中提及 GitLab 用户名，私信经 Hub 默认分支的 `users.json` 解析为 `user:<id>`；显式 user/group/role 引用直接投递。bridge 可从原生工具的 `metadata.source` 转换收件人。投票资格单独校验。
4. **审批首屏说明真实副作用。** 折叠区前写明动作、影响范围与风险、审批人和同意后的结果。GitLab 管理写展示中文动作、仓库路径或命名空间及原因；推送与 MR 展示分支和提交说明或标题。由 ask 模式或 Hub ask 触发的 Bash 人工卡展示完整命令；命中高危规则时附上标签和原因。外部 MCP 展示能力包、工具与 SDK 提示。原始参数脱敏后折叠。
5. **每单最多一张待决卡。** 新卡替换、重置、中止及人工跳过时，使前卡失效并回写原评论。失败、拒绝或人工关闭 MR 时，首行说明实际变更情况和下一步可选操作。
6. **跨仓交付可双向追溯。** Hub Issue 链接目标 MR、作业或 Release；目标 MR 描述由代码附上来源 Hub Issue 的完整 URL 或 `hubPath#iid`。
7. **公开输出脱敏并收口。** 评论、MR、卡片和报错隐去整棵轮次沙箱的绝对路径、密钥及 Token 变体。长堆栈折叠，轮末将执行中标记更新为实际结果。
