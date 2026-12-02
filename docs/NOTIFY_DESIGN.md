# Detent 统一交互与通知中枢（`InteractionGateway` + `@detent/notify`）设计方案

> **状态**：已通过两轮 `/grill-me` 架构收口对齐，作为编码实现与验收的单一事实源。
> **核心架构原则**：
> 1. **高度内聚、唯一收口（Zero Scattered Glue）**：全仓所有审批（`PLAN` / `TOOL_USE` / `ASK_USER` / `MR_APPROVAL` / `MR_MERGE`）与通知（事件策略、CI/部署告警、OCR 阻断、步骤失败）**必须且只能**经过 `@detent/core` 内聚的 **`InteractionGateway`**；任何编排器、工具或 `@detent/delivery` 业务代码严禁手写发卡、过期回写或通知发送逻辑。
> 2. **单一数据源，双端零重复渲染**：所有审批与通知产生方只声明一份结构化描述 **`InteractionSpec`**，`InteractionGateway` 基于同一份数据统一渲染 GitLab 审计卡片并派发给外部渠道，杜绝“GitLab 拼一份 Markdown、钉钉/Slack 再写一份”的双轨分裂。
> 3. **包边界零污染**：`@detent/core` 零渠道依赖，对外只暴露 **1 个极简双向桥接契约**（`onInteractionEvent` 出站 + `dispatchInteraction` 入站）；多联系方式路由、平台无关交互协议与渠道适配器（一期钉钉，二期 Slack 等）全部收口于独立工作区包 `packages/notify`（`@detent/notify`）。

---

## 一、 总体架构：Core 内聚网关 + `@detent/notify` 两层封装

参考开源项目设计（**Novu / Alertmanager / Argo CD Notifications** 的事件-收件人-渠道路由模型 + **Adaptive Cards / Slack Block Kit + Modal / Vercel Chat SDK** 的平台无关 Card IR），整套系统被收紧为 **1 个 Core 内聚网关 + 1 个唯一外部桥接接口 + `@detent/notify` 两层引擎**：

```mermaid
flowchart TB
    subgraph Producers["Core & Delivery 业务产生方（零通知/发卡胶水，仅声明 InteractionSpec）"]
        PG["PermissionGate<br/>(TOOL_USE / ASK_USER)"]
        SO["SessionOrchestrator<br/>(Issue PLAN / 关单)"]
        MO["MergeRequestOrchestrator & MrAutoMerge<br/>(MR PLAN / MR 审批 / OCR / 合并)"]
        EP["EventPolicy<br/>(CI / 部署 / Release 告警)"]
        Tools["扩展工具 (Delivery / Release / MCP / Onboarding)<br/>describeApproval() -> InteractionSpec"]
    end

    subgraph CoreGateway["@detent/core · 唯一内聚收口层：InteractionGateway"]
        Open["openInteraction(ticket, spec)<br/>建卡 + 过期旧卡 + 统一渲染 GitLab 卡 + emit"]
        Resolve["resolveInteraction(ticket, resolution)<br/>状态落库 + 回写 GitLab 原评论(含来源/原因) + emit"]
        Notify["notify(spec, target)<br/>统一投递 GitLab 评论/告警 Issue + emit"]
        Dispatch["dispatchInteraction(action)<br/>唯一入站裁决：可信身份校验 + 租约 + 门禁 + 留痕"]
    end

    Bridge["唯一外部桥接契约（DetentExtensions.interaction）<br/>出站: onInteractionEvent(InteractionEvent)<br/>入站: dispatchInteraction(InteractionAction)"]

    subgraph NotifyPkg["@detent/notify（独立包，零侵入 Core）"]
        subgraph Part1["Part 1：多联系方式路由引擎"]
            Router["NotifyRouter<br/>users.json 多联系方式 + notify.json 分类路由/偏好/群映射/降级"]
        end
        subgraph Part2["Part 2：跨平台交互协议"]
            Hub["NotifyHub + CardIR<br/>InteractionSpec -> NotifyCardIR / 身份唯一反查(fail-closed) / notify_deliveries 原地更新"]
        end
        subgraph Adapters["纯翻译渠道适配器（零业务逻辑）"]
            DT["DingTalkAdapter（一期）<br/>企业应用 Stream + 互动卡片"]
            DTWH["DingTalkWebhookAdapter（一期）<br/>群 Webhook（只读告警）"]
            Slack["SlackAdapter（二期预留）<br/>Socket Mode + Block Kit + Modal + chat.update"]
        end
    end

    Producers --> CoreGateway
    CoreGateway <--> Bridge
    Bridge <--> NotifyPkg
    Part1 --> Part2
    Part2 --> Adapters
```

