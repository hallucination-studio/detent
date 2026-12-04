# Detent：分层架构与“受治理 AI 变更交付中枢”设计文档

Detent 的名称来自飞机油门杆上点火前的机械止动槽。受治理 AI 变更交付中枢将这一原则落实为执行门禁：生产任务只有在目标 MR 已合并、合并版本校验通过且执行审批获准后才会下发。

> [!IMPORTANT]
> **总体定位**：本项目采用 **由 Core、运行时适配包和 Delivery 组成的分层架构**，并在 V3 演进为 **“硬安全边界由代码兜底 + 软交付流程由 Hub 仓库 SOP 驱动 + 运维能力包可空可插拔”**：
> 1. **`@detent/core`（通用基础架构包）**：将配置的 GitLab CE v18.3.0 **工作区仓库（Workspace Hub Repo）** 打造为 100% 无状态、多项目、纯增量 MySQL 持久化的 Agent 会话中枢（Hub Issue 与目标 MR 各自拥有独立 Agent Session，解耦 `0..N` 个跨项目 Worktree 与 `0..N` 个 MR，支持双层审批、Hub SOP 加载、可空能力包预检与通用 GitLab Release 工具）。**保持零业务耦合，可独立复用或开源。**
> 2. **`@detent/delivery`（受治理 AI 变更交付中枢拓展模块）**：基于 `@detent/core` 的标准扩展点构建，将 JumpServer + Ansible 封装为**可选/可空能力包（`jumpserver`）**，并随 Hub 模板预置开箱即用的标准交付 SOP（`release` / `env-change` / `code-delivery` / `audit`）。客户可直接编辑 Hub 仓库 Markdown 定制流程，无需 JumpServer 也可独立运行发版与代码交付，或接入自有执行 MCP。

---

## 一、 分层架构与模块职责边界

### 1.1 工作区包的职责与依赖

```text
detent/
├── package.json                       # npm workspaces: ["packages/*"]
├── packages/
│   ├── core/                          # @detent/core（通用基础架构包，零 JumpServer/Ansible 等业务耦合）
│   │   ├── package.json
│   │   ├── src/
│   │   └── tests/
│   ├── claude-code-bridge/            # @detent/claude-code-bridge（SDK 子进程与模型代理）
│   ├── notify/                        # @detent/notify（独立通知中心与跨平台双向交互审批包，零侵入 Core）
│   └── delivery/                      # @detent/delivery（生产变更交付拓展包，装配 Core、运行器与可选 Notify）
│       ├── package.json
│       ├── src/
│       └── tests/
├── docs/
│   ├── DESIGN.md
│   ├── NOTIFY_DESIGN.md
│   └── IMPLEMENTATION_PLAN.md
├── .opencodereview/rule.json          # 按 core 与 delivery 分层守卫代码质量与架构红线
├── .githooks/pre-commit
└── .gitlab-ci.yml
```

| 模块 | 职责定位 | 核心包含内容 | 边界红线 |
| :--- | :--- | :--- | :--- |
| **`@detent/core`** | 通用 GitLab Issue × Agent 无状态会话运行时 | • Webhook 网关（验签、防自环、内存队列）<br/>• MySQL 纯增量 `session_messages` 与分布式租约锁<br/>• 无状态 `/tmp` 沙箱（浅克隆 + `uncommitted_diff`）<br/>• 单评论节流流式渲染（`NoteStreamer`）<br/>• `AgentRunner` 接口、通用双层审批引擎与基础 GitLab 工具<br/>• 4 个标准业务扩展钩子 | **绝不引入任何业务系统依赖**（不得出现 JumpServer、Ansible、特定 CMDB 等业务词汇或逻辑） |
| **`@detent/claude-code-bridge`** | 默认运行器 | 启动 SDK 子进程，通过原生工作区加载 Hub 的 `AGENTS.md`，在父进程认证模型请求 | 仅使用 Core 公共 API |
| **`@detent/notify`** | 独立通知中心与双向交互审批拓展包 | • **Part 1**：多联系方式解析（`users.json`）与按事件分类路由、偏好覆写、扇出/降级（Hub `notify.json`）<br/>• **Part 2**：平台无关 Card IR、可信身份反查（fail-closed）、Approve / Reject+Reason / `ASK_USER` 双向回调与 `notify_deliveries` 原地刷新<br/>• 一期接入钉钉企业内部应用（Stream + 互动卡片）与群自定义 Webhook，协议原生兼容二期 Slack（Block Kit + Modal / Socket Mode） | 仅依赖 `@detent/core` 公共 API，绝不污染 Core；所有渠道凭证仅驻留服务端父进程 |
| **`@detent/delivery`** | 面向生产交付与基础设施变更的受治理 AI 变更中枢 | • **JumpServer 适配器**（单 AccessKey、父进程工具门禁）<br/>• **合规硬守卫（Policy Guards）**：强制校验目标 Ansible MR 已 `merged` 且 SHA 一致；禁止直连 SSH/Ansible<br/>• **GitOps 续跑联动**：监听目标仓库 `merge_request (merge)` 事件自动唤醒原 Issue Session<br/>• **Hub SOP 与工具权限**（环境变更、配置发布、只读排查等）与变更执行审计表 | 所有通用会话、沙箱、MySQL 增量消息与评论渲染均复用 `@detent/core`，不重复造轮子 |

---

### 1.2 整体架构拓扑

```mermaid
flowchart TD
    subgraph GitLab["GitLab CE v18.3.0"]
        Hub_Repo["工作区仓库 (Workspace Hub Repo)<br/>Issues = 交付工单 / Agent Sessions<br/>存放 AGENTS.md、Agent 定义与 Skills"]
        Target_Repos["业务配置与 Ansible 脚本仓库群<br/>(ansible-infra / k8s-config / app-repo...)<br/>承载代码版本 / 人工 Review & Merge / Pipelines"]
        GL_Webhook["Webhooks<br/>(Hub Issue/Note/Emoji + 目标库 MR/Note/Emoji/Pipeline/Deployment)"]
        GL_API["GitLab REST API v4"]
    end

    subgraph DeliveryApp["Detent 无状态 Pod 集群 (K8s Replicas 1..N, 无 PVC)"]
        subgraph DeliveryPkg["@detent/delivery (生产变更交付拓展模块)"]
            Hub_Profile["Hub SOP 与能力装配<br/>(统一会话或显式标签)"]
            MR_Hook["MR 合并事件处理器<br/>(目标库 Merge -> 自动唤醒原 Issue Session)"]
            Policy_Guard["交付合规硬守卫<br/>(强校验 MR=merged & SHA 一致 / 禁裸连 SSH)"]
            JMS_Tools["JumpServer MCP 工具集<br/>(只读巡检 | 生产审批执行)"]
        end

        subgraph CorePkg["@detent/core (通用基础架构包)"]
            WH_Gateway["Webhook 网关 & 内存队列<br/>(验签 / 防 Bot 自环 / 优雅停服)"]
            Session_Orch["Session 编排器<br/>(MySQL 租约锁 / 状态机 / resumeSession 扩展口)"]
            Note_Streamer["单评论节流流式渲染器"]
            Perm_Gate["工具权限<br/>(根规则、SDK 基线、请求审批)"]
            Core_Tools["基础 GitLab 工具 (SDK 进程内 MCP)<br/>(Worktree / Commit&Push / 多 MR / Pipeline)"]
            Sandbox["单轮临时 /tmp 沙箱 (用完即焚)"]
        end
    end

    subgraph Infra["外部受控执行面与唯一持久化存储"]
        JMS_RO["JumpServer 堡垒机<br/>环境现状巡检 & 变更后核验"]
        JMS_Job["JumpServer 任务中心<br/>受控运行已合入的 Ansible Playbook + 录像审计"]
        MySQL[("MySQL 8.0<br/>Core 7 张表 (会话 / 纯增量消息 / Worktree / MR / 审批 / 收件箱 / 流水线订阅)<br/>+ delivery_executions (交付执行审计表)")]
    end

    Hub_Repo --> GL_Webhook
    Target_Repos --> GL_Webhook
    GL_Webhook --> WH_Gateway
    WH_Gateway --> Session_Orch
    WH_Gateway --> MR_Hook
    MR_Hook -->|resumeSession| Session_Orch
    Hub_Profile --> Session_Orch
    JMS_Tools --> Policy_Guard
    Policy_Guard --> Perm_Gate
    Session_Orch <--> MySQL
    Session_Orch --> Sandbox
    Sandbox <--> Target_Repos
    Sandbox <--> Hub_Repo
    Core_Tools --> GL_API
    Note_Streamer --> GL_API
    JMS_Tools -->|AccessKey| JMS_RO
    JMS_Tools -->|AccessKey| JMS_Job
    JMS_Tools -->|审计留痕| MySQL
```

---

## 二、 `@detent/core` 基础架构层设计与 4 个标准扩展点

### 2.1 核心底座机制（已在 V1 落地并验证）

1. **`1 Issue = 1 Session`，解耦 `0..N` Worktree 与 `0..N` MR**：
   - `issue_sessions` 主表仅保存轻量元数据、分布式租约锁（`locked_by_pod`、`lock_expires_at`，心跳上限 15s）与消息游标 `last_message_seq`。
   - `session_worktrees`（1:N）与 `session_merge_requests`（1:N）独立关联，支持单 Session 跨多个 GitLab 仓库创建多个分支与多个 MR。
