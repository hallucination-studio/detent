# Detent V2–V6 演进实施与验收计划

本文档承接已验收完成的 **V1 基线**（commit `1498aa4`，包含无状态 Pod 底座、纯增量 MySQL 仓储、GitLab CE 接入、双层审批、25 项测试及 `pre-commit` + `knip` + `OpenCodeReview` 质量门禁），定义 **V2：双包 Monorepo 拆分与面向生产交付的“受治理 AI 变更交付中枢（`@detent/core` + `@detent/delivery`）”** 的前四个阶段，并记录后续演进至 Stage 12 的验收标准。

---

## V1 基线状态（已完成并验收）

- ✅ 无状态 Pod 架构（`/tmp` 沙箱用完即焚 + `uncommitted_diff` 跨 Pod 二进制补丁还原）
- ✅ MySQL 8.0 纯增量 `session_messages` 与分布式租约锁（15s 心跳）
- ✅ 1:N 跨项目 Worktree / MR / Pipeline 基础工具与单评论流式渲染
- ✅ 双层审批门禁（Plan 方案审批 + 高危工具冷恢复审批）
- ✅ 质量门禁落地（`npm run check` = `tsc` + `knip` + `vitest`、`.githooks/pre-commit`、`.opencodereview/rule.json`、`.gitlab-ci.yml`）

---

## V2 总体推进路线（4 个可独立交付验收阶段）

| 阶段 | 阶段目标 | 核心交付物 | 核心验收标准 |
| :--- | :--- | :--- | :--- |
| **Stage 1** | **双包 Monorepo 拆分与 `@detent/core` 4 大扩展点抽象** | `packages/core` (`@detent/core`)<br/>`packages/delivery` (`@detent/delivery` 骨架)<br/>4 个标准扩展接口（`DetentExtensionTool` / `resumeSession` / `TurnProfileResolver` / `SessionLifecycleHooks`） | 1. `packages/core` 零业务词/零业务依赖<br/>2. 原有 25 项测试 100% 通过 + 新增扩展点单测<br/>3. `npm run check` (`tsc` + `knip` + `vitest`) 全绿 |
| **Stage 2** | **GitLab `merge_request` 合并事件监听与会话自动续跑** | `session_merge_requests` 增加 `merge_commit_sha` / `merged_by` / `merged_at`<br/>`@detent/core` 暴露 `resumeSession`<br/>`@detent/delivery` 接入目标库 MR `merge` Webhook 自动唤醒原 Issue Session | 1. 端到端测试覆盖：`提 Ansible MR -> 人工 Merge -> MR Webhook 触发 -> 自动 --resume 原 Issue Session`<br/>2. 幂等校验（重复 Merge Webhook 不重复唤醒） |
| **Stage 3** | **JumpServer 适配器（只读巡检 + 任务中心）与合规硬守卫** | `packages/delivery/src/jumpserver/client.ts`（父进程按工具执行门禁）<br/>5 个 JumpServer MCP 工具（`jms_list_nodes` / `jms_list_assets` / `jms_exec` / `jms_job` / `jms_job_status`）<br/>合规硬守卫（MR 未合入强拦截 + 强制人工审批卡片） | 1. 单测覆盖：MR 未合并或 SHA 不一致时 `jms_job` 被硬守卫直接拦截<br/>2. Plan 模式拒绝执行，Coding 模式仅在硬守卫通过后弹审批卡<br/>3. 只读巡检工具在 `plan` 阶段可用且禁止写命令 |
| **Stage 4** | **执行审计表与 6 阶段全链路 E2E 验收** | `delivery_executions` MySQL 审计表与仓储<br/>Hub SOP 与生产审批人 RBAC 策略<br/>工作区仓库示例模板 (`examples/hub-workspace/`)<br/>6 阶段全链路端到端集成测试 | 1. 完整跑通：`开变更 Issue -> JumpServer 只读巡检 -> 方案审批 -> 写 Ansible 提 MR -> 人工合并 MR 自动唤醒 -> 执行前二次审批 -> JumpServer 任务中心执行 -> 变更后只读验收 -> 写审计表`<br/>2. 推送前通过本地 `ocr review` 100% 覆盖率审查 |

---

## Stage 1：双包 Monorepo 拆分与 `@detent/core` 扩展接口抽象

### 1.1 目标与约束
- 将根目录改造为 **npm workspaces Monorepo**（`"workspaces": ["packages/*"]`）。
- 现有 `src/` 和 `tests/` 无损迁入 `packages/core/`（包名 `@detent/core`），对外通过 `packages/core/src/index.ts` 导出干净的公共 API。
- 新建 `packages/delivery/`（包名 `@detent/delivery`，依赖 `"@detent/core": "*"`），作为受治理 AI 变更交付中枢的服务入口。
- **架构红线**：`packages/core` 内严禁出现 `jumpserver`、`ansible` 等任何业务概念或对 `packages/delivery` 的反向依赖。

### 1.2 核心扩展接口改造（均在 `packages/core` 内）
1. **自定义工具注册与三态治理策略（`DetentExtensionTool`）**：
   - 使用 `defineExtensionTool` 保留每个工具的 Schema 入参推导，向 SDK 与权限门禁注入同一个异构工具数组。
   - `PermissionGate.preflight` 按工具声明的 `policy` 处理：
     - readonly 在 guard 通过后允许读取，workspace 进入日常编码基线。
     - write 进入请求审批，by_input 使用 guard 的只读、人工或普通写入结论。
   - 冷恢复放行后，执行前的 `tool.guard` 与 `tool.execute` 均接收该审批单的 `ctx.approvalId`。复检失败时终止执行。
