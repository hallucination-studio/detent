# Detent 核心架构

**原版 DSH 决定怎样完成工程，棘轮网关决定一次请求能否触及共享现实。** 新工具、新依赖和新流程先在可写 Lab 里验证。只有 Lab 无法独立保证的信任边界才进入平台。

## 一次任务经过哪里

```mermaid
flowchart LR
  H["人或事件"] --> C["channels · 身份与受众"]
  C --> D["原版 DSH · 私人可写 Lab"]
  U["受保护的 hub"] -->|只读快照| D
  D -->|detent CLI · 会话令牌| G["Ratchet Gateway"]
  G -->|从冻结记录生成批准卡| C
  C -->|可核实的决定| G
  U -->|已核准的治理修订| G
  G --> K["宿主 Keyring"]
  K -->|选用受限身份| T["真实目标"]
  G <--> B["clearinghouse · 被动账本"]
  S["独立止血"] -->|只能收紧| G
  G -->|ExecutionReceipt| C
  C -->|APPROVAL_SETTLED| D
```

[共享契约](../executor/contracts.ts)定义进程间交接的事实。通道从来源核实身份，按 `Partition` 绑定通道、权限域、项目、主题、讨论串、发言人、受众与内部属性。每次读取、唤醒和出站都要重新核实。权限收窄时，旧日志、记忆和缓存不能扩大当前可见范围。

## 自举 hub

零文件即可启动。宿主用 `DETENT_ROOT_OWNERS` 指定首批根负责人。`HubSnapshot` 用 `revision`、`isBootstrap`、`rootOwners`、`governance` 和 `fileCount` 描述现场。空仓没有可借用的自动授权。

团队自由组织说明、脚本、测试与 `SKILL.md`。加载器拒绝符号链接、密钥和 `cordis.patch.yml`。根目录可放一份 [governance.yaml](GOVERNANCE_EXAMPLE.yaml)。`projects` 绑定仓库及项目和环境负责人，`wakeups` 选择何时唤醒，`autoApprove` 才能明确委托特定门禁。

DSH 从上下文 `hub.path` 指向的只读副本取材，在私人副本修改，通过 MR 送审。`HubRevisionManager` 依据已生效的负责人核验合入 MR 的审批记录。没有 GitLab 审批源或显式选择 `git-signature` 时，使用宿主信任的 SSH 或 GPG 签名，要求独立签署的合并父提交或对同一提交的标签会签。待审文件里的新增负责人不能批准自己的授权。核验失败时保留已核准的版本。

IM 与 CLI 只为治理项目中可见的仓库准备快照。`org/repo` 使用首个 Git 服务，完整地址按协议、主机与端口匹配只读身份。其他来源与本地文件不附带令牌。宿主拉取后只向 Lab 提供快照。

## 实验室和钥匙分开

Colleague 只加载 `@deepseek-ai/dsh-base`，直接挂载 SDK 启动插件和 JSON-RPC 服务。模型用 `run_code` 组合原版 DSH 工具，在隔离 Lab 内用 Worktree 与子代理分工，用 Goal 跟进多轮验证，用内存 FTS5 索引检索当前分区的会话。进程内 Lab 直接接收原生用户问题，Zone 2 在复核会话租约后通过 `runtime/user-question` 转交。交互式 CLI 可回答普通问题，其他通道未配置回答者时取消提问。

[同事](COLLEAGUE.md)使用上游 DSH 自带的文件、Shell、子代理、技能、压缩和会话恢复能力。Linux 和 macOS 统一使用原版 DSH 的 `workspace-write` 和 `approval: never`。将 DSH 配置、历史、hub、仓库快照、CLI 和插件放在工具可写路径及系统临时目录之外。Shell 清除模型会话变量及守护进程内部路径变量，脚本调用 `detent` 经会话专属的回环中继访问网关。

工作节点的文件读取、网络和回环开放。部署方须隔离其他租户的数据、生产凭据、模型密钥和宿主控制接口。每个案件独立排队，最多保留一个可复用的 Room 和 Lab。网关令牌固定绑定身份与会话。发言人、会话或治理版本变化，写租约代次不连续，或 Lab 到期时，关闭旧 Lab。启动时按权限生成只读的 `../repos/<alias>` 快照。DSH 自行管理工作区内的文件、Git 副本和 worktree。

开启 `DETENT_SHARED_THREAD_SESSIONS` 后，只在同一通道、权限域、项目、主题、讨论串、受众和内部属性内交接脱敏的原生会话历史。Webhook 和定时任务不参与共享。关闭共享时使用个人记忆分区。各案件有独立的会话 ID、写租约、方案锁和审批记录。

L1 Keyring 在宿主登记 `http`、`git`、`ssh`、`sql`、`cli` 五类服务，限定目的地和可用身份。公开给当前分区的 `ServiceSummary` 只描述能力。长期密钥和临时换取的目标凭据都留在可信端。

