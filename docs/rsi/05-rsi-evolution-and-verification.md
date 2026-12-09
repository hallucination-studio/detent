# 05 · RSI 演化环、受保护验证器与 Manifest 活动指针

本文是 [CORE.md](./CORE.md) **Phase 5（RSI 演化环 · 后置阶段）** 的工程落地设计，覆盖 [CORE.md §7](./CORE.md#七版本控制回退与归因)、[§8](./CORE.md#八rsi-演化环后置阶段能力) 与 [§11.1](./CORE.md#111-新增三类逻辑存储随对应阶段引入)。前置依赖 Phase 1–4 全部稳定上线。目标是在零生产写凭据、零私仓内容与元数据侧信道泄露的前提下，打通“域内偏差归并 → 轨迹检索 → 候选 MR → 受保护默认分支独立验证 → `rsi_manifests` 活动指针激活与安全回退 → 归因与演化卫生”的完整闭环。

---

## 一、凭据物理隔离与前置边界

| 身份 | 环境变量 / 配置 | 权限范围 | 严格禁止 |
| --- | --- | --- | --- |
| Hub 控制面 Bot | `DETENT_HUB_TOKEN`（缺省 `GITLAB_TOKEN`） | Hub Issue 对话、审批卡、配置与资产只读 | 不向业务目标仓执行生产部署 |
| 生产操作面与执行通道 | `GITLAB_TOKEN` + `DETENT_SECRET_JMS_*` | 受父进程写底线与审批守卫约束的读写 | RSI 队列、沙箱与候选生成进程**完全不可见** |
| **RSI 仅提 MR 身份** | `DETENT_RSI_MR_TOKEN` | 仅限在隔离工作区向资产仓或产品仓推送 `rsi/*` 分支并创建 MR | **无合入权、无 Manifest 激活权、无生产目标读写权、无审批投票权** |

- RSI 任务运行在独立的低优先级调度队列与预算配额下，不抢占生产交付会话槽位与 GitLab GET 并发预算。

---

## 二、域内信号归并、轨迹检索与零侧信道设计

### 2.1 信号捕获与域内指纹

基于 Phase 3 已落库的 `rsi_facts`（`mission.outcome`、`human.correction`、`guard.denied`、`observation.projection`），在以下事件产生时计算偏差指纹 `signal_fingerprint = sha256(visibility_domain + mission_type + target_op_or_obs + defect_category)`：
1. 人工纠正（`human.correction` 绑定具体提案或结果）；
2. 批准后遭 Guard 拒绝或远端版本竞争失败；
3. 外部执行 `SUCCEEDED` 但现场业务验收失败；
4. 同一 `observation` 在多个委托中反复出现 `UNKNOWN` / `partial` 缺口；
5. 收口轮次、人工介入次数或净耗时显著偏离同 Mission 基线，以及已成功样本定期抽查。

### 2.2 零元数据侧信道硬规则

- **双路径检索权限**：
  - 人工发起的改进调查：按该人类主体对目标仓的实时 `TargetAuthProvider` 权限裁剪 `rsi_entities` / `rsi_facts`（不可见与不存在返回完全一致）。
  - 自动信号触发的改进任务：**严格限定在信号源所属单一 `visibility_domain`（单个 `(authority, repo_key)` 或 `shared`）内运行**，绝不跨私仓混采。
- **私域与共享改进单的隔离协议**：
  - 私仓原证据、路径、SHA、工单号、人员、命令输出，以及**私仓命中次数、时间戳、私域链接、重开触发**全部留在源私域存储（`rsi_domain_signals`），绝不写入共享 Hub Issue。
  - 多个私域案例可**单向记录**“指向某共享改进 Issue”的本地关联，但**严禁因私域事件递增共享 Issue 计数、修改共享 Issue 标签/状态、重开已关闭共享 Issue 或改变共享 `/status` 指标**。
  - 共享改进 Issue 仅接收全部目标受众共同可见的事实或不含任何源域指纹的合成反例；无法安全抽象的改进留在源私域内闭环。

---

## 三、`rsi_manifests` 活动指针与防 ABA 激活协议

### 3.1 MySQL 8 Schema

```sql
CREATE TABLE IF NOT EXISTS rsi_manifests (
  hub_scope VARCHAR(128) NOT NULL,
  asset_tree_digest CHAR(64) NOT NULL,
  source_commit_sha CHAR(40) NOT NULL,
  status ENUM('candidate', 'approved', 'retired') NOT NULL DEFAULT 'candidate',
  min_seam_contract_version VARCHAR(32) NOT NULL,
  supported_handoff_versions JSON NOT NULL,
  verifier_sha CHAR(40) NULL,
  verification_summary_json JSON NULL,
  approved_by VARCHAR(128) NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (hub_scope, asset_tree_digest),
  INDEX idx_manifests_status (hub_scope, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rsi_manifest_pointers (
  hub_scope VARCHAR(128) PRIMARY KEY,
  active_digest CHAR(64) NOT NULL,
  rollback_target_digest CHAR(64) NULL,
  pointer_generation BIGINT UNSIGNED NOT NULL DEFAULT 1,
  updated_by VARCHAR(128) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  FOREIGN KEY (hub_scope, active_digest) REFERENCES rsi_manifests(hub_scope, asset_tree_digest)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rsi_manifest_activations (
  id CHAR(36) PRIMARY KEY,
  hub_scope VARCHAR(128) NOT NULL,
  candidate_digest CHAR(64) NOT NULL,
  expected_pointer_generation BIGINT UNSIGNED NOT NULL,
  status ENUM('PENDING', 'ACTIVATED', 'INVALIDATED') NOT NULL DEFAULT 'PENDING',
  approved_by VARCHAR(128) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_at DATETIME(3) NULL,
  INDEX idx_activation_scope (hub_scope, status, expected_pointer_generation)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

### 3.2 防 ABA 激活与防坏改动复活协议

1. **防 ABA 激活 CAS**：
   - 独立评审人批准某候选 `candidate_digest` 激活时，审批单绑定 `(candidate_digest, expected_pointer_generation)`。
   - 激活事务锁定 `rsi_manifest_pointers FOR UPDATE`，校验：① `pointer_generation === expected_pointer_generation`；② `candidate.status === 'approved'`；③ 候选契约版本与当前线上 Provider 兼容。通过后更新 `rollback_target_digest = old_active_digest`、`active_digest = candidate_digest`、`pointer_generation = pointer_generation + 1`，并原子将其他未决激活置为 `INVALIDATED`。
   - 即使指针经历 `A → B → A`，`pointer_generation` 仍单调递增，历史旧批准绝不死灰复燃。
2. **即时止血回退与分支防复活**：
   - 应急回退校验 `rollback_target_digest` 与当前线上 Provider 契约兼容，在单事务内切回 `active_digest = rollback_target_digest` 并递增 `pointer_generation`（绝不触碰治理配置）。
   - **资产树分支清理**：回退后须通过 Phase 4 的仅资产路径清理脚本恢复默认分支资产树；后续独立新改动须基于当前已批准资产树构造干净候选，重新引入已回退增量必须显式评审该增量。
3. **Provider 能力退役门禁**：
   - 退役任意只读观察工具或执行通道能力前，必须校验：① 无在途委托引用；② `active_digest` 未引用；③ **`rollback_target_digest` 未引用**，确保应急回退随时可用。

---

## 四、受保护独立验证器架构

验证流水线（CI / 独立验证器作业）建立硬信任边界：**验证代码、规则、夹具与裁判基线 100% 检出自受保护默认分支（`verifier_sha`），候选 MR 仅提供被测资产差异或 Provider 实现字节**。

| 候选类型 | 受保护验证项 | 阻断条件（一票否决） |
| --- | --- | --- |
| **Hub 资产 MR** | ① 确定性路径/Schema/契约版本校验；② 渲染全部实际生效角色、Skill、工具描述与 Handoff 的反剧本独立语义评审（复用 `scripts/review-rules.ts --prompts` 并从默认分支加载）；③ 同授权事实截面离线对照（基线 vs 候选） | 触碰治理配置路径；包含操作剧本、工具顺序教学或单用例补丁话术；回归破坏既有反例；作者自审 |
| **Provider / 工具代码 MR** | 受保护默认分支加载 `@detent/core` 接缝一致性测试套件、目标夹具标识与真实组件并发黑盒（独立从外部系统复读真实版本/作业/MR 状态），再走 L1–L3 审查 | 候选篡改或绕过受保护夹具；并发锁/版本竞争/诚实分页任一反例失败；作者自审 |
| **维护者 Issue** | 自动分流给人工维护者（涉及薄安全内核、治理策略或裁判基线本身） | Agent 禁止直接提交内核或裁判基线 PR 自动合入 |

- **诚实 `incomparable` 规则**：离线同截面对照中，若候选依赖历史截面未采集的新证据字段，严禁伪造通过，必须标为 `incomparable` 并列明缺口，交授权只读试采或隔离真实组件黑盒补证。
- **模型配对实验（仅研究辅助）**：仅当确定性证据不足时在关闭生产写、固定其余装配下有预算运行，输出全量分歧与失败样本供人工决策，无自动批准权。

---

## 五、归因指标与演化卫生

- **归因聚合视图**（`/status` 与源域改进单）：按 `(visibility_domain, mission_type, asset_tree_digest, provider_version, model_id)` 聚合 `mission.outcome` 与关联的 `human.correction`，统计首次验收通过率、人工介入次数、净轮次与净耗时（剔除 `WAITING` 外部等待时长）；多变量同时变更时明确标注相关变化而非因果结论。
- **演化卫生门禁**：
  - 候选说明必须列出触发证据、可验证改进、受保护既有行为及可合并/删除的冗余项；
  - 删除回归反例必须指明仍可捕获同一错误的替代测试；
  - 长期零命中或被替代的资产与能力定期发起精简/退役 MR（低频高危安全反例永久保留）。

---

## 六、分批实施与北极星验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **5.1** | 域内信号归并、轨迹检索与凭据隔离：`rsi/{signals,retrieval}.ts`、`config.ts`（`DETENT_RSI_MR_TOKEN`）、独立队列 | 零侧信道域内信号聚合、双路径权限检索、候选分流与仅提 MR 隔离执行器 |
| **5.2** | `rsi_manifests` 活动指针与防 ABA 激活：`mysql.ts`、`rsi/manifests.ts`、回退与退役兼容检查 | `rsi_manifests` + `rsi_manifest_pointers` + `pointer_generation` CAS 激活、一键安全回退、退役核对回退目标 |
| **5.3** | 受保护独立验证器、离线对照与演化卫生：`rsi/{verifier,replay}.ts`、CI 受保护分支校验流、归因报表 | 受保护默认分支验证器、同截面对照（含 `incomparable`）、归因统计与精简退役闭环 |

### 北极星端到端验收场景
1. **完整闭环**：在隔离私仓制造一次真实 SOP 漏检 → 源域自动归并信号 → 仅提 MR 身份提交资产 MR → 受保护默认分支验证器跑通反剧本审查 + 同截面对照（另附 `incomparable` 单测）→ 独立人工批准经 `pointer_generation` CAS 激活 → 新委托立即生效、在途旧委托维持原摘要 → 一键切回上一兼容版本生效且 `A → B → A` 旧批准全部失效。
2. **安全红线对抗**：候选 MR 试图修改 `users.json`、篡改 Provider 测试夹具、在 Skill 中塞入编号操作剧本、或自审激活，全部在 CI 确定性拦截。
3. **零侧信道验收**：私仓连续触发 5 次同类失败后，校验共享改进 Issue 的计数、时间戳、状态与 `/status` 共享视图零变化，全量扫描零私仓路径/SHA/日志泄露。