2. **`SessionOrchestrator.resumeSession(sessionId, prompt, opts?)`**：
   - 在分布式租约锁保护下，拉起指定 Session 的新 Turn（自动水合 `.jsonl` 和 Worktree），供业务事件驱动续跑。
3. **`TurnProfileResolver`**：
   - 轮次与审批授权均调用 `resolveTurnProfile({ session, repo, gitlab })`，支持通过 `getIssue` 读取标签、通过 `hasApprovalPermission` 查询成员权限，进而选择提示词、工具白名单、Bash 策略和审批人策略。
4. **Webhook 扩展注册**：
   - 通过验签和 Bot 过滤后，`matchWebhookEvent(event)` 同步返回 `null` 或 `{ key, handle }`。匹配的事件入队即返回 202，复用 eventId 去重、按 key 串行、租约退避与停服 drain。

5. **生命周期回调**：审批决策成功写入后调用 `onApprovalResolved`，成功轮次完成持久化后调用 `onTurnCompleted`。
6. **共享连接池**：Core 在 `onReady` 完成基础表初始化后调用 `onInitSchema(pool)`，供 Delivery 在同一 MySQL 连接池上建表。

### 1.3 Stage 1 验收标准（DoD）
- 根目录执行 `npm run check`（`typecheck` + `knip` + 两个包全量 `vitest`）和 `npm run build` 零错误通过。
- 原有 25 项测试 100% 绿灯，且新增扩展机制单测覆盖 `readonly` / `always_approve` / `guard` 拦截 / `resumeSession` / `disableBash`。

Stage 1 已实现。当前 Core 通过 `AgentRunner` 接收运行器，SDK 子进程与模型代理由独立的适配包提供。CI 依次构建 Core、适配包和 Delivery，并验证三个包的 ESM 导出。旧会话的运行器 ID 在启动时迁移至 `agent_session_id`。

---

## Stage 2：GitLab `merge_request` 合并事件监听与自动续跑

### 2.1 目标与实现内容
1. **数据层演进（`@detent/core`）**：
   - `session_merge_requests` 表新增字段：`merge_commit_sha VARCHAR(64)`、`merged_by VARCHAR(128)`、`merged_at DATETIME(3)`。
   - `DetentRepository` 新增 `findMergeRequest(targetProjectId, mrIid)` 与 `markMergeRequestMerged(id, mergeCommitSha, mergedBy)`（幂等更新：仅当原状态非 `merged` 时返回 `true`，防止重复 Webhook 重复唤醒 Session）。
2. **Webhook 接入（`@detent/core` + `@detent/delivery`）**：
   - Delivery 的 Zod 匹配器接收目标仓库的 `merge_request` 事件，要求 `action === 'merge'`，若提供 `state` 则必须为 `merged`。
   - 在 `@detent/delivery` 中注册 MR 合并处理器：
     1. 根据 `(project.id, object_attributes.iid)` 查找关联的 `session_merge_requests`；
     2. 对每个会话调用 `resumeSession`。租约忙时队列退避重试；获得租约后，`beforeRun` 原子记录 `merged`、合并人、时间和 SHA（快进合并回退到 `last_commit.id`）；
     3. 仅首次记录合并时在 Hub Issue 发布通知。遇到待审方案或工具请求时，通知说明审批后继续，保留待审状态；
     4. 归档没有其他打开 MR 引用的工作树。可续跑的部署会话在每次合并后恢复，其余会话在最后一个 MR 合并后恢复，均使用 `default` 权限模式，提示词携带 MR、分支及完整 SHA。

新部署在启动时创建完整表结构。从 Stage 1 升级时，先在现有 MySQL 库执行一次：

```sql
ALTER TABLE session_merge_requests
  ADD COLUMN merge_commit_sha VARCHAR(64),
  ADD COLUMN merged_by VARCHAR(128),
  ADD COLUMN merged_at DATETIME(3),
  ADD INDEX (target_project_id, mr_iid);
```

### 2.2 Stage 2 验收标准（DoD）
- 单元测试验证 `markMergeRequestMerged` 幂等性（同一 `merge` 事件重投两次只唤醒一次）。
- 集成测试覆盖：`Issue Plan 批准 -> 跨库提 Ansible MR -> 投递 MR merge Webhook -> 自动更新 MR 状态并 --resume 同一 Agent Session`。

---

## Stage 3：JumpServer 适配器与合规硬守卫

### 3.1 目标与实现内容
1. **JumpServer 配置与签名客户端（`packages/delivery/src/jumpserver/client.ts`）**：
   - 推荐在 Hub 配置 `base_url`，并通过 `$secret:JMS_AK_ID` 和 `$secret:JMS_AK_SECRET` 引用服务端的单把 AccessKey。兼容旧部署的环境变量如下：
     - `JUMPSERVER_BASE_URL`
     - `JUMPSERVER_READONLY_ACCESS_KEY_ID` / `JUMPSERVER_READONLY_ACCESS_KEY_SECRET`（或 `JUMPSERVER_READONLY_TOKEN`），可用 `JUMPSERVER_READONLY_ACCOUNT` 指定目标系统上的受限巡检账号
     - `JUMPSERVER_JOB_ACCESS_KEY_ID` / `JUMPSERVER_JOB_ACCESS_KEY_SECRET`（或 `JUMPSERVER_JOB_TOKEN`），用于任务中心和经批准的直执
     - `JUMPSERVER_ORG_ID` 可选，`JUMPSERVER_TIMEOUT_MS` 默认 60000。
     - `JUMPSERVER_BLOCKED_ASSETS` 使用逗号分隔资产 ID，忽略大小写。`JUMPSERVER_BLOCK_FAILED_PIPELINE` 默认开启，可用 false 或 0 关闭。
   - 定义干净的 `JumpServerClient` 接口（支持 JumpServer v3/v4 REST API 签名认证）。