2. **100% 无状态 Pod + MySQL 纯增量存储**：
   - `session_messages` 表按 `(session_id, seq)` 做纯增量 `INSERT IGNORE` 批量追加（绝不在主表存整份 JSONL 大字段）。
   - 单轮运行使用 `${EPHEMERAL_ROOT}/turn-<uuid>` 临时沙箱，`finally` 强制 `rm -rf`；未提交改动以 `git diff --binary` 补丁存入 `session_worktrees.uncommitted_diff`，实现跨 Pod 无缝水合还原。
3. **单评论流式渲染与审批冷挂起**：
   - `NoteStreamer` 节流刷新单条评论并折叠工具轨迹；
   - `PermissionGate` 在暂停前先刷盘 `checkpoint()`，立即终止本轮、清理沙箱并释放租约，审批或回答后在持租约的新进程中恢复。

---

### Jev 语义风控

新 Issue 从 `CODING` / `permissionMode: default` 开始。普通需求可在沙箱内读写、测试和创建本地分支，首次发布分支经过推送工具。本地新分支在工作树补丁头标记为未发布，恢复时从基线检出并还原补丁，首次推送后清除标记。显式 `/plan` 或流程指定的 Plan 保持只读，方案获批后恢复编码。会话待命与收到新指令均保留当前权限模式。

`issue_sessions.approval_mode VARCHAR(16) NOT NULL DEFAULT 'auto'` 独立保存外部操作的审批模式。启动时为已有表幂等补列，已有会话保留权限状态；新会话取 `DETENT_APPROVAL_MODE`。Hub 的 Developer 及以上成员可用 `/mode ask` 或 `/mode auto` 切换，`/mode turbo` 要求 Maintainer 或具备基础审批权的活跃 `prod_approver`。切换在租约内持久化，待审批卡继续有效。

**根规则由每次调用的 PreToolUse 执行。** 先校验角色、Plan、凭据、文件真实路径及注册工具的参数和 guard。越界和治理文件写入、Issue 工作树推送到默认或基线分支、无有效合并 SHA 的作业、黑名单资产及未通过验收的关单均被拒绝。破坏性命令、解释器或间接执行的脚本、生产写入（包括嵌套参数指定的生产目标）、人工负责的环境作业、发版和 GitLab 管理写入须经人工审批。每轮从 Hub 默认分支的 `.claude/settings.json` 提取 `permissions.deny` 和 `permissions.ask`，交给 SDK 匹配，保留规则优先级。配置的 Hub 无法读取时终止该轮。Skill 的内联命令须经普通 Bash 工具运行。Linux 通过 bwrap 挂载只读工作区根和可写工作树，并保护 .git、.agent、.claude、.mcp.json；macOS 使用 Seatbelt 和独占临时目录。显式 none 由部署层提供等效隔离。

**日常基线由 SDK settings.permissions.allow 表达。** 编码轮次采用 `acceptEdits`；显式 Plan 仍为 `plan`，只读角色采用 `default`。auto 和 turbo 允许工作区文件工具、TodoWrite、Agent、Skill、列明的本地开发命令、特性分支推送、创建 MR、工作树操作和监听。获授权的发言人可在 auto/turbo 下用工作区工具推送 Hub 特性分支并向 Hub main 创建 MR。合入 Hub main 仍须人工批准 MR。锁定的 MR 工作树可推送其登记的源项目与源分支，包括 fork 的默认分支，跨 fork 写入先核验 Bot 的源项目 Developer 权限。GitLab GET 和已核验的远端巡检按本次入参放行。工作区写操作和基线以外的 Bash 共用发言人权限、每轮额度（默认 6 次）与连续三次失败转人工的检查。ask 只保留读取和沙箱文件编辑，命令、会话状态变更及外部写入申请人工审批。

**超出基线的请求进入单次调用审批。** auto 通过 SDK PermissionRequest 对接 DecisionClient；仅 safe_reversible、noul 达到 JEV_THRESHOLD（默认 0.9）、impact ≤ 1.2 时放行。缺少 Jev、超时或评分不达标时，canUseTool 创建人工卡并 checkpoint 冷挂起。turbo 对合规请求免去语义裁决。两个 SDK 回调共享按调用 ID 和参数绑定的决定；遇到 Hub ask 时由携带规则来源的回调判定。进程内 MCP 处理器只消费一次本次授权。获批写入在执行前携带审批 ID 复检。

Delivery 共享同一实例。巡检校验批量大小、单行、长度和 NUL。只有 Jev 对全部命令给出纯只读结论才走免审巡检。逐条要求 pure_readonly、0.75 ≤ noul ≤ 1、0 ≤ impact ≤ 1.35；资产黑名单和账号授权校验始终生效。未获只读结论的命令走写审批，Jev 默认超时 6000 ms。Delivery 的发版、显式要求人工关单、生产变更与显式 Plan 保持人工审批。服务端隔离 Jev 密钥，错误与评论脱敏。

### 2.2 `@detent/core` 暴露的 4 个极简扩展契约（供 `@detent/delivery` 及未来其他模块接入）

为了保持 `@detent/core` 极度紧凑、不引入重型插件框架，仅定义以下 **4 个强类型接口**：

应用通过 `createDetentApp(config, { runner, tools, resolveTurnProfile, hooks, matchWebhookEvent, onInitSchema, onReady, renderStatusExtra })` 装配扩展。`runner` 为必填的 `AgentRunner`，其他扩展均可省略。`npm start` 使用适配包启动独立服务，Delivery 也允许调用方传入自己的运行器。Core 建立基础表后调用 `onInitSchema(pool)` 初始化业务表，Bot 身份就绪后调用扩展的 `onReady`。Delivery 在该钩子中启动任务扫描，并返回停服时等待扫描结束的清理函数。

#### 扩展点 1：自定义工具与治理级别注册（`DetentExtensionTool`）
```ts
type ToolAccess = 'readonly' | 'workspace' | 'write' | 'by_input';

export interface ExtensionToolContext {
  session: IssueSessionRow;
  repo: DetentRepository;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  approvalId?: string;
  readonlyExecution?: boolean;
  approvedBy?: string;
  profileName?: string;
  workflow?: { account?: string };
}

export interface DetentExtensionTool<TSchema extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  schema: TSchema;
  /**
   * - readonly:       plan 与 coding 阶段均可自动放行（如 JumpServer 只读巡检）
   * - workspace: 编码阶段的日常操作，受会话权限与写入额度约束
   * - write: 通过 guard 后进入请求审批
   * - by_input: guard 可将本次请求标为 readonly 或 manual
   */
  policy: ToolAccess;
  askInManualMode?: boolean;
  directExecuteOnApproval?: 'handoff' | 'resume';
  formatDirectResult?: (result: unknown, input: z.infer<z.ZodObject<TSchema>>, ctx: ExtensionToolContext) => string;
  /**
   * 只读与自动工具在 preflight 中校验一次。强制审批工具在发卡前与批准后各校验一次。
   * 返回 { ok: false, reason } 时直接拒绝，哪怕 LLM 幻觉想跳过前置步骤也无法绕过。
   */
  guard?: (input: z.infer<z.ZodObject<TSchema>>, ctx: ExtensionToolContext) => Promise<{ ok: true; policy?: 'readonly' | 'manual' } | { ok: false; reason: string }>;
  /**
   * 可选结构化审批说明，列出批准后的动作、作用范围和风险。
   */
  describeApproval?: (input: z.infer<z.ZodObject<TSchema>>, ctx: ExtensionToolContext) => ApprovalCardSpec | Promise<ApprovalCardSpec>;
  execute: (input: z.infer<z.ZodObject<TSchema>>, ctx: ExtensionToolContext) => Promise<unknown>;
}
```

使用 `defineExtensionTool({ schema, ... })` 定义每个工具，回调的入参类型从该工具的 Zod Schema 推导。返回的工具可放入同一个 `readonly AnyDetentExtensionTool[]`。对于获批的 `write` 调用与 `by_input` 写入，执行前复检和执行函数均收到对应审批记录的 `ctx.approvalId`。

批准后，Issue 的工具构建与执行守卫使用针对审批类型、工具名和已存参数解析的当前审批角色，并沿用轮次超时和租约中止信号。Issue 与 MR 编排器在会话租约内使用审批单保存的参数，复核审批人、当前工具集、角色、Hub deny、参数 Schema 和实时 guard，随后由服务端调用工具一次。工作树工具从远端分支和已存补丁还原沙箱，保存结果并清理临时目录。标记 `directExecuteOnApproval` 的扩展可在空工作区执行。外部 MCP 由运行器连接当前授权的服务，核对实时工具名称和 Schema 后直接执行。中间操作的脱敏 JSON 结果进入下一步模型上下文。异步 `handoff` 进入 IDLE 并检查收件箱，获批关单在复核验收条件后直接进入 DONE。SDK 内置操作仅可消费恢复轮次内的单次授权，Bash 绑定完整命令和执行选项。提问的答案直接随恢复消息提供。裁决结果、操作者和原因回写原卡。

