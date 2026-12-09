# 04 · 声明式资产目录、受限参数覆盖与版本钉住

本文是 [CORE.md](./CORE.md) **Phase 4（资产版本化）** 的工程落地设计，覆盖 [CORE.md §4.2](./CORE.md#42-治理配置缓存语义与不可变资产)、[§6.1–6.2](./CORE.md#61-hub-git-声明式资产四类纯数据) 与 [§7](./CORE.md#七版本控制回退与归因)。目标是在不破坏现有 Hub 默认分支人工合入工作流的前提下，划清声明式资产树与治理配置的物理边界、实现确定性内容摘要 `asset_tree_digest`、委托启动钉住与人工重钉、受限结构化参数覆盖，以及仅动资产路径的安全回退。

---

## 一、现状与目标对照

| 维度 | 现状实现 | 存在缺口 | 目标落点 |
| --- | --- | --- | --- |
| 资产与治理混放 | `examples/hub-workspace/` 中 `.claude/agents/*.md` 与 `.claude/settings.json`、`users.json`、`capabilities.json` 同在 Hub 默认分支 | 缺少明确的文件清单边界；整体 `git revert` 可能误回退安全撤权 | 明确定义资产树白名单路径与治理配置排除清单；计算纯资产内容摘要 `asset_tree_digest` |
| 委托资产钉住 | `prepareTurnSandbox` 每轮从默认分支 HEAD 检出 Hub 规范，未记录委托启动版本 | 同一委托中途资产漂移导致归因不清、难以复现 | `issue_sessions` 启动时记录 `asset_commit_sha`、`asset_tree_digest`、`effective_params_digest`、`model_id`，委托内按锁定 commit 加载 |
| 分层业务参数 | 部分环境与拓扑约定写在 Skill/工单正文，缺少结构化覆盖边界 | 若放开自由文本覆盖，普通贡献者可能绕过评审注入剧本或弱化验收标准 | 定义受限 `AssetBusinessParams` 白名单 Schema，仅允许结构化业务坐标参数，严禁覆盖角色/Skill/验收标准 |
| 契约兼容校验 | 角色/Skill 未声明所需工具与 Handoff 版本 | Provider 升级或能力退役时无法提前发现不兼容 | 资产清单根文件 `assets/manifest.json` 声明 `min_seam_contract_version` 与 `supported_handoff_versions` |

---

## 二、物理路径边界与确定性摘要算法

### 2.1 Hub 仓库路径分类（唯一权威清单）

| 类别 | 纳入路径（相对 Hub 根） | 变更权 | 计入 `asset_tree_digest` |
| --- | --- | --- | --- |
| **治理配置（排除）** | `users.json`、`capabilities.json`、`.claude/settings.json`、`.detent-template-baseline.json` | 仅人（实时缓存生效，绝不随资产回退） | **否** |
| **声明式资产（纳入）** | `AGENTS.md`、`.claude/agents/**/*.md`、`skills/**/SKILL.md`、`assets/manifest.json`、`assets/handoffs/**/*.json`、`assets/observations/**/*.json`、`assets/deployments/**/*.json`、`assets/counterexamples/**/*.json` | 交付基线由人评审合入；RSI 阶段支持候选 MR | **是** |

### 2.2 确定性 `asset_tree_digest`（`packages/core/src/workflows/asset-manifest.ts`）

参考内容寻址设计，确保“只改 `users.json` 不改变 `asset_tree_digest`，同一棵资产树在不同提交上得到相同摘要”：
1. 从指定 `git_commit` 读取上述资产白名单内的全部非符号链接普通文件（拒绝越界路径与符号链接）。
2. 按 POSIX 相对路径字典序升序排序。
3. 逐文件计算 `sha256(fileBytes)`，拼接规范清单文本 `<path>\0<byteLength>\0<blobSha256>\n`，整体再取 `sha256` 即得 64 位十六进制 `asset_tree_digest`。
4. 解析 `assets/manifest.json`（可选，缺省使用当前默认兼容版本）：
   ```json
   {
     "schema_version": 1,
     "min_seam_contract_version": "1.0",
     "supported_handoff_versions": [1]
   }
   ```

---

## 三、MySQL 8 Schema、钉住语义与人工重钉

### 3.1 `issue_sessions` 启动装配列

```sql
ALTER TABLE issue_sessions
  ADD COLUMN asset_commit_sha CHAR(40) NULL,
  ADD COLUMN asset_tree_digest CHAR(64) NULL,
  ADD COLUMN effective_params_digest CHAR(64) NULL,
  ADD COLUMN pinned_model_id VARCHAR(128) NULL;
```

### 3.2 委托级钉住与 Handoff 接收契约

1. **新委托启动钉住**：首次启动轮次时，从 `HubControlPlanePort.getDefaultBranchHead()` 读取当前 `git_commit`，计算 `asset_tree_digest` 并校验 `min_seam_contract_version` 与当前运行内核/Provider 兼容，随后写入 `issue_sessions`。委托后续所有轮次与重试统一按该 `asset_commit_sha` 加载声明式资产（而治理配置继续从 `HubGovernanceCache` 实时读取）。
2. **下游 Handoff 阶段新委托**：例如 `dev → pre → prod` 发布链的下一站新工单，作为独立新委托绑定**自身启动时的最新有效资产**，并按新资产声明的 `supported_handoff_versions` 校验上游 `HandoffPayload`：
   - 兼容且字段齐备：按当前主体权限裁剪后注入；
   - 新契约要求的新增必填证据在旧载荷中缺失：显式标为 `UNKNOWN`，促使 Agent 现场重采验证。
3. **人工显式重钉（`/repin`）**：长生命周期委托需吸收资产缺陷修复时，由具备 Hub 审批权限的成员发送 `/repin`：
   - 在持租事务内更新 `asset_commit_sha`、`asset_tree_digest`、重新计算 `effective_params_digest`，同时**推进 `mission_epoch + 1`**（自动作废旧代际未认领执行的动作许可），并向 `rsi_facts` 记一条 `asset.repinned` 审计事实。

---

## 四、受限分层参数覆盖与资产路径安全回退

### 4.1 受限参数覆盖（组织级 → 项目级 → 委托级）

允许覆盖的字段严格限于 `AssetBusinessParams` 白名单（存储在受信任 Hub 控制面路径 `assets/projects/<project_slug>.json` 及委托开单结构化元信息）：
- `config_repo`（环境对应配置仓库与路径约定）
- `deploy_mechanism`（`helm` / `ansible` 及配置路径）
- `rollout_stations`（环境站序列，如 `["dev","pre","prod"]`）
- `owner_metadata`（仅非鉴权展示标签，实际审批人与权限仍只读 `users.json` 与 `capabilities.json`）

**硬拦截规则**：
- 任何覆盖项若包含未知字段、自由文本提示词、角色/Skill 覆写或放宽验收/审批字段，解析直接拒绝（fail-closed）。
- 委托启动时将解析后的最终参数对象序列化后写入 `rsi_facts`（`fact_key = 'mission.assembly'`）并将哈希记入 `effective_params_digest`，确保归因与回放可精确还原。

### 4.2 交付基线阶段的“仅资产路径”安全回退

在 Phase 4（尚未引入 RSI 活动指针前），Hub 默认分支资产树是单一权威：
- 提供确定性回退命令/脚本 `scripts/revert-hub-assets.ts`（或受控维护工具）：给定目标历史 `asset_commit_sha`，**仅对第 2.1 节资产白名单路径执行 `git checkout <target_sha> -- <asset_paths>` 并生成回退提交/MR**。
- 明确禁止对混有 `users.json` / `capabilities.json` / `.claude/settings.json` 的提交执行整提交 `git revert`，从工具与 CI 两端杜绝误恢复已撤权限。
- 在途委托继续使用自身钉住的 `asset_commit_sha`，后续新委托立刻采用回退后的资产树。

---

## 五、分批实施与验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **4.1** | 资产树摘要、边界校验与委托钉住：`workflows/asset-manifest.ts`、`hub-agents.ts`、`ephemeral-sandbox.ts`、`mysql.ts`、`session-orchestrator.ts` | `computeAssetTreeDigest`、资产/治理路径分离、启动钉住 `asset_commit_sha` + `asset_tree_digest`、`/repin` 推进 `mission_epoch` |
| **4.2** | 受限参数覆盖、兼容门禁与仅资产回退：`workflows/asset-params.ts`、`relay-tools.ts`、`scripts/revert-hub-assets.ts`、`scripts/review-rules.ts` | 白名单参数解析与快照留痕、Handoff 版本兼容检查、仅资产路径安全回退脚本及 CI 禁混改检查 |

### 必过验收用例
1. **治理与资产正交性**：仅修改 `users.json` 后重算 `asset_tree_digest` 值完全不变；回退脚本面对混合提交只恢复资产路径，已撤销的 `users.json` 权限保持撤销。
2. **委托内不变与 `/repin` 围栏**：委托启动后更新 Hub 默认分支 Skill，同委托后续轮次仍加载启动 `asset_commit_sha`；执行 `/repin` 后旧 `TOOL_USE` 许可因 `mission_epoch` 失配被拒，新轮次加载新摘要。
3. **参数覆盖防绕过**：项目级覆盖尝试注入 `system_prompt`、`approver_tier` 或未知字段时 fail-closed 拒绝。
4. **Handoff 版本升级**：下游新 Manifest 声明新必填证据，收到旧版 `HandoffPayload/v1` 时将该项显式投影为 `UNKNOWN` 而非静默跳过。