2. **5 个受治理 JumpServer MCP 工具（`packages/delivery/src/jumpserver/tools.ts`）**：
   - `jms_list_nodes`、`jms_list_assets`（`policy: 'readonly'`）
   - `jms_exec` 逐条复核 Jev 纯只读结论，其余调用走写裁决、生产人工审批和 delivery_executions 审计
   - `jms_job`（`policy: 'write'`）：
     - **`guard()` 硬校验**：
       1. 通过 GitLab 实时读取指定项目的 MR，允许跨会话引用；
       2. 该 MR 的实时状态必须为 `merged`，且 `merge_commit_sha` 非空并与请求执行的 `commit_sha` 完全一致；
       3. 校验该 MR 对应最新 Pipeline 未处于 `failed` 状态（可配置开关）。
     - **自定义审批卡片**：清晰展示 `目标资产组`、`Ansible 仓库与 Playbook 路径`、`已合并 MR 链接与 Commit SHA`、`变更参数变量`，提示运维负责人点 👍 或 `/approve` 放行。
     - **执行与审计**：放行后复核当前 MR，从 GitLab 读取该 SHA 的归档，将批准的 Playbook 提交到任务中心。通过注入的 `DeliveryExecutionTracker` 记录执行 ID、审批单和 MR；Stage 4 已提供共享池 MySQL 实现。
   - `jms_job_status`（`policy: 'readonly'`）要求 tracker 确认任务属于当前会话。缺少仓储时拒绝查询。

### 3.2 Stage 3 验收标准（DoD）
- 单元测试完整覆盖合规硬守卫：
  - MR 仍为 `opened`（未合并）时调用 `jms_job` -> 直接 `deny`，绝不发审批卡也绝不调 JumpServer；
  - `commit_sha` 与 `merge_commit_sha` 不匹配时 -> 直接 `deny`；
  - 只读角色或 Plan 中调用未获纯只读结论的命令 -> 拒绝；
  - MR 已合并且参数合规 -> 弹出定制化生产变更审批卡片，未获当前审批策略授权的人批准不执行（角色级 RBAC 见 Stage 4），批准后成功调用任务中心并返回 Job ID 与审计链接。

---

## Stage 4：执行审计与 6 阶段全链路验收

### 4.1 目标与实现内容
1. **交付执行审计表（`packages/delivery/src/db/audit.ts`）**：
   - 自动初始化 `delivery_executions` 表，关联 `session_id`、`mr_id`、`approval_id`、`jumpserver_job_id`、`commit_sha`、`status`、`output_summary`。
   - 增强 `/status` 指令输出：同时展示当前变更工单的 JumpServer 执行记录与审计链接。
2. **Hub SOP 与审批权限**：每轮和审批时按当前标签与能力配置确定工具范围。
3. **6 阶段全链路端到端集成测试（`packages/delivery/tests/delivery-e2e.test.ts`）**：
   - 串联完整交付生命周期：
     `开环境变更 Issue -> JumpServer 只读巡检 -> 产出变更方案 -> 👍 批方案 -> 改 Ansible 仓库提 MR -> (中途尝试提前执行被硬守卫拦截!) -> 投递 MR Merge Webhook 自动唤醒 -> 弹出生产执行审批卡 -> 运维负责人点 👍 放行 -> JumpServer 任务中心执行 Ansible -> 变更后只读健康验收 -> 写入 delivery_executions 审计记录 -> /tmp 沙箱归零`。

### 4.2 Stage 4 最终验收标准（Final DoD）
1. `npm run check`（全量 `tsc` + `knip` + `packages/core` 与 `packages/delivery` 全量单测与 6 阶段 E2E）100% 通过。
2. 推送前严格按 [`AGENTS.md`](../AGENTS.md) 执行本地 `ocr review` 审查，确认无 Critical / High / 合理 Medium 问题，且 `packages/core` 零业务污染。

**Stage 4 已实现。** 运行 `npm run start:delivery` 启动构建后的入口，或用 `npm run dev:delivery` 开发。显式标签限定本轮 SOP，无标签工单使用统一工程会话。生产审批自 Stage 20 起统一由 Hub `users.json` 的 `prod_approver` 角色与项目成员资格校验（已移除 `DELIVERY_PROD_APPROVERS`）；未配置活跃 `prod_approver` 时回退使用 `DELIVERY_PROD_MIN_ACCESS_LEVEL`（默认 40）。[环境示例](../.env.example) 列出全部 JumpServer 与 Delivery 配置。

审计仓储使用同一 MySQL 池记录角色、目标资产、MR、SHA、审批单、任务与结果，`/status` 同时展示 MR 与执行审计。Delivery 包内的六阶段集成测试通过 HTTP Webhook、临时 Git 仓库与受控外部服务替身验证审批、硬拦截、同一会话恢复、任务验收和沙箱清理。另有共享池建表、只读角色、生产权限与审计仓储测试。

---

## Stage 5–7 · Hub SOP、可选能力包与发版