#### 扩展点 2：外部 Webhook 事件扩展与受控会话唤醒（`resumeSession`）
- `SessionOrchestrator.resumeSession(sessionId: string, prompt: string, options?: { permissionMode?: PermissionMode; beforeRun?: (session: IssueSessionRow) => Promise<boolean> })`：
  - 取得租约并重读会话后先执行 `beforeRun`。返回 `false` 时直接释放租约。返回 `true` 或省略回调时继续检查待审状态，再设置权限模式并启动轮次。
  - 租约占用时抛出 `SessionBusy`，等待方案或工具审批时保留待审状态并拒绝续跑。
  - 受分布式租约锁保护的公开入口，供业务模块在收到外部事件（如目标仓库 **MR 被人工合并**、告警触发）后唤醒对应的 Hub Issue Session。
- 异步任务完成后，扩展通过 `deliverSystemEvent(sessionId, eventId, content)` 将结果写入收件箱。事件按会话与 ID 去重，仅新入箱的事件尝试取得租约。忙碌或待审会话保留消息。
- 通过验签和 Bot 过滤的非内置事件交给同步匹配器 `matchWebhookEvent(event)` 校验。返回 `null` 时，网关将事件提交到队列评估 Hub 策略并响应 202；未配置策略匹配器时响应 200 和 `{ ignored: true }`。返回 `{ key, handle(orchestrator) }` 时，网关提交到与内置事件共用的 WebhookQueue 后即响应 202。队列按 eventId 去重，同一 key 串行，遇到 `SessionBusy` 退避重试。停服时中断退避并等待在途处理结束。

#### 扩展点 3：SOP 与审批人策略解析（`TurnProfileResolver`）
轮次启动与审批授权均调用 `resolveTurnProfile({ session, repo, gitlab })`。`gitlab.getIssue(project, iid)` 提供 Issue 的 ID、IID、标题、描述、标签和状态，供运行器选择原生 Agent 并识别工单指派。`gitlab.hasApprovalPermission(project, userId, minAccessLevel?)` 可用于复用项目成员权限检查。

```ts
export interface TurnProfile {
  name?: string;
  workflow?: { account?: string };
  readonly?: boolean;
  /** 追加到 System Prompt 的业务规范（如环境变更规范、JumpServer 约束说明） */
  extraSystemPrompt?: string;
  /** 本次会话允许启用的扩展工具白名单（调用方扩展可显式限定） */
  enabledExtensionTools?: string[];
  /** 是否禁用 Agent 内置 Bash 工具（例如高敏感交付 Agent 禁止直接执行任意 Shell） */
  disableBash?: boolean;
  /** 自定义审批人权限校验（例如生产变更要求 Maintainer 或指定 SRE 用户名单） */
  canApprove?: (params: { projectId: number; userId: number; username: string; approvalType: ApprovalType; toolName: string; toolInput?: Record<string, unknown> }) => Promise<boolean>;
}
```

Issue 编码轮次的 `detent_merge_mr` 由 `canBotMergeMr` 授权。Core 校验会话归属、实时 MR、流水线与完整文件清单，按 head SHA 合并并归档独占工作树。Delivery 核对非生产 owner，检查改名前后所有路径。会话裁决产生的人工审批卡等待有权成员投票。流程可通过 `requiresHumanApproval` 将具名负责人等额外边界固定为人工审批；`formatApprovalDenial` 可在拒绝时点名负责人。

`detent_gitlab_api` 通过标准 GitLab REST 创建 Hub Issue，保留请求字段及 GitLab 的响应。新工单遵循常规指派和事件入口。release 在 pre 的 `promotion_gate` 通过后按请求交接给生产 env-change 工单。晋级前按实际配置、运行版本与健康逐服务核对前置环境；阻断后的越级发布须由目标环境人类负责人具名说明原因。

#### 扩展点 4：审计生命周期回调（`SessionLifecycleHooks`）
- 审批记录从 PENDING 更新为 APPROVED、REJECTED 或 EXPIRED 后，成功写入决策的一方调用 `onApprovalResolved(approval, session)`。
- 每个成功完成的轮次在消息、工作区和最终会话状态保存后调用 `onTurnCompleted(session, result)`，其中 `result` 是本轮最终文本。钩子异常写入脱敏日志，审批和轮次按已保存的结果继续。

---

## 三、 `@detent/delivery`：受治理 AI 变更交付中枢详细设计

### 3.1 生产环境变更 6 阶段端到端闭环

```mermaid
sequenceDiagram
    autonumber
    actor Ops as 交付/运维工程师 (GitLab)
    participant GL_Hub as GitLab 工作区仓库 (Issue)
    participant GL_Ans as GitLab Ansible 仓库 (MR)
    participant Detent as Detent (@detent/core + @detent/delivery)
    participant JMS_RO as JumpServer 巡检
    participant JMS_Job as JumpServer 任务中心

    rect rgb(235, 245, 255)
        Note over Ops,JMS_RO: 阶段 1 & 2：发起变更工单 -> JumpServer 只读巡检 -> 产出变更方案
        Ops->>GL_Hub: 创建环境变更 Issue #88 (如标签 delivery::env-change)
        GL_Hub->>Detent: Issue Hook (open) -> 匹配 env-change SOP
        Detent->>JMS_RO: jms_list_assets & jms_exec (只读巡检目标主机现状)
        JMS_RO-->>Detent: 返回当前 Nginx/配置/服务状态
        Detent->>GL_Hub: 输出《环境变更实施方案审批卡》(现状 + 变更脚本计划 + 回滚方案)
    end

    rect rgb(255, 248, 230)
        Note over Ops,GL_Ans: 阶段 3 & 4：第一道门禁(方案审批) -> 编写 Ansible 脚本并提交 MR
        Ops->>GL_Hub: 对方案卡片点 👍 或回复 /approve
        GL_Hub->>Detent: Emoji/Note Hook -> 切换 CODING 模式
        Detent->>GL_Ans: 检出 ansible-infra 分支 -> 编写/修改 Playbook -> 创建 MR !205
        Detent->>GL_Hub: 回复 MR !205 链接，提示「请人工 Review 并合并 MR，合并后将自动进入执行审批阶段」
    end

    rect rgb(232, 245, 233)
        Note over Ops,GL_Hub: 阶段 5：第二道门禁(人工合并 MR) -> 自动唤醒原 Issue Session
        Ops->>GL_Ans: 人工 Review Ansible Playbook Diff 并点击 Merge MR !205
        GL_Ans->>Detent: Webhook: Merge Request Hook (action: merge, merge_commit_sha: 9f8e7d)
        Detent->>Detent: resumeSession 取得租约，beforeRun 原子标记 merged，记录 SHA、合并人及时间
        opt 首次记录合并
            Detent->>GL_Hub: 发布合并通知并说明待审批或自动续跑
            opt 当前无需等待审批
                Detent->>Detent: 用 default 权限模式恢复同一 Agent Session
            end
        end
    end

    rect rgb(255, 235, 238)
        Note over Ops,JMS_Job: 阶段 6：第三道门禁(执行前硬校验 + 人工审批) -> JumpServer 任务中心执行 & 只读验收
        Detent->>Detent: Agent 调用 jms_job -> Policy Guard 硬校验 MR !205 必须已 merged 且 SHA 一致
        Detent->>GL_Hub: 弹出【生产变更执行审批卡片】(展示资产组 / 已合并 MR SHA / Playbook 路径)
        Ops->>GL_Hub: 运维负责人点 👍 或回复 /approve 放行执行
        Detent->>JMS_Job: 调用 JumpServer 任务中心 API 执行已合入的 Ansible Playbook
        JMS_Job-->>Detent: 立即返回任务 ID 与审计链接，本轮结束
        Detent->>JMS_Job: DeliveryJobPoller 查询终态并持久化待投递标记
        Detent->>Detent: deliverSystemEvent 按 jms-job:任务ID 去重唤醒，再确认投递
        Detent->>JMS_RO: jms_exec (执行变更后只读健康验收)
        Detent->>GL_Hub: 输出《变更交付完成报告》(MR + 审批人 + JumpServer 任务链接 + 验收结果)
    end
```

---

### 3.2 `@detent/delivery` 内置的 JumpServer MCP 工具集与安全护栏

| 工具名 | 绑定凭证 | 治理级别 (`policy`) | 强制守卫 (`guard`) | 功能说明 |
| :--- | :--- | :--- | :--- | :--- |
| `jms_list_assets` | Hub AccessKey | `readonly` | 仅限查询已授权节点/主机组 | 按搜索词或节点查询已授权资产的 ID、名称与地址 |
| `jms_exec` | 巡检或作业凭证 | 按命令与环境裁决 | 全批 Jev 纯只读走巡检；其余走写审批，生产强制人工 | 「⚠️ 非 GitOps 临时直执」卡列出命令、资产及原因；执行前登记审计 |
| `jms_job` | Hub AccessKey | **`write`** | **1. 硬校验对应 Ansible MR 在 GitLab 中实时确认为 `merged` 且 `merge_commit_sha` 匹配**<br/>**2. 校验目标资产组不在黑名单**<br/>**3. 审批前与放行后双重校验** | 通过 JumpServer 任务中心（Ops Job Center）下发指定仓库、指定已合并 Commit 的 Ansible Playbook 任务，并通过注入的 tracker 记录实际执行 ID |
| `jms_job_status` | Hub AccessKey | `readonly` | 必须由 tracker 确认本 Session 拥有任务 ID；未配置则拒绝 | 按需查询 JumpServer 任务中心执行状态、标准输出摘要及 JumpServer Web 审计链接 |

环境变更 SOP 的验收点包括异步提交、回调核验和关单。终态与 `callback_pending` 在同一次更新中提交。投递失败后重新扫描终态行并使用已保存的摘要，收件箱按会话和事件 ID 去重。