### 强收紧的架构约束（同步写入 `.opencodereview/rule.json`）

1. **禁止绕过 `InteractionGateway`**：编排器、`PermissionGate`、`MrAutoMerge`、`MrChecks`、`event-policy` 与 `@detent/delivery` 严禁直接拼接审批卡 Markdown、手写过期卡片回写或自建通知发送通道。
2. **禁止双轨旧钩子残留**：彻底清理散落的 `onNotify`、`onApprovalResolved` 与返回裸字符串的 `renderApprovalCard`，全部收拢至 `describeApproval(): InteractionSpec` 与唯一桥接契约 `interaction`（`onInteractionEvent` + `dispatchInteraction`）。
3. **适配器零业务逻辑**：`@detent/notify` 下的 `DingTalkAdapter`、`DingTalkWebhookAdapter`、未来 `SlackAdapter` 严禁包含任何审批权限判断、MR 合并规则或 GitLab API 调用，只做纯协议翻译（`NotifyCardIR ↔ 平台载荷`）。

---

## 二、 `@detent/core` 唯一内聚层：`InteractionGateway`

### 2.1 统一交互单模型（`InteractionTicket`）与统一数据源（`InteractionSpec`）

服务与协议层将全部审批与通知收口为同一套强类型结构；底层 MySQL 存储各司其职（会话类复用 `approval_requests`，MR 类复用 `mr_workflow_runs` 与 `session_merge_requests`），零破坏性 DB 重构：

```ts
export type InteractionTicket =
  | { kind: 'plan'; sessionId: string; approvalId: string }
  | { kind: 'tool_use'; sessionId: string; approvalId: string; toolName: string; isProd: boolean }
  | { kind: 'ask_user'; sessionId: string; approvalId: string }
  | { kind: 'mr_approval'; projectId: number; projectPath: string; mrIid: number; headSha: string; isProd: boolean; ocrBlocked?: boolean }
  | { kind: 'mr_merge'; projectId: number; projectPath: string; mrIid: number; headSha: string; isProd: boolean };

export interface InteractionSpec {
  icon?: string;
  title: string;
  badge?: string;
  severity?: 'info' | 'warning' | 'danger' | 'success';
  /** 首屏 1-3 句人话摘要（要做什么、影响范围、副作用） */
  summary?: string;
  /** 结构化键值对（直接复用现有 renderApprovalCard 的 rows 形态） */
  facts?: readonly [string, string][];
  /** 审批/通知正文补充 */
  body?: string;
  /** 折叠原始参数/命令（GitLab 渲染进 <details>） */
  details?: { summary: string; content: string };
  /** 审批人展示提示（GitLab 渲染用）与结构化 users.json 引用（路由用） */
  approverHint?: string;
  recipientRefs?: readonly string[];
  /** ASK_USER 结构化选项 */
  options?: readonly { index: number; label: string; description?: string; recommended?: boolean }[];
  /** 关联 GitLab 链接（Issue / MR / Pipeline） */
  url?: { label: string; href: string };
  /** 允许的动作声明（由 InteractionGateway 按 ticket 类型统一生成，业务方无需手填） */
  actions?: readonly InteractionActionDef[];
}
```

