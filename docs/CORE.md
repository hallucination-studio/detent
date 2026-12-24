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

[同事](COLLEAGUE.md)使用上游 DSH 自带的文件、Shell、子代理、技能、压缩和会话恢复能力。Linux 和 macOS 统一使用原版 DSH 的 `workspace-write` 和 `approval: never`。将 DSH 配置、历史、hub、仓库快照、CLI 和插件放在工具可写路径及系统临时目录之外。Shell 清除模型会话变量及守护进程内部路径变量，脚本调用 `detent` 经会话专属的回环中继访问网关。

工作节点的文件读取、网络和回环开放。部署方须隔离其他租户的数据、生产凭据、模型密钥和宿主控制接口。审查会话复用同一身份的仓库镜像，独立创建快照，不自动加载作者的历史或记忆。

L1 Keyring 在宿主登记 `http`、`git`、`ssh`、`sql`、`cli` 五类服务，限定目的地和可用身份。公开给当前分区的 `ServiceSummary` 只描述能力。长期密钥和临时换取的目标凭据都留在可信端。

## 棘轮网关

[执行端](EXECUTOR.md)依据服务、会话、请求、目标范围与生效治理独立分类。调用方填写的 `readOnly`、提示词和工具说明都不能授予权限。

| 档位 | 网关返回 | 下一步 |
| --- | --- | --- |
| `AUTO` | `executed` | 在已有权限内执行，按 `observedAt`、`taintLevel` 与裁剪情况判断证据能否使用。 |
| `GATED` | `gated` | 冻结 `ActionProposal`。核实人类决定或匹配的显式委托，取得一次性授权后执行。 |
| `DENY` | `denied` | 拒绝并给出可公开的原因。不得换一个载体绕过拒绝。 |

可信端用同一份冻结请求生成卡片和执行输入。发送前复核基线、授权、期限与止血状态。[清算账本](../clearinghouse/src/)按稳定效果标识记录预算、围栏和尝试。账本提交不明则停止发送。请求可能已经发出时，只读查证原尝试。重启和恢复会话不能产生第二次执行权。

## 唤醒与交付

GitLab、IM、CLI、通用 Webhook 和调度器只负责接收、验证、分发和回复。治理事件可以唤起新任务。`WatchSpec` 让已有任务等待流水线、MR、HTTP 状态或时间。审批结算后，`APPROVAL_SETTLED` 携真实 `ExecutionReceipt` 回到原任务。等待、唤醒和超时都不等于授权。

通用 Webhook 的事件数据携带脱敏正文，超过 8192 字节时省略正文并标记 `bodyTruncated`。回调触发 Watch 复查。结算结果未知或部分完成时，默认至少保留六小时只读查证窗口，原批准期限保持不变。

定时任务按权限域、项目、规则与时段统一领取。GitLab 负责静默任务及 Issue 和 MR 目标，IM 负责线程目标。只运行 IM 时可设置 `DETENT_IM_RUN_SILENT_SCHEDULES=true` 接收静默任务。

例如发布请求被确认后，先核对目标版本，再重跑用户遇到问题的请求。若新版本已上线但原请求仍失败，就分别报告执行结果与业务故障。发送回复前重新核实目的地受众，按[交互规范](DESIGN_SYSTEM.md)分开呈现可信事实和判断。

`http_poll` 可带 `query` 和 `headers`，由网关按普通 GET 校验。参数不同的等待项分别登记。唤醒规则可通过 `notifyTarget` 选择一个 Issue、MR 或 IM 线程，见[治理示例](GOVERNANCE_EXAMPLE.yaml)。没有审批请求时才向指定目标发送常规答复，未指定则静默。审批后的核实答复只回已绑定的审批串。CI 自修复首次受阻时，仅向唯一匹配的开放 MR 报告实际原因、已计次数、上限和脱敏摘要。

[设计准则](../design.md) · [启动与配置](../README.md) · [冻结内核盲测](ROADMAP.md)
