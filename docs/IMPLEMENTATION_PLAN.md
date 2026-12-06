# 全仓改造实施与验收

| 阶段 | 交付与验证入口 |
| --- | --- |
| 1 | MySQL UTC、SQL 租约围栏、增量检查点与审批事务。真实存储验证位于 packages/core/tests/mysql-invariants.test.ts。 |
| 2 | 持久 Webhook 日志、只读分流、Hub 工单唯一编排。验证重放、关闭、重开、取消指派与中断。 |
| 3 | 验证当前分支、SHA、流水线、差异、源仓权限与双亲回流。定版先锁 Tag，每站按审批记录核验应用版本与配置 MR 后派生下一环境工单。 |
| 4 | 唯一执行占位、终态与日志解耦、最多三次异步补查、下一次轮询、公平回调、角色工具与通知回执。 |
| 5 | 安装完整 Hub 示例，核验角色定义、单环境模板、用户目录及领域规范。 |
| 6 | 两套 CI 启动 MySQL 8，运行全量检查、构建和 ESM 导出。每次黑盒运行构建一份工作区镜像，用例按组标签定位独立 Pod，隔离数据库与校验脚本。用例覆盖故障恢复，运行结束统一清理镜像。 |

来源键往返测试覆盖环境接力、环境工单和项目角色，并拒绝残缺或多余的字段。本地 Bash 验证编码轮次的离线 Helm、复合命令、Hub ask/deny 和外部写额度独立性。Shell 快筛测试覆盖人工卡标注与远端巡检的引用、展开、封装器和运维子命令。workspace 回归逐项核验候选分支推送、建 MR、原讨论串回复、标题与标签更新、本地整合和归档的身份与共享额度门禁，自动放行只扣额度。write 回归核对 Jev 裁决、turbo 自动审批账本、远端变更人工卡以及实际派发结果。Bot 独自负责的非生产环境核对 detent:auto 台账，人工或生产环境保留投票与权限回归。接力依次核对部署、成功巡检、子单创建时间及集群版本与就绪副本。

外部 push 验证按分支归并后的真实晋级结果。发布交接验证定版源项目、Tag 与提交一致，配置仓误填为源项目时在出卡前退回。通用工单验证研发和只读主机巡检，专门角色验证工具白名单、跨环境只读核验与指派状态。首轮登记监听后验证唤醒继承开单人；收件箱测试核对纯人类、承继、无绑定及冷热混合批次的项目范围、Hub 写权限、工具发起人与持久 ID。审批测试计数 MR 回复与推送实际恢复的沙箱，并验证策略查询期间临时根目录尚未创建。交互回归覆盖开单正文与运行中评论的 /plan、跨 Pod 停轮原因、操作及提问卡前保留的流式正文、有无待决监听的 /status 和三种 /mode 回执。模型桥接测试核对兼容网关的续跑工具清单、计数估算、主请求状态与脱敏日志。C1 验证评论切换规划，C2、C3、C4 以开单正文进入规划。C2 核对研发 MR 原串回复，SOP7 验证环境角色回复审批。方案用例分别验证原生方案文件及缺少 Write 或 ExitPlanMode 时用最终正文生成的审批卡，恢复用例在真实持租工作树登记后中断。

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

在测试 MySQL 8 设置 DETENT_TEST_MYSQL=1 及 MYSQL_*，执行 npm run check、npm run build，再对四个发布包进行 ESM 导入。开发审查及合入前核验遵循 [AGENTS.md 的三级审查](../AGENTS.md#三级审查)。黑盒使用 npm run e2e:blackbox，SOP 使用 npm run e2e；二者需要隔离的本地服务栈与模型凭证。

工作树检查点支持超出单行容量的补丁与本地提交。核心在租约内原子替换分块，跨 Pod 恢复校验长度。UNCONFIRMED 等待人工核验，重置保留审计记录。取消指派的工单停用自动回流，重新指派才能恢复。Delivery 终态回调和日志补查使用 needs_poll 与到期时间索引。

本地验收通过独立容器注入 Pod 故障并回收子进程。用例清理以隔离库内的会话 ID 关联 Job Center 的即时巡检与执行记录，再核验作业终态。方案指令按原评论去重，方案授权与下一轮收件箱输入原子提交。方案澄清后检查实际审批卡与租约释放，同时验证文件方式和无写权限角色的正文方式。多仓验收同时核对各自 MR 提交的绿色 CI 作业及隔离环境中的仓库检查结果。测试容器可用 E2E_DISABLE_OCR=1 停用原生审查，依赖其成功回执的用例单列跳过。

工作树回归覆盖本地分支的空远端快照、只读重检以及外部合并与租约释放的交错。真实 MySQL 验证最终检查点可还原，且其他关联 MR 的工作树仍可用。Linux 轮次在提供 Bash 前探测 bubblewrap，失败直接中止。真实 SDK 回归验证工作区根和治理路径只读、活动工作树和轮次临时目录可写，以及 Bash 出站隔离。AUTO1 将可执行的 POSIX 校验脚本写入测试仓库，在沙箱外采集运行中脚本的回执，核对脚本、退出状态、工作树内容及 MR 摘要。

部署后复验覆盖显式只读巡检：评估失败时用例检查远端执行次数与待批卡数均为零。配置仓可由提交对应的 GitLab CI 执行 Helm 或 YAML 校验并提供作业记录。
环境接力从完整 Hub 引用复核前站证据，覆盖跨工单只读权限与内部评论过滤。MySQL 测试核对部署完成的毫秒边界、会话和环境归属、单次巡检全资产覆盖。工具测试验证缺少巡检时拦截关单和派单出卡，验收通过后 prod 派单进入人工审批，执行时再次核验。C3 以会话空闲时的最终 MR 提交完成内容验收和合并。
重复登记同一独立 MR 监听验证评审后仍只有一条唤醒，并覆盖状态别名及不同触发条件。冷挂起验证包含缓慢通知渠道，核对 GitLab 原卡已发布、同卡通知按顺序完成，随后释放的工作树和会话租约可复用。

配置 MR 的行内评审核对原讨论串回复、新提交和原卡决议。作业回调以入库时刻为复验起点，最终同时核对回调已消费和目标资产工具回执。

安装升级验证保留团队追加的规范和官方修改，共同改写同一配置项时保留现状并报告冲突。重复发布同一方案时复用已核对的分支和 MR。