- **工具层极简改造**：`DetentExtensionTool` 将 `renderApprovalCard(...) => string` 收紧为 `describeApproval?(input, ctx) => ApprovalCardSpec | Promise<ApprovalCardSpec>`。现有工具（`jms_job`、`jms_exec`、`detent_create_release`、`onboarding-tools`、`gitlab-api-tool`、`mcp-bridge`、`close-issue`）本来就在构造 `{ icon, title, badge, rows, body, details, approverHint }`，改造后直接返回该结构对象，**代码更短且零重复渲染**。
- **审批人引用统一解析**：`TurnProfile.resolveApproverTarget` 返回 `{ hint: string; refs?: readonly string[] }`，同一份结果同时喂给 GitLab 审批卡提示文案与 `@detent/notify` 收件人路由。

### 2.2 `InteractionGateway` 四大唯一方法

1. **`openInteraction(ticket, spec, gitlabChannel)`**（统一建卡）：
   - 会话类（`plan` / `tool_use` / `ask_user`）：在单事务内 `createApprovalRequest` 并作废旧卡 → 对旧卡统一调用 `resolveInteraction(..., { status: 'expired' })` → 用唯一共享渲染器将 `spec` 渲染为脱敏 GitLab Markdown 并发布评论 → 绑定 `gitlabNoteId` → 发出 `interaction.opened`。
   - MR 类（`mr_approval` / `mr_merge`）：校验或发布 GitLab MR 摘要评论 → 按 `ticket` 自动注入允许动作（`approve` / `reject` / `merge` / `waive_ocr`）→ 发出 `interaction.opened`。
2. **`resolveInteraction(ticket, resolution, gitlabChannel)`**（统一收口与双向同步）：
   - 覆盖全部终态：`approved`、`rejected`、`answered`、`merged`、`waived`、`expired`、`superseded`。
   - 统一脱敏回写 GitLab 原评论（明确标明操作人、来源如 `GitLab` / `钉钉`、以及拒绝原因/回答摘要）。
   - 统一发出 `interaction.resolved`（经 `notifyHook` 异常隔离），触发外部渠道原地刷新全部在途卡片。
3. **`notify(notification)`**（统一只读通知）：
   - 取代分散的 `sendEventNotification` 与业务层手写告警评论：统一脱敏、按 `target`（`resource` / `commit` / `hub_issue`）投递 GitLab，并向唯一桥接点发出 `notification.published`。
4. **`dispatchInteraction(action)`**（唯一入站动作入口）：
   - 接收来自外部渠道（钉钉 / 未来 Slack）的标准化动作：
     ```ts
     export interface InteractionAction {
       ticket: Pick<InteractionTicket, 'kind'> & { refKey: string };
       action: 'approve' | 'reject' | 'merge' | 'waive_ocr' | 'answer';
       /** 已由 notify 层经 users.json 唯一映射后的 GitLab username */
       actorUsername: string;
       /** 来源渠道名（用于 GitLab 审计留痕，如 'dingtalk' / 'slack'） */
       source: string;
       comment?: string;
       /** 策略透传（如 notify.json 中的 allow_prod_proxy_merge） */
       policy?: { allowProdProxyMerge?: boolean };
     }
     ```
   - 统一执行：**① `gitlab.findHumanUser(actorUsername)` 取得可信 GitLab 人类用户 → ② 按 `ticket.kind` 路由至对应编排器租约与权限/门禁复检 → ③ 完成后经 `resolveInteraction` 同步回写 GitLab 与全部外部渠道 → ④ 返回 `{ ok, message }`**。

### 2.3 Core 唯一外部桥接契约（[extensions.ts](../packages/core/src/extensions.ts)）

`@detent/core` 不再暴露多个分散的通知/审批钩子，在 `DetentExtensions` 中收敛为 **1 个可选字段**：