同一 Delivery 实例的能力解析和任务扫描共享 HTTP 客户端，最多缓存 16 个连接配置。URL、组织、认证信息和超时决定配置指纹。客户端复用节点、账号与端点探测结果，并行读取多个资产的账号。任务按 `DELIVERY_JOB_POLL_INTERVAL_MS` 固定周期扫描，设为 0 时停用。

Stage 3 通过 `createDeliveryApp(config, options)` 装配。Hub 配置服务地址和 `auth` 后启用四个工具。默认使用同一 AccessKey 做 HMAC-SHA256 签名。未配置 Hub 条目的旧部署仍可使用环境变量为两个角色分别指定凭证。巡检与 Playbook 均校验资产账号，并发送 `runas` 和 `runas_policy=skip`。

执行前按目标项目和 IID 重读 GitLab MR，默认拦截失败流水线。HTTP 客户端按合并 SHA 下载 GitLab ZIP，将指定相对路径作为私有 Playbook 的入口，保留同一提交中的角色、文件和相对引用。归档下载及解压各限 64 MiB。GitLab 凭证仅用于 GitLab 请求。任务变量遵循 Job Center 的 `jms_` 命名空间，例如参数 `version` 在 Playbook 中为 `jms_version`。审批卡渲染时从 GitLab 重读 MR。默认追踪器使用共享 MySQL 连接池写入交付审计。

> [!CAUTION]
> **四重防绕过安全机制（Defence in Depth）**：
> 1. **父进程工具门禁**：JumpServer AccessKey 仅由服务端使用。只读流程隐藏执行工具，巡检命令通过硬拦截和只读判断后才能提交。生产执行须通过 prod 审批。
> 2. **禁止裸连 SSH / 本地直跑 Ansible**：交付类 Agent（如 `env-change SOP`）通过流程的 `allow_bash` 控制本地 Shell，所有环境触达必须走 JumpServer 工具。
> 3. **代码硬校验 MR 已合并**：即使 Prompt 提示词被绕过，只要目标 Ansible MR 还没在 GitLab 上真实 `merged`，`jms_job.guard()` 会直接以硬代码拒绝执行。
> 4. **三方审计闭环**：每一次 GitOps 生产作业在 MySQL `delivery_executions` 表中将 **GitLab Issue（工单与审批人） + GitLab MR（已合并的 Ansible Commit SHA） + JumpServer Job ID（执行日志与堡垒机审计记录）** 强关联存证。

---

### 3.3 会话权限解析

显式流程标签使用对应 SOP 的能力、账号、审批等级和关单策略。缺少必需能力时，编排器在创建沙箱前发布配置指引并回到 `IDLE`。工具审批按当前 Hub 配置复核授权。生产工具与生产级能力包使用名单加项目权限门槛，名单为空时按生产权限等级核验。方案审批使用普通项目权限。

## 四、 MySQL 8.0 数据模型增量演进

会话使用七张 Core 表和一张 Delivery 审计表。`issue_sessions.agent_session_id` 标识运行器会话。初始化程序原地重命名旧列，原会话 ID、消息序号和历史均可继续使用。交付审计关联会话与批准的工具执行，可关联本会话 MR。

```mermaid
erDiagram
    ISSUE_SESSIONS ||--o{ SESSION_MESSAGES : "1:N 纯增量消息 (@detent/core)"
    ISSUE_SESSIONS ||--o{ SESSION_INBOX : "1:N 轮中指示 (@detent/core)"
    ISSUE_SESSIONS ||--o{ SESSION_PIPELINE_WATCHES : "1:N 流水线等待 (@detent/core)"
    ISSUE_SESSIONS ||--o{ SESSION_WORKTREES : "1:N 跨项目分支 (@detent/core)"
    ISSUE_SESSIONS ||--o{ SESSION_MERGE_REQUESTS : "1:N 跨项目 MR (@detent/core)"
    ISSUE_SESSIONS ||--o{ APPROVAL_REQUESTS : "1:N 方案/工具/执行审批 (@detent/core)"
    ISSUE_SESSIONS ||--o{ DELIVERY_EXECUTIONS : "1:N 变更执行审计 (@detent/delivery)"

    SESSION_PIPELINE_WATCHES {
        char(36) id PK
        char(36) session_id FK
        bigint target_project_id
        bigint pipeline_id "可空"
        varchar(255) ref_name "可空"
        varchar(16) status "PENDING | RESOLVED | EXPIRED"
        datetime created_at
    }

    SESSION_MERGE_REQUESTS {
        char(36) id PK
        char(36) session_id FK
        bigint target_project_id
        bigint mr_iid
        varchar(32) mr_state "opened | merged | closed"
        varchar(64) merge_commit_sha "新增：MR 合并后的最终 Commit SHA (用于硬校验)"
        varchar(128) merged_by "新增：合并人 GitLab username"
        datetime merged_at "新增：合并时间"
    }

    DELIVERY_EXECUTIONS {
        char(36) id PK "UUID"
        char(36) session_id FK "关联 Issue Session"
        char(36) mr_id FK "可空，关联已登记的 MR"
        char(36) approval_id FK "关联执行前人工审批单 ID"
        varchar(64) agent_profile "执行本次变更的 Agent 角色"
        varchar(128) jumpserver_job_id "JumpServer 任务中心 Job ID"
        varchar(512) jumpserver_job_url "JumpServer 审计详情链接"
        varchar(255) playbook_path "执行的 Ansible Playbook 路径"
        varchar(64) commit_sha "执行对应的已合并 Git Commit SHA"
        json target_assets "目标资产/主机组 JSON"
        varchar(32) status "PENDING | RUNNING | SUCCESS | FAILED"
        mediumtext output_summary "执行输出摘要"
        datetime created_at
        datetime finished_at
    }
```

`session_watches` 在 `(target_project_id, watch_kind, status)`、`(session_id, status)`、`(group_id, status)` 与 `(status, next_check_at)` 上建索引，统一承接 `merge_request`、`pipeline`、`issue`、`deployment`、`tag` 与通用 `webhook` 事件监听。单目标或 `wait_mode: 'any'` 命中时在事务内将自身置 `RESOLVED`（同组其余置 `CANCELED`）并以 `watch:<watchId>:<eventKey>` 去重入箱；`wait_mode: 'all'` 在前 N-1 项命中时仅发轻量进度评论（不唤醒 LLM），最后一项命中时汇总全组摘要一次唤醒。`Watchdog` 对到期未决记录在事务外按 `60s → 120s → 300s` 退避兜底核验，超时置 `EXPIRED` 并唤醒会话。MR 监听在 Webhook 匹配和 REST 复核时均将 GitLab 动作名 `merge`、`close`、`approval` 对应到 `merged`、`closed`、`approved`。人工关单、中止、重置和恢复耗尽将未决订阅置为 `EXPIRED`。`/status` 列出未决监听。

`delivery_executions.mr_id` 可空，已登记 MR 保留外键，外部 MR 的项目、IID 与 SHA 保存在关联审批单。同步临时直执使用审批单派生的唯一执行 ID，执行前登记 UNCONFIRMED，取得返回后记录终态与输出。中断后保留待核对状态，按堡垒机审计和主机实测确认结果，轮询器仅处理异步作业。

`delivery_executions` 使用 InnoDB，与 Core 外键使用相同的 `utf8mb4_bin` 排序规则。共享池初始化完成后登记提交时的角色、目标资产、Playbook 和合并 SHA。`(session_id, jumpserver_job_id)` 唯一标识会话中的任务，`(session_id, created_at)` 支持按时间列出审计记录。结果查询保存状态与摘要，首次进入 SUCCESS 或 FAILED 时保存毫秒级完成时间。`/status` 在状态和 MR 摘要下显示已有执行记录、关联审批单与任务链接。

---

## 五、 V3 架构演进：Hub 仓库 SOP 驱动与可空能力包（方案 A）

### 5.1 设计动机与核心边界

企业交付流程千差万别（例如发版策略可能是“合并 `main` 后直接打 tag”，也可能是“拉 `release/vX.Y` 改版本号再合并打 tag”；运维执行面可能是 JumpServer + Ansible，也可能是纯 GitLab CI / ArgoCD / 自研发布平台）。V3 将 **“硬安全门禁”** 与 **“软业务流程”** 彻底解耦：

| 层次 | 承载位置 | 职责边界 | 变更方式 |
| :--- | :--- | :--- | :--- |
| **Layer 3：软交付流程（SOP）** | **GitLab Hub 仓库**（`AGENTS.md`、`skills/<id>/SKILL.md`、`.gitlab/issue_templates/*.md`） | 分支/Tag 策略、前后置检查清单、MR 编排步骤、回滚与报告格式、自定义新流程（如 `skills/hotfix/SKILL.md`） | 客户直接编辑 Hub 仓库 Markdown 并合并到受保护默认分支，**下一轮立即生效、零发版、自带 Git Review 审计** |
| **Layer 2：可空能力包（Capability Packs）** | `@detent/core`（`gitlab-release`）+ `@detent/delivery`（`jumpserver`）+ 用户扩展（`capabilities`） | 封装外部系统原子工具及其**工具级硬守卫**；**所有非基础能力均可空**，未配置即不注册，不向未启用客户暴露无关提示词 | 通过环境变量按需开启，或通过 `DetentCapabilityPack` 接入自有工具 |
| **Layer 1：硬治理底座** | `@detent/core` 编排器与 `PermissionGate` | 无状态 Pod、MySQL 增量持久化、Plan 门禁、工具审批卡、RBAC 审批人校验、能力/SOP 缺失预检与 Issue 提示、Hub 治理文件写保护 | 平台代码保障，**不可被 Markdown SOP 弱化或绕过** |

