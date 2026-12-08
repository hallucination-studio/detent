# 全仓改造实施与验收

| 阶段 | 交付与验证入口 |
| --- | --- |
| 1 | MySQL UTC、SQL 租约围栏、增量检查点与审批事务。真实存储验证位于 packages/core/tests/mysql-invariants.test.ts。 |
| 2 | 持久 Webhook 日志、只读分流、Hub 工单唯一编排。验证重放、关闭、重开、取消指派与中断。 |
| 3 | 验证当前分支、SHA、流水线、差异、源仓权限，以及回流卡展示的双亲与实际合并提交。P2 还验证出卡后目标分支被保护时，人工投票后仍保留原分支 SHA。定版先锁 Tag，每站按审批记录核验应用版本与配置 MR 后派生下一环境工单。 |
| 4 | 唯一执行占位、终态与日志解耦、最多三次异步补查、下一次轮询、公平回调、角色工具与通知回执。 |
| 5 | 安装完整 Hub 示例，核验角色定义、单环境模板、用户目录及领域规范。 |
| 6 | 两套 CI 启动 MySQL 8，运行全量检查、构建和 ESM 导出。SOP 与黑盒各构建一次工作区镜像，按用例创建目标仓和独立数据库。L1 通过容器 CLI 安装并升级 Hub，测试覆盖已初始化 README 的延迟可见与读取失败，其余用例在进程内初始化。用例覆盖故障恢复，运行结束统一清理镜像。 |

来源键回归覆盖 MR、分支任务、环境工单和发布接力，并核对交付轮次收到的环境与接力提交。沙箱回归核对 Linux bwrap、macOS Seatbelt、路径保护、裸仓缓存与轮次对象库的独立性及离线执行。项目概览与批量文件回归核对根目录分页、浅层目录去重与路径上限、OCR 文件归属、GET 并发上限、整批最高权限、编码、缺失项和脱敏。缓存回归覆盖元数据到期、写入失效和审批实时撤权。项目发现验证候选上限、并发去重及撤权可见性，通知验证配置 TTL、变更应用和禁用提示去重。权限回归分别覆盖 ask 人工卡、auto 候选分支与原串回复、纯 Bot 非生产合并与作业、普通协作写的 detent:auto 账本，以及生产、人类负责人、回流、发版和管理 API 的人工门禁。Jev 只用于远端只读诊断，无法核验即拒绝。

开单正文和评论均可触发 /plan。检查首轮零进展抢占后以新 SDK 会话规划，已有进展时保留上下文。各类可规划轮次均经 ExitPlanMode 发卡，验证空参草稿回读、越界及超长拒绝。工具测试覆盖完整 SHA、全局流水线 ID、路径派单与常规及敏感资源权限。兼容网关测试核对请求净化、块级缓存标记、写缓存零值的报告次数，以及连接就绪、首字节和首个生成增量的时间。原生 SDK 检查方案提交与主会话热消息，Jev 测试核对每片至多 16 题、有界并发、最早失败序号、调用方取消及超时和无响应断连的单次重试。JumpServer 回归覆盖幂等 GET 断连重试、POST 单次发包与渐进轮询。C4 在原时限内接受直接出方案或先澄清业务范围，核验申请人回复与审批投票各自独立。记录父单首卡用时、工具数、配置仓与 JumpServer 调用，验证各站现场验收、生产审批与回退。SOP7 区分 Hub 根目录和目标仓扫描。两套验收均记录按轮次归集的模型请求、首字节、token 和工具耗时。SOP7 由申请人答复规划阶段的配置澄清，记录从开单到首张方案卡的总耗时，检查原讨论串回复、新提交、唯一活跃 MR 监听、已消费的合并唤醒、生产审批和真实部署。续跑可保留历史取消行，关单时全会话未决监听为零。身份回归覆盖当前发言人、系统接力和绑定项目读取。停机回归核对原评论工具终态与可恢复租约。两阶段收件箱与租约检查点共同验证中断恢复。R5 核对待决 MR 的状态说明、原链接和监听终态，监听结束后再验证待命状态。监听回归验证首次对账周期、多目标原子登记、非生产合并短等转绿与超时登记。接力验收核对同一结构化版本、流水线和配置落点进入子工单与首轮上下文，以及子工单即时启动、关联 CI 续跑主体及作业分龄退避的互斥领取。

