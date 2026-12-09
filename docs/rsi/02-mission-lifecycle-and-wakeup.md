# 02 · 委托四态、`mission_epoch`、解耦唤醒与治理配置缓存

本文是 [CORE.md](./CORE.md) **Phase 2（委托四态与解耦唤醒）** 的工程落地设计，覆盖 [CORE.md §3.1–3.2](./CORE.md#31-分域单一权威operational-state-vs-append-only-evidence)、[§4.1–4.2](./CORE.md#41-可见域日常鉴权与治理通讯录) 与 [§11.2–11.3](./CORE.md#112-存量运行态存储的目标归属)。目标是将 7 态会话收敛为正交的**委托四态**与 `mission_epoch`，把 `enqueueSessionInbox` 升级为四类结果并与轮次持租彻底解耦，补全全入口前置鉴权，并落地可缓存且 fail-closed 的 Hub 治理配置层。

---

## 一、现状与目标对照

| 维度 | 现状实现 | 存在缺口 | 目标落点 |
| --- | --- | --- | --- |
| 委托生命周期 | `issue_sessions.status` 为 7 态：`PLANNING`/`WAITING_PLAN`/`CODING`/`WAITING_TOOL`/`IDLE`/`DONE`/`FAILED` | 模式（`PLANNING`/`CODING`）、正常等待（`WAITING_*`）与异常阻断（`IDLE` + `UNCONFIRMED`）混在同一列 | 拆为正交的**委托四态** `lifecycle_state`（`RUNNABLE`/`WAITING`/`BLOCKED`/`TERMINAL`）+ `permission_mode` + `block_reason` / `terminal_outcome` |
| 代际与失权边界 | 无 `mission_epoch`；系统回调沿用 `continuation_speaker_id`，未明确失权后阻断规则 | 进 `Blocked` 或人工重钉后旧动作许可仍可能被认领；发起人撤权后缺乏显式阻断态 | `issue_sessions.mission_epoch` 仅绑定未认领动作许可（不作废 `ASK_USER` 回答）；发起人失权转 `BLOCKED(SPEAKER_REVOKED)` |
| 收件箱入箱语义 | `repository.ts:enqueueSessionInbox` 返回 `boolean` | 无法区分“同载荷幂等重投”与“冲突载荷”或“工单已终结/不可用” | 改为四类结果 `inserted` / `existing_same` / `conflicting_payload` / `target_unavailable`（增加 `payload_hash`） |
| 唤醒与确认原子性 | `TurnRuntime` 在 `flushIncrementalTranscriptToMySql` 确认收件箱；无模型直接决策路径易错位 | 轮次后果与收件箱确认可能跨事务撕裂；无统一可重发现保证 | 持久化轮次后果（或唯一后果键）与租约围栏 `CONSUMED` 同事务提交；`Watchdog` 持续重发现未消费项与过期租约 |
| 全入口前置鉴权 | `WatchEngine.registerWatches` 在 `normalizeWatchTarget`/`checkWatchLiveState` 前未先验发言人目标仓读权；评论 `/plan` 校验位置分散 | 越权 Watch 可能借 Bot 触发目标仓 GET | `WatchEngine` 整批逐目标前置鉴权；评论 `/plan` 在抢占、改主体、持租前完成 Hub 鉴权 |
| 治理配置读取 | `hub-capabilities.ts` / `hub-users.ts` 每次请求直读 GitLab API | 高频调用放大 GitLab 延迟，瞬时抖动易导致全量拒绝 | `HubGovernanceCache`：按默认分支 HEAD SHA 短时缓存 + Webhook 主动失效 + 有界 TTL（超期不可达 fail-closed） |
| 实例标识 `hub_scope` | 依赖 `gitlabHubProjectId` | 更换控制面载体时历史实体/事实主键需重写 | `config.ts` 新增稳定 `DETENT_INSTANCE_ID`（默认兼容当前部署 ID，持久化不变） |

---

## 二、MySQL 8 Schema 变更与存量映射

### 2.1 `issue_sessions` 演进

```sql
ALTER TABLE issue_sessions
  ADD COLUMN hub_scope VARCHAR(128) NOT NULL DEFAULT 'default',
  ADD COLUMN lifecycle_state VARCHAR(16) NOT NULL DEFAULT 'RUNNABLE',
  ADD COLUMN mission_epoch INT UNSIGNED NOT NULL DEFAULT 1,
  ADD COLUMN close_requested BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN tainted_visibility_domains JSON NULL,
  ADD COLUMN wait_reason VARCHAR(512) NULL,
  ADD COLUMN block_reason VARCHAR(255) NULL,
  ADD COLUMN terminal_outcome VARCHAR(32) NULL,
  ADD INDEX idx_sessions_lifecycle (lifecycle_state, updated_at);
```

- **并发写会话态 CAS**：持租轮次更新 `issue_sessions.lifecycle_state` 时必须同时校验 `WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3) AND lifecycle_state=? AND mission_epoch=?`；后台对账器触发 `UNCONFIRMED` 时按全局锁序先锁 `issue_sessions` 再改 `delivery_executions`，在同一短事务内原子置 `BLOCKED` 并推进 `mission_epoch + 1`，杜绝在途轮次轮末写回 `WAITING` 覆写 `BLOCKED`。

**存量 7 态 → 委托四态平滑映射**：

| 存量 `status` | 目标 `lifecycle_state` | `permission_mode` | `terminal_outcome` / 说明 |
| --- | --- | --- | --- |
| `PLANNING` | `RUNNABLE` | `plan` | 规划中 |
| `CODING` | `RUNNABLE` | `default` / `acceptEdits` | 交付中 |
| `IDLE`（无 `UNCONFIRMED`） | `WAITING`（有未决 Watch）或 `RUNNABLE`（待命可唤醒） | 保持原值 | 待命态无待消费 inbox 时不占租约 |
| `IDLE`（存在 `UNCONFIRMED`） | `BLOCKED` | 保持原值 | `block_reason = 'UNCONFIRMED_EXECUTION'` |
| `WAITING_PLAN` / `WAITING_TOOL` | `WAITING` | 保持原值 | `wait_reason` 记录对应审批卡 ID 与类型 |
| `DONE` | `TERMINAL` | 保持原值 | `terminal_outcome = 'COMPLETED'`（或 `'CANCELLED'`） |
| `FAILED` | `TERMINAL` | 保持原值 | `terminal_outcome = 'FAILED'` |

> 过渡期保留 `status` 派生写入以兼容既有 GitLab 标签同步与状态展示，逻辑裁决以 `lifecycle_state` 为唯一权威。

### 2.2 `session_inbox` 与 `approval_requests`

```sql
ALTER TABLE session_inbox
  ADD COLUMN payload_hash CHAR(64) NOT NULL DEFAULT '',
  ADD COLUMN consequence_key VARCHAR(128) NULL;

ALTER TABLE approval_requests
  ADD COLUMN mission_epoch INT UNSIGNED NOT NULL DEFAULT 1,
  ADD COLUMN expires_at DATETIME(3) NULL,
  ADD INDEX idx_approval_expires (status, expires_at);
```

- `approval_requests` 中只有动作许可（`TOOL_USE` / `detent:auto`）在认领执行前强制核对 `approval.mission_epoch === session.mission_epoch`；交互裁决 `ASK_USER` / `PLAN` 的已提交回答作为业务事实保留，不因 `mission_epoch` 推进而丢弃。

---

## 三、委托四态精确状态转移表

`issue_sessions` 是委托运行态的**唯一权威**；Hub Issue 上的关单、重开、评论与取消指派均作为外部控制面事件输入驱动状态转移。

| 当前 `lifecycle_state` | 触发事件 | 守卫条件 | 目标状态 | `mission_epoch` | 关键持久化动作 |
| --- | --- | --- | --- | --- | --- |
| *(新建)* | Hub Issue 创建 / 分流建单 | 校验开单权限；首行 `/plan` 另验 Hub 规划权 | `RUNNABLE` | `1` | 落库会话，记录 `permission_mode`（`plan` 或 `default`）与发起人 |
| `RUNNABLE` | 轮次发出审批卡 / 提问卡 / 登记 Watch / 派发异步 `ACCEPTED` 作业 | 卡片或 Watch 已持久化 | `WAITING` | 不变 | 写 `wait_reason`，保存检查点并释放短命沙箱与租约 |
| `RUNNABLE` | 轮次验收通过关单 / 目标不可达 / 人工 `/abort` 结案 | 关单检查全部在途与未决执行已清零 | `TERMINAL` | 不变 | **同事务**写 `TERMINAL` + `terminal_outcome` + 收口期结果事实（Phase 3 接入）；异步对账 Hub 关单 |
| `WAITING` | 审批**通过** / 提问**已回答** / Watch 命中 / 异步作业终态 | 审批 CAS 胜出且实时鉴权通过 | `RUNNABLE` | 不变 | 写入收件箱唤醒项（动作许可由父进程进入 Phase 1 执行链路） |
| `WAITING` | 方案或动作审批**被拒** | 审批 CAS 胜出 | `RUNNABLE` | 不变 | 将拒绝理由入箱交 Agent 调整方案（**不直接 `FAILED`**） |
| `WAITING` | 审批卡或 Watch 超期未决 | `expires_at <= NOW(3)` | `BLOCKED` | `+1` | 标记旧审批 `EXPIRED`（迟到投票安全幂等忽略），写 `block_reason` |
| `RUNNABLE` / `WAITING` | 执行转 `UNCONFIRMED` / 发起人失权 / 发言人切换未覆盖污点域 / 策略拦截 / 恢复耗尽 | 对应故障条件命中 | `BLOCKED` | `+1` | **同事务先锁 `issue_sessions`** 写 `block_reason` 并推进代际，作废旧代际未认领动作许可；阻断期间到达的外部事件与 `session_inbox` 待消费项照常保留待恢复重评 |
| `BLOCKED` | 人工核实并触发 `/reset` 或有权限人员接管恢复 | 实时鉴权通过（接管者须覆盖 `tainted_visibility_domains` 全部私域）、**且该会话全部 `UNCONFIRMED` 执行与其余阻断已清零** | `RUNNABLE` | 不变 | 清理 `block_reason`，保留/重评阻断期间入账的事件与事实，重新允许调度 |
| 任意非 `TERMINAL` | Hub Issue 被人工关闭 | 持租实时读回 GitLab 确认 `closed`；**检查是否存在 `INTENT`/`ACCEPTED`/`UNCONFIRMED` 执行** | 无未决执行 → `TERMINAL`；有未决执行 → 保持/转入 `BLOCKED` 或 `WAITING` | 有 `UNCONFIRMED` 时 `+1` | 无未决执行时清理 Watch/审批卡并写 `TERMINAL(CANCELLED)`；**有未决执行时写 `close_requested = TRUE`**，严禁带着占锁执行直接终结，待全部执行结清后再自动/人工收口 `TERMINAL(CANCELLED)` |
| 任意非 `TERMINAL` | Hub 取消 Bot 指派（交回人工） | 持租实时读回 GitLab 确认已移除 Bot 指派 | 保持原态 + `handed_back = TRUE`（正交标记，不混同 `BLOCKED`） | 不变 | 清理未决 Watch 与待发审批卡；`handed_back=TRUE` 期间自动事件入箱返回 `target_unavailable(handed_back)`，重新指派 Bot 后恢复 |
| `TERMINAL` | 用户在 GitLab 重开已关 Issue 或在终结工单下评论 | 实时核验发言人 Hub 审批权限与 Issue `opened` 状态 | 显式重开：存在未决阻断 → `BLOCKED`，否则 → `RUNNABLE` | `+1` | 保留原终结结果事实不可篡改；清除 `close_requested`；已关闭工单下的普通评论记入审计提示先重开或新开单，不静默唤醒 |

---

## 四、解耦唤醒、四类入箱与治理缓存契约

### 4.1 入箱四类结果（`packages/core/src/db/repository.ts`）

```ts
export type EnqueueInboxResult =
  | { status: 'inserted'; id: number }
  | { status: 'existing_same'; id: number }
  | { status: 'conflicting_payload'; id: number }
  | { status: 'target_unavailable'; reason: 'not_found' | 'terminal' | 'handed_back' };
```

- 计算 `payload_hash = sha256(sourceKind + '\0' + content)`。
- 入箱短事务**不获取 `issue_sessions` 排他行锁**（仅轻量读状态确认非 `TERMINAL`/`handed_back`），按 `UNIQUE(session_id, event_id)` 幂等插入；命中唯一键时比对 `payload_hash` 返回 `existing_same` 或 `conflicting_payload`（记录告警，拒绝静默覆盖）。
- **可重发现与原子确认**：`Watchdog` 周期扫描 `session_inbox.status = 'PENDING'` 及过期租约会话；工作者在持租短事务内将本轮持久化后果（transcript 检查点、`consequence_key` 或状态转移）与 `UPDATE session_inbox SET status='CONSUMED' WHERE id IN (?) AND claimed_by=?` 凭租约围栏原子提交。

### 4.2 全入口前置鉴权加固

1. **`WatchEngine.registerWatches`**：解析整批目标项目后，在执行**任何** `checkWatchLiveState` / `syncMr` / `listProjectHooks` 之前，逐目标调用 `requireProjectRead(targetProjectId)` 核验当前主体实时权限；任一目标越权直接整批拒绝，零业务 GET、零写库。
2. **评论 `/plan`**：在 `SessionOrchestrator.handleIssueNote` 中，先执行实时 `hasApprovalPermission(hubProjectId, userId)`，拒绝时仅回复无权限提示，绝不触发 `requestStop`、改主体或抢占租约。
3. **上下文污点集与发言人切换/失权保护**：
   - 会话单调维护 `tainted_visibility_domains`（所有已载入工作树、关联 MR 与已注入上下文证据的私有域 `(authority, repo_key)` 并集）。
   - 每轮切换人类发言人、系统回调沿用 `continuation_speaker_id` 续跑、或失权后由新成员接管时，均须实时核验该主体对 `tainted_visibility_domains` 内**全部**私域拥有读权；任一不满足即拒绝回放历史上下文并将委托置为 `BLOCKED(SPEAKER_REVOKED)`，等待具备全集读权的成员接管（或由无权方另开新单）。

### 4.3 `HubGovernanceCache`（`packages/core/src/workflows/hub-governance-cache.ts`）

- 统一承接 `users.json`、`capabilities.json`、`.claude/settings.json` 的读取与解析。
- 缓存键：`{ hubProjectId, defaultBranch, headSha }`；默认 TTL `DETENT_GOVERNANCE_CACHE_TTL_MS = 30000`（可配置，上限 120000）。
- **主动失效**：Hub 控制面收到默认分支 `push` Webhook 时立即清空当前 Pod 缓存，下次调用重新获取 HEAD SHA 与三份配置文件。
- **Fail-Closed**：缓存命中且在 TTL 内直接复用当前一致快照；缓存缺失或超期时实时读取 GitLab，若 GitLab 不可达或任一治理文件语法/Schema 非法，一律抛出治理不可用错误拒绝放行。

---

## 五、分批实施与验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **2.1** | `hub_scope` + 四类入箱 + 前置鉴权：`config.ts`、`mysql.ts`、`repository.ts`、`watch-engine.ts`、`session-orchestrator.ts` | `DETENT_INSTANCE_ID`、`EnqueueInboxResult`、Watch 整批前置鉴权、评论 `/plan` 抢占前鉴权 |
| **2.2** | 委托四态与 `mission_epoch`：`types.ts`、`session-orchestrator.ts`、`turn-runtime.ts`、`interaction-gateway.ts`、`watchdog.ts` | `lifecycle_state` 四态切换、审批拒回 `Runnable`、审批超期转 `Blocked`、`mission_epoch` 仅作废未认领动作许可、发起人失权阻断 |
| **2.3** | 治理配置缓存与 Webhook 失效：`hub-governance-cache.ts`、`hub-capabilities.ts`、`hub-users.ts`、`webhook.ts`、`triage-dispatcher.ts` | HEAD SHA 缓存 + Webhook 主动失效 + TTL 超期 fail-closed |

### 必过验收用例
1. **四类入箱（真 MySQL）**：同 `event_id` 同内容返 `existing_same`；同 `event_id` 异内容返 `conflicting_payload`；`TERMINAL` 会话返 `target_unavailable`；消费者崩溃未提交后果时 `Watchdog` 自动重发现并仅生效一次。
2. **反序死锁免疫（并发压测）**：Watch 命中入箱并发与 `SessionOrchestrator` 持租更新交错运行 100 轮零 MySQL 死锁。
3. **`mission_epoch` 精确边界**：进入 `BLOCKED` 后旧 `TOOL_USE` 许可认领必拒；已回答的 `ASK_USER` 内容恢复后完整保留；审批被拒回到 `RUNNABLE` 不结单；发起人撤权后系统回调进入 `BLOCKED`。
4. **治理缓存与 Fail-Closed**：TTL 内复用快照零额外 GitLab GET；默认分支 push Webhook 立即触发失效；断网且超 TTL 后读写均 fail-closed。
5. **前置鉴权**：越权 Watch 零 GitLab GET；越权评论 `/plan` 不中断运行中轮次。