```ts
export type InteractionEvent =
  | { type: 'interaction.opened'; ticket: InteractionTicket; refKey: string; spec: InteractionSpec; projectPath?: string; occurredAt: string }
  | { type: 'interaction.resolved'; ticket: InteractionTicket; refKey: string; resolution: InteractionResolution; occurredAt: string }
  | { type: 'notification.published'; eventId: string; category: 'notification' | 'alert'; spec: InteractionSpec; projectPath?: string; occurredAt: string };

export interface DetentInteractionExtension {
  onEvent(event: InteractionEvent): void | Promise<void>;
  onReady?(ctx: {
    dispatchInteraction(action: InteractionAction): Promise<{ ok: boolean; message: string }>;
    gitlab: Pick<GitLabClient, 'getRepositoryFile'>;
    pool: Pool;
    config: AppConfig;
    report: (error: unknown) => void;
  }): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}
```

> 任何外部通知/IM 扩展（`@detent/notify` 或第三方自定义实现）只需实现这 **1 个** `DetentInteractionExtension` 即可完整接管全部出站通知、审批卡片、双向原地刷新与入站动作执行。

---

## 三、 `@detent/notify`：Part 1 路由引擎 + Part 2 跨平台协议

包目录极度紧凑，无冗余分层：

```text
packages/notify/
├── package.json
├── templates/
│   └── dingtalk-card.json       # 一键导入钉钉开放平台的通用互动卡片模板
└── src/
    ├── index.ts                 # 导出 createNotifyExtension() 与公共类型
    ├── config.ts                # Hub notify.json 解析 + $secret: 展开 + 纯 Env 兜底
    ├── router.ts                # Part 1：多联系方式解析、偏好覆写、智能混合路由、扇出与降级
    ├── card-ir.ts               # Part 2：InteractionSpec -> 平台无关 NotifyCardIR + 身份反查
    ├── store.ts                 # MySQL notify_deliveries 持久化（卡片映射与终态刷新）
    ├── hub.ts                   # NotifyHub：连接 Core 唯一桥接契约与全部 ChannelAdapter
    └── adapters/
        ├── types.ts             # NotifyChannelAdapter 极简接口
        └── dingtalk/
            ├── client.ts        # AccessToken 单飞缓存、互动卡片创建/原地更新
            ├── stream.ts        # dingtalk-stream 长连接（卡片回调 + /whoami）
            ├── adapter.ts       # DingTalkAdapter（互动卡片）
            └── webhook.ts       # DingTalkWebhookAdapter（群自定义 Webhook + HMAC 加签）
```

### 3.1 Part 1：单人多联系方式与 Hub `notify.json` 路由

1. **Hub `users.json`（扩展 [hub-users.ts](../packages/core/src/workflows/hub-users.ts)）**：
   - `channels.<channel>` 支持单值或非空数组（单人可配钉钉、Slack、多邮箱等）；
   - 新增可选 `notify_preferences?: Record<string, string[]>`（按类别 `default` / `approval` / `mr_approval` / `ask_user` / `notification` / `alert` 覆写个人渠道顺序）；
   - 交互渠道身份标识（如 `dingtalk.user_id` / `dingtalk.union_id`、`slack.user_id`）强制全局唯一，重复绑定直接 **fail-closed** 拦截回调。
2. **Hub `notify.json`（加入 `hubGovernancePaths` 写保护，热生效）**：
   - 声明渠道实例（密钥用 `$secret:NAME` 引用服务端 `DETENT_SECRET_*`，绝不落盘明文）、按事件类别路由策略、项目群通配符映射（`projects["apps/*"]`）以及 `mr_policy.allow_prod_proxy_merge`。
   - 未配置 Hub `notify.json` 时，若服务端提供 `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` / `DINGTALK_CARD_TEMPLATE_ID` 等环境变量，自动以默认路由启用。
