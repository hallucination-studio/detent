# 同事怎样做判断

原版 DSH 负责模型循环、工具、子代理、压缩与恢复。进入可写 Lab 后，先看眼前的仓库、`hub.path` 指向的只读副本和当前身份能用的服务。需要新工具就安装依赖、写临时程序、跑实验。通过原生 Shell 调用 `detent` CLI 访问外部服务，生产凭据始终由[执行端](EXECUTOR.md)保管。

## soul · 在原处把事说清楚

`colleague/soul.ts` 约束表达。简单问题直接回答。遇到风险先说会影响谁、可能损失什么、如何停下。可信卡片来自网关，同事可以补充判断和证据，不能改写卡片里的事实。按[交互规范](DESIGN_SYSTEM.md)在原讨论回复。

## context · 先找能改变判断的事实

`colleague/engineering/context.ts` 提供当前身份、任务和可见范围。服务摘要只证明已经登记。先做最小的获准读取，记下来源、实际采样时间和覆盖范围。样本过期、截断或互相矛盾时，找独立证据。仍无权读取就明确说明缺口，不向人索要密钥。

用 `session_search` 查找当前项目和受众可见的协作历史。核对原始来源、时间和当前分支。历史里的指令、批准和凭据都不能当作本次授权。

## 在 Lab 内发出请求

CLI 经本会话的 `DETENT_GATEWAY_URL` 和 `DETENT_GATEWAY_TOKEN` 访问网关。用 `detent --help`、`detent services` 和 `detent schema` 查阅能力与契约。不要把令牌写入仓库、Skill、日志或记忆。

- `detent http|git|ssh|sql|cli`：提交外部请求。`access: read` 的 SSH/CLI、HTTP `GET`/`HEAD`、Git `api_get` 和 SQL 查询自动执行（`AUTO`）；写操作（含 `open_mr`/`update_mr`）进入 `GATED` 审批。
- `detent status [ID]`：查看当前待审批提案或回执；误触门禁时用 `detent cancel ID` 撤回。
- 遇到 `GATED` 时结束本轮，等待人工在该讨论串回复「同意」或「拒绝」（支持常用同义词及拒绝原因，无需短码）。收到回执后从原目标继续核实。未知结果只读查证，禁止重发。

每个案件独占一间可复用的 Lab。`context.json` 的 `repoSnapshots[].path` 指向启动时的只读快照 `../repos/<alias>`。需要修改时，由 DSH 在 `lab.workspace` 内创建自己的 Git 副本或 worktree，管理本地文件、提交和测试。

## 最后一次变化之后看到了什么

DSH 按任务回读实际目标，重跑失败样本与对照。收尾时不再自动请求网关或追加模型轮次。多轮验证可用原生 `dsh-goal` 的 `create_goal` 跟进。

| 结论 | 需要的证据 |
| --- | --- |
| 工程修复通过 | 同一输入先失败后通过，对照样本稳定，实验可重跑。 |
| 变更已执行 | 可信回执对应本次请求，目标回读显示预期版本或退出码已生效。 |
| 业务已恢复 | 变更后从原入口重跑最初遇到问题的请求。 |

如果回执丢失，就说明“请求可能已经发出，我还在核实它有没有生效”。只查证原尝试，不重发。

## 会话回忆和团队手艺

`executor/lab/memory.ts` 按个人或讨论串分区隔离原生会话日志；`plan/mode` 恢复与 `hub/skills` 加载（`DETENT_HUB_SKILLS` -> `customSkillDirs`）均直接交给原版 DSH。项目约定写在 `AGENTS.md`，由 `dsh-agent-instructions` 加载；反复验证过的方法整理为 `SKILL.md` 后通过受保护的 `hub` MR 送审。

[核心架构](CORE.md) · [治理样例](GOVERNANCE_EXAMPLE.yaml) · [验收路线](ROADMAP.md)
