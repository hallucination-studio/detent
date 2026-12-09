# 01 · 受控写底线、两级冲突锁与接缝一致性

本文是 [CORE.md](./CORE.md) **Phase 1（受控写底线）** 的工程落地设计，覆盖 [CORE.md §3.2](./CORE.md#32-核心运行时边界)、[§5](./CORE.md#五能力接缝薄父进程-guard-与受保护验证) 与 [§11.2–11.3](./CORE.md#112-存量运行态存储的目标归属)。目标是将 `delivery_executions` 迁入 `@detent/core`，建立通道中立的外部写执行账本、扁平两级冲突锁集、去双轨 `UNCONFIRMED`/`ABANDONED` 状态机，以及 `@detent/core` 导出的受保护接缝一致性测试套件。

---

## 一、现状与目标对照

| 维度 | 现状实现 | 存在缺口 | 目标落点 |
| --- | --- | --- | --- |
| 执行账本归属 | `packages/delivery/src/db/audit.ts` 持有 `delivery_executions`，仅覆盖 `jms_job` / `jms_exec` | 与 JumpServer 字段强耦合；`detent_merge_mr`、`detent_create_release`、`detent_sync_branch`、受控 MCP 写不在执行账本内 | 迁入 `packages/core/src/db/mysql.ts` + `execution-ledger.ts`，通道中立；`packages/delivery/src/db/audit.ts` 改为薄适配视图 |
| 双轨 `UNCONFIRMED` | `approval_requests.dispatch_state`（`QUEUED`/`IN_FLIGHT`/`COMPLETED`/`UNCONFIRMED`/`UNCERTAIN_RESET`）与 `delivery_executions.status` 并存 | `PLAN`/`ASK_USER` 轮次消费与外部写混用同一列；`jms_job` 挂起或断连时双状态易漂移 | `approval_requests` 仅管决定 CAS 与交互裁决消费；受控目标世界写统一归 `delivery_executions`（补终态 `ABANDONED`） |
| 副作用分级 | `DetentExtensionTool.policy` 仅 `readonly`/`workspace`/`write`/`by_input`；外部 MCP 靠 `coding_auto`/`always_approve` | 缺少三类副作用强制分类；候选分支推送未校验部署触发；外部 MCP 写未绑定执行账本 | `DetentExtensionTool` 与 `capabilities.json` 显式声明 `sideEffectClass`；未分级能力 fail-closed |
| 并发写冲突 | 无跨会话/跨 Pod 目标写冲突锁 | 两个工单同时对 `pre` 环境或同一组主机下发部署、或并发写同一受保护分支互相踩踏 | 新增 `execution_lock_keys` + `execution_locks`，支持 `(env, asset_id)` 两级独占/兼容意向锁与受保护分支独占锁 |
| 异步作业对账 | `DeliveryJobPoller` 仅轮询 `PENDING`/`RUNNING`，无有界超界转 `UNCONFIRMED` | JumpServer 作业永久挂起时锁和工单不会止血；`UNCONFIRMED` 无远端自动对账器 | `reconcile_deadline_at` 有界超界转 `UNCONFIRMED`；执行通道实现 `reconcile()` |
| 接缝一致性测试 | 仅零散单测，缺少共享黑盒接缝套件 | 新 Provider 缺少统一反例门禁；把测试写死在 core 引用 delivery 会成环 | `@detent/core` 导出 `conformance` 套件，各包在自身测试目录运行，CI 由受保护默认分支校验 |

---

## 二、副作用强制分级契约

在 `packages/core/src/extensions.ts` 为所有工具与外部能力引入强类型副作用分级：

```ts
export type SideEffectClass = 'local_sandbox' | 'collaboration' | 'target_write';
```

| 分级 | 典型工具 / 能力 | 进入执行账本 | 冲突锁 | 幂等与容错策略 |
| --- | --- | --- | --- | --- |
| `local_sandbox` | `Read`/`Edit`/`Write`/`MultiEdit`/离线 `Bash` | 否 | 否 | 本地路径守卫 + 工作树检查点 |
| `collaboration` | Hub 评论/进度/审批卡/关单、IM 通知、非受保护且非部署触发候选分支推送、`detent_create_mr`/`detent_update_mr`/`detent_reply_mr_discussion`、RSI 候选 MR | 否 | 否 | 审批卡与候选 MR 嵌入确定性隐藏标记发前查重；进度评论与 IM 为 best-effort，接受极端崩溃下极少量重复，绝不造 `UNCONFIRMED` |
| `target_write` | `detent_merge_mr`、`detent_create_release`、`detent_trigger_pipeline`、`detent_sync_branch`、受保护/部署触发分支推送、`jms_job`、`jms_exec(intent=change)`、声明为 `target_write` 的外部 MCP 工具 | **是** | **是** | 必须经 `Decision` → 单事务发前占位（`INTENT`）+ 冲突锁集 → 远端版本核验与对账 |

**准入守卫规则（`packages/core/src/agent/permission-gate.ts` + `packages/core/src/extensions/mcp-config.ts`）**：
- `policy === 'readonly'` 对应无副作用；其他工具未显式声明 `sideEffectClass`（或 `by_input` 工具未在 `guard` 返回有效分级）一律 fail-closed 拒绝。
- `capabilities.json` 的外部 MCP 能力须声明 `side_effect_class`（默认拒绝未知写能力；`readonly_tools` 仍为只读），`target_write` 级 MCP 工具须提供目标作用域提取器并进入执行账本。
- 候选分支推送在远端写边界核验：① 分支非默认/非受保护分支；② 未命中 `capabilities.json` 声明的部署触发分支规则；任一不满足自动升级为 `target_write`。

---

## 三、MySQL 8 Schema 与存量平滑切换

### 3.1 `delivery_executions`（迁入 `packages/core/src/db/mysql.ts`）

在保留存量 JumpServer 兼容列的前提下，演进为通道中立表（初始化仍在命名锁 `detent-schema` 内以幂等 `ALTER` 补齐缺失列）：

```sql
-- 新增核心列（均带平滑默认值，兼容存量行）
ALTER TABLE delivery_executions
  ADD COLUMN hub_scope VARCHAR(128) NOT NULL DEFAULT 'default',
  ADD COLUMN channel VARCHAR(64) NOT NULL DEFAULT 'jumpserver',
  ADD COLUMN provider_version VARCHAR(64) NOT NULL DEFAULT 'legacy',
  ADD COLUMN idempotency_key VARCHAR(128) NOT NULL DEFAULT '',
  ADD COLUMN target_entity_ref VARCHAR(255) NOT NULL DEFAULT '',
  ADD COLUMN external_ref VARCHAR(255) NOT NULL DEFAULT '',
  ADD COLUMN payload_json JSON NULL,
  ADD COLUMN dispatch_owner VARCHAR(192) NULL,
  ADD COLUMN dispatch_lease_until DATETIME(3) NULL,
  ADD COLUMN reconcile_deadline_at DATETIME(3) NULL,
  ADD COLUMN settled_reason VARCHAR(255) NULL;

-- 去重与查询索引：每个 approval_id 永久至多一条执行记录（ABANDONED 即该许可终结，禁止同许可重派）
ALTER TABLE delivery_executions
  ADD UNIQUE INDEX uniq_channel_idempotency (hub_scope, channel, idempotency_key),
  ADD INDEX idx_exec_session_status (session_id, status),
  ADD INDEX idx_exec_orphan_lease (status, dispatch_lease_until),
  ADD INDEX idx_exec_reconcile_deadline (status, reconcile_deadline_at);
```

- **存量兼容迁移**：
  - 保留既有唯一索引 `one_execution_per_approval(approval_id)`（每许可至多一条执行记录；`ABANDONED` 后若需重做，须在当前 `mission_epoch` 申请新许可）。
  - 存量行的 `status = 'SUCCESS'` 迁移为 `'SUCCEEDED'`，`'PENDING'`/`'RUNNING'` 映射为 `'ACCEPTED'`，空 `idempotency_key` 回填 `CONCAT('legacy:', id)`，空 `external_ref` 回填 `jumpserver_job_id`。
  - `approval_requests.dispatch_state` 收敛为仅保留交互裁决消费状态（`PLAN` / `ASK_USER`）；原 `TOOL_USE` 的存量 `UNCERTAIN_RESET` 保留审计只读，新 `TOOL_USE` / `detent:auto` 不再写 `dispatch_state = 'UNCONFIRMED'`，统一由 `delivery_executions` 承载。

### 3.2 扁平两级冲突锁集表（`execution_lock_keys` + `execution_locks`）

```sql
CREATE TABLE IF NOT EXISTS execution_lock_keys (
  lock_key VARCHAR(255) PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS execution_locks (
  lock_key VARCHAR(255) NOT NULL,
  execution_id CHAR(36) NOT NULL,
  lock_mode ENUM('X', 'IS') NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (lock_key, execution_id),
  INDEX idx_locks_execution (execution_id),
  FOREIGN KEY (execution_id) REFERENCES delivery_executions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

**锁键规范与兼容语义**：
- 环境级全量写：`[{ key: "env:<hub_scope>:<env>", mode: "X" }]`
- 单/多主机写：`[{ key: "asset:<hub_scope>:<asset_id>", mode: "X" }, ...]`（**锁键不含 `<env>`**，防止同一资产归属多环境时绕过互斥），并对目标资产在 `capabilities.json` 中匹配到的**全部**已配置环境均取 `[{ key: "env:<hub_scope>:<matched_env>", mode: "IS" }]`（扁平两级，不依赖 JumpServer 多父节点树）。
- 受保护分支 / Tag / Release 写：`[{ key: "ref:<authority>:<repo_key>:<ref>", mode: "X" }]`

**单事务无死锁获取算法（InnoDB ACID，杜绝 S→X 锁升级死锁）**：
1. 对本次调用的全部 `lock_key` 去重并按**字典序升序排列**。
2. 遵循全局无环锁序：`issue_sessions` → `approval_requests` → `execution_lock_keys(字典序)` → `delivery_executions` → `execution_locks`。
3. 校验会话无未决 `UNCONFIRMED` 执行（`NOT EXISTS (SELECT 1 FROM delivery_executions WHERE session_id=? AND status='UNCONFIRMED')`；Phase 1 零前向依赖，Phase 2 起同步校验 `lifecycle_state NOT IN ('BLOCKED','TERMINAL')` 与 `approval.mission_epoch = session.mission_epoch`）。
4. 对每个 `lock_key` 按字典序逐条执行：`INSERT INTO execution_lock_keys (lock_key) VALUES (?) ON DUPLICATE KEY UPDATE lock_key = lock_key`——已存在键直接获取 **X 锁**（绝不使用 `INSERT IGNORE` + `FOR UPDATE` 避免并发 S→X 锁升级死锁）。
5. 查询冲突：`SELECT lock_key, lock_mode, execution_id FROM execution_locks WHERE lock_key IN (...)`：
   - 请求 `X`：同 `lock_key` 存在任意行（`X` 或 `IS`）即冲突拒绝；
   - 请求 `IS`：同 `lock_key` 存在 `lock_mode = 'X'` 行即冲突拒绝（与同 `lock_key` 其他 `IS` 兼容）。
6. 全部兼容则在同一事务内认领许可 → 插入 `delivery_executions(status='INTENT', dispatch_lease_until=...)` → 批量插入 `execution_locks` → `COMMIT`。
7. 任何执行转入终态（`SUCCEEDED` / `FAILED` / `ABANDONED`）时，在**同一短事务**内 `DELETE FROM execution_locks WHERE execution_id = ?`。

---

## 四、精确执行状态机与接口契约

### 4.1 执行状态转移表

> **分阶段解耦声明**：Phase 1 本身不依赖 Phase 2 的 `lifecycle_state`/`mission_epoch` 列与 Phase 3 的 `rsi_facts` 表——Phase 1 靠 `delivery_executions` 派生阻断守卫并在终态后写 `session_inbox` 唤醒；Phase 2 起 `UNCONFIRMED` 入态同事务锁 `issue_sessions` 置 `BLOCKED` + `mission_epoch + 1`；Phase 3 起终态同步追加 `rsi_facts`。

| 当前状态 | 触发事件 / 执行者 | 守卫条件 | 目标状态 | 锁与委托联动 |
| --- | --- | --- | --- | --- |
| *(无)* | 父进程发前占位事务 | 治理快照通过、许可有效、本会话无 `UNCONFIRMED` 执行（Phase 2 起加验匹配 `mission_epoch` 且非 `BLOCKED/TERMINAL`）、冲突锁全兼容 | `INTENT` | 同事务写入 `execution_locks` 与 `dispatch_lease_until`；派发者仅可在租约余量内发起网络调用并设硬超时 |
| `INTENT` | Provider 同步成功（如 `merge_mr` / `create_release`） | 远端明确返回成功与回执 | `SUCCEEDED` | 同事务释放 `execution_locks`；Phase 3 起写外部终态事实 |
| `INTENT` | Provider 同步确定失败（`PreparationError` / 远端明确拒绝且无副作用） | 远端权威拒绝或发前准备明确失败 | `FAILED` | 同事务释放 `execution_locks`；允许申请新许可修复 |
| `INTENT` | Provider 异步受理（如 `jms_job` 返回 `jobId`） | 拿到远端 `external_ref` | `ACCEPTED` | 保持 `execution_locks`；写入 `reconcile_deadline_at` 进入轮询 |
| `INTENT` | 发包后断连/超时/崩溃、或超过 `dispatch_lease_until + 硬超时余量` 仍失联 | 无确定回执 | `UNCONFIRMED` | 保持 `execution_locks`；Phase 2 起同事务先锁 `issue_sessions` 转 `BLOCKED` 并单次 `mission_epoch + 1` |
| `ACCEPTED` | 轮询/回调收到远端明确成功或失败 | `job.status IN ('SUCCESS','FAILED')` | `SUCCEEDED` / `FAILED` | 同事务释放 `execution_locks`；入箱唤醒委托（Phase 3 起写终态事实） |
| `ACCEPTED` | 超过 `reconcile_deadline_at` 仍无远端终态 | 对账未取得终态 | `UNCONFIRMED` | 保持 `execution_locks`；Phase 2 起同事务先锁 `issue_sessions` 转 `BLOCKED` 并单次 `mission_epoch + 1` |
| `UNCONFIRMED` | 对账器权威确认远端已受理/运行中 | `reconcile()` 返回 `accepted` | `ACCEPTED` | 保持 `execution_locks` 继续轮询追踪 |
| `UNCONFIRMED` | 对账器权威确认远端已终态 | `reconcile()` 返回 `succeeded`/`failed` | `SUCCEEDED` / `FAILED` | 立即释放该执行 `execution_locks` 并回报 Hub 通知；委托保持 `BLOCKED` 等待人工确认恢复（与 [CORE §3.2](./CORE.md#32-核心运行时边界) 一致） |
| `UNCONFIRMED` | 对账器确认**远端版本前提已永久失效**（如 `expectedHeadSha` 已移动） | 不接受“此刻未查到作业”或“本地租约过期”作为证据 | `ABANDONED` | 立即释放该执行 `execution_locks`；该许可永久终结，禁止同许可重派；委托保持 `BLOCKED` 待人工确认恢复 |
| `UNCONFIRMED` | 人工核实目标后按 `execution_id` 执行结清（`/reset` 或执行级结清命令） | 项目/环境成员实时权限校验通过（不受工单是否关闭限制） | `ABANDONED` | 记录人工覆盖审计并释放**该执行**的锁；委托仅在人工确认恢复且全部其余 `UNCONFIRMED` 与阻断清零后离开 `BLOCKED` |

### 4.2 执行通道接缝与一致性套件（`packages/core/src/seams/execution.ts`）

```ts
export interface ConflictLockSpec {
  key: string;
  mode: 'X' | 'IS';
}

export type ReconcileOutcome =
  | { kind: 'accepted'; externalRef: string; externalUrl?: string }
  | { kind: 'succeeded'; externalRef: string; summary: string; remoteVersion?: string }
  | { kind: 'failed'; externalRef?: string; summary: string }
  | { kind: 'precondition_permanently_invalid'; reason: string } // 仅远端版本前提永久失效可返回
  | { kind: 'unknown'; reason: string };

export interface ExecutionChannelProvider<TInput, TResult> {
  readonly channel: string;
  readonly providerVersion: string;
  declareLocks(input: TInput, hubScope: string): ConflictLockSpec[];
  buildIdempotencyKey(approvalId: string, input: TInput): string;
  dispatch(input: TInput, ctx: { idempotencyKey: string; deadlineMs: number; signal: AbortSignal }): Promise<
    | { kind: 'succeeded'; externalRef: string; result: TResult }
    | { kind: 'accepted'; externalRef: string; externalUrl?: string; reconcileTimeoutMs: number }
    | { kind: 'failed'; summary: string }
  >;
  reconcile(row: ExecutionRecord, signal: AbortSignal): Promise<ReconcileOutcome>;
}
```

- **避免循环依赖**：`@detent/core` 导出 `runExecutionChannelConformanceSuite(factory)`（位于 `packages/core/src/seams/conformance.ts` 或测试导出入口），`@detent/core/tests/` 运行 GitLab Forge + Fake 实现，`@detent/delivery/tests/` 运行 JumpServer + Fake 实现。CI 验证脚本从受保护默认分支拉取套件与夹具标识。

---

## 五、分批实施与验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **1.1** | `core` 执行账本与两级冲突锁：`mysql.ts`、`execution-ledger.ts`、`seams/execution.ts`、`types.ts`、`mysql-invariants.test.ts` | `delivery_executions` 迁入 core + `execution_lock_keys`/`execution_locks` + 完整状态机与存量列迁移 |
| **1.2** | 副作用强制分级与父进程统一收口：`extensions.ts`、`permission-gate.ts`、`mcp-config.ts`、`mr-tools.ts`、`release-tools.ts`、`relay-tools.ts`、`session-orchestrator.ts` | 所有受控目标世界写统一走 `ExecutionLedger`；剥离 `approval_requests.dispatch_state` 的 `UNCONFIRMED` 双轨；外部 MCP 未分级 fail-closed |
| **1.3** | `delivery` 接入与受保护一致性套件：`delivery/src/db/audit.ts`、`jumpserver/tools.ts`、`job-poller.ts`、`core` conformance 套件及双包测试 | JumpServer 作业接入 `(env, asset_id)` 两级锁、有界对账超时与 `reconcile()`；双包跑通共享黑盒反例套件 |

### 必过验收用例（单测 + 真 MySQL 8 + E2E）
1. **两级锁兼容性与零死锁（真 MySQL 双连接并发）**：
   - `h1 (IS env:pre + X asset:h1)` 与 `h2 (IS env:pre + X asset:h2)` 并发均成功；
   - 同时归属 `pre` 与 `staging` 的共享主机 `h1`：写 `pre/h1` 与写 `staging/h1` 因共享 `asset:<scope>:h1` 严格互斥，且 `X env:pre` 与 `staging/h1` 互斥；
   - 同键已存在场景与交叉顺序多主机写（`[h2, h1]` vs `[h1, h2]`）按 `ON DUPLICATE KEY UPDATE` 字典序加锁零 InnoDB 死锁。
2. **发后断连、`ABANDONED` 终结与僵尸派发防护**：
   - 提交 `INTENT` 后模拟崩溃/断连（超过租约 + 硬超时余量）→ 转 `UNCONFIRMED`，锁保持不放，同会话与同目标后续写均被拒；
   - 本地租约过期且远端仅返回 `unknown` → 禁止释锁；
   - 远端返回 `precondition_permanently_invalid` 或人工按 `execution_id` 结清 → 原行转 `ABANDONED` 并释锁，同一 `approval_id` 不可再插入新执行行（`UNIQUE(approval_id)` 强制每许可至多一次远端受理）。
3. **多 `UNCONFIRMED` 隔离解阻与原子阻断**：同一委托两笔互不重叠作业均 `UNCONFIRMED`，结清第一笔只释放第一笔锁，第二笔未清零前不得离开 `BLOCKED`；对账器转 `UNCONFIRMED` 时并发持租轮次不可凭旧状态覆写阻断。
4. **副作用分级拦截**：未分级外部 MCP 工具与推向受保护/部署触发分支的候选推送一律被拒或升级受控写。
5. **既有回归零倒退**：`npm run check`（L1）与现有 `npm run e2e -- --suite=core`（含 `C1`–`C4`、`S3`、`AUTO3`）全绿。
