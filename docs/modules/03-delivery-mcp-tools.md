# 03 · 交付与进化 MCP 工具集

本模块定义 `bot/` 向 DSH 暴露的五个高内聚 MCP 工具。设计遵循三项铁律：**权限与身份由服务端绑定令牌裁决**、**工具只提供事实锚定与受控边界，不在描述里编写操作剧本**、以及**绝不把细粒度状态机步进暴露成碎片化工具**（保持工具面克制，防止状态机膨胀）。

---

## 一、统一鉴权与边界约束

所有工具挂载在同一个受控 Streamable HTTP MCP 端点下，执行任何工具前必须通过统一前置中间件：

1. **强制验签令牌**：解析 HTTP 请求头 `Authorization: Bearer <BOT_TURN_TOKEN>`，校验签名与过期时间，还原 `{ projectId, issueIid, speakerId, speakerUsername, triggerEventId, eventKind }`。令牌缺失、无效或过期一律拒绝。
2. **忽略模型入参中的身份与免审声明**：即使模型在工具参数里写入管理员用户名、声称“已通过测试”或“风险极低可跳过审批”，服务端只认令牌中的 `speakerId`、GitLab 实时成员权限与受保护分支策略。
3. **显式缺口语义**：当外部资源无权访问、实证缺失/过期、平台缺少某 L1 积木或上游接口超时时，返回明确的结构化缺口状态（`access_denied` / `not_found` / `evidence_expired` / `missing_block` / `constitution_violation` / `unknown`），严禁静默省略或诱发模型编造事实。

---

## 二、五个高内聚工具契约

### 1. `read_issue_context` —— 高内聚工单、基线与 SOP 观察面

一次性提供决策所需的客观事实，替代模型多轮零散查询。

- **输入参数**：
  - `include_rules?: boolean`（默认 `false`）
  - `include_linked_mrs?: boolean`（默认 `true`）
  - `include_recent_releases?: number`（默认 `5`，上限 `10`）
- **服务端执行逻辑**：
  - 始终锚定令牌绑定的 `(projectId, issueIid)` 读取当前 Issue 标题、正文、标签与近期有效评论；
  - 解析显式关联的 Issue（如 `#301`、`#306`）与 MR，按 `speakerId` 实时校验目标项目读权限后，拉取对应 MR 的合并状态、**实际合入 SHA**、最新流水线结果、构建产物 `image_digest` 与前置环境验收实证；
  - 同一项目与合入 SHA 共享一次受保护分支归属校验和流水线、作业、制品读取，各 SHA 并行查询。
  - 从受保护默认分支读取对应服务命中的有效 `sop/*.sop.yml` 摘要、当前线上基线 `current_prod_sha`、当前是否命中冻结窗口，以及最近 `N` 条已归档发布记录摘要。
- **结构化输出**：
  - `issue`（元信息、发起人、当前发言人、标签、时间线摘要）
  - `linked_items[]`（关联 Issue/MR、实际合入 SHA、制品 digest、流水线状态、缺口标记）。状态为 `failed`、`canceled` 或 `manual` 的 MR 流水线附 `failed_jobs`，最多五个作业，每段日志尾部最多 4,000 字符并经脱敏。
  - `pre_env_evidence[]`（按作业 ID 去重的 Staging 实证，含 SHA、摘要、完成时间与链接）
  - `service_context`（有效 SOP、发布包内的相对路径 `sop_path`、当前 `current_prod_sha`、冻结窗状态）
  - 服务已确定时，`service_context.policy_context` 包含各环境目标、固定检查项、禁用资产、审批角色与 `available_rule_paths`。服务待确定时，路径列表直接位于 `service_context`。
  - `include_rules: true` 额外返回顶层 `rules`，以路径为键、YAML 正文为值。范围限宪法条款、环境策略、审批角色、积木清册以及 `sop/blueprints/` 和 `sop/services/` 的直接 SOP 文件。
  - `recent_releases[]`（本项目近期发布摘要，供模糊指代消歧）

### 2. `find_lessons` —— 权限裁剪的历史经验召回

按领域维度检索已验证的可复用历史经验，为新工单提供有据可查的决策参考。

- **输入参数（全部可选）**：
  - `service?: string`
  - `env?: string`
  - `task_type?: string`（如 `release`、`rollback`、`inspection`、`sop_change`）
  - `query?: string`（关键词补充检索）
  - `limit?: number`（默认 `5`，上限 `10`）