### 5.2 Hub SOP 契约

Hub 根规范为 `AGENTS.md`，缺失时读取 `AGENT.md`。沙箱中的 `CLAUDE.md` 指向同一份规范。每轮沙箱保留完整的 `skills/`，只读映射至 `.claude/skills/`，并加载 Hub 的 `.claude/agents/*.md`。各技能在 `skills/<name>/SKILL.md` 中声明 name 和 description，正文描述操作步骤。沙箱投影跳过 Hub 提交的符号链接。Issue 标签匹配原生 Agent 名称时采用该 Agent；剥离可选的 `agent::` 前缀，作用域分隔符 `::` 对应名称中的 `-`。晋级控制器通过 `agent::<name>` 选择三个原生角色。每个可用工具仍按实际操作和环境审批。

每个 Issue 使用一个工程会话。主会话按需读取 `skills/<id>/SKILL.md` 和相关 Skill，直接调用已就绪的工具。只读诊断结束后汇报证据并进入 `IDLE`。显式方案阶段通过 `ExitPlanMode` 登记方案，进入 `WAITING_PLAN`，用户在 GitLab 点 👍 批准后继续实施。SDK 的 `canUseTool` 在提交时保存 checkpoint 并冷挂起。内置 `AskUserQuestion` 同样冷挂起，恢复时针对原问题一次性返回 `updatedInput.answers`。MR 在方案模式直接答复时发布结果并回到 `IDLE`，调用 `ExitPlanMode` 才进入方案审批。

父进程按工具策略执行门禁。

- `readonly` 允许方案阶段和实施阶段使用。
- `by_input` 由父进程对本次参数选择只读、人工或受治理的写入路径。
- `workspace` 在编码阶段使用日常基线。
- `write` 在裁决前和获批执行前复检硬守卫，生产工具须经生产审批人确认。

`gitlab-release` 的 `detent_trigger_pipeline` 在编码阶段触发目标仓库流水线，并在 `watch` 默认为 `true` 时通过统一 `WatchEngine` 登记 `pipeline` 监听。每次最多传 20 个变量，变量名最多 255 字符，单值最多 1000 字符。异步等待统一由 Core 工具 `detent_watch` / `detent_unwatch` 承担（支持 `merge_request`、`pipeline`、`issue`、`deployment`、`tag`、`webhook` 与 `wait_mode: 'any' | 'all'`）：登记前后各实查一次覆盖终态竞态，已达终态直接返回，未决时结束本轮释放租约；同时诊断目标项目 Webhook 覆盖率并返回 `webhookWarnings`。取消 `all` 组内一项时取消整组待决项。异步合并同步元数据时，持有有效租约的会话保留活跃工作树供当前轮次保存检查点并在关单时归档。

`skills/env-topology/SKILL.md` 定义每个环境的配置文件、资产、审批交接及 `promotion_gate`。发布先记录稳定 Tag，再按环境分别修改配置、离线验证、提 MR、由负责人合并、部署和核验。需要跨仓验收时由该文件指定 gate；失败后停止晋级，沿同一套动作回退故障环境并保留工单。独立的日常运维也复用此流程。

模型代理在父进程脱敏并认证请求，向上游发送 Messages 和 token 计数请求前，仅在配置 `AGENT_MODEL` 时覆盖请求中的模型名。

## 六、 V4 架构演进：Issue 自动闭环终止条件与真实服务栈 SOP 验收

### 6.1 设计原则：将“轮次结束（`IDLE`）”与“工单闭环（`DONE` / `closed`）”解耦

在多轮审批与跨库 MR 协作场景下，单轮结束（`IDLE`）往往只是在等待人工 Review、合并或追问，**绝不能在每轮结束后无条件关闭 Issue**；但当需求与当前 Hub SOP 的全部验收条件都已满足时，工单也不应长期滞留在 `Open` 状态。

V4 通过 **3 层组合机制** 实现安全可控的 Issue 闭环：

1. **新增状态与标签**：`SessionStatus` 新增 `'DONE'`，对应 GitLab 状态标签 `detent::done`（清晰区分等待中的 `detent::idle` 与已闭环的 `detent::done`；人工手动关闭 Issue 同样同步为 `DONE` / `detent::done`）。
2. **按工单指派处理关闭**：默认由人关闭工单。指派给 Bot 时提供关单工具，执行前再次检查指派。调用方可通过 `TurnProfile.closePolicy` 配置 manual、auto 或 approve。
3. **代码层硬守卫与轮次末尾延迟原子关闭**：
   - **`detent_close_issue` 硬守卫（不可被 LLM 幻觉绕过）**：
     1. 非 `readonly` 流程在 `permissionMode === 'plan'` 阶段（方案尚未批准）严禁关单；
     2. 存在其他 `PENDING` 审批请求时严禁关单；
     3. 当前会话在 `session_merge_requests` 中只要还有任意一条 `mr_state === 'opened'` 的未合并 MR，严禁关单（防止刚提 MR 就误关）；
     4. 存在 PENDING 流水线订阅时须等回调，复核通过才能关单。
     5. 支持扩展钩子 `canCloseIssue({ session, repo })`：`@detent/delivery` 校验若本会话存在 `delivery_executions` 记录且最新一条状态非 `SUCCESS`，严禁关单。
   - **延迟原子收口**：`detent_close_issue` 在轮次中仅记录待关闭请求；只有本轮 Agent 正常结束且未抛错时，编排器按序完成 **增量落库 transcript → 保存工作区检查点 → 复核关单守卫 → 归档全部活跃 Worktree → 刷新最终评论 → 调用 GitLab `closeIssue`（`state_event: 'close'`）→ 状态置为 `DONE` 并打上 `detent::done`**。Bot 自身关闭触发的 `issue (close)` Webhook 被 `isBotUser` 自动忽略，零自环；人工后续在 GitLab 点 Reopen 并发表评论可无缝恢复会话。
   - **已闭环会话防误唤醒**：`@detent/delivery` 的 MR 合并处理器对已处于 `DONE` 的会话记录合并信息但不再自动拉起新轮次。
4. **人工重开 Hub Issue**。重开时校验发言人的项目权限和 GitLab 实时 `opened` 状态。已有 `agent_session_id` 或 `reset_at` 的会话从 `DONE` 回到 `IDLE`，恢复次数归零，权限模式回到 `default`。没有待处理人工评论时同步 `detent::idle` 并发一条保留上下文的提示，模型调用次数为零。首次启动才使用标题和描述。
   GitLab 的“Comment & reopen”可以先投递带 `closed` 快照的评论。评论先到时，在同一个 MySQL 事务内按事件键写入人工评论并重开会话，随后由租约持有者消费。后到的重开事件跳过提示。重开先到时，租约持有者在交还租约前检查收件箱，两种顺序都只执行一次新评论。

### 6.2 真实服务栈 SOP 验收

真实栈提供 `npm run e2e:up`（启动环境）、`npm run e2e`（构建并运行 SOP 场景）和 `npm run e2e:down`（拆除环境）。测试通过真实 GitLab API 创建 Issue、审批与合并 MR，由项目 Webhook 驱动 Delivery 和 Agent。关单后核对 GitLab 的 `closed`、`detent::done` 与 MySQL 的 `DONE`、Worktree 归档记录。涉及生产执行时，再对照已审批的 MR SHA、JumpServer 任务结果和交付审计记录。

---

## 七、外部 MCP 能力包

### 声明式外部 MCP 能力包

`createDetentApp` 在启动时读取 `DETENT_MCP_CAPABILITIES_FILE` 并校验服务声明。每轮按当前角色选择服务，由 Claude Agent SDK 连接并发现其原生工具。以下部署示例用环境变量为注册表工具提供凭证。

```json
{
  "capabilities": [
    {
      "name": "harbor-sync",
      "approverTier": "prod",
      "transport": {
        "type": "streamable-http",
        "url": "https://mcp.example.com/harbor",
        "headers": { "Authorization": "Bearer ${HARBOR_SYNC_TOKEN}" }
      },
      "toolPolicies": { "check_image_exists": "readonly" }
    }
  ]
}
```

在 Hub 能力配置中启用本包后，SDK 以 `mcp__<服务名>__<工具名>` 提供远端工具。上例中 `mcp__harbor-sync__check_image_exists` 可在 Plan 调用，未指定策略的 `mcp__harbor-sync__sync_image` 默认 `always_approve`，在 Coding 阶段通过工具审批后才调用远端。`toolPolicies` 可覆盖 `defaultPolicy`，声明保留远端原名。SDK 按完整发现列表核验工具名。人工审批在 approval_requests.remote_tool_name 保存发现的原名，包括使用默认策略的工具。直执时重新发现并逐字匹配，遇到规范化重名、原名变化或缺少原名的旧卡时要求重新审批。自定义认证头的值参与脱敏及入参凭据检查。缺失凭证时能力包携带 `setupHint` 并停用。连通性由 SDK 在本轮初始化时检查。外部工具调用默认超时 30 秒，SDK 支持的最小超时为 1 秒。

