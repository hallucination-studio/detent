# 03 · 控制面端口、多 Forge 接缝、实体/事实账本与自由观察

本文是 [CORE.md](./CORE.md) **Phase 3（实体/事实与自由观察）** 的工程落地设计，覆盖 [CORE.md §3.1](./CORE.md#31-分域单一权威operational-state-vs-append-only-evidence)、[§4](./CORE.md#四控制面操作面与极简治理权限)、[§5.1](./CORE.md#51-三类接缝契约)、[§6.3](./CORE.md#63-自由观察授权-handoff-与上下文留痕) 与 [§11.1–11.2](./CORE.md#111-新增逻辑存储随对应阶段引入)。目标是将 `GitLabClient` 按“Hub 控制面端口”与“操作面 Forge Provider”解耦，落地 `rsi_entities` 与 `rsi_facts` 只追加证据账本、诚实因果序投影、JumpServer 全量分页，以及上下文入口证据留痕与版本化 Handoff 授权投影。

---

## 一、现状与目标对照

| 维度 | 现状实现 | 存在缺口 | 目标落点 |
| --- | --- | --- | --- |
| 控制面与操作面 | `packages/core/src/gitlab/client.ts` 单一 `GitLabClient` 同时承担 Hub 工单/配置与目标仓操作 | 换控制面载体或接入第二个 Forge 时牵动全仓；凭据共用同一 `GITLAB_TOKEN` | 拆分 `HubControlPlanePort`（`ports/hub-port.ts`）与 `ForgeProvider`（`seams/forge.ts`），凭据支持独立配置 |
| 存量表多 Forge 扩展 | `session_watches`、`session_worktrees`、`session_merge_requests` 仅存 `target_project_id` | 无法区分多实例 Forge 下的同数字项目 ID | 补齐 `authority VARCHAR(128) DEFAULT 'gitlab:default'` 与 `repo_key VARCHAR(255)`，保持数字 ID 向后兼容 |
| 实体与事实账本 | 无统一实体与事实表；观测证据散落在 `session_messages` 原始 JSONL 中 | 跨工单与重启后难以重建“当时看见了什么”；多 Pod 轮询无因果序约束 | 落地 `rsi_entities` 与 `rsi_facts`，携带可见域键、远端版本/新鲜单调序标记与完整性枚举 |
| 观察完整性与分页 | `packages/delivery/src/jumpserver/client.ts:listAssets` 默认拉单页 200 条截断 | 资产数超 200 时静默截断，易误判“资产不存在” | 补齐 `listAssetPage` 分页遍历，无源端快照保障或截断时显式标 `partial` |
| 跨单 Handoff | `relay-tools.ts:detent_spawn_issue` 将 JSON 写入子工单正文与收件箱 | 未按新下游主体实时权限投影过滤；无 Handoff schema 版本兼容门禁 | 升级为 `HandoffPayload/v1`，原件留源域，入下游上下文按当前主体实时裁剪，缺失新必填项标 `UNKNOWN` |

---

## 二、端口与三类接缝接口设计

### 2.1 Hub 控制面端口（`packages/core/src/ports/hub-port.ts`）

```ts
export interface HubControlPlanePort {
  readonly authority: string; // e.g. 'hub:gitlab'
  getDefaultBranchHead(ref?: string): Promise<{ sha: string }>;
  readHubFile(path: string, ref: string): Promise<string | null>;
  listHubTree(path: string, ref: string): Promise<readonly { path: string; type: 'blob' | 'tree'; mode: string }[]>;
  getIssue(iid: number): Promise<HubIssueSnapshot>;
  createNote(iid: number, body: string): Promise<{ id: number }>;
  updateNote(iid: number, noteId: number, body: string): Promise<void>;
  closeIssue(iid: number): Promise<void>;
  syncStatusLabel(iid: number, status: string): Promise<void>;
  hasHubPermission(userId: number, level: 'reporter' | 'developer' | 'maintainer'): Promise<boolean>;
  canonicalIssueUrl(iid: number): string;
}
```

- 默认实现 `GitLabHubPort` 包装现有 `GitLabClient`（支持独立 `DETENT_HUB_TOKEN`，缺省回退 `GITLAB_TOKEN`）；`SessionOrchestrator`、`InteractionGateway`、`HubGovernanceCache` 统一面向 `HubControlPlanePort`。

### 2.2 三类接缝契约（`packages/core/src/seams/`）

1. **`EvidenceProvider`（证据源）**：
   - 统一返回信封 `EvidenceObservation<T>`：
     ```ts
     export interface EvidenceObservation<T> {
       authority: string;
       provider: string;
       providerVersion: string;
       entity: { kind: string; nativeKey: string; visibilityDomain: string };
       factKey: string;
       sourceEventId?: string | null;
       remoteVersion?: string | null;       // 源端单调版本或 commit/revision
       freshMonotonicRead: boolean;         // 仅当源端保证新鲜单调读时为 true
       observedAt: Date;
       completeness: 'complete' | 'partial' | 'unknown';
       gaps?: readonly string[];
       payload: T;
     }
     ```
2. **`TargetAuthProvider`（目标侧权限查询）**：
   - `resolveProjectRole(authority, repoKey, principal) => Promise<'reporter' | 'developer' | 'maintainer' | 'UNKNOWN'>`；查询异常、未绑定异构账号一律返回 `'UNKNOWN'`（调用侧 fail-closed）。
3. **`ExecutionChannelProvider`**：沿用 [01-controlled-write-floor.md](./01-controlled-write-floor.md#42-执行通道接缝与一致性套件packagescoresrcseamsexecutionts) 契约。

- 现有能力映射：`GitLabForgeProvider`（同时实现三类接缝）、`GitLabCiEvidenceProvider`、`JumpServerReadonlyEvidenceProvider`、`JumpServerExecutionProvider`。

---

## 三、MySQL 8 Schema 与因果序投影规则

### 3.1 `rsi_entities` 与 `rsi_facts`

```sql
CREATE TABLE IF NOT EXISTS rsi_entities (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  hub_scope VARCHAR(128) NOT NULL,
  authority VARCHAR(128) NOT NULL,
  kind VARCHAR(64) NOT NULL,               -- repo | ref | merge_request | release_root | env | deploy_unit | asset
  native_key VARCHAR(255) NOT NULL,
  visibility_domain VARCHAR(255) NOT NULL, -- '<authority>:<repo_key>' 或 'shared'
  attrs_json JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_entity (hub_scope, authority, kind, native_key),
  INDEX idx_entity_visibility (hub_scope, visibility_domain, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rsi_facts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  hub_scope VARCHAR(128) NOT NULL,
  session_id CHAR(36) NULL,
  entity_id BIGINT UNSIGNED NOT NULL,
  authority VARCHAR(128) NOT NULL,
  provider VARCHAR(64) NOT NULL,
  provider_version VARCHAR(64) NOT NULL,
  fact_key VARCHAR(128) NOT NULL,          -- e.g. mr.state | ci.status | env.health | observation.projection | mission.outcome | human.override
  source_event_id VARCHAR(128) NULL,       -- 事件流幂等键；按需采样置 NULL
  remote_version VARCHAR(128) NULL,
  fresh_monotonic BOOLEAN NOT NULL DEFAULT FALSE,
  poll_lease_epoch BIGINT UNSIGNED NULL,
  observed_at DATETIME(3) NOT NULL,
  completeness ENUM('complete', 'partial', 'unknown') NOT NULL,
  visibility_domain VARCHAR(255) NOT NULL,
  asset_tree_digest CHAR(64) NULL,
  runner_id VARCHAR(64) NULL,
  runner_version VARCHAR(64) NULL,
  model_id VARCHAR(128) NULL,
  payload_json JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (entity_id) REFERENCES rsi_entities(id),
  UNIQUE KEY uniq_fact_event (hub_scope, authority, provider, source_event_id),
  INDEX idx_fact_entity_key (hub_scope, entity_id, fact_key, id),
  INDEX idx_fact_session (hub_scope, session_id, id),
  INDEX idx_fact_visibility (hub_scope, visibility_domain, fact_key, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

### 3.2 存量关联表多 Forge 预留列

```sql
ALTER TABLE session_watches
  ADD COLUMN authority VARCHAR(128) NOT NULL DEFAULT 'gitlab:default',
  ADD COLUMN entity_id BIGINT UNSIGNED NULL;
ALTER TABLE session_worktrees
  ADD COLUMN authority VARCHAR(128) NOT NULL DEFAULT 'gitlab:default',
  ADD COLUMN repo_key VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE session_merge_requests
  ADD COLUMN authority VARCHAR(128) NOT NULL DEFAULT 'gitlab:default',
  ADD COLUMN repo_key VARCHAR(255) NOT NULL DEFAULT '';
```

### 3.3 纯函数当前态投影（防多 Pod 假回摆）

对同一 `(authority, entity_id, fact_key)` 计算当前业务状态时（`packages/core/src/facts/projector.ts`）：
1. **有可信远端单调版本（`remote_version != null`）**：按远端版本比较器（如 GitLab pipeline ID / MR updated version / Helm revision）取最大版本，迟到旧版本自然忽略，真实回滚（新版本号对应旧值）完整保留。
2. **无远端版本但 `fresh_monotonic = true`**：仅认可带有效单调 `poll_lease_epoch` 写入的观测，按 `poll_lease_epoch` 取最新（租约过期响应在入库前即凭 epoch 围栏拒绝）。
3. **既无单调版本也无新鲜单调读保障**（如最终一致缓存或无版本主机探针）：当并发窗口内出现状态冲突观测时，保留全部原始事实，当前态投影显式返回 **`completeness = 'unknown'`**，促发新鲜单次实测，绝不臆造 `A → B → A` 假回摆。

---

## 四、高内聚观察面、入口留痕与授权 Handoff

1. **四组 SOP 聚合只读观察工具**（不限制 Agent 自由探索）：
   - `detent_inspect_project` / `detent_read_repo_files`（已有，统一输出 `EvidenceObservation` 元信息与缺口）；
   - `detent_observe_mr_bundle`：汇总关联 MR 集合、head SHA、CI 状态、OCR 状态与缺口；
   - `detent_observe_env_state`：聚合目标环境配置 MR、前置环境实测证据、可恢复版本与 JumpServer 巡检摘要（`listAssetPage` 全量分页，每页 `limit=200` 跨页按 UUID 去重，若无快照保证或中途失败显式标 `partial`）。
2. **上下文入口统一留痕与会话污点更新（`TurnRuntime` / `PermissionGate`）**：
   - 凡进入轮次决策上下文的外部证据——包括结构化观察投影、原生只读工具输出摘要、经裁剪的上游 Handoff——在返回模型前记录域内不可变引用 `fact_key = 'observation.projection'`（含引用的输入事实 ID 集、查询参数、当前主体可见域集合、资产摘要、实际 `runner_id` / `runner_version` 与脱敏内容哈希），并同步将对应私域并入该会话的 `tainted_visibility_domains`（支撑 Phase 2 发言人切换污点校验）。
   - 提案与审批卡记录 `context_turn_seq`，事后可确定性回溯“模型当时看见的世界”。
3. **版本化 `HandoffPayload/v1` 与跨单授权投影**：
   - 升级 `relay-tools.ts` 载荷结构为 `{ schemaVersion: 1, releaseRoot, upstreamReported, serverVerified, gaps, sourceVisibilityDomains }`。
   - 原件作为不可变事实保存在源可见域；下游工单加载 Handoff 时，按**当前下游有效主体实时权限**逐字段过滤——无权读取的上游私仓字段与缺失字段**采用完全一致的 `UNKNOWN` 缺口形态（不输出 `redacted: true` 标记）**，且跨会话 `rsi_entities`/`rsi_facts` 查询直接略去无权行，确保“不可见”与“不存在”完全不可区分。
4. **委托结果与事后纠正事实**：
   - 委托转入 `TERMINAL` 的同一事务内写入 `fact_key = 'mission.outcome'`（含首次验收通过、人工介入次数、轮次、净耗时及实际 `runner_id` / `runner_version`）；后续人工纠正追加 `fact_key = 'human.correction'` 并引用该 outcome 事实 ID。

---

## 五、分批实施与验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **3.1** | 端口与三类接缝抽象：`ports/hub-port.ts`、`seams/{evidence,auth}.ts`、`gitlab/client.ts`、`mysql.ts` 存量表补 `authority`/`repo_key` | 控制面与操作面代码解耦，支持独立 `DETENT_HUB_TOKEN`，既有测试全绿 |
| **3.2** | `rsi_entities` / `rsi_facts` 与因果投影：`facts/{repository,projector}.ts`、`mysql.ts`、`watch-engine.ts`、Webhook/Execution 入账对接 | 实体/事实持久化、按可见域预过滤查询、因果序投影与委托终结原子写 `mission.outcome` |
| **3.3** | 聚合观察面、JMS 分页与授权 Handoff：`jumpserver/client.ts`（`listAssetPage`）、`relay-tools.ts`、`turn-runtime.ts`、`permission-gate.ts` | 全量分页诚实 `partial`、入上下文统一留痕、`HandoffPayload/v1` 下游实时权限投影 |

### 必过验收用例
1. **多 Pod 乱序与分页诚实性**：模拟晚提交旧版本事件与无版本号冲突观测，投影不产生假回摆且冲突标 `UNKNOWN`；JumpServer 资产 > 200 且翻页中增删资产时无重不静默截断，无快照保证标 `partial`。
2. **可见域硬隔离**：主体 B 无项目 A 读权时，查询 `rsi_entities` / `rsi_facts` 与下游 Handoff 投影对项目 A 返回结果与“不存在”完全一致。
3. **事件命名空间隔离**：两个不同 `authority` 发出相同 `source_event_id` 互不覆盖；同 `authority` 重投严格幂等。
4. **原子终结与崩溃恢复**：模拟委托转 `TERMINAL` 瞬间断连，事务要么同时提交 `TERMINAL + mission.outcome` 要么全部回滚；事后追加 `human.correction` 正确关联原结果事实。
