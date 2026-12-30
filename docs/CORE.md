# Detent 核心架构

**原版 DSH 决定怎样完成工程，棘轮网关决定一次请求能否触及共享现实。** 新工具、新依赖和新流程先在可写 Lab 里验证。只有 Lab 无法独立保证的信任边界才进入平台。

## 一次任务经过哪里

```mermaid
flowchart LR
  H["人（GitLab / CLI）"] --> C["channels · 身份与受众"]
  C --> D["原版 DSH · 私人可写 Lab"]
  U["受保护的 hub"] -->|只读快照| D
  D -->|detent CLI · 会话令牌| G["Ratchet Gateway"]
  G -->|冻结提案| C
  C -->|签名审批串 · 同意/拒绝| G
  U -->|已核准的治理修订| G
  G --> K["宿主 Keyring"]
  K -->|选用受限身份| T["真实目标"]
  G <--> B["clearinghouse · 被动账本"]
  S["独立止血"] -->|只能收紧| G
  G -->|ExecutionReceipt| C
  C -->|回执与续跑| D
```

[共享契约](../executor/contracts.ts)定义进程间交接的事实。通道（[GitLab](../channels/gitlab/index.ts)、[CLI](../channels/cli/index.ts)）从来源核实身份，按 `Partition` 绑定通道、权限域、项目、主题、讨论串、发言人、受众与内部属性。每次读取与出站都要重新核实。权限收窄时，旧日志、记忆和缓存不能扩大当前可见范围。

## 自举 hub

零文件即可启动。宿主用 `DETENT_ROOT_OWNERS` 指定首批根负责人。`HubSnapshot` 用 `revision`、`isBootstrap`、`rootOwners`、`governance` 和 `fileCount` 描述现场。空仓没有可借用的自动授权。

团队自由组织说明、脚本、测试与 `SKILL.md`。加载器拒绝符号链接、密钥和 `cordis.patch.yml`。根目录可放一份 [governance.yaml](GOVERNANCE_EXAMPLE.yaml)。`projects` 绑定仓库及项目和环境负责人，`autoApprove` 可明确委托特定门禁。

DSH 从上下文 `hub.path` 指向的只读副本取材，在私人副本修改，通过 MR 送审。`HubRevisionManager` 依据已生效的负责人核验合入 MR 的审批记录；没有 GitLab 审批源或显式选择 `git-signature` 时，使用宿主信任的 SSH 或 GPG 签名。核验失败时保留已核准的版本。

## 实验室和钥匙分开

Colleague 只加载 `@deepseek-ai/dsh-base` 与 `colleague/soul.ts`、`colleague/engineering/context.ts` 两个薄插件。模型通过原版 DSH 的原生工具和 Shell 调用 `detent` CLI（`detent http|git|ssh|sql|cli`、`detent services`、`detent schema`、`detent status`、`detent cancel`），在隔离 Lab 内使用 Worktree、子代理、Goal 和会话检索。

Linux 和 macOS 统一使用原版 DSH 的 `workspace-write` 和 `approval: never`，仅拒绝沙箱提权参数（`sandboxPermissions` / `sandbox_permissions`），不再维护工具名白名单。将 DSH 配置、历史、hub、仓库快照、CLI 和插件放在工具可写路径及系统临时目录之外。Shell 清除模型会话变量及守护进程内部路径变量，脚本调用 `detent` 经会话专属的 Unix 套接字/回环中继访问网关。

工作节点的文件读取、网络和回环开放。部署方须隔离其他租户的数据、生产凭据、模型密钥和宿主控制接口。每个分区在 `channels/colleague.ts` 内串行排队，最多保留一个可复用的 Room 和 Lab。发言人、会话或治理版本变化或 Lab 到期时关闭旧 Lab。启动时按权限生成只读的 `../repos/<alias>` 快照。

L1 Keyring 在宿主登记 `http`、`git`、`ssh`、`sql`、`cli` 五类服务，限定目的地和可用身份。公开给当前分区的 `ServiceSummary` 只描述能力。长期密钥和临时换取的目标凭据（例如 JumpServer KoKo 换票）都留在可信端，输出与回执统一脱敏。

## 棘轮网关与最简审批

[执行端](EXECUTOR.md)依据服务、会话、请求、目标范围与生效治理独立分类，不再使用命令白/黑名单、正则过滤器或短码审批：

| 档位 | 网关返回 | 下一步 |
| --- | --- | --- |
| `AUTO` | `executed` | 读操作（HTTP `GET`/`HEAD`、Git `api_get`、SQL 查询、`access: read` 的 SSH/CLI）立即执行。 |
| `GATED` | `gated` | 写操作（含 `open_mr`/`update_mr`/`merge_mr`/`push_files` 及非只读 HTTP/SSH/CLI）冻结 `ActionProposal`，在原讨论串发布签名审批卡，等待人类回复「同意」或「拒绝」（支持常用同义词及拒绝原因）。 |
| `DENY` | `denied` | 仅在缺身份、越权、受众/环境不符、基线预检失败或请求畸形时拒绝。 |

原生规划态通过 `/plan` 或 `enter_plan_mode` 开启，并由原版 DSH 从原生 JSONL 会话日志直接恢复（不再额外维护自定义流式解析器）。`hub/skills` 通过 `DETENT_HUB_SKILLS` 直接挂载到原版 DSH 的 `customSkillDirs`，不再做自定义技能搬运。

GitLab 审批通过 `MysqlWebhookInbox` 可靠投递。讨论串根消息带 HMAC 签名（含 `proposalId` 和 `turnRef`），无需短码。人类回复只需 `note.id > thread.root`（不依赖时钟同步，允许修改错字），经 `humanMember` 与受众复核后调用 `authorizeVote` 与 `commit` 兑现一次性授权，随后在原讨论串发送回执并让 DSH 基于真实回执继续核实原任务。

SSH 与 CLI 始终返回真实 `exitCode`（超时/信号终止为 `-1` + `timedOut`）与脱敏输出，不在非零退出时卡死在 `unknown`。发送边界确实不明时才保留 `unknown`，只读查证、禁止重发。

[清算账本](../clearinghouse/src/)被动记录授权、预留、尝试、回执和检查点。[独立止血](../effects/src/kill-switch-server.ts)保护只能收紧。

[设计准则](../design.md) · [启动与配置](../README.md) · [冻结内核盲测](ROADMAP.md)