父进程展开认证头，经 SDK initialize 控制消息交给连接远端的 CLI。子进程环境和命令行不包含这些头，模型请求、轨迹和持久化会话沿用凭证脱敏。Delivery 复核当前能力配置，验证工具仍启用，并对 `approverTier: prod` 包的工具执行生产审批权限校验。Plan 保持普通项目审批权限。示例 `image-sync` 默认可通过 GitOps 清单 MR 与 CI 完成同步，也可配置此能力包。[镜像同步 Agent](../examples/hub-workspace/skills/image-sync/SKILL.md)

### 集成验收

镜像同步用例在 GitLab 和 MySQL 验证私有 Skill、只读 MCP 查询、生产工具审批、凭证脱敏与关单。

## 八、V6 控制面基础

`issue_sessions` 以会话类型、项目 ID 和资源 IID 唯一标识 Issue 或 MR。旧数据升级为 Issue。主表增加自动修复次数、最近失败的流水线 ID 和恢复次数。MR 默认进入 CODING，使用 default 权限模式。创建 MR 时将已识别的 Bot 加入受理人。

`session_inbox` 以 `(session_id, event_id)` 去重，按递增 ID 在短事务内消费。普通评论先入库再尝试取得租约。SDK 的 PostToolUse 读取当前会话的待处理评论。轮末若有新消息，在同一租约下创建下一轮沙箱。发布最终评论后，只有收件箱为空才结束正常轮次。等待审批的会话保留人工门禁。

Issue 与 MR 的模型轮次共用 `TurnRuntime.executeTurn`。各编排器完成准入检查后启动沙箱，共享 transcript 水合、增量落库、进度评论和工作区检查点。冷挂起、中止和失败走同一条清理路径，轮末在 `finally` 中销毁沙箱。Issue 关单和 MR 讨论串回复由各自的编排器处理。

Watchdog 以无锁查询发现过期的活跃会话和遗留消息。抢占恢复租约时同时比对扫描到的到期时间。成功轮次清零恢复次数。次数用尽后会话进入 FAILED，旧的待处理消息标为 EXPIRED，GitLab 评论提示用户重新发送。定时器在 Fastify 就绪后启动，关闭时等待在途扫描结束。

Hub 默认分支可提供如下 `events.json`。规则按顺序处理，`actionType` 指定处置，此时可用 `action` 匹配 GitLab 操作。省略 `actionType` 时，`action` 直接指定处置。过滤字段支持单个字符串或非空字符串数组，数组内任一值匹配即可。项目和分支支持 `*` 通配符。`semantic` 只向 Jev 发送简短摘要、提示与候选动作，故障时使用 `fallbackAction`，缺省为 notify。

```json
{
  "version": 1,
  "rules": [
    { "event": "release", "action": "create", "actionType": "notify", "notifyTarget": "hub_issue" },
    { "event": ["build", "deployment"], "project": "apps/*", "status": ["failed"], "branch": ["main", "release/*"], "action": "notify", "notifyTarget": "commit" }
  ]
}
```

内置 Issue 与流水线处理优先，已匹配的扩展继续拥有其事件。进入策略处理的事件由 WebhookQueue 加载并评估规则。通知按资源、提交或 Hub 告警 Issue 投递，再调用可选的 `onNotify`。资源缺少 Issue 或 MR 时优先使用提交，缺少提交时创建 Hub 告警 Issue。人为事件带有 actor ID 时，`run` 先校验其在来源项目的审批权限，缺少项目 ID 时校验 Hub 权限。通过后按常规运行流程处理。运行流程将摘要投递到关联的 Hub Issue，缺少关联时创建指派给当前 Bot 的 Issue 并进入常规轮次。既有工单沿用其受理人，轮末关单仍需复核实时指派和全部关单条件。

项目可单独订阅 push，默认钩子的 `push_events` 为 false。分支删除与缺少 ref 的 push 跳过 run。规则可设 `reuseActiveIssue: true`，按事件类型、来源项目、ref 和 Hub 标签匹配最新的未完成 Issue。`issue_sessions.source_key` 为可空、有索引的 VARCHAR(255)，启动时补列建索引。首次创建按来源键互斥，DONE 后的新事件创建新工单。每个事件立即按 ID 去重入箱。`debounceSeconds` 可设 0–600，正值按会话重置本 Pod 的唤醒定时器，首个事件至唤醒最多为窗口的三倍或 300 秒，取较小值。停服清理定时器，后续 Pod 可从持久收件箱恢复。

Issue 编码轮次通过 workspace 工具 `detent_git_integrate` 在已检出的工作树拣选、合并或回退本地提交。工具按需从该项目补取历史，冲突时中止操作并返回脱敏文件名；推送沿用 `detent_commit_and_push` 的分支守卫。审批挂起时，工作树检查点为尚未推送的提交保存相对上次远端头的 Git bundle，并另存工作目录差异。新 Pod 从该基线恢复原提交 SHA、作者和父提交，再应用未提交改动。沙箱 Bash 的 Jev 裁决包含临时工作区、只读 Git 元数据与凭证隔离上下文。

### 分支晋级控制器

仅当非删除 push 命中 Hub 默认分支的 run 规则且带有 `branch::promote` 时接单。默认 Webhook 关闭 push，Hub 模板不预置 push 规则。接入工单通过只读 `detent_inspect_project` 一次盘点有效权限、所有分支保护、托管回调事件、CI、OCR 和 Hub 项目配置，沿用目标项目及 Hub 的发言人权限校验。普通项目成员可在盘点中查看分支与配置；仅在全部发言人具备目标项目 Maintainer 权限时读取托管回调，无法读取时返回 null，由维护者确认后复核。

`PromotionController` 复用批次来源键、收件箱和每个资源的独立租约。推送入箱与防抖截止时间同事务提交，窗口默认 15 秒，最长为窗口的三倍与 300 秒的较小值。`issue_sessions.promotion_batch` 保存项目、分支、摄入进度和正在发布的拆单计划。`promotion_due_at` 带索引，供 Watchdog 重启续跑。`session_merge_requests.promotion` 保存源提交、作者、队列、初始及已发布 SHA、修复次数、审查指纹及对应的人工豁免、回流或回退凭据。老记录的新增列为 NULL。

提问和误报豁免绑定提交 SHA、比较基线、流水线及该轮 OCR 发现与裁决。同 SHA 流水线重跑后会重新核验并撤下旧卡。审查摘要和队列阻断通过交互网关通知。

前一已完结批次的开发分支头仍为当前祖先时，用它截断历史扫描。来源键索引与 MR 关联索引支持仅投影已覆盖的原始及维护 SHA。普通双亲合并的拓扑节点无需重复拣选；含人工冲突解决的合并按第一父提交的净差异交付，并将引入的原作者及 SHA 绑定在同一单元。

Webhook 接收端先将规范化 push 按唯一 `push_key` 写入 `session_inbox` 后回执。工单建立前的收件项允许空 `session_id`，队列和 Watchdog 按索引 `route_due_at` 领取到期投递。在工作端读取 Hub 策略、校验权限，匹配晋级时在同一事务中把原收件项关联至批次并设置防抖截止时间。合并与关单通过 push_source_key 索引核对同一来源尚未完成路由的推送。其他事件动作沿用 Hub 规则。路由写 GitLab 前续租，丢失租约时取消外部写入；关联批次和完成路由均核验到期时间。不同类型的 Watchdog 恢复任务独立报告故障。

接入晋级时在一次托管 Webhook 创建审批中显式订阅 push。服务端固定 URL、密钥和 SSL 校验，接受布尔 push_events。已安装的旧回调缺订阅时才更新。Hub 的 events.json 在同一条 push 规则上配置 targetBranch（默认 main）和 fixMode（默认 ask，可选 auto）。批次按 push、项目、源分支和 branch::promote 规则同步修复模式，首次生成计划前可同步目标分支。限于某次推送 action/status 的晋级规则须改为来源分支规则；控制器遇到此类规则时暂停，避免回退到后续更宽的规则。项目 Markdown 提供可选模块上下文与测试约定。

父进程在部分克隆中一次读取提交元信息与路径，有界并发提取拆单差异。三个原生 Agent 为 promote-splitter、code-reviewer、bug-fixer。拆单提供 summary、changes、impact；父进程渲染 MR 说明和含共同作者的 Squash 消息。CI 成功且原生 OCR 通过时直接发布通过评论；仅异常时调用 code-reviewer 归因。自动修复及自动合并前重读当前规则。停用晋级规则后，健康 MR 也会挂起交给维护者。修复上限两次，人工卡优先通知原作者，有项目权限的成员可按当前 SHA 回答。建单落库后立即唤醒 MR，缺少 CI 时退避复核。

MR 的 state 记录 VERIFYING、AWAITING_USER、AUTHORIZED_FIX、WAIVED、PARKED 或 SETTLED。打开的 MR 换头即撤下旧卡并重新核验；确认卡接受编号、推荐快捷词和选项原题。终态冲突卡答复后进入 PARKED，暂缓时保持 IDLE，选择补推时在源分支变化后重试回写。批次逐项保存计划，在推送前记录 preparedHead 供中断后核对远端；已有 MR 持租或开发分支无更新时在克隆前让出。后启动的 MR 看到计划也会让出；双方都只读对方状态，各自独立持租。若已开始的合并先完成，批次按实时 MR 终态为未发布的提交重新拆单。批次在推送和写 MR 前续租，Git 与 GitLab 写请求继承轮次的中止信号。父进程核验实时 MR、SHA、流水线、原生 OCR、完整差异、生产路径与目标、基线及同链前序，最后只读复核批次计划与推送收件箱，拆单持租期间让出合并，续租当前 MR 后按 SHA 合并。旧布局的在途记录或缺少说明的计划会暂停并保留现场供维护者核对，升级前应由旧版本结清已推送的在途单元。若已升级且旧计划缺少 preparedHead，维护者先备份并核对远端分支；建单计划恢复到分支尚未创建的状态，追加计划恢复到登记的 MR 头，再唤醒批次。