## 棘轮网关

[执行端](EXECUTOR.md)依据服务、会话、请求、目标范围与生效治理独立分类。调用方填写的 `readOnly`、提示词和工具说明都不能授予权限。

| 档位 | 网关返回 | 下一步 |
| --- | --- | --- |
| `AUTO` | `executed` | 在已有权限内执行，按 `observedAt`、`taintLevel` 与裁剪情况判断证据能否使用。 |
| `GATED` | `gated` | 冻结 `ActionProposal`。核实人类决定或匹配的显式委托，取得一次性授权后执行。 |
| `DENY` | `denied` | 拒绝并给出可公开的原因。不得换一个载体绕过拒绝。 |

原生规划态通过 `/plan` 或 `enter_plan_mode` 开启。可写 Lab 里的脚本能直接调用会话网关，单靠原生工具的只读检查无法限制这些请求。因此 Zone 1 同时在会话套接字阻断非只读的外部操作。原生 `exit_plan_mode` 的方案沿用 `GATED` 提案、人工审批与清算回执。批准方案只锁定实施范围与步骤。当前只读状态、待审编号和已批编号保存在原有案件预算中。新方案取代旧方案后，旧回执不能解除新锁。缺少预算记录时，原生会话历史只能恢复只读限制。

Zone 1 JEV 按已核实的人工指令审查冻结请求。普通唤醒只沿用同一分区内同一发言人最近的指令，该指令仅在进程内保留。方案批准后，Watch 可携带 `approvedPlanId`。即使进程重启，也须从 Seals 复核提案、会话、受众、确认回执及人工投票，才能以冻结的方案为指令、以审批人为授权依据。事件正文只作观测数据。任何新的人工指令都会撤销此前的方案委托，包括审批人本人的新指令。旧 Watch 不能恢复已撤销的委托。

网关复核后签发一次性 `Grant` 并记入 Clearinghouse。JEV 不批准方案本身、自举期（`isBootstrap`）请求、`hub` 变更或多人审批请求。无论风险等级如何，只有发言人或已批方案的审批人列在本次提案的 `eligibleApprovers` 中，才调用 JEV。网关独立核实 `jev:` 后的身份，不合格时保留人工审批。

可信端用同一份冻结请求生成卡片和执行输入。发送前复核基线、授权、期限与止血状态。[清算账本](../clearinghouse/src/)按稳定效果标识记录预算、围栏和尝试。账本提交不明则停止发送。请求可能已经发出时，只读查证原尝试。重启和恢复会话不能产生第二次执行权。

## 唤醒与交付

GitLab、IM、CLI、通用 Webhook 和调度器只负责接收、验证、分发和回复。治理事件可以唤起新任务。等待流水线、MR、HTTP 状态或时间时，`detent_watch` 默认只检查一次。已达终态就返回结果，否则将未完成项登记到 `RelayStore`，返回 `{ watchId }`，本轮结束后异步唤醒原会话。仅在没有待发审批卡时，显式的 `waitSeconds` 才允许在本轮轮询，最多 15 秒且不超过最早的目标期限。人工审批结算后，`APPROVAL_SETTLED` 携真实 `ExecutionReceipt` 回到原任务。等待、唤醒和超时都不等于授权。

通用 Webhook 的事件数据携带脱敏正文，超过 8192 字节时省略正文并标记 `bodyTruncated`。回调触发 Watch 复查。结算结果未知或部分完成时，默认至少保留六小时只读查证窗口，原批准期限保持不变。

定时任务按权限域、项目、规则与时段统一领取。GitLab 负责静默任务及 Issue 和 MR 目标，IM 负责线程目标。只运行 IM 时可设置 `DETENT_IM_RUN_SILENT_SCHEDULES=true` 接收静默任务。

例如发布请求被确认后，先核对目标版本，再重跑用户遇到问题的请求。若新版本已上线但原请求仍失败，就分别报告执行结果与业务故障。发送回复前重新核实目的地受众，按[交互规范](DESIGN_SYSTEM.md)分开呈现可信事实和判断。

`http_poll` 可带 `query` 和 `headers`，由网关按普通 GET 校验。参数不同的等待项分别登记。唤醒规则可通过 `notifyTarget` 选择一个 Issue、MR 或 IM 线程，见[治理示例](GOVERNANCE_EXAMPLE.yaml)。没有审批请求时才向指定目标发送常规答复，未指定则静默。审批后的核实答复只回已绑定的审批串。工作分支的 CI 失败唤醒保留原 Webhook 案件和修复预算。CI 自修复首次受阻时，仅向唯一匹配的开放 MR 报告实际原因、已计次数、上限和脱敏摘要。

[设计准则](../design.md) · [启动与配置](../README.md) · [冻结内核盲测](ROADMAP.md)
