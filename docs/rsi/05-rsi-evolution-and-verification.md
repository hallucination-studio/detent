# 05 · RSI 演化环、受保护验证器与不可变 Manifest 台账

本文是 [CORE.md](./CORE.md) **Phase 5（RSI 演化环 · 后置阶段）** 的工程落地设计，覆盖 [CORE.md §7](./CORE.md#七版本控制回退与归因)、[§8](./CORE.md#八rsi-演化环后置阶段能力) 与 [§11.1](./CORE.md#111-新增逻辑存储随对应阶段引入)。前置依赖 Phase 1–4 全部稳定上线。目标是在零生产写凭据、零私仓内容与元数据侧信道泄露、且保持 Hub 默认分支为唯一资产权威的前提下，打通“域内偏差归并与提案 → 人工去敏发布候选 MR → 受保护默认分支独立验证 → `expectedHeadSha` CAS 合入与仅资产路径快速回退 → 归因与演化卫生”的完整闭环。

---

## 一、凭据物理隔离与前置边界

| 身份 | 环境变量 / 配置 | 权限范围 | 严格禁止 |
| --- | --- | --- | --- |
| Hub 控制面 Bot | `DETENT_HUB_TOKEN`（缺省 `GITLAB_TOKEN`） | Hub Issue 对话、审批卡、配置与资产只读 | 不向业务目标仓执行生产部署 |
| 生产操作面与执行通道 | `GITLAB_TOKEN` + `DETENT_SECRET_JMS_*` | 受父进程写底线与审批守卫约束的读写 | RSI 队列、沙箱与候选生成进程**完全不可见** |
| **RSI 仅提 MR 身份** | `DETENT_RSI_MR_TOKEN` | 仅限在隔离工作区向资产仓或产品仓推送 `rsi/*` 分支并创建 MR（仅限共享域触发或人工显式去敏发布） | **无合入权、无回退提交权、无生产目标读写权、无审批投票权** |

- RSI 任务运行在独立的低优先级调度队列与预算配额下，不抢占生产交付会话槽位与 GitLab GET 并发预算。

---

## 二、域内信号归并、零侧信道提案与人工去敏发布

### 2.1 信号捕获与域内指纹

基于 Phase 3 已落库的 `rsi_facts`（`mission.outcome`、`human.correction`、`guard.denied`、`observation.projection`），在以下事件产生时计算偏差指纹 `signal_fingerprint = sha256(visibility_domain + mission_type + target_op_or_obs + defect_category)` 并写入源域表 `rsi_domain_signals`：
1. 人工纠正（`human.correction` 绑定具体提案或结果）；
2. 批准后遭 Guard 拒绝或远端版本竞争失败；
3. 外部执行 `SUCCEEDED` 但现场业务验收失败；
4. 同一 `observation` 在多个委托中反复出现 `UNKNOWN` / `partial` 缺口；
5. 收口轮次、人工介入次数或净耗时显著偏离同 Mission 基线，以及已成功样本定期抽查。

### 2.2 零元数据侧信道硬规则与“去敏发布”门禁

- **双路径检索权限**：
  - 人工发起的改进调查：按该人类主体对目标仓的实时 `TargetAuthProvider` 权限裁剪 `rsi_entities` / `rsi_facts`（不可见与不存在返回完全一致）。
  - 自动信号触发的改进任务：**严格限定在信号源所属单一 `visibility_domain`（单个 `(authority, repo_key)` 或 `shared`）内运行**，绝不跨私仓混采。
- **私域自动任务仅产域内提案，禁止自动发共享 MR**：
  - 私仓原证据、路径、SHA、工单号、人员、命令输出，以及**私仓计数、时间戳、私域链接、重开触发**全部留在源私域存储 `rsi_domain_signals`。
  - 私域自动 RSI 任务只能把候选修改草案与私域截面对照结果保存在源域内（仅该私仓有读权成员可见），**严禁自动向共享 Hub 仓或产品仓推送 `rsi/*` 分支或打开共享 MR**，从根源阻断时序与存在性侧信道。
  - 升级为共享 Hub 资产 MR 或 Provider 代码 MR 时，必须由对该私域有读权的人显式执行**“去敏发布（Sanitized Publish）”**：审阅脱敏后的补丁与合成反例、接受发布时序披露，再由 `DETENT_RSI_MR_TOKEN` 在共享仓创建 MR。
  - 验证器对私域历史截面的对照报告仅回写源私域；共享 MR 上的 CI 只运行共享或合成反例。无法安全抽象的改进作为源域内部改进项由私仓团队直接闭环。

---

## 三、`rsi_manifests` 与 `rsi_domain_signals` 表结构（零双源指针）

Hub 默认分支始终是运行态声明式资产的**唯一权威**（延续 [04-declarative-assets-and-versioning.md](./04-declarative-assets-and-versioning.md#42-全阶段统一权威与仅资产路径快速安全回退)），不再另设数据库活动指针表，从而消除 Git HEAD 与 DB 指针双真相：

```sql
CREATE TABLE IF NOT EXISTS rsi_domain_signals (
  hub_scope VARCHAR(128) NOT NULL,
  visibility_domain VARCHAR(255) NOT NULL,
  signal_fingerprint CHAR(64) NOT NULL,
  mission_type VARCHAR(64) NOT NULL,
  defect_category VARCHAR(64) NOT NULL,
  hit_count INT UNSIGNED NOT NULL DEFAULT 1,
  status ENUM('open', 'proposed', 'published', 'closed') NOT NULL DEFAULT 'open',
  shared_issue_ref VARCHAR(255) NULL,       -- 仅源域单向引用，绝不反向改写共享 Issue
  proposal_json JSON NULL,                  -- 源域内草案与私域对照报告
  last_seen_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (hub_scope, visibility_domain, signal_fingerprint),
  INDEX idx_signals_domain_status (hub_scope, visibility_domain, status, last_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rsi_manifests (
  hub_scope VARCHAR(128) NOT NULL,
  asset_tree_digest CHAR(64) NOT NULL,
  source_commit_sha CHAR(40) NOT NULL,
  status ENUM('verified', 'approved', 'rollback_target', 'retired') NOT NULL DEFAULT 'verified',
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
```

### 发布、防 ABA 与安全回退协议（基于 Git 唯一权威）

1. **防 ABA 合入（GitLab 原生 `expectedHeadSha` CAS）**：
   - 独立评审人批准某候选资产 MR 时，审批绑定 `(candidate_asset_tree_digest, expected_head_sha)`；合入默认分支时调用 GitLab 原生 `expectedHeadSha` CAS。
   - 即使默认分支经历 `A → B → A'`（`A'` 为回退新提交），`A'` 的提交 SHA 与 `A` 不同，旧批准天然无法复活；合入成功后在 `rsi_manifests` 登记 `approved` 记录。
2. **仅资产路径秒级回退**：
   - 应急回退选用 `rsi_manifests` 中 `status = 'rollback_target'`（且校验与当前线上 Provider 契约兼容）的历史 `source_commit_sha`，调用 Phase 4 的受控仅资产路径回退提交写入 Hub 默认分支，绝不触碰治理配置，也无需任何“分支清理补同步”。
3. **Provider 能力退役门禁**：
   - 退役任意只读观察工具或执行通道能力前，核对：① 无在途委托引用；② 当前默认分支资产未引用；③ `rsi_manifests` 中标记为 `rollback_target` 的指定可回退版本未引用，确保应急回退随时可用。

---

## 四、受保护独立验证器架构

验证流水线（CI / 独立验证器作业）建立硬信任边界：**验证代码、规则、夹具与裁判基线 100% 检出自受保护默认分支（`verifier_sha`），候选 MR 仅提供被测资产差异或 Provider 实现字节**。

| 候选类型 | 受保护验证项 | 阻断条件（一票否决） |
| --- | --- | --- |
| **Hub 资产 MR** | ① 确定性路径/Schema/契约版本校验；② 渲染全部实际生效角色、Skill、工具描述与 Handoff 的反剧本与运行器中立语义评审（从默认分支加载 `scripts/review-rules.ts --prompts`）；③ 共享/合成反例同截面离线对照（私域截面仅在源域本地验证并回写源域） | 触碰治理配置或基线路径；包含操作剧本、工具顺序教学、运行器私有耦合或单用例补丁话术；回归破坏既有反例；作者自审 |
| **Provider / 工具代码 MR** | 受保护默认分支加载 `@detent/core` 接缝一致性测试套件、目标夹具标识与真实组件并发黑盒（独立从外部系统复读真实版本/作业/MR 状态），再走 L1–L3 审查 | 候选篡改或绕过受保护夹具；并发锁/版本竞争/诚实分页任一反例失败；作者自审 |
| **维护者 Issue** | 自动分流给人工维护者（涉及薄安全内核、治理策略或裁判基线本身） | Agent 禁止直接提交内核或裁判基线 PR 自动合入 |

- **诚实 `incomparable` 规则**：离线同截面对照中，若候选依赖历史截面未采集的新证据字段，严禁伪造通过，必须标为 `incomparable` 并列明缺口，交授权只读试采或隔离真实组件黑盒补证。
- **模型配对实验（仅研究辅助）**：仅当确定性证据不足时在关闭生产写、固定其余装配（含 `runner_id` 与 `runner_version`）下有预算运行，输出全量分歧与失败样本供人工决策，无自动批准权；后置阶段引入透明直连 Model API 薄运行器后，可优先用于无黑盒 Harness 干扰的严格对照。

---

## 五、归因指标与演化卫生

- **归因聚合视图**（`/status` 与源域改进单）：按 `(visibility_domain, mission_type, asset_tree_digest, provider_version, runner_id, runner_version, model_id)` 聚合 `mission.outcome` 与关联的 `human.correction`，统计首次验收通过率、人工介入次数、净轮次与净耗时（剔除 `WAITING` 外部等待时长）；多变量（含运行器/SDK 版本）同时变更时明确标注相关变化而非因果结论。
- **演化卫生门禁**：
  - 候选说明必须列出触发证据、可验证改进、受保护既有行为及可合并/删除的冗余项；
  - 删除回归反例必须指明仍可捕获同一错误的替代测试；
  - 长期零命中或被替代的资产与能力定期发起精简/退役 MR（低频高危安全反例永久保留）。

---

## 六、分批实施与北极星验收矩阵

| 批次 | 主题与文件范围（每批 ≤20 文件） | 核心交付 |
| --- | --- | --- |
| **5.1** | 域内信号归并、零侧信道提案与去敏发布：`rsi/{signals,retrieval,publish}.ts`、`mysql.ts`（`rsi_domain_signals`）、`config.ts`（`DETENT_RSI_MR_TOKEN`） | 源域信号聚合与域内提案、双路径权限检索、人工显式“去敏发布”才向共享仓提 MR |
| **5.2** | `rsi_manifests` 不可变台账与退役/回退门禁：`mysql.ts`（`rsi_manifests`）、`rsi/manifests.ts` | 资产合入 `expectedHeadSha` CAS 登记、指定 `rollback_target` 一键仅资产路径回退、Provider 退役兼容核验 |
| **5.3** | 受保护独立验证器、离线对照与演化卫生：`rsi/{verifier,replay}.ts`、CI 受保护分支校验流、归因报表 | 受保护默认分支验证器、私域/共享分离同截面对照（含 `incomparable`）、归因统计与精简退役闭环 |

### 北极星端到端验收场景
1. **完整闭环**：在隔离私仓制造一次真实 SOP 漏检 → 源域自动归并信号并在源域内产出提案与私域对照报告（共享仓与共享 Issue 零变化）→ 具备该私仓读权的人显式触发“去敏发布”由 `DETENT_RSI_MR_TOKEN` 提共享资产 MR → 受保护默认分支验证器跑通反剧本审查与合成反例对照（另附 `incomparable` 单测）→ 独立人工批准经 `expectedHeadSha` CAS 合入默认分支并记入 `rsi_manifests` → 新委托立即生效、在途旧委托维持原摘要 → 触发仅资产路径回退后默认分支新提交秒级止血且旧批准天然失效。
2. **安全红线对抗**：候选 MR 试图修改 `users.json`、篡改 Provider 测试夹具、在 Skill 中塞入编号操作剧本、或自审合入，全部在 CI 确定性拦截。
3. **零侧信道验收**：私仓连续触发 5 次同类失败后，校验共享仓无自动创建的 `rsi/*` 分支/MR、共享改进 Issue 计数/时间戳/状态与 `/status` 共享视图零变化，全量扫描零私仓路径/SHA/日志泄露。