3. **智能混合路由与降级**：
   - `approval` / `mr_approval` / `ask_user`：默认 **机器人私聊（DM）** 直达每位有权审批人/提问对象，支持配置 `cc_groups` 同步群卡；任一人处理后，`notify_deliveries` 驱动全部已发卡片原地刷新为终态。
   - `notification` / `alert`：默认投递**项目群 / 全局默认群**（若携带 `recipientRefs` 同步私聊或群内 `@`），支持多渠道并发扇出（如企业应用群 + 只读 Webhook / 未来 Email）。
   - 渠道发送失败且配置降级时，自动 fallback 至次选渠道（非交互渠道自动渲染整洁文本摘要 + GitLab 直达链接），所有异常经 `logError` 脱敏记录，绝不阻塞主流程。

### 3.2 Part 2：平台无关 Card IR 与钉钉 / Slack 协议兼容

`InteractionSpec` 进入 `card-ir.ts` 后直接映射为平台无关 `NotifyCardIR`（含 `title`、`severity`、`summary`、`facts`、`primaryUrl`、`options`、`actions`、`finalState`）。动作以语义声明 `input` 与 `confirmText`，**一期钉钉与二期 Slack 共享同一套协议、零改动扩展**：

| 抽象能力 | 一期 `DingTalkAdapter`（企业内部应用） | 二期 `SlackAdapter`（预留） |
| :--- | :--- | :--- |
| **入站通道** | **Stream 模式**（出向 WebSocket，无需公网域名，多 Pod 自动均衡） | **Socket Mode**（出向 WebSocket）或 HTTP Interactivity URL |
| **卡片渲染** | 钉钉互动卡片（通用 `cardTemplateId` + `cardData`） | Slack **Block Kit**（`chat.postMessage`） |
| **Reject + Reason / Waive OCR** | 卡片内嵌文本输入框（`input`）+ 按钮一步提交；原因为空时返回提示不消费审批 | 点击带 `input` 语义的按钮时用 `trigger_id` 弹 **Slack Modal**（`views.open`）收集原因，提交产同样 `InboundAction` |
| **`ASK_USER` 回答** | 推荐选项按钮一键回复 + 自定义文本输入框 | 推荐选项按钮 + 自定义回答 Modal |
| **原地终态更新** | `PUT /v1.0/card/instances`（按 `outTrackId` 刷新 `cardData` 置灰按钮） | `chat.update`（按 `channel + ts` 替换为终态 Blocks） |
| **身份自查** | 私聊发 `/whoami` 返回 `user_id`/`union_id` 及绑定状态 | 私聊发 `/whoami` 返回 Slack `user_id` 及绑定状态 |

一期同时提供只读 **`DingTalkWebhookAdapter`**（HMAC-SHA256 加签），覆盖普通只读告警群与降级通道，当场验证 Part 1 只读通道与 Part 2 交互通道的清晰分离。

---

## 四、 MR 分级代理合并与安全审计红线

所有 MR 回调均经 `NotifyHub` 身份反查（`externalActorIds → users.json` 唯一活跃用户）→ Core 唯一入口 `dispatchInteraction` 执行：

1. **普通 / 开发 MR**：
   - 点 `✅ 批准`：校验 `workflow.config.approvers` 与目标项目权限，写入 `approvedBy` 并在 GitLab MR 写审计评论；若 CI、OCR、讨论串、无冲突、非生产路径等实时门禁已满足，由 `@detent-bot` 自动合并。
   - 点 `🚀 批准并合并`：批准并立即触发实时门禁核验与 `head_sha` 绑定合并；任一门禁不满足直接返回具体阻塞原因。
   - 点 `❌ 打回`（必填原因）/ `⚠️ 豁免 OCR`（必填原因）：写明来源与原因到 GitLab MR 讨论并更新工作流状态。
2. **生产相关 MR（命中 `hasUnsafeMergePaths` 或生产环境）**：
   - `mr_policy.allow_prod_proxy_merge !== false`：仅限通过 `prod_approver` / 生产环境 owner 校验的真实人类显式点击 `🚀 批准并由 Bot 代合（生产）`，服务端实时复核 `head_sha`、`opened`、无冲突与 CI 后由 `@detent-bot` 绑定 `sha` 合并，并写入审计评论 `✅ 生产 MR 已由 @alice（通过 钉钉）显式授权合并 @ <sha>`，同时同步 `session_merge_requests.merged_by = alice`。
   - `mr_policy.allow_prod_proxy_merge === false`：卡片不提供合并按钮，强制点击链接前往 GitLab 人工合并。