- **服务端执行逻辑**：
  - 在结构化 Lesson 索引中仅检索 `status = 'active'` 的经验，按 `(当前项目优先 > 精确匹配 service/env/task_type > 关键词相关度 > 更新时间)` 排序；
  - 对候选结果逐条核验当前 `speakerId` 是否具备来源 Issue 所在 GitLab 项目的读权限（查询失败按无权 fail-closed 过滤），确保跨私仓经验零越权泄露。
- **结构化输出**：
  - `lessons[]`：每项包含 `lesson_id`、`service`、`env`、`task_type`、`conclusion`、`applicability`、`source_issue_url`、`evidence_urls[]`、`updated_at`。

### 3. `propose_release` —— 事实锚定、爆炸半径扫描与双栏确认卡冻结

将 Agent 的发布方案经服务端独立事实核验后，固化为不可篡改的冻结清单与双栏防幻觉确认卡。dev、staging、prod 均由原单显式确认 `approve <manifest_sha256>` 启动受保护流水线。dev 与 staging 的 `min_approvals` 为零。prod 另需满足独立审批、按风险覆盖角色和 CAS 基线核验。

确认卡与刷新共用同一基线。生产基线须来自服务在默认分支上的成功生产部署。尚无生产部署时，dev 和 staging 采用目标环境最近的有效部署 SHA，仅在目标环境也无部署记录时采用请求 SHA。已有记录的状态、环境或分支无法核实时，发布与确认卡刷新均拒绝该基线。

- **输入参数**：
  - `service: string`
  - `target_env: string`
  - `git_sha: string`（完整 40 位提交 SHA）
  - `image_digest?: string`（来自受保护构建，显式值必须匹配）
  - `linked_issues?: string[]`（本次覆盖的业务 Issue 引用）
  - `pre_env_evidence?: string[]`（来自 GitLab 实证，显式链接须逐一核实）
  - `analysis_summary: string`（业务影响研判与红队风险提示，仅填入确认卡下栏）
  - `checks?: string[]`（显式检查项须属于目标策略，清单始终包含完整固定检查项）
  - `rollback_plan: string`（明确可执行的回退目标与步骤摘要）
  - `cited_lesson_ids?: string[]`（本次引用的历史经验 ID）
- **服务端执行逻辑（防幻觉核心关口）**：
  1. **身份与目标校验**：校验 `speakerId` 具备目标项目协作权限；从受保护默认分支加载 `constitution/`、`policy/` 与命中的 `sop/*.sop.yml`，确认 `(service, target_env)` 合法且未命中黑名单（策略缺失或解析异常一律 fail-closed）。
  2. **客观事实锚定（不信模型口述）**：向 GitLab API 独立核验 `git_sha` 归属受保护主干、`image_digest` 确为该提交的构建产物；针对生产目标，校验同 `image_digest` 存在真实、绿灯且未过期的 Staging 实证（否则返回结构化缺口拒绝冻结）。
  3. **基线锁与机械爆炸半径扫描**。确认卡锁定基线 `expected_prod_base_sha` 与实证有效期。服务端通过 GitLab Compare 获取基线到目标提交间的新旧路径，并结合冻结窗和 SOP 的 `risk_escalation` 计算风险等级、审批角色与灰度梯队。比较超时、溢出、达到 1,000 个文件、包含过大文件，或不同提交间返回非空提交列表但缺少文件差异时，均阻断出卡。
  4. **计算摘要与双栏出卡**：将机械实证字段、升档结果与规范化清单按稳定键序序列化计算 **`manifest_sha256`**；以 `(projectId, issueIid, manifest_sha256)` 幂等落盘，按 [01 · GitLab Issue 所见即所得体验](01-gitlab-issue-ux.md) 发布**双栏确认卡**（上栏机械实证区完全由服务端渲染，下栏写入 `analysis_summary`），自动标废旧待批卡，并将标签切为 `bot::waiting-approval`。
- **结构化输出**：
  - `manifest_sha256`、`expected_prod_base_sha`、`evidence_expires_at`、`risk_tier`、`escalation_flags[]`、`proposal_comment_url`、`required_approvers_summary`、`approval_action_hint`、`status: 'created' | 'already_exists'`。

### 4. `record_lesson` —— 证据驱动的经验沉淀与受限 Skill 提案

在业务验收或灰度熔断结果回写后，将可复用结论沉淀为结构化 Lesson，并在出现跨工单共性规律时向 `skills/**` 发起关联原单的候选 MR。

