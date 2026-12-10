# 04 · 声明式资产目录、配置选择边界与版本钉住

本文是 [CORE.md](./CORE.md) **Phase 4（资产版本化）** 的工程落地设计，覆盖 [CORE.md §4.2](./CORE.md#42-治理配置缓存语义与不可变资产)、[§6.1–6.2](./CORE.md#61-hub-git-声明式资产四类纯数据) 与 [§7](./CORE.md#七版本控制回退与归因)。目标是以 Hub 默认分支为全阶段唯一资产权威，划清声明式资产树与治理配置的物理边界、实现确定性内容摘要 `asset_tree_digest`、委托启动钉住与 `/repin`、严守安全拓扑绑定归治理配置，并提供秒级生效的仅资产路径安全回退。

---

## 一、现状与目标对照

| 维度 | 现状实现 | 存在缺口 | 目标落点 |
| --- | --- | --- | --- |
| 资产与治理混放 | `examples/hub-workspace/` 中 `.claude/agents/*.md` 与 `.claude/settings.json`、`users.json`、`capabilities.json` 同在 Hub 默认分支 | 缺少明确的文件清单边界；整体 `git revert` 可能误回退安全撤权 | 明确定义资产树白名单路径与治理/基线排除清单；计算纯资产内容摘要 `asset_tree_digest` |
| 委托资产钉住 | `prepareTurnSandbox` 每轮从默认分支 HEAD 检出 Hub 规范，未记录委托启动版本 | 同一委托中途资产漂移导致归因不清、难以复现 | `issue_sessions` 启动时记录 `asset_commit_sha`、`asset_tree_digest`、`model_id`，委托内按锁定 commit 加载 |
| 拓扑与参数边界 | 部分环境配置仓与站序散落在工单/Skill 正文中 | 若允许开单元信息定义 `config_repo` 或 `rollout_stations`，普通开发者可绕过审批执行恶意 Playbook 或跳站 | `config_repo`、`deploy_mechanism`、`rollout_stations` 归 `capabilities.json` 治理配置（fail-closed）；委托只可按名选择 |
| 契约兼容校验 | 角色/Skill 未声明所需工具与 Handoff 版本 | Provider 升级或能力退役时无法提前发现不兼容 | 资产清单根文件 `assets/manifest.json` 声明 `min_seam_contract_version` 与 `supported_handoff_versions` |

---

## 二、物理路径边界与确定性摘要算法

### 2.1 Hub 仓库路径分类（唯一权威清单，零灰色地带）

| 类别 | 纳入路径（相对 Hub 根） | 变更权 | 计入 `asset_tree_digest` |
| --- | --- | --- | --- |
| **治理配置与模板基线（排除）** | `users.json`、`capabilities.json`、`.claude/settings.json`、`.detent-template-baseline.json` | 仅人（治理配置按缓存策略实时生效，绝不随资产回退） | **否** |
| **声明式资产（纳入）** | `AGENTS.md`、`.claude/agents/**/*.md`、`skills/**/SKILL.md`、`assets/manifest.json`、`assets/handoffs/**/*.json`、`assets/observations/**/*.json`、`assets/deployments/**/*.json`、`assets/counterexamples/**/*.json` | 经评审与 `expectedHeadSha` CAS 合入 Hub 默认分支对后续新委托生效 | **是** |

> Hub 默认分支中未列入上述两类的文件不得参与运行时策略裁决或资产装载。声明式资产虽沿用 `.claude/agents/**/*.md` 与 `skills/**/SKILL.md` 目录布局，但语义保持**运行器中立**：仅表达纯数据业务目标、领域不变量、硬边界与验收契约，不耦合特定 `AgentRunner` 的私有 Hook、内置提示词或非标准运行时行为。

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
  ADD COLUMN pinned_model_id VARCHAR(128) NULL;
```

### 3.2 委托级钉住与 Handoff 接收契约

1. **新委托启动钉住**：首次启动轮次时，从 `HubControlPlanePort.getDefaultBranchHead()` 读取当前 `git_commit`，计算 `asset_tree_digest` 并校验 `min_seam_contract_version` 与当前运行内核/Provider 兼容，随后写入 `issue_sessions`。委托后续所有轮次与重试统一按该 `asset_commit_sha` 加载声明式资产（而治理配置继续从 `HubGovernanceCache` 实时读取）。
2. **下游 Handoff 阶段新委托**：例如 `dev → pre → prod` 发布链的下一站新工单，作为独立新委托绑定**自身启动时的默认分支有效资产**，并按新资产声明的 `supported_handoff_versions` 校验上游 `HandoffPayload`：
   - 兼容且字段齐备：按当前主体权限裁剪后注入；
   - 新契约要求的新增必填证据在旧载荷中缺失或无权读取：统一标为 `UNKNOWN`，促使 Agent 现场重采验证。
3. **人工显式重钉（`/repin`）**：长生命周期委托需吸收资产缺陷修复时，由具备 Hub 审批权限的成员发送 `/repin`：
   - 在持租事务内更新 `asset_commit_sha` 与 `asset_tree_digest`，同时**推进 `mission_epoch + 1`**（自动作废旧代际未认领执行的动作许可），并向 `rsi_facts` 记一条 `asset.repinned` 审计事实。

---

## 四、拓扑配置归治理与“仅资产路径”安全回退

### 4.1 拓扑绑定归治理、委托仅可选择（杜绝任意代码执行与跳站）

- **归治理配置（`capabilities.json`，人工维护、fail-closed）**：
  - 环境到允许配置仓与路径的映射（`config_repo`）
  - 部署机制绑定（`deploy_mechanism`：`helm` / `ansible`）
  - 发布接力站序约束（`rollout_stations`，如 `["dev","pre","prod"]`）
  - 审批人与环境资产黑名单（`users.json` + `capabilities.json`）
- **委托开单元信息边界**：仅允许在治理配置已声明的环境名、已注册部署单元中**按名选择**，绝不允许由开单元信息定义新的 `config_repo`、更换部署机制或删减站序；未知选项直接 fail-closed 拒绝。
- 纯非安全展示说明（如文档链接、验收清单描述）归入受评审的 `assets/deployments/**/*.json`（计入 `asset_tree_digest`），所有资产文件统一受白名单与评审门禁约束。

### 4.2 全阶段统一权威与仅资产路径快速安全回退

Hub 默认分支 Git 历史在 Phase 4 与 Phase 5 始终是声明式资产的**唯一权威**（不引入独立数据库活动指针，彻底消除 Git HEAD 与指针双真相）：
- **受控合入（防 ABA）**：资产 MR 合入默认分支使用 GitLab 原生 `expectedHeadSha` CAS——若期间默认分支已推进或回退，旧批准自动失效。
- **快速仅资产路径回退**：服务端提供受控回退动作（及 CLI 脚本 `scripts/revert-hub-assets.ts`），给定目标历史已批准 `asset_commit_sha`，经 GitLab Commits API 直接向默认分支提交一条**仅恢复第 2.1 节资产白名单路径**的新提交（秒级生效于后续新委托，绝不触碰 `users.json`、`capabilities.json`、`.claude/settings.json` 与 `.detent-template-baseline.json`）。
- 因为回退直接落于默认分支新提交，后续无关资产 MR 天然基于已修复基线开发，绝不会把已回退缺陷悄悄带回；在途委托继续使用各自钉住的 `asset_commit_sha`。

---

## 五、分批实施与验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **4.1** | 资产树摘要、路径边界与委托钉住：`workflows/asset-manifest.ts`、`hub-agents.ts`、`ephemeral-sandbox.ts`、`mysql.ts`、`session-orchestrator.ts` | `computeAssetTreeDigest`、资产/治理路径分离、启动钉住 `asset_commit_sha` + `asset_tree_digest`、`/repin` 推进 `mission_epoch` |
| **4.2** | 治理拓扑选择校验、兼容门禁与仅资产回退：`hub-capabilities.ts`、`relay-tools.ts`、`scripts/revert-hub-assets.ts`、`scripts/review-rules.ts` | 拓扑绑定归 `capabilities.json` 校验、Handoff 版本兼容检查、仅资产路径安全回退动作及 CI 禁混改检查 |

### 必过验收用例
1. **治理与资产正交性**：仅修改 `users.json` 后重算 `asset_tree_digest` 值完全不变；回退动作面对混合提交仅恢复资产白名单路径，已撤销的 `users.json` 权限保持撤销且默认分支立刻切回干净基线。
2. **委托内不变与 `/repin` 围栏**：委托启动后更新 Hub 默认分支 Skill，同委托后续轮次仍加载启动 `asset_commit_sha`；执行 `/repin` 后旧 `TOOL_USE` 许可因 `mission_epoch` 失配被拒，新轮次加载新摘要。
3. **拓扑劫持与跳站防护**：开单元信息尝试指定未在 `capabilities.json` 声明的 `config_repo` 或跳过 `pre` 直发 `prod` 时 fail-closed 拒绝。
4. **Handoff 版本升级**：下游新资产声明新必填证据，收到旧版 `HandoffPayload/v1` 时将该项显式投影为 `UNKNOWN` 而非静默跳过。