合并后将目标头正向合入开发分支，冲突文件须通过双侧 blob 校验。未合并关闭后逆序回退原始提交，关闭的前序将后继转为草稿。终态写回使用普通推送，分支并发更新时重新计算。仅在所有 MR 完成回写、来源分支核对完毕且收件箱为空后结束批次。生产交接保留打开的 MR 和工单。

已回退的 MR 被重新打开时转为 Draft 并通知人工复核。控制器的错误恢复受 `WATCHDOG_MAX_RECOVERIES` 限制。修复结果、失败与生产交接通过 InteractionGateway 通知。原作者可由 Hub 联系邮箱、唯一姓名或 GitLab 账户的公开提交邮箱核实；未匹配到账号时，仍可由项目成员授权修复可定位的缺陷。

### 8.1 独立 MR 工作轮次

`MergeRequestOrchestrator` 通过目标项目与 MR IID 查找会话，接单后以 `default` 模式检出源分支。只有 Bot 新增为受理人的更新触发接单。未分配的 MR 通过显式提及请求单次协助。目标项目的成员权限适用于人为接单、评论和审批。评论的文件位置和讨论串 ID 随收件箱持久化。繁忙轮次通过 PostToolUse 读取新指示，回复发回对应讨论串。

MR 编码轮次可用 Read、Glob、Grep、Edit、MultiEdit、Write、Bash、TodoWrite、Agent、Skill、AskUserQuestion，以及以下工具。Bash 复用 Issue 的权限与沙箱设置。跨 Fork 写入要求 Bot 在源项目至少有 Developer 权限，缺少权限时通过 GitLab 评论提供建议。

| 工具 | 作用域 |
| --- | --- |
| `detent_commit_and_push` | 当前 MR 工作树和源分支 |
| `detent_get_pipeline_status`、`detent_get_pipeline_job_log` | MR 或源分支的 CI |
| `detent_get_mr_diff`、`detent_list_mr_discussions` | 当前 MR 的脱敏差异与讨论串 |
| `detent_list_open_mrs` | 按目标分支及标签查询当前目标项目的打开 MR |
| `detent_update_mr` | 修改当前 MR 的标题、描述、标签或目标分支 |
| `detent_merge_mr` | 合并当前 MR 的实时 SHA，可选 squash、提交说明与删除源分支 |
| `detent_ocr_review` | 只读审查当前 MR 工作树，默认从与目标分支的共同祖先审至 HEAD |
| `detent_sync_target_branch` | 在工作树中合入目标项目的目标分支，返回冲突文件 |

每次失败流水线先更新关联 MR 记录，再检查 MR 状态、提交 SHA 和首条命中策略。缺省时自动修复已分配的 MR，向未分配 MR 关联的 Hub Issue 通知失败。自动修复额度与待处理消息在同一事务内持久化，达到上限后在 MR 和关联工单请求人工介入。成功流水线与有效用户评论重置额度。没有匹配 MR 的流水线依 Hub 策略通知或启动 Hub Issue。

MR 完结时终止活跃轮次、作废审批、归档工作树并置 DONE。合并事件的扩展处理器使用独立队列键和事件 ID。关联 Hub 会话在租约内标记 MR 并归档没有其他打开 MR 共享的工作树。纯代码交付在最后一个 MR 合并时唤醒，部署流程在每次合并时唤醒。沙箱并行克隆 Hub 和活跃工作树，所有还原任务结束后统一清理失败目录。

### V6 MySQL upgrade

`initMySqlSchema` 在启动时创建缺失的表。V5 升级到 V6 时，新表及旧会话索引的变更对应以下 SQL。仅当 `SHOW INDEX FROM issue_sessions WHERE Key_name='hub_project_id'` 返回旧索引时执行第二条语句。已有会话的 `session_kind` 自动取 `issue`。

```sql
CREATE TABLE IF NOT EXISTS session_inbox (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id CHAR(36) NOT NULL,
  FOREIGN KEY (session_id) REFERENCES issue_sessions(id),
  event_id VARCHAR(64) NOT NULL,
  source_kind VARCHAR(32) NOT NULL,
  sender_username VARCHAR(128),
  discussion_id VARCHAR(128),
  content MEDIUMTEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  consumed_at DATETIME(3),
  UNIQUE(session_id, event_id),
  INDEX(session_id, status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

ALTER TABLE issue_sessions DROP INDEX hub_project_id,
  ADD session_kind VARCHAR(16) NOT NULL DEFAULT 'issue',
  ADD auto_fix_attempts INT NOT NULL DEFAULT 0,
  ADD last_failed_pipeline_id BIGINT NULL,
  ADD recovery_attempts INT NOT NULL DEFAULT 0,
  ADD UNIQUE KEY session_resource(session_kind, hub_project_id, hub_issue_iid);
```

`WATCHDOG_INTERVAL_MS` 默认为 30000，启用时至少 15000，设为 0 关闭。每个实例在基础间隔上加小于 10% 的随机抖动。`WATCHDOG_MAX_RECOVERIES` 默认为 1（0–5），`MR_MAX_AUTO_FIX_ATTEMPTS` 默认为 3（0–10），匹配规则中的 `maxAutoFixAttempts` 可覆盖该 MR 修复额度。

工具轨迹使用沙箱相对路径，展示 MCP 文本结果，遇到审批或中断时收口未完成步骤。占位评论指向下方新卡，后续状态查询指向上方已有卡。常规评论保留关联 MR，/status 与系统提示保留工作树。流水线订阅尽量链接到项目流水线或 ref。外部 MR 的首条工作评论显示接管提示，Hub 自建的 MR 通过其关联记录识别。

### 8.2 Stage 12 验收

Issue 和 MR 在同一轮次评论顶部显示 Todo 状态与原生子智能体的角色、任务、状态、步数、耗时和最新动态。运行器通过 SDK 无关的 `TurnInput.onTodoUpdate` 与 `onSubagentUpdate` 发送快照。折叠轨迹用 `ToolStep.parentId` 对应发起委派的工具调用。NoteStreamer 按调用 ID 在折叠轨迹中逐步更新内置工具、工作区工具与 MCP 扩展的参数和结果（含错误与拒绝原因）。每次读取单列一步，工具名仅去除前缀 `mcp__detent__`。参数与结果先脱敏再截取 300 字符。超过 60 步时展示首尾各 30 步及省略数量。MR 场景按源分支提交、原讨论串回复及 MySQL 会话终态验收。流水线失败时通过 GitLab API 查询任务与日志。轮中评论通过 PostToolUse 进入当前轮次，以同一轮提交验证处理结果。部署失败按 Hub 策略创建带标签的告警 Issue。

## Stage 13–14 · 安装、帮助与仓库接入

`Dockerfile` 构建三个工作区包，`docker-compose.yml` 运行 MySQL 与 Delivery。按 `INSTALL.md` 运行 bootstrap，可按群组（含子群组）发现目标，或通过 `--welcome-issue` 在空 Hub 发布 Bot 自己的欢迎工单。管理员模式先准备 Bot PAT，再创建或打开 Hub，并在该项目授予 `@detent-bot` Owner（50）。仅用 Bot PAT 时校验 Hub 有效成员权限至少为 Maintainer（40）。Hub 文件、标签、Webhook 和可选欢迎工单均由 Bot PAT 写入。新 Hub 直接采用模板 README，已有文件在重跑时保留。目标业务项目和群组授予 Developer（30），保留已有的更高权限。

Hub Issue 的 `/help` 在成员检查后从默认分支加载 Agent，按当前能力包显示就绪状态。MR 的帮助接受 Bot 指派或显式提及，沿原讨论串回复。两者均无模型调用、租约或会话写入。首条 MR 工作评论用持久化的 active_note_id 区分首次接管与后续轮次。

`detent_gitlab_api` 是 Issue 轮次的通用 GitLab REST 原语。父进程验证 /api/v4/ 相对路径并使用 GitLabClient 发起请求，禁止穿越、重定向及身份覆盖。按实际发言人核验目标项目或群组的访问权；全局管理路由要求已验证的实例管理员，缺失发言人身份时拒绝。跨项目或群组选择器须拆为独立授权请求。GET 只读免审，普通协作写请求由 PermissionGate 按 ask/auto/turbo 裁决。GitLab 文件与提交 API 拒绝直接修改受保护元数据及 Hub 根治理文件，提交移动同时校验新旧路径。其余 Hub 写入、仓库写入、分支或 MR 合并、hooks、members、deploy_keys、tokens 及其他未识别写路由均强制人工。当前工单的 API 写入一律拦截，回复直接输出文本，关闭统一经过轮末验收。接入 SOP 使用 GET 检查权限、分支、CI 和既有 hooks，建仓与配置回调分别申请生产审批。托管钩子的回调和密钥由父进程绑定，结果脱敏后返回。