## 45 项回归验收索引

以下是每项应检查的原始故障和主要实现位置。具体行为与恢复契约见 [架构设计](DESIGN.md)，测试需观察持久化结果或真实的用户可见效果。

| 项 | 回归条件 | 主要落点 |
| --- | --- | --- |
| 1 | 旧审批卡可能合并到重定向后的目标分支 | [mr-tools.ts](../packages/core/src/workspace/mr-tools.ts) |
| 2 | 流水线绿色未比对 `pipeline.sha === live.sha` | [mr-tools.ts](../packages/core/src/workspace/mr-tools.ts) |
| 3 | `jms_job` 先跑远端作业后写审计 | [tools.ts](../packages/delivery/src/jumpserver/tools.ts)、[audit.ts](../packages/delivery/src/db/audit.ts) |
| 4 | 中止轮次后 `jms_job` 准备阶段仍继续下发 | [client.ts](../packages/delivery/src/jumpserver/client.ts)、[tools.ts](../packages/delivery/src/jumpserver/tools.ts) |
| 5 | 用户已批准，崩溃后永久卡在 `WAITING_TOOL` | [session-orchestrator.ts](../packages/core/src/orchestrator/session-orchestrator.ts) |
| 6 | 收件箱先标 `CONSUMED` 再开跑，崩溃丢指令 | [repository.ts](../packages/core/src/db/repository.ts) |
| 7 | 失租旧 Pod 覆写新 Pod 状态与评论 ID | [repository.ts](../packages/core/src/db/repository.ts) |
| 8 | 非 push Webhook 进内存队列即返 202 可能丢事件 | [webhook-journal.ts](../packages/core/src/gitlab/webhook-journal.ts) |
| 9 | >16MB 补丁保存失败仍删沙箱丢改动 | [ephemeral-sandbox.ts](../packages/core/src/workspace/ephemeral-sandbox.ts) |
| 10 | 新作业成功掩盖仍在运行的旧作业，关单丢回调 | [index.ts](../packages/delivery/src/index.ts) |
| 11 | Release 竞争发到错误 SHA 事后才报错 | [release-tools.ts](../packages/core/src/workspace/release-tools.ts) |
| 12 | 迟到关闭事件终止已重开的会话 | [session-orchestrator.ts](../packages/core/src/orchestrator/session-orchestrator.ts) |
| 13 | `jms_exec` 远端结果未知被记成确定 `FAILED` | [tools.ts](../packages/delivery/src/jumpserver/tools.ts) |
| 14 | 黑盒 E2E 在宿主机直接 `sh` 执行模型生成脚本 | [repository-check.ts](../scripts/e2e/repository-check.ts) |
| 15 | 外部 MCP 旧审批未绑定远端服务地址 | [permission-gate.ts](../packages/core/src/agent/permission-gate.ts) |
| 16 | 全局关闭发版工具后被 Hub 动态配置重新开启 | [index.ts](../packages/delivery/src/index.ts) |
| 17 | 移除 Bot Assignee 未可靠交回人工 | [session-orchestrator.ts](../packages/core/src/orchestrator/session-orchestrator.ts) |
| 18 | 并行子代理通过 `PostToolUse` 偷走主会话新指令 | [runner.ts](../packages/claude-code-bridge/src//runner.ts) |
| 19 | 卡住的 MR 漏传 `timeoutMs` 且串行拖死 Watchdog | [watchdog.ts](../packages/core/src/orchestrator/watchdog.ts) |
| 20 | Git 沙箱准备挂起时 `/abort` 和超时无法终止 | [ephemeral-sandbox.ts](../packages/core/src/workspace/ephemeral-sandbox.ts) |
| 21 | 重跑 `bootstrap` 覆写 `push_events` 与删 `.env` 项 | [bootstrap.ts](../scripts/bootstrap.ts) |
| 22 | `bootstrap` 给目标群组授 Maintainer(40) 高于文档 | [bootstrap.ts](../scripts/bootstrap.ts) |
| 23 | 真实发审批卡漏传 `projectPath` 导致通知发错群 | [interaction-gateway.ts](../packages/core/src/orchestrator/interaction-gateway.ts) |
| 24 | 两人并发投相反票，输家也可能收到成功回执 | [interaction-gateway.ts](../packages/core/src/orchestrator/interaction-gateway.ts) |
| 25 | `createMergeRequest` 409 兜底可能误认领他人 MR | [client.ts](../packages/core/src/gitlab/client.ts) |
| 26 | JumpServer 作业已结束但日志 403/超时导致一直显示运行 | [client.ts](../packages/delivery/src/jumpserver/client.ts) |
| 27 | 最老 50 条长作业占满窗口饿死新作业 | [audit.ts](../packages/delivery/src/db/audit.ts) |
| 28 | Issue `/abort` 留积压评论诈尸、MR 裸 `/reset` 误开跑 | [session-orchestrator.ts](../packages/core/src/orchestrator/session-orchestrator.ts) |
| 29 | 回答提问卡太快（`WAITING_TOOL` 落库前）无人处理 | [repository.ts](../packages/core/src/db/repository.ts) |
| 30 | OCR 临时 `ERROR` 被永久缓存、`skipped` 误判 `PASSED` | [ocr-runner.ts](../packages/core/src/workflows/ocr-runner.ts) |
| 31 | 外部 MCP `coding_auto` 与 `always_approve` 行为相同 | [permission-gate.ts](../packages/core/src/agent/permission-gate.ts) |
| 32 | 工作树批量 `merge` 只合第 1 个、巡检脚本固定 `exit 0` | [mcp-tools.ts](../packages/core/src/workspace/mcp-tools.ts)、[guards.ts](../packages/delivery/src/jumpserver/guards.ts) |
| 33 | 多问题提问卡把同一句话填给每一题 | [permission-gate.ts](../packages/core/src/agent/permission-gate.ts) |
| 34 | Node `Date` 与 MySQL 会话时区混用导致到期偏差 | [mysql.ts](../packages/core/src/db/mysql.ts) |
| 35 | 生成的 Playbook 包装器覆盖仓库根目录自有的 `main.yml` | [playbook.ts](../packages/delivery/src/jumpserver/playbook.ts) |
| 36 | 钉钉卡片回写失败后长期保持可点击 | [hub.ts](../packages/notify/src/hub.ts) |
| 37 | E2E `C2/R4/R5/L1` 未发 `/plan` 干等方案卡 | [blackbox](../scripts/e2e/blackbox) |
| 38 | SOP7/9 部署假绿、`C2` 未断言多余轮次 | [sop-scenarios.ts](../scripts/e2e/sop-scenarios.ts)、[suite-core.ts](../scripts/e2e/blackbox/suite-core.ts) |
| 39 | E2E 上一场超时遗留后台作业与共享库污染下一场 | [run-blackbox.ts](../scripts/e2e/run-blackbox.ts)、[run-e2e.ts](../scripts/e2e/run-e2e.ts) |
| 40 | `R3` 固定 `sleep 1s` 强杀导致恢复测试看运气 | [suite-resilience.ts](../scripts/e2e/blackbox/suite-resilience.ts) |
| 41 | 两套 CI 均未跑真 MySQL 验证数据库恢复与锁 | [ci.yml](../.github/workflows/ci.yml)、[.gitlab-ci.yml](../.gitlab-ci.yml)、[mysql-invariants.test.ts](../packages/core/tests/mysql-invariants.test.ts) |
| 42 | Hub 与目标私仓成员不重合时工作树借 Bot 越权可见 | [turn-runtime.ts](../packages/core/src/orchestrator/turn-runtime.ts)、[mcp-tools.ts](../packages/core/src/workspace/mcp-tools.ts) |
| 43 | 默认 Hub 示例 `blocked_assets: []` 清空环境变量黑名单 | [hub-config.ts](../packages/delivery/src/hub-config.ts) |
| 44 | `delivery::code` 查错目录、SOP 文档写裸 `@用户` | [hub-workspace](../examples/hub-workspace)、[sops](../docs/sops) |
| 45 | 长会话每次检查点全量重解析历史 JSONL | [transcript-hydrator.ts](../packages/core/src/agent/transcript-hydrator.ts) |

## 交付门禁

在测试 MySQL 8 设置 DETENT_TEST_MYSQL=1 及 MYSQL_*，执行 npm run check、npm run build，再对四个发布包进行 ESM 导入。开发审查及合入前核验遵循 [AGENTS.md 的三级审查](../AGENTS.md#三级审查)。黑盒使用 npm run e2e:blackbox，SOP 使用 npm run e2e；两套件独占本地栈，依次执行。黑盒 --suite=all 默认 --concurrency=2，本地 GitLab 使用两个 Puma worker、每个最多 6 个线程，Sidekiq 并发 8。调度回归覆盖共享主机互斥、独立工单并行、失败停入队、GitLab 身份与 K3s 命名空间隔离。共享 E2E 夹具导入按默认分支现有树调和新增、更新与跳过，并验证延迟可见与冲突拦截。

工作树回归覆盖远端基准、未推送改动、大文件、二进制和未跟踪文件。跨 Pod 恢复后比对实际文件内容与已推送的候选分支历史。UNCONFIRMED 等待人工核验，重置保留审计记录。取消指派后须重新指派才恢复派单。Delivery 使用 needs_poll 与到期时间索引领取回调和待补查的作业。

本地验收通过独立容器注入 Pod 故障，覆盖创建期间取消、附着进程退出与容器消失确认。用例退出时吊销本例 PAT，在测试组及其项目复核共享测试账号的成员权限已撤销，再标记删除。隔离清理失败时停止派发后续用例。K3s 命名空间只回收本例成功预留的集合。套件结束时通过一次 Rails runner 核验顶级组 ID、命名空间与删除计划，物理删除后逐组确认 404。启用 JumpServer 的用例以隔离库内的会话 ID 查询 PostgreSQL 里的活动作业，再核验作业终态。发布机通过 Kubernetes Service proxy 复验集群内 HTTP 服务。黑盒等待意外失败的工单时报告最近错误，预期失败的标签和回执继续按场景断言。方案指令按原评论去重，方案授权与下一轮收件箱输入原子提交。方案澄清后检查实际审批卡与租约释放，核对受限方案目录及 ExitPlanMode 调用。多仓验收同时核对各自 MR 提交的绿色 CI 作业及隔离环境中的仓库检查结果。测试容器可用 E2E_DISABLE_OCR=1 停用原生审查，依赖其成功回执的用例单列跳过。

工作树回归覆盖本地分支的空远端快照、只读重检以及外部合并与租约释放的交错。真实 MySQL 验证最终检查点可还原，且其他关联 MR 的工作树仍可用。Linux 轮次在提供 Bash 前探测 bubblewrap，失败直接中止。真实 SDK 回归验证工作区根和治理路径只读、活动工作树和轮次临时目录可写，以及 Bash 出站隔离。AUTO1 将可执行的 POSIX 校验脚本写入测试仓库，在沙箱外采集运行中脚本的回执，核对脚本、退出状态、工作树内容及 MR 摘要。

资产查询回归核对环境匹配、黑名单排除和结果截断。部署后复验覆盖显式只读巡检：评估失败时用例检查远端执行次数与待批卡数均为零。配置仓可由提交对应的 GitLab CI 执行 Helm 或 YAML 校验并提供作业记录。
环境接力从完整 Hub 引用复核前站证据，覆盖跨工单只读权限与内部评论过滤。工具测试核对在途执行、配置 MR SHA、应用版本和生产派单审批。E2E 从会话轨迹匹配部署后到派发前的成功只读命令和实际目标，再独立查询目标集群的镜像、代次和就绪副本。C3 以会话空闲时的最终 MR 提交完成内容验收和合并。SOP7 复核评审前后同一 MR 的监听及其终态记录。SOP7、SOP9 在成功或失败后均等待各自的集群命名空间回收。
内存与真实 MySQL 共用登记回归：等价独立监听复用原行，状态收窄或通配符重叠触发取代，无交集的状态共存。独立 MR 升级为 all 或更换组内流水线后，核对旧行取消、MR 先合并时收件箱为空、新组最后一项达成后只唤醒一次。any 组保留未命中成员，独立组各自结算；满额取代及超额回滚核对回执和审计行。冷挂起验证包含缓慢通知渠道，核对 GitLab 原卡已发布、同卡通知按顺序完成，随后释放的工作树和会话租约可复用。

配置 MR 的行内评审核对原串回复、新提交和零人工协作卡。作业回调以入库时刻为复验起点，最终同时核对回调已消费和目标资产工具回执。

安装升级验证保留团队追加的规范和官方修改，共同改写同一配置项时保留现状并报告冲突。重复发布同一方案时复用已核对的分支和 MR。