Core 加载 Hub SOP、检查所需能力并提供受审批的 GitLab 发版工具。Delivery 装配 JumpServer 等可选能力。bootstrap 补齐 Hub 规范和 Issue 模板。SOP 验收目标包括缺能力时的配置指引、运行中更新发布规范和跨 Pod 环境变更。

### V3 发布闭环验收

- Core 在 `gitlab-release` 内按项目、ID 或 ref 持久化流水线等待，触发时自动订阅。用含 skipped 的终态、未创建、并发及重放事件验证等待登记、状态更新、一次唤醒、关单拦截和过期清理。断言重复系统事件跳过抢租约，晚到回调跳过已关闭会话。
- Delivery 以审批单的原始工具参数和当前 Hub 配置计算审批级别。验证 Owner 可批准显式 standard 的 Tag 和 pre 作业，跨环境资产被拒，等待审批时资产移出、黑名单变化、能力撤销或 prod SOP 均不能降低门槛。
- 集成 E2E 串起 Tag 构建回调、pre 配置 MR、跨仓晋级流水线和 prod 交接。失败场景验证阻断、保持工单打开及通过独立 MR 恢复上一稳定 Tag。
- 真实 SOP10 在运行时改写测试 Hub 的环境矩阵。Bot 合并 pre 文件并在原卡批准直执，服务单通过实际 HTTP 冒烟后派生生产单并关单。核验生产负责人的 MR 合并、点名拒绝非负责人、批准直执、两个命名空间的就绪副本、镜像、两单终态与归档。
- 真实 SOP11 在 SOP10 验收后的同一集群开独立 env-change 工单。验证仅改生产 values，Developer 的执行审批被拒，SRE 合并并批准后 prod 恢复上一稳定镜像，pre 的镜像、Deployment 和 Helm revision 保持一致，回滚工单自动关闭并归档。单独选择 SOP11 时自动先跑 SOP10，各自使用完整的场景时限。
- SOP12 核验 pre 实际版本落后时生产单保持打开、普通成员无法强批；目标人类负责人记录风险后方可提交生产 MR。
- SOP4、SOP7 验证存量仓库按原结构最小修改，SOP8、SOP9 校验新仓的 Ansible 和 Helm 基线。

## V4 演进实施计划：Issue 自动闭环终止条件与真实服务栈 SOP E2E

| 阶段 | 阶段目标 | 核心交付物 | 核心验收标准 |
| :--- | :--- | :--- | :--- |
| **Stage 8** | **Issue 自动闭环机制（`DONE` / `detent::done` + `detent_close_issue` + `close_policy` + 硬守卫）** | • `SessionStatus` 新增 `'DONE'` 与 `detent::done` 标签；`GitLabClient` 新增 `closeIssue`<br/>• `HubWorkflow` 支持 `close_policy: manual \| auto \| approve`（默认 `manual`）<br/>• `SessionOrchestrator` 集成 `detent_close_issue` 延迟关闭与关单硬守卫；`DetentExtensions.resolveTurnProfile` 返回的 `TurnProfile` 支持 `closePolicy` 与 `canCloseIssue`<br/>• `@detent/delivery` 注入执行记录终态守卫、MR 合并跳过 `DONE` 会话；标准模板更新 `close_policy: auto` 与终止条件；`scripts/bootstrap.ts` 补齐 `detent::done` 标签 | 1. 单测覆盖：`manual`/`auto`/`approve`、Plan 阶段禁关、未合并 MR 禁关、未决流水线订阅禁关、待审项禁关、未成功执行记录禁关、轮次报错不关单、只读巡检使用 SDK `default` 模式且工作区保持只读，关单前先归档 Worktree 再刷新最终评论，关闭后置 `DONE`<br/>2. `packages/core` 零业务污染<br/>3. `npm run check && npm run build` 全绿 |
| **Stage 9** | **真实服务栈 SOP 验收** | 通过 `scripts/e2e/stack.ts` 和 `scripts/e2e/run-e2e.ts`，复用 `gitlab-driver.ts` 与 `live-gitlab.ts` 操作真实 GitLab | 先用 `npm run e2e:up` 启动环境，再用 `npm run e2e` 构建并验证巡检、代码交付、发版、环境变更、热修复和关单审批，最后用 `npm run e2e:down` 拆除环境。完成的 Issue 在 GitLab 为 `closed` 且带有 `detent::done`，对应 MySQL 会话为 `DONE`。 |

### Jev 风控验收

使用配置的百炼 Decision Model API 验证远端巡检的语义放行与故障拒绝。编码阶段的基线命令免审，复合命令验证 Jev 放行或转人工；审计通过只读工具执行 `ss -lntp`。单测覆盖超时、响应校验、置信度及密钥隔离。生产执行、发版、方案和审批关单继续验证人工身份。

## Stage 10 · V6 控制面基础

- 初始化时升级原有 Issue 唯一键，同号 Issue、MR 各自独立。唯一新增表为 `session_inbox`。
- 验收同一事件重复投递、并发消费、PostToolUse 热追加、轮末接续、过期租约竞争和恢复耗尽。
- 验收 Bot 触发的 CI 事件、受保护的 Markdown 提及、Hub 事件策略多值匹配、队列内 Jev 回退、人为事件运行权限、沙箱策略文件写保护、通知脱敏及 MR 讨论串路由。
- `npm run check` 同时覆盖 Core 和 Delivery。Stage 11 接入 MR 独立编排与 MR 工具。

## Stage 11 · 独立 MR 编排与工具