Issue 的 `/help` 按当前 Hub 定义列出场景、标签和就绪状态。Issue 与 MR 的 `/status` 显示中文状态和下一步操作。`WAITING_TOOL` 下的普通回复绑定当前 `ASK_USER` 审批记录，校验身份后在新进程中恢复。其他工具仍需审批卡决定。审批解析器与 canApprove 接收待审类型、工具名及存储的 toolInput；已移出流程的操作无法通过更高权限放行。生产审批拒绝提示先核验普通成员权限，进程内按审批单和用户去重，最多保留 1024 条记录。

### Stage 15 · Hub 配置与认证边界

`loadConfig` 从进程环境读取形如 `DETENT_SECRET_NAME` 的非空值。全值引用使用 `$secret:NAME`，请求头模板使用 `${secret:NAME}`。模板展开一次，Hub 作者只能引用 vault。原有文件式 MCP 配置保留服务端变量解析规则。

Issue 编排器在帮助、运行和审批时分别加载 Hub 默认分支的 `capabilities.json`。不存在时使用启动配置，文档损坏时关闭能力包。Core 解析通用 MCP，Delivery 通过 `resolveCapabilities` 解释业务配置；运行中的门禁与角色解析共享当前快照。SDK 管理远端 HTTP 和 SSE 会话。作业账号由流程和能力配置共同确定。

Hub 的 `auth` 引用 `$secret:JMS_AK_ID` 和 `$secret:JMS_AK_SECRET`，供巡检与任务中心共用。免审巡检优先使用 JUMPSERVER_READONLY_ACCOUNT。带有 `delivery::<id>` 标签的流程从 Hub 默认分支 `skills/<id>/SKILL.md` 的 frontmatter 读取 `account`。其他操作先使用服务端角色解析器提供的 `TurnProfile.workflow.account`，其次使用 Hub `default_account`。两者均未设置时，逐资产按 JumpServer 返回顺序选择首个有效授权账号，跳过停用账号和以 `@` 开头的虚拟账号。巡检按账号分组并汇总结果。单个 Ansible 任务要求所有目标使用同一账号，否则须指定共同的 `account` 或分组执行。缺少有效账号时，错误指出对应资产。执行工具继续核对 MR 合并 SHA、最新流水线及审批记录。

`gitlab-release.approver_tier` 缺省为 prod，非法值会禁用能力并给出 setupHint。非只读流程显式启用发布工具且声明 standard 能力时，可由服务 Owner 批准 Tag。配置 `jumpserver.environments` 后，`jms_job` 发卡与执行前对全部实时资产核验环境的 match 和 blocked_assets。未配置 owner 时按既有审批等级投票。配置人类 owner 后（含与 Bot 共同负责），仅名单内的人类项目成员在实时资产校验通过时可以放行。生产环境禁止 Bot 担任负责人。建仓、配置托管回调和 prod 外部能力均要求生产审批。

JumpServer 的即时作业与带变量的 Playbook 定义均显式提交 `is_periodic: false`。兼容接口的 HTML 404 分别回退到资产详情的 `permed_accounts` 与 Ansible 执行日志，后者去除 NUL 填充。其他 HTTP 错误在父进程记录状态和脱敏原文，工具轨迹保留短摘要。失败执行写入 `delivery_executions`，最新执行成功后才可自动关单。

---

## 九、 MR 会话、Hub 用户目录与原生 OCR

### 9.1 MR 会话与发版

MR 分配给 Bot 或由成员提及时进入 MR 会话。`detent_create_mr` 关联工单后，向分配给 Bot 的 MR 会话直接入箱并唤醒，沿用来源发言人核验目标项目权限。重复创建结果按 MR 去重。成功流水线沿用已登记的监听。MR 会话的合并工具在守卫与执行时检查生产路径和 prod/production 目标分支。执行时复核打开状态、草稿、冲突、流水线及完整文件数，向 GitLab 提交当前 SHA。Hub 默认分支须人工审批。流水线失败按 Hub 事件策略或 Bot 指派触发有界修复。Issue 会话的合并工具继续按 `TurnProfile.canBotMergeMr` 鉴权，Delivery 使用 `hasUnsafeMergePaths` 检查差异中的新旧路径。

### 9.2 Hub 用户目录（`users.json` · Breaking Refactor）

- Hub 根目录新增 `users.json`（与 `workflows/` 一并纳入 `isHubScopePath` 写保护）：以稳定小写 `id` 为主键，仅存 `gitlab.username` 作展示与权限匹配（**禁止存 GitLab 数字 ID**），支持 `display_name`、`active`、`roles`、`groups` 与可扩展的 `channels` 对象（为未来钉钉/飞书/企微/Slack/Email 等通知渠道留口子，本期不改造 Core `notifier`）。
- 统一引用语法为 `user:<id>`、`group:<id>`、`role:<role>` 与 `bot`，彻底移除环境变量 `DELIVERY_PROD_APPROVERS` 与 `capabilities.json` 中 `environments.<env>.owner` 的裸 `@username` 写法。
- Delivery 每轮与审批实时读取 Hub `users.json`：生产审批人取活跃的 `prod_approver` 角色成员（同时满足 GitLab 项目成员门槛；仅当目录未定义任何活跃 `prod_approver` 时回退至 `DELIVERY_PROD_MIN_ACCESS_LEVEL`）；损坏的 `users.json`、无效引用、全员停用或生产环境配置 `bot` 均 fail-closed 阻断。

### 9.3 原生 OCR

`detent_ocr_review` 可指定 `base_ref`、`head_ref` 与 `blocking_severities`，在浅克隆中按需获取目标项目历史。返回 PASSED、BLOCKED 或 ERROR，并附发现项、阻断项与错误详情。Core 提供独立的 `runOcrReview`。调用方传入待审提交、规则及可选的阻断级别，默认阻断 Critical 和 High。

- **三层规则追加叠加与沙箱隔离**：按变更文件将目标仓 `.opencodereview/rule.json`、Hub 项目自定义规则与 Hub `workflows/ocr/global-rule.json` 三层命中规则追加拼接，`excludes` 取并集，默认保留 `merge_system_rule: true`。合成规则 JSON 与 `0o600` 隔离配置写入目标仓工作树之外的临时目录，通过独立 `HOME` 与 `--rule` 执行，异常/超时/非法输出 fail-closed 阻断并在 `finally` 彻底清理。
- 接入流程检查目标项目分支、CI 与 OCR 规则文件，并在获批后配置、核验 Webhook。

---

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
- `session_inbox.sender_id` 保存评论 Webhook 的 GitLab 用户 ID，配合 `sender_username` 校验提前回答确认卡的成员。发布方交还租约前检查待消费的评论，并按原审批权限核验。发布方中断时，Watchdog 唤醒有待处理评论的确认卡。系统通知不能回答确认卡。旧行的新增字段允许为空。
- 角色可提供已读取的 `issueAuthor`。交付扩展通过 `describeAgent` 按实际启用能力提供菜单描述，工具可用 `rejectionMessage` 明确被拒后的实际影响和下一步。

---

## 十一、 统一交互与通知中枢（`InteractionGateway` + `@detent/notify`）

完整设计契约见 [docs/NOTIFY_DESIGN.md](NOTIFY_DESIGN.md)。核心架构收口如下：

- **Core 内聚唯一网关（Zero Scattered Glue）**：`@detent/core` 内建唯一内聚的 `InteractionGateway`，统一接管全仓所有审批（`PLAN` / `TOOL_USE` / `ASK_USER`）的建卡、过期作废、GitLab 审计回写以及全部只读通知；所有工具与流程仅声明一份结构化 `InteractionSpec`（`describeApproval`），由 `InteractionGateway` 统一渲染 GitLab 审批卡并派发外部渠道，杜绝各处手写通知或双轨渲染胶水。
- **单一外部桥接契约与独立包**：`@detent/core` 清理散落的 `onNotify` / `onApprovalResolved`，对外收敛为唯一的 `DetentExtensions.interaction`（出站 `onInteractionEvent` + 入站 `dispatchInteraction`）。独立工作区包 `packages/notify`（`@detent/notify`）内部拆分为 **Part 1（多联系方式与混合路由引擎）** 与 **Part 2（平台无关 Card IR 与双向交互协议）**，适配器零业务逻辑。
- **多联系方式与 GitOps 路由**：Hub `users.json` 的 `channels` 支持单人多渠道/多端点与 `notify_preferences` 覆写（交互身份全局唯一 fail-closed）；Hub 根目录新增受写保护的 `notify.json`（纳入 `hubGovernancePaths`，`$secret:` 引用服务端密钥，支持纯 Env 兜底），默认审批/提问私聊直达审批人并可选抄送群、通知/告警走项目群/默认群，支持扇出与失败降级。
- **一期钉钉 + 协议兼容二期 Slack**：一期提供钉钉企业内部应用适配器（Stream 长连接 + 互动卡片内嵌原因输入框 + `/whoami` 身份自查）与只读群自定义 Webhook 适配器（HMAC-SHA256 加签）；Card IR 语义声明 `input` / `confirmText`，二期接入 Slack 零改动映射为 Block Kit + Modal 与 `chat.update`。
- 回调经 `users.json` 映射到 GitLab 人类用户，由 `dispatchInteraction` 核验待决审批单并交给对应的 Issue 或 MR 会话复核审批权限。决策回写 GitLab 评论并通过 `notify_deliveries` 更新已发卡片。