3. **无状态多 Pod 状态同步表（`notify_deliveries`）**：
   - 由 `@detent/notify` 复用 Core 连接池初始化：记录 `(ref_kind, ref_key, channel_instance, channel_type, recipient_user_id, external_target, external_message_id, card_snapshot, status)`，在 `(ref_kind, ref_key, status)` 与 `(created_at)` 上建索引。
   - 无论在钉钉还是 GitLab 完成审批/拒绝/回答/合并/过期/新卡覆盖，`InteractionGateway` 均发出 `interaction.resolved`，`NotifyHub` 并发刷新该 `ref_key` 下所有 `ACTIVE` 卡片为终态并置 `UPDATED`。
4. **凭证与脱敏红线**：
   - 所有钉钉凭证仅存于父进程，纳入全局脱敏，严禁透传 Agent 子进程或写入 Hub 仓库；所有出站文案统一经脱敏管道过滤沙箱绝对路径与密钥。

---

## 五、 分阶段实施路线与门禁

- **Phase 1 · `@detent/core` 收口重构（`InteractionGateway` + `InteractionSpec`）**：
  - 扩展 `hub-paths.ts`（保护 `notify.json`）与 `hub-users.ts`（多联系方式数组、`notify_preferences`、渠道身份唯一性校验与反查）。
  - 实现内聚的 `InteractionGateway`（统一接管 `PLAN` / `TOOL_USE` / `ASK_USER` / `MR` 发卡、过期回写、决策回写、只读通知与 `dispatchInteraction` 唯一入站分发）。
  - 将全仓工具的 `renderApprovalCard` 收紧为结构化 `describeApproval(): ApprovalCardSpec`，清理散落的 `onNotify` / `onApprovalResolved` 双轨钩子，统一收敛至 `DetentExtensions.interaction`。
  - 单测覆盖统一渲染、双向回写来源标注、MR 分级代理合并（含 `allow_prod_proxy_merge` 开关）与 `head_sha` 防 TOCTOU。
- **Phase 2 · `@detent/notify` 核心底座（Part 1 + Part 2）**：
  - 新建 `packages/notify` 并接入工作区、TypeScript、Knip 与 Dockerfile。
  - 实现 `notify.json` 解析器、`NotifyRouter`（偏好 + 混合投递 + 扇出/降级）、`card-ir.ts`（`InteractionSpec → NotifyCardIR` + fail-closed 身份反查）、`MySqlNotifyDeliveryStore` 与 `NotifyHub` / `createNotifyExtension()`。
  - 单测验证多联系方式路由、失败降级、重复/未绑定身份拦截与多卡片并发终态刷新。
- **Phase 3 · 一期钉钉适配器与模板**：
  - 实现 `DingTalkClient`、`DingTalkAdapter`（Stream 回调、Reject+Reason 必填校验、`/whoami`）与 `DingTalkWebhookAdapter`（HMAC-SHA256 加签），交付 `packages/notify/templates/dingtalk-card.json`。
  - 使用 fetch 桩与模拟 Stream 事件完成端到端单测（全交互闭环 + GitLab ↔ 钉钉双向状态同步）。
- **Phase 4 · `@detent/delivery` 装配、规则守卫与全量验收**：
  - 在 `createDeliveryApp` 与 `examples/hub-workspace/` 接入可选 `@detent/notify` 装配及 `notify.json` / `users.json` 示例。
  - 更新 `.opencodereview/rule.json`（新增 `packages/notify/src/**/*.ts` 规则，并在 core/delivery 规则中固化「禁止绕过 `InteractionGateway` 手写审批/通知胶水」红线）、`.env.example` 与 `INSTALL.md`。
  - 完整通过 `npm run check`、`npm run build` 与本地原生 `ocr review`。
