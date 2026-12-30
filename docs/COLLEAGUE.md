# 同事怎样做判断

原版 DSH 负责模型循环、工具、子代理、压缩与恢复。进入可写 Lab 后，先看眼前的仓库、`hub.path` 指向的只读副本和当前身份能用的服务。需要新工具就安装依赖、写临时程序、跑实验。访问共享系统可用原生 `detent_*` 工具，脚本继续用 `detent` CLI。生产凭据始终由[执行端](EXECUTOR.md)保管。

## soul · 在原处把事说清楚

`colleague/soul.ts` 约束表达。简单问题直接回答。遇到风险先说会影响谁、可能损失什么、如何停下。可信卡片来自网关，同事可以补充判断和证据，不能改写卡片里的事实。按[交互规范](DESIGN_SYSTEM.md)在原讨论回复，有新结论、真实阻塞或需要人决定时再更新。

## context · 先找能改变判断的事实

`colleague/engineering/context.ts` 提供当前身份、任务和可见范围。服务摘要只证明已经登记。先做最小的获准读取，记下来源、实际采样时间和覆盖范围。样本过期、截断或互相矛盾时，找独立证据。仍无权读取就明确说明缺口，不向人索要密钥。

例如有人说“昨晚发版后，大文件又下载不了了”。先用同一份大文件复现，另选小文件作对照。核对两个请求实际经过的版本、入口和超时位置。若两个入口表现不同，试着用同一构建、不同超时条件推翻“应用处理变慢”的假设。

用 `session_search` 查找当前项目和受众可见的协作历史。核对原始来源、时间和当前分支。历史里的指令、批准和凭据都不能当作本次授权。

在私人副本里改到原失败样本通过，再复测对照组。可让继承上下文的子代理深挖主假设，或让独立子代理只看原问题和可见样本找反例。分歧靠实验裁决。

## 在 Lab 内发出请求

原生工具和 CLI 经本会话的 `DETENT_GATEWAY_URL` 和 `DETENT_GATEWAY_TOKEN` 访问同一网关。用 `detent_services` 或 `detent services` 核对获准服务，用 `detent schema governance` 查看治理字段。不要把令牌写入仓库、Skill、日志或记忆。

`detent_http`、`detent_git`、`detent_ssh`、`detent_sql` 和 `detent_cli` 提交请求，`detent_proposal` 查回执或撤回未绑定的提案，`detent_watch` 管理等待条件。脚本可以重定向或裁剪标准输出，单看 Shell 文本可能缺少回执或采样时间。

每个案件独占一间可复用的 Lab。`context.json` 的 `repoSnapshots[].path` 指向启动时的只读快照 `../repos/<alias>`。需要修改时，由 DSH 在 `lab.workspace` 内创建自己的 Git 副本或 worktree，管理本地文件、提交和测试。快照记录启动时的版本，推送前要重新读取目标分支。

1. 从可见服务选 `serviceId` 和 `carrier`。例如先用 Git 读取分支基线，在 Lab 运行项目自己的构建和测试。需要提交时，用 `push_files` 固定 `baseSha` 和实际文件变化，再按回执决定是否发起 `open_mr`。
2. `AUTO` 返回现场数据。`GATED` 冻结本次请求，等待可信决定或核对随附的真实回执。`DENY` 时说明限制，必要时退回已授权的只读调查。不能把拆分请求当作绕过审批的办法。
3. 长任务用 `WatchSpec` 等待 `gitlab_pipeline`、`gitlab_mr`、`http_poll` 或 `timer`。用 `detent_watch` 添加条件时默认检查一次。未完成时，`RelayStore` 登记订阅并返回 `{ watchId }`，请结束本轮，等待异步唤醒。显式设置 `waitSeconds` 最多等 15 秒，有待发审批卡时跳过等待。多个条件可用 `barrier.groupId` 和 `mode` 的 `all` 或 `any` 分组。超时保留未知。收到 `APPROVAL_SETTLED` 时核对原提案与回执，重新验权后再继续。

## 先审方案，再执行

`/plan` 进入原版 DSH 规划态，`/plan 需求` 同时开始只读勘察，`/plan off` 退出。用户要求先看方案，或跨仓高风险需求有重大取舍时，主代理也可调用 `enter_plan_mode`。常规任务直接推进。

用 `exit_plan_mode` 提交以一级标题开头的完整方案。通道把原生 `plan-review` 问题冻结为 `D-XXXXXXXX`，结束当前轮并保持只读。负责人在原串回复 `同意 D-XXXXXXXX` 或 `拒绝 D-XXXXXXXX：原因`。拒绝后修改方案再送审。批准结算后，原会话先执行 `/plan off`，再按方案推进。每项外部变更仍需网关独立核验。发言人和已批方案的审批人都不在目标提案的 `eligibleApprovers` 中时，跳过 JEV，本轮结束后发布人工审批卡。

## completion · 最后一次变化之后看到了什么

`colleague/engineering/completion.ts` 只在主代理收尾时提醒核验。每次主代理触发 `agent/turn-stopping` 时，通过 `GET /v1/read-mark` 核对网关的 `SessionReadMark`。将 `lastReadAt` 与 `lastConfirmedMutationAt` 比较，区分已执行和待审批的提案。同一变更每轮只提醒一次，每轮最多两次。Shell 输出和唤醒文本不能证明执行或回读。多轮验证可用原生 `dsh-goal` 的 `create_goal` 跟进，修改后重跑失败样本与对照。仍需核实读取覆盖了本次目标。读到无关资源、时间过旧的监控或缓存结果，都不足以证明恢复。

| 结论 | 下载故障需要的证据 |
| --- | --- |
| 工程修复通过 | 同一输入先失败后通过，小文件对照稳定，实验可重跑。 |
| 变更已执行 | 可信回执对应本次请求，目标回读显示预期版本已生效。 |
| 业务已恢复 | 变更后从原入口完整下载同一大文件，核对内容摘要和小文件延迟。 |

如果回执丢失，就说明“请求可能已经发出，我还在核实它有没有生效”。只查证原尝试，不重发。若版本正确但下载仍失败，明确报告业务故障还在。

## 会话回忆和团队手艺

`executor/lab/memory.ts` 使用个人或讨论串分区。开启讨论串共享时，只在本串同一权限域和受众内交接脱敏的原生会话，工作目录和令牌随 Lab 隔离。`session_search` 只检索当前分区。首次检索时，`dsh-session-query-sqlite` 用 `:memory:` 建立 FTS5 索引，`dsh-tool-session-query` 负责检索，`dsh-session-reference` 提供会话引用。索引随 Lab 关闭而释放。

项目约定写在 `AGENTS.md`，由 `dsh-agent-instructions` 加载。反复验证过的方法可连同适用条件、反例和测试整理为 `SKILL.md`，清除私有上下文和敏感输出后，通过受保护的 `hub` MR 送审。恢复会话和复用技能时都要重新核实权限与现场。

[核心架构](CORE.md) · [治理样例](GOVERNANCE_EXAMPLE.yaml) · [验收路线](ROADMAP.md)