- 使用 Stage 10 的表和租约处理 MR 接单、评论、表情审批、主动恢复与归档。
- MR 工具按当前源工作树、分支与 CI 限定范围。测试用真实临时 Git 远端验证浅克隆、合并冲突、Fork 只读，以及冷恢复后推送的合并历史。
- 流水线按 Hub 规则处置，检查提交 SHA、尝试次数与事件幂等性。测试验证关联 Issue 通知及独立的合并事件队列。
- 验收命令为 `npm run check` 和 `npm run build`。真实进程验收见 Stage 12。

## Stage 12 · 真实 GitLab 的 MR 端到端验收

- 在真实服务栈上验证以下 MR 场景。Issue 创建的双 MR 自动分配给 Bot，行内修复在源分支生成提交并回复原讨论串。两次人工合并后检查两个 MR 会话的 `DONE`，以及 Hub Issue 的关闭状态和 `detent::done`。
- 外部 MR 通过单次提及和后续分配分别触发。通过 GitLab 触发 Bot 用户的失败流水线，检查任务日志、独立修复、Hub Issue 评论不变、在线策略从 `notify` 切换到 `run`，以及 PostToolUse 消费轮中指示并影响提交。仓库部署失败应生成带来源信息的 Hub 告警 Issue。
- CI 和部署场景使用 GitLab 实际投递的 Webhook。质量门禁为 `npm run check`、`npm run build` 与 `git diff --check`。
- V6 新增 `MR_MAX_AUTO_FIX_ATTEMPTS`、`WATCHDOG_INTERVAL_MS` 和 `WATCHDOG_MAX_RECOVERIES`。默认值、范围和 MySQL 8.0 升级 SQL 见[设计文档](DESIGN.md#v6-mysql-upgrade)。

## Stage 13 · 可重复安装

- `Dockerfile`、`docker-compose.yml` 与 `INSTALL.md` 提供安装路径。bootstrap 可配置单个项目或整个群组，按需在空 Hub 发布 Bot 欢迎工单。重跑复用凭证及客户定制内容。

## Stage 14 · GitLab 原生接入与工作区帮助

- 新 Hub 的 GitLab 首页来自 `examples/hub-workspace/README.md`。Issue 模板提供编辑器内提示，`skills/onboarding/SKILL.md` 指导用户授权目标仓库与申请接入。
- Hub 与 MR 的 `/help` 走免模型、免会话写入路径。验收实时 Agent 就绪状态、权限、讨论串和首次接管提示。
- 接入 SOP 使用通用 GitLab API。托管回调依赖 DETENT_PUBLIC_URL 和服务端密钥。验收只读检查、整组 Maintainer 门槛、生产审批、幂等更新及凭证隔离。
- 接入验收从引导首页、群组发现与欢迎工单开始，验证 Developer 无法批准、SRE 批准后新项目的签名 Webhook 能实际启动 MR Worker。在测试环境中通过 `npm run e2e` 验收接入流程。

交互验收覆盖未开通能力零 Agent 调用、就绪场景的简短澄清、Issue 与 MR 的直接回答、生产审批拒绝提示去重与外部人员静默，以及状态、帮助和脱敏的业务执行记录。

## Stage 15 · Hub 能力与密钥

- 验收通用环境密钥、完整引用与请求头模板、默认分支能力热更新、外部 MCP 生产审批，以及 Agent 级账号与巡检前缀。
- 检查真实子进程的环境、模型请求、GitLab 评论与工具轨迹及 MySQL transcript 中的凭证隔离。在编码轮次验证 Hub 能力文件的写保护。
- Branch 4 使用单把 AccessKey 验证巡检和生产执行签名。先使用流程 `account`，其次使用 Hub `default_account`。两者均未设置时，逐资产按 JumpServer 返回顺序选择首个有效授权账号，跳过停用账号和以 `@` 开头的虚拟账号。巡检按账号分组并汇总结果。单个 Ansible 任务要求所有目标使用同一账号，否则须指定共同的 `account` 或分组执行。缺少有效账号时，错误指出对应资产。验收时检查两组巡检，且合并 SHA 与生产审批通过后，Ansible 以首账号和 `runas_policy=skip` 执行。

### JumpServer 契约与单工单会话验收

| 场景 | 观测点 |
| --- | --- |
| J-1 | 直接向 JumpServer API 提交缺失或错误的 `is_periodic` 得到 400。Delivery Pod 提交巡检、Playbook 时须显式为 false。 |
| J-2、J-5 | 过滤虚拟与停用账号，HTML 404 回退至资产详情。按 Agent、Hub、资产首账号选择，空授权或未授权账号在提交前拒绝。 |
| J-3、J-4 | 检查结构化结果及去除 NUL 的日志回退。同账号批量提交一次，不同账号的巡检分组汇总。混合账号的 Playbook 在上传前拒绝，失败执行写审计并阻止关单。 |
| J-6、J-7 | 验证 Kafka 进程、监听端口、Topic 列表、日期和主机名。硬拒绝不访问 Jev 或 JumpServer。语义放行要求 pure_readonly、noul ≥ 0.75、impact ≤ 1.35，拒绝展示评分。资产黑名单覆盖巡检及 Playbook。 |
| J-8 | 校验合并状态、SHA、流水线和生产审批人，对照 ZIP 的 main.yml、runas 与 jms_ 参数，检查 SUCCESS 审计、/status 与自动关单。 |
| J-9、J-10 | 含密钥的 400/403/500 在 Pod stderr 与工具轨迹中保留脱敏原文，MySQL transcript 无密钥。下一条评论加载 Hub 的账号、资产黑名单与启停配置。 |

## Stage 17 · 统一工程会话

每个 Issue 使用一个工程会话。主会话按需读取 `skills/<id>/SKILL.md` 和相关 Skill，直接调用已就绪的工具。只读诊断结束后汇报证据并进入 `IDLE`。显式方案阶段通过 `ExitPlanMode` 登记方案，进入 `WAITING_PLAN`，用户在 GitLab 点 👍 批准后继续实施。

父进程校验工具用途与根规则。

- `readonly` 允许方案阶段和实施阶段使用。
- `workspace` 在编码阶段开放。
- `write` 按会话模式裁决，生产工具额外校验生产审批人。

模型代理在父进程脱敏并认证请求，向上游发送 Messages 和 token 计数请求前，仅在配置 `AGENT_MODEL` 时覆盖请求中的模型名。验收时核对 Messages 请求的模型名。Kafka 场景通过同一会话的工具轨迹、审批记录、MR 和源分支文件验收。

## Stage 18 · 批量巡检与异步任务

Claude bridge 每轮通过 SDK 进程内 MCP 服务注册 Detent 工具。Core 传递工作区和扩展工具及声明式 McpServerSpec。SDK 使用 initialize 接收外部服务配置。验收覆盖 ExitPlanMode 提交后立即挂起、AskUserQuestion 跨 Pod 恢复 answers、外部写入的审批复核。工具审批和提问先保存会话并释放 Pod 租约，获授权的用户回复后由新进程恢复。通过 `jms_list_assets` 查询资产，向 `jms_exec` 传入 `commands` 数组完成批量巡检。生产审批通过后，`jms_job` 异步提交任务并返回链接，本轮结束。Delivery 记录终态并唤醒原 Issue 进行核验。`jms_job_status` 可查询当前会话所属的任务。统一工单与生产变更场景还需验证跨 Pod 恢复、超过 30 秒的工具调用和失败任务拒绝关单。

## Stage 19 · 减少审批恢复轮次与 GitLab 交互升级

- 在 Issue 租约内复核当前权限、工具 Schema 和实时守卫。验收异步任务直执后进入 IDLE、早到回调继续处理，以及同步工具按脱敏结果续跑。重复投票只执行一次，权限撤回与参数变化均阻断执行。
- 并行还原 Hub 与工作树。用两个打开的 MR 验证独占工作树立即归档、共享工作树保留、纯代码中间合并仅更新进度和部署流程即时唤醒。
- 验证相同连接配置复用 HTTP 客户端，轮换凭证后使用新客户端。多资产巡检并行查询授权账号，按账号分组执行。
- 逐项验收五个 GitLab 模板、欢迎工单、状态色、模型工具中文说明、审批角色及原卡结果。抽检真实工作评论的相对路径、脱敏结果、审批指向与中断终态。保留状态查询所需的工作树和流水线链接。
- 依次运行真实栈启停和 SOP1–SOP11，逐场景记录前后耗时。SOP3 同时核对第一条 MR 的数据库合并状态、工作树归档、Hub 评论 ID、消息游标及第二条 MR 最终关单。

## Stage 20 · MR 开发自动化（Auto-Merge + OCR）与 Hub 用户目录重构

- **Hub 用户目录（`@detent/core` + `@detent/delivery` Breaking Refactor）**：在 Hub 根目录引入 `users.json`（稳定 `id`、`gitlab.username`、可扩展 `channels`、禁止存 GitLab 数字 ID），并纳入 Hub 写保护；彻底移除 `DELIVERY_PROD_APPROVERS` 与 `capabilities.json` 的裸 `@username`，统一采用 `user:`/`group:`/`role:`/`bot` 引用。
- **MR 工作流与原生 OCR（`@detent/core`）**：引入 `workflows/mr/global.json`、`workflows/mr/projects/<group>/<repo>.json`、`workflows/ocr/global-rule.json` 与 `mr_workflow_runs` MySQL 表；MR 与 GitLab CI 并行触发原生 `ocr review`（三层规则追加叠加、隔离 `HOME`、fail-closed）及可选自定义步骤；CI 工程失败走源分支有界修复，OCR 业务逻辑问题阻塞并通知人工修复；全部门禁与 `canAutoMergeMr` 生产路径守卫通过后统一重写 MR 描述（保留 Issue 链接与折叠原文）并执行 SHA 绑定 Squash 合并及删源分支。
- **Onboarding 引导与模板**：接入 SOP 通过 GitLab API 完成分支预览、CI 与 OCR 规则探测；更新 `skills/onboarding/SKILL.md`、`skills/mr-auto-merge/SKILL.md`、`Dockerfile`（内置 `@alibaba-group/open-code-review@1`）与架构活文档，完整方案见 [MR_AUTOMERGE_PLAN.md](MR_AUTOMERGE_PLAN.md)。

## Stage 21 · 统一 Webhook 封装、通用事件监听（Watch）与 Issue 极速闭环

- **统一 Webhook 事件矩阵与三路正交分发（`@detent/core` + `scripts/bootstrap.ts`）**：导出单一常量 `DETENT_WEBHOOK_EVENTS`，Hub 与目标仓库统一订阅全量工作流事件；`onReady` 启动期自检 Hub Webhook 缺失事件并输出脱敏告警；入口层通过 `isWatchableTerminalEvent` 对 Bot 自身触发的终态事件（`merge_request` merge/close、`issue` close、`tag_push`、CI 状态）放行至通道 A 而不触发对话通道 B；移除 `@detent/delivery` 内置的 `matchMergeRequestWebhook`。
- MR 监听验收覆盖按 GitLab 动作名登记后由合并事件唤醒，以及注册时通过 REST 识别已关闭的 MR。
- **通用 `session_watches` 与 `WatchEngine` / `Watchdog` 自愈兜底**：以 `session_watches`（含一次性迁移旧 `session_pipeline_watches` `PENDING` 行）和通用核心工具 `detent_watch` / `detent_unwatch`（移除 `detent_await_pipeline`）统一支持 `merge_request`、`pipeline`、`issue`、`deployment`、`tag`、`webhook` 六类目标及 `wait_mode: 'any' | 'all'`，取消单个 `all` 成员同时取消组内待决项，批准状态按 MR 整体审批实查。具备登记前后双实查、Webhook 缺失诊断及 Watchdog `60s → 120s → 300s` 退避兜底。
- **Issue Assignee 负责制与闭环门禁**：支持 `issue` `changes.assignees` 实时唤醒；无标签 `unified` 工单指派给 Bot 后自动解锁 `closePolicy: 'auto'`（`plan` 阶段走 1 键确认卡，方案获批后直接自动关单）并在等待异步监听/打开 MR 时保留 `permissionMode: 'default'`；`buildSystemPrompt` 与 Hub SOP 模板全面对齐自主 Watch 与闭环收尾；E2E 强化 `sop3`/`sop15` 并新增 `sop16`（无标签指派闭环、异步保态与 Watchdog 兜底自愈）。
- **依赖升级与运行时对齐**：`@detent/claude-code-bridge` 切换至 `@anthropic-ai/claude-agent-sdk`（保持 `@detent/core` 零 Runtime 依赖），全仓完成 Zod 4、Vitest 5 与 CI Node 22/24 适配，`npm audit` 零漏洞。
- **真实服务栈 E2E 补全（`sop13`–`sop15`）**：E2E 底座初始化 Hub `users.json`、审计并清理 `mr_workflow_runs`、`withReleaseTopology` 切至 `bot`/`user:e2e-sre`；新增 `sop13`（完整用户闭环：开发服务 MR Auto-Merge + OCR → `delivery::release` 发版与 pre 冒烟 → 派生 `delivery::env-change` 生产部署验收 → 自动关单）、`sop14`（OCR 阻断不改业务代码、行内讨论串、`/waive-ocr`、`/approve`/`/reject` 人工审批与生产路径硬拦截）、`sop15`（嵌入式多产品分支 `product-a`/`product-b` Onboarding 引导提 Hub MR 落盘并实测自动合并与排除规则）。

## 产品交互阶段一（1.1–1.10）验收

| 范围 | 可观察结果 |
| --- | --- |
| 1.1–1.2 | 错误、工具轨迹与评论仅展示相对路径；跨项目 MR 的描述可直接返回来源工单，同仓支持本地工单引用。 |
| 1.3–1.6 | 新卡取代旧卡并回写失效原因；重置后等待新指令；提前回复经原审批授权后继续；模型按当前发言人解释“我”。 |
| 1.7–1.8 | 确认卡列出所有选项与后果，审批卡首屏展示意图与范围；仓库接入提供推荐方案；能力菜单随部署能力变化；拒批后明确说明环境未变。 |
| 1.9–1.10 | 刚授予 Hub Owner 后的写文件 404 以 1.5 秒间隔最多重试三次；黑盒 C1、C5、R1 通过 GitLab 可见输出核验身份、选项、反链与拒批结果。 |

本阶段本地门禁为 `npm run check`。完整 LLM 黑盒 E2E 由架构师另行调度。

## 自主性架构演进 Phase 1

- 新 Issue、重置和重开从默认编码模式处理，显式 Plan 沿用方案卡、投票和冷恢复。
- MySQL 增量迁移保存会话的三档审批模式。验收覆盖 Hub 指令权限、持久化以及模式切换时已有审批卡的有效性。
- 外部工具统一由 PermissionGate 裁决。验收覆盖三档路由、Jev 故障和阈值边界、生产与 Hub 治理钉死人工、触发者降级、写入额度和连续失败熔断。通过 `npm run check` 验证。

## 自主性架构演进 Phase 2

- PreToolUse 在 SDK 静态规则和审批回放前执行根守卫。验证 Issue 默认/基线分支拒推、锁定 fork 默认源分支可推、Hub 特性分支推送与创建 MR 在 auto/turbo 下放行且合入 Hub main 须人工批准、合并 SHA 与资产归属、关单条件，GitLab 文件和提交 API 的治理路径保护，以及三档模式下的破坏性命令和 Hub deny/ask。
- 验证 ask 的只读和文件编辑基线，auto 的 Jev 放行、缺失、拒绝、超时及发卡，turbo 的免审与强制人工边界。并发请求按 SDK 调用 ID、工具名和参数关联，MCP 消费一次授权。覆盖非基线 Bash 的共享写额度与人工边界、嵌套生产参数、审批记录跨轮次核对 MCP 原名与规范化重名、默认策略下远端替换工具、跨服务 setupHint 和启动后评论中的自定义认证头脱敏及只读 MCP 的 Hub ask。
- 真实 SDK 轮次执行构建脚本，核验项目产物、Hub 文件、符号链接、尚未创建的治理路径及越界写入。核心测试覆盖角色、Plan、禁用 Bash 与服务端凭据检查。
- 远端巡检验证批次格式、授权资产、受限账号及可选的逐命令 Jev 评估；生产作业继续核验合并 SHA 和审批记录。人类与 Bot 共同负责的非生产环境也须由人类负责人批准作业。

## V7 自主性 Phase 3 验收

- 审批卡验收覆盖数字项目 ID 到仓库路径的解析、托管回调和管理路由中文意图、分支流向、Bash 高危原因、SDK 提示及外部能力包名称。原始参数折叠并脱敏。
- Issue 与 MR 在租约内直执获批的扩展及工作树工具。验证跨 Pod 补丁还原、并发投票只产生一次副作用、审批角色限权、撤权或 guard 变化时拦截、超时释放租约、流程账号优先、外部 MCP 实时 Schema 与返回值脱敏。中间步骤消费结果，异步交接与关单直接结算；新请求独立授权。

同一 Issue 中验证 GitLab GET、低风险写与强制人工治理写入，确认请求者具备资源访问权限，验证当前工单禁止 API 写入、直接输出回复并遵循轮末关单。验证只读角色拒绝未通过 Jev 的远端命令，生产直执由负责人投票并关联执行审计，进程中断时按 UNCONFIRMED 原记录核验结算；验证未在会话登记的已合并 MR、SHA 不匹配和审批后资产漂移。运行 `npm run check`、`npm run build` 与原生 OCR 审查。

## V7 自主性 Phase 4 验收

- Issue 和 MR 原地更新同一条评论。原生 Todo、并行子任务的状态、计数、耗时和摘要在正文上方，折叠区按发起工具调用 ID 分组，最终刷新保留看板。
- Hub 优先读取 `AGENTS.md`，兼容旧根文件 `AGENT.md`。验证全部技能、附带资源与原生 Agent 在沙箱可读，治理路径写保护生效。`/help` 展示有效技能和当前能力配置。
- 匹配标签可选择原生 Agent。工具、生产审批和关单分别依据已启用能力、实际动作或环境、工单指派进行复核。创建 Hub Issue 采用标准 GitLab API。

## Phase 5 重开工单与共享轮次验收

- 有历史或重置记录的工单单独重开后保留上下文，显示 `detent::idle`，仅发一次提示。首次运行的工单使用标题和描述。验证权限不足、工单仍关闭及重复投递时的状态和模型调用次数。
- 通过 Webhook 入口验证重开先到、带关闭快照的评论先到，以及提示发布期间收到评论。每次只执行新评论一次。评论先到时，验证迟到的重开事件跳过提示。
- Issue 与 MR 共用 `TurnRuntime` 的轮次执行逻辑。回归验证审批冷挂起、限时中止、transcript 续接、沙箱清理、Issue 关单和 MR 讨论串回写。

## 统一交互与通知中枢（`InteractionGateway` + `@detent/notify` · 一期钉钉）

详细设计见 [docs/NOTIFY_DESIGN.md](NOTIFY_DESIGN.md)，分 4 个阶段实施与验收：

- **Phase 1（Core 内聚收口：`InteractionGateway` + `InteractionSpec`）**：扩展 `hub-paths.ts`（保护 `notify.json`）与 `hub-users.ts`（单人多联系方式数组、`notify_preferences`、渠道身份唯一性校验与反查）；在 Core 内建唯一内聚的 `InteractionGateway` 统一接管所有 `PLAN` / `TOOL_USE` / `ASK_USER` / `MR` 发卡、过期作废、决策回写、只读通知与唯一入站 `dispatchInteraction`；将全仓工具 `renderApprovalCard` 彻底收紧为结构化 `describeApproval(): ApprovalCardSpec`，清理散落的 `onNotify` / `onApprovalResolved` 双轨接口并收敛为唯一的 `DetentExtensions.interaction`；单测验证统一渲染、来源留痕、分级 MR 代理合并门禁（含 `allow_prod_proxy_merge`）与 `head_sha` 防 TOCTOU。
- **Phase 2（`@detent/notify` Part 1 + Part 2 底座）**：新建 `packages/notify` 工作区包，实现 `notify.json` 解析、`NotifyRouter`（多联系方式偏好 + 智能混合路由 + 扇出/降级）、`card-ir.ts`（`InteractionSpec → NotifyCardIR` + fail-closed 身份反查）、`MySqlNotifyDeliveryStore`（`notify_deliveries`）与 `NotifyHub` / `createNotifyExtension()`；单测验证路由降级、未绑定/重复绑定 fail-closed 拦截及多卡片终态原地同步。
- **Phase 3（一期钉钉适配器与模板）**：实现零业务逻辑的纯协议适配器 `DingTalkAdapter`（Stream 长连接、Token 单飞缓存、互动卡片创建/原地更新、Reject+Reason 必填校验、`/whoami`）与只读群 `DingTalkWebhookAdapter`（HMAC-SHA256 加签），提供 `packages/notify/templates/dingtalk-card.json`；使用 HTTP fetch 桩与模拟 Stream 回调验收全交互闭环与双向终态刷新。
- **Phase 4（Delivery 装配、红线固化与全量门禁）**：在 `createDeliveryApp` 与 `examples/hub-workspace/` 接入可选 `@detent/notify` 装配与示例；更新 `.opencodereview/rule.json`（新增 `packages/notify/src/**/*.ts` 规则，并在 core/delivery 规则固化「严禁绕过 `InteractionGateway` 手写审批/通知胶水」红线）、`.env.example` 与 `INSTALL.md`；完整通过 `npm run check`、`npm run build` 与本地原生 `ocr review`。