- **输入参数**：
  - `execution_id: string`（本次验收/熔断回执对应的唯一执行标识）
  - `service: string`
  - `env: string`
  - `task_type: string`
  - `conclusion: string`（精炼、可复用的客观结论）
  - `applicability: string`（生效前提与适用边界）
  - `evidence_urls: string[]`（必填，至少 1 条真实外部证据 URL）
  - `supersedes_lesson_id?: string`（可选，标记本次新经验取代的过期旧经验）
  - `skill_proposal?: { target_path: string; title: string; rationale: string; content: string }`
  - `sop_improvement_hint?: string`（可选，当多次实证指向流程机械缺口时，仅在复盘卡呈现实证建议，绝不直接修改 SOP）
- **服务端执行逻辑**：
  1. **无证据不入库硬校验**：`evidence_urls` 不可为空，且服务端回查 GitLab 核实至少一条证据链接（部署流水线 / 作业 / 熔断指标 / 验收评论 / Commit）真实存在且归属本工单授权范围，否则直接拒绝；
  2. **按执行严格幂等**：以 `(projectId, issueIid, execution_id)` 作为唯一去重键，重复验收回调只沉淀一次，返回 `already_recorded`；
  3. **双写持久化与新陈代谢**：写入结构化 Lesson 索引（若提供有效 `supersedes_lesson_id` 且属同源权限域，将旧记录置为 `superseded`），同步在原 Issue 追加经验复盘卡；
  4. **受限 `skills/**` 候选 MR**：当包含 `skill_proposal` 时，服务端强制校验 `target_path` 规范化后严格落在 `skills/**/*.md` 白名单内（拒绝 `..`、`constitution/`、`policy/`、`sop/`、`.gitlab-ci.yml`、`dsh/`、`bot/` 等一切越界路径），使用低权仅提 MR 身份创建关联原 Issue URL 的 MR，**绝不执行合入**。
- **结构化输出**：
  - `lesson_id`、`issue_comment_url`、`superseded_lesson_id?`、`skill_mr_url?`、`status: 'recorded' | 'already_recorded'`。

### 5. `propose_sop_change` —— 受控声明式 SOP 演进提案

响应用户在 Issue 中的流程变更诉求（或经用户确认的证据驱动流程提案），经服务端前置宪政与白名单校验后，向 `sop/**/*.sop.yml` 发起候选 MR。**本工具绝不执行合入，也绝不允许生成任何可执行脚本**。

- **输入参数**：
  - `target_sop_path: string`（必须落在 `sop/**/*.sop.yml`）
  - `yaml_content: string`（完整声明式 SOP YAML）
  - `rationale: string`（变更背景与影响说明）
  - `rollout_mode: 'shadow' | 'scoped' | 'default'`（建议生效模式）
  - `cited_evidence_urls?: string[]`（可选，支撑本次流程演进的历史实证链接）
- **服务端执行逻辑**：
  1. **权限与路径硬白名单**：服务端验证本轮为真实用户的 `issue_comment`，且 `speakerId` 具有项目 Developer 或更高权限；强制校验 `target_sop_path` 规范化后严格命中 `sop/**/*.sop.yml`（拒绝触碰 `constitution/`、`policy/`、`.gitlab-ci.yml`、`dsh/`、`bot/`、`skills/`）。
  2. **零 Shell 与 L1 积木白名单校验**：解析 `yaml_content` 校验 Schema 合法性与**非图灵完备有限 DAG 约束**（禁止任意内联 Shell、循环跳转、任意表达式与超预算阶段膨胀）；逐项核验引用的 `uses: block/*` 均存在于受保护默认分支 `policy/blocks/` 清册中，若引用了不存在的积木，立即返回 `status: 'rejected', reason: 'missing_block', missing_blocks: [...]`（迫使 Agent 诚实披露能力缺口而非编造假步骤）。
  3. **前置 L0 安全宪法图校验**：直接加载受保护默认分支 `constitution/` 规则对新 SOP 执行静态图可达性校验；一旦发现任一通往 `prod` 的路径绕过制品溯源、Staging 实证、人工审批、串行锁或回滚定义，立即返回 `status: 'rejected', reason: 'constitution_violation', violated_articles: [...]`，**绝不创建违规 MR**。
  4. **幂等创建候选 MR**：以 `(projectId, issueIid, target_sop_path, content_sha256)` 幂等推送独立候选分支并创建关联原 Issue URL 的 MR，触发受保护 CI 门禁执行二次独立宪法验审、SOP-to-CI 编译干跑、Before/After Mermaid 流程图 Diff 生成与历史工单回放，最终将审查卡回写原 Issue。
- **结构化输出**：
  - `status: 'mr_created' | 'already_exists' | 'rejected'`、`sop_mr_url?`、`pipeline_url?`、`reason?`、`missing_blocks?`、`violated_articles?`。
