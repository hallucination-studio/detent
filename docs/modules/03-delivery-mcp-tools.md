# 03 · 交付与进化 MCP 工具集

本模块定义 `bot/` 向 DSH 暴露的六个高内聚 MCP 工具。设计遵循三项铁律：**权限与身份由服务端绑定令牌裁决**、**工具只提供事实锚定与受控边界，不在描述里编写操作剧本**、以及**绝不把细粒度状态机步进暴露成碎片化工具**（保持工具面克制，防止状态机膨胀）。

---

## 一、统一鉴权与边界约束

所有工具挂载在同一个受控 Streamable HTTP MCP 端点下，执行任何工具前必须通过统一前置中间件：

1. **强制验签令牌**：解析 HTTP 请求头 `Authorization: Bearer <BOT_TURN_TOKEN>`，校验签名与过期时间，还原 `{ projectId, issueIid, speakerId, speakerUsername, triggerEventId, eventKind }`。令牌缺失、无效或过期一律拒绝。
2. **忽略模型入参中的身份与免审声明**：即使模型在工具参数里写入管理员用户名、声称“已通过测试”或“风险极低可跳过审批”，服务端只认令牌中的 `speakerId`、GitLab 实时成员权限与受保护分支策略。
   `rules_published` 系统回合的授权范围仅含 `read_issue_context` 和本项目 `find_lessons`。所有发布、经验入库与候选提案权限均关闭。

3. **事实缺口**。关联资源的权限、实证或平台能力缺口用 `access_denied`、`not_found`、`evidence_expired`、`missing_block`、`constitution_violation` 或 `unknown` 标明。经验浏览只返回授权结果。

共用非特权 UID 的 Worker 关闭 `tool-fs` 与 `tool-fs-search`，隔离共享 SQLite 和其他 Issue 会话。`BOT_DATA_ROOT` 位于 Git 仓库外，`agent-instructions` 只加载 `cwd/AGENTS.md`。MCP 输出统一脱敏。

Bot 仅用 `DETENT_PIPELINE_TOKEN` 调用经验仓 `POST /projects/:id/pipeline`。请求体只含受保护默认分支 `ref` 和类型化 `inputs`。候选门禁的 `mr_iid` 为 `number`。

---

## 二、六个高内聚工具契约

### 1. `read_issue_context` 读取工单、实证与发布规则

服务端按令牌绑定的 `(projectId, issueIid)` 读取 `issue` 和最近的非系统评论。所有参数均可选。

| 参数 | 契约 |
| --- | --- |
| `service` | 仅在当前项目有唯一获准服务时自动绑定。零个或多个且省略时 `service`、`sop_path` 为 `null`。显式指定未知服务返回 `unknown_service`，项目未获授权返回 `service_project_denied`。 |
| `rule_paths` | 最多 32 个白名单路径，每个 1–180 字符。逐项核验，去重后选读。任一路径越界即返回 `unknown_rule_path`。 |
| `include_rules` | 默认 `false`。为 `true` 时返回全部白名单 YAML，仍校验显式 `rule_paths`。 |
| `skill_paths` | 最多 8 个路径，每个 1–180 字符。只接受 `available_skill_paths` 中的路径，去重后按请求顺序返回。越界返回 `unknown_skill_path`。 |
| `include_linked_mrs` | 默认 `true`。解析显式 Issue、MR 引用与关联 MR，跨项目读取须通过发言人权限核验。 |
| `include_recent_releases` | `recent_releases` 返回的近期部署数量，默认 5，范围 0–10。 |

`service_context` 始终包含 `service`、排序后的 `available_services`、`available_rule_paths` 与 `available_skill_paths`、`protected_default_head`、`sop_path`、`current_prod_sha` 和 `freeze`。未登记项目返回 `available_services: []`，可按读权检索经验。绑定后 `policy_context` 包含服务契约，`policy_context.approvers` 包含 `environments`、`roles` 和已配置的 `tiers`。`sop_path` 按契约指定路径、同名服务文件、标准蓝图解析，`sop` 包含所选服务身份。`current_prod_sha` 优先取生产层级的 `prod`，否则取按名称排序的首个生产目标。冻结窗约束发布准入，机械回滚由指标越线触发。

选读或全量读取时，顶层 `rules` 按路径返回声明式 YAML 原文，范围为宪法条款、环境策略、审批角色、积木清册和 `sop/blueprints/`、`sop/services/` 和 `sop/experiments/` 下的直接 SOP 文件。标准蓝图注释说明继承合并，积木清册注释说明环境绑定与阈值单位。

仅当 `skill_paths` 非空时，顶层 `skill_sources` 返回各文件的 `path`、`content_utf8` 和 `content_sha256`。白名单递归覆盖发布根内 `skills/**/*.md` 普通文件，逐级排除符号链接。原文保留 YAML 前言与换行。超过 32 KiB 返回 `skill_file_too_large`，UTF-8 解码失败即拒绝，原文或 JSON 序列化触发脱敏时返回 `sensitive_skill_content`。

| 事实视图 | 返回内容 |
| --- | --- |
| 工单历史 | `issue.timeline` 过滤系统评论和本轮受理占位后，按时间正序列出最近 20 条评论。每条含 `id`、`author_role`（`human` 或 `bot`）、`author_id`、`url`、`body`，可选 `created_at` 和 `author_username`。历史卡片折叠清单、能力缺口与参数 JSON、Shadow SOP 旁路对账、Mermaid 和知识契约 Diff，保留摘要、确认指令、回放结论和实证链接。 |
| 当前确认卡 | `active_proposal` 来自原单有效的冻结清单，含 `manifest_sha256`、评论 ID 与链接、已确认的流水线 ID、服务、目标名、`target_tier`、提交、制品、`expected_prod_base_sha`、`target_baseline_sha`、`rollback_sha`、有效期、风险、审批和放量。无有效卡时为 `null`。 |
| 当前发布候选 | `release_candidate` 仅复用本项目关联 MR 中与 `protected_default_head` 完全相同的已核实构建，含 `git_sha`、`image_digest`、`build_url`、`staging_url` 和可引用的链接数组 `accepted_pre_env_evidence`。顶层 `pre_env_evidence` 收录该提交的有效前置实证，`staging_url` 指向首个有效预生产作业。无匹配构建时分别为 `null` 和 `[]`。 |

顶层 `open_capability_gaps` 按时间正序返回去重后的 `gap_id`、`note_id`、`url` 和缺口字段。可信来源须满足原单 Bot 作者、标题、尾标、折叠 JSON 结构和内容约束。ID 为 `[项目 ID, 工单 IID, kind, capability_id, service 或空串, target_env 或空串]` 的 JSON 表示的 SHA-256 前 24 位。

已绑定服务存在 `dependencies` 时，`service_context.dependency_receipts` 按 `service/target_env` 去重，每项含服务、目标与 `status`。`verified` 附带 `receipt`，`unmet` 表示实证不足，`drifted` 表示来源部署与回执不一致。各项查询独立。

实证查询覆盖全部 `pre_prod` 目标和各生产目标 `requires` 中的直接依赖，按目标名去重、排序，按实际层级核验。对于 `pre → prod-cn → prod-eu`，`pre_env_evidence` 收录 `pre` 和 `prod-cn` 的有效回执，`accepted_pre_env_evidence` 包含构建与两项回执的作业链接，`staging_url` 指向 `pre`。

`linked_items` 保留关联工单、各 MR 的合入 SHA、流水线状态、构建和预生产作业链接或实证缺口。`included_in_default_head` 表示主干包含该提交，`matches_default_head` 表示该提交即主干头。服务确定后，同一项目和 SHA 共用实证查询。同次读取按项目和流水线 ID 复用 `failed`、`canceled`、`manual` 作业诊断，最多五个作业，每段脱敏日志尾部最多 4,000 字符。

### 2. `find_lessons` 按发言人读权分页浏览经验

只返回 `state=active` 且已有原单复盘链接的经验。可选 `service` 精确匹配服务，省略时浏览所有授权服务。当前项目优先，组内按 `rowid` 降序。`limit` 默认为 20，范围 1–50。

采用 2B 权限模型。每次调用按当前发言人对 `source_project` 的实时 GitLab 读权筛选，同一来源项目在本次调用内只核验一次。拒绝或查询异常的记录跳过，授权的跨项目经验脱敏后进入当前 Issue 会话。系统回合（`speakerId=0`）仅限当前项目。

返回 `{ lessons, next_cursor }`。仅当还有授权记录时，`next_cursor` 指向本页最后一条返回记录的位置，可作为下页 `cursor`。末页为 `null`，格式错误返回 `invalid_cursor`。

每项包含 `lesson_id`、`source_issue_url`、`issue_comment_url`、`updated_at`、`service`、`env`、`task_type`、`conclusion`、`applicability`、`verification_level` 和 `evidence_urls`。验收经验默认标为 `execution`，完整复盘另含 `resolution_evidence_urls`。

### 3. `propose_release` —— 事实锚定、爆炸半径扫描与双栏确认卡冻结

服务端从授权项目的受保护构建和目标策略生成冻结清单与双栏确认卡。目标名称遵循 `^[a-z][a-z0-9_-]{0,62}$`，执行约束由 `tier` 决定。各目标均由原单 `approve <manifest_sha256>` 启动受保护流水线。`dev` 与 `pre_prod` 的 `min_approvals` 为零。`prod` 另需独立审批、风险角色覆盖与 CAS 复验。

确认卡同时锁定生产比较基线 `expected_prod_base_sha` 和目标基线 `target_baseline_sha`。生产目标使用自身最近的默认分支成功部署。非生产目标使用本环境最近的成功部署，缺失时取请求 SHA。生产部署缺失时比较基线取目标基线。`rollback_sha` 始终取目标基线。刷新时复核项目与服务绑定，授权撤销、服务移除或任一基线漂移均使原卡标记为 `drifted`。

跨服务前置回执由服务端独立读取。声明依赖的目标将 `dependency_receipts` 按服务与目标排序冻结。缺失返回 `dependency_unmet`，部署漂移返回 `dependency_drifted`。跨服务回执与本服务前置实证共同限定过期时刻。生产目标遇破坏性 Contract DDL 返回 `irreversible_ddl_blocked`。Shadow 对账在真实 `manifest_sha256` 计算后独立生成。

`pre_env_evidence` 在清单内按前置目标名索引。生产目标的每个同服务 `requires` 依赖均须具备同 SHA、同摘要的有效绿灯，`staging` 保留首个预生产实证。Detent 最新部署与关联作业须成功，签名回执须为 `SUCCEEDED`，业务仓部署须匹配请求 SHA。仅当 Detent 确认该目标的部署记录为空时，`staging` 可使用业务仓 `staging_verify` 实证。Bot 校验 GitLab 来源、字段与时效，受保护 CI 另行验签。

- **输入参数**：
  - `service: string`
  - `target_env: string`
  - `git_sha: string`（完整 40 位提交 SHA）
  - `image_digest?: string`（来自受保护构建，显式值必须匹配）
  - `linked_issues?: string[]`（本次覆盖的业务 Issue 引用）
  - `pre_env_evidence?: string[]`（显式链接须匹配候选的构建或前置环境实证。`unverified staging evidence` 错误列出不匹配的链接、候选 SHA 和可用链接。）
  - `analysis_summary: string`（业务影响研判与红队风险提示，仅填入确认卡下栏）
  - `checks?: string[]`（可选，名称须来自目标环境策略。服务端自动补齐，清单始终包含完整固定检查项。）
  - `rollback_plan: string`（明确可执行的回退目标与步骤摘要）
  - `cited_lesson_ids?: string[]`（本次引用的历史经验 ID）
- **服务端执行逻辑（防幻觉核心关口）**：
  1. **身份与目标校验**：校验 `speakerId` 具备目标项目协作权限；从受保护默认分支加载 `constitution/`、`policy/` 与命中的 `sop/*.sop.yml`，核验 GitLab 项目与服务绑定，确认 `(service, target_env)` 合法且未命中黑名单（策略缺失或解析异常一律 fail-closed）。
  2. **客观事实锚定（不信模型口述）**：向 GitLab API 独立核验 `git_sha` 归属受保护主干、`image_digest` 确为该提交的构建产物；针对生产目标，校验同 `image_digest` 存在真实、绿灯且未过期的前置环境实证（否则返回结构化缺口拒绝冻结）。
  3. **基线锁与机械爆炸半径扫描**。服务端通过 GitLab Compare 获取生产比较基线到目标提交间的新旧路径，按来源的 `path_prefixes` 筛选，并结合冻结窗和 SOP 的 `risk_escalation` 计算风险等级、审批角色与灰度梯队。比较超时、溢出、达到 1,000 个文件、包含过大文件，或不同提交间返回非空提交列表但缺少文件差异时，均阻断出卡。
  4. **计算摘要与双栏出卡**：将机械实证字段、升档结果与规范化清单按稳定键序序列化计算 **`manifest_sha256`**；以 `(projectId, issueIid, manifest_sha256)` 幂等落盘，按 [01 · GitLab Issue 所见即所得体验](01-gitlab-issue-ux.md) 发布**双栏确认卡**（上栏机械实证区完全由服务端渲染，下栏写入 `analysis_summary`），自动标废旧待批卡，并将标签切为 `bot::waiting-approval`。
- **结构化输出**：
  - `manifest_sha256`、`expected_prod_base_sha`、`evidence_expires_at`、`risk_tier`、`escalation_flags[]`、`proposal_comment_url`、`required_approvers_summary`、`approval_action_hint`、`status: 'created' | 'already_exists'`。

### 4. `record_lesson` 多来源经验复盘

必填字段为 `service`、`env`、`task_type`、`conclusion`、`applicability` 和 1–15 条 `evidence_urls`。可选 `sop_improvement_hint` 作为待确认的建议展示。`verification_level` 决定授权和证据契约。

| 来源 | 允许的回合 | 核验条件 |
| --- | --- | --- |
| `execution`（默认） | 系统 `verification_result` | 必填 `execution_id` 与触发事件匹配。所有链接均来自本次签名回执，至少一条通过 GitLab 回查，保留已核实链接。 |
| `incident` | 正在处理的系统 `pipeline_event` 或 Developer 及以上用户的 `issue_comment` | 所有链接均为本单失败或取消的作业、流水线，或本单异常验收评论。 |
| `postmortem` | Developer 及以上用户的 `issue_comment` | 满足全部故障证据条件，另有 1–15 条 `resolution_evidence_urls`，每条均为本单已核实的恢复实证。该字段仅适用于完整复盘。 |

业务项目以本单及引用工单的关联 MR、显式引用或关闭本单的 MR、发布清单 SHA 和本轮 MR 流水线核实归属。交付作业以本单历次发布父流水线、同仓桥接子流水线和当前交付事件核实归属。服务端回查 GitLab 的原始链接和状态。验收评论须来自本单，具有发布验收标题与末尾 `detent-verification` 标记。故障状态包括 `FAILED`、`ROLLED_BACK`、`BLOCKED`、`CANCELED`、`PENDING_RECONCILE`。恢复证据包括 `SUCCEEDED` 评论、成功的作业或流水线、已合入修复 MR 或提交。修复合入 SHA 和提交均须经合并基点验证在受保护默认分支可达。故障与恢复任一证据核验失败即拒绝。

经验按项目、工单和执行锚点幂等。故障与完整复盘的锚点由服务端从去重排序的故障证据生成。`supersedes_lesson_id` 仅可引用同项目、服务、环境和任务类型的已发布有效经验，修订锚点包含旧经验 ID 摘要。原单回写成功后旧记录转为 `superseded`。

返回 `lesson_id`、`issue_comment_url`、可选 `skill_mr_url` 和 `recorded` 或 `already_recorded`。可选 `skill_proposal` 包含 `target_path`、`title`、`rationale`、`content`。候选创建或门禁启动失败时，已发布的复盘仍可检索。错误包含脱敏原因和已创建的 MR 链接。重试复用候选并原地补充复盘卡，成功回执随经验保存。

### 5. `propose_sop_change` —— 受控声明式 SOP 演进提案

响应用户在 Issue 中的流程变更诉求（或经用户确认的证据驱动流程提案），经服务端前置宪政与白名单校验后，向 `sop/**/*.sop.yml` 发起候选 MR。**本工具绝不执行合入，也绝不允许生成任何可执行脚本**。

- **输入参数**：
  - `target_sop_path: string`（必须落在 `sop/**/*.sop.yml`）
  - `yaml_content: string`（完整声明式 SOP YAML）
  - `rationale: string`（变更背景与影响说明）
  - `rollout_mode: 'shadow' | 'scoped' | 'default'`（建议生效模式）
  - `dry_run?: boolean`（默认 `false`。设为 `true` 时只读校验，权限与实证要求相同。）
  - `cited_evidence_urls?: string[]`（可选，本项目可核实的流水线、已成功或失败的作业、提交，或当前 Issue 的 Bot 评论或验收评论链接 `#note_<id>`，也支持 Detent 经验仓已结束的作业链接。）
- **服务端执行逻辑**：
  1. **权限与路径硬白名单**：服务端验证本轮为真实用户的 `issue_comment`，且 `speakerId` 具有项目 Developer 或更高权限；强制校验 `target_sop_path` 规范化后严格命中 `sop/**/*.sop.yml`（拒绝触碰 `constitution/`、`policy/`、`.gitlab-ci.yml`、`dsh/`、`bot/`、`skills/`）。
  2. **候选规范化与服务授权**。来源项目须至少绑定一个服务，蓝图提案同样适用。候选声明的服务与服务文件名须一致。显式 `mode` 须与 `rollout_mode` 一致。`shadow` 仅允许 `sop/experiments/*.sop.yml`，可携带 `scope` 与基线 `baseline_sop_sha256`。`scoped` 缺少 `scope` 时按 `service` 或服务文件名补齐。试跑、正式提案和受保护 MR 门禁均逐项核验来源项目对目标服务及 `scope` 内每个服务的授权。幂等键、校验与候选分支使用同一份规范化 YAML。
  3. **受保护校验**。有限 DAG 仅允许认证积木和声明式参数。L0 在每条生产路径上核验制品溯源、预生产实证、人工审批、串行锁与回滚锚点。历史回放、候选边界核验和引用实证须全部通过。
  4. **候选交付**。正式提案按原单、目标路径和内容摘要复用 MR，触发受保护门禁，回写含 Before/After Mermaid 和两组核验计数的审查卡。试跑与拒绝均保留原单评论、标签和 MR 状态。
- **结构化输出**：
  - L0 拒绝返回 `status: 'rejected'`、`reason`（`missing_block` 或 `constitution_violation`）、`missing_blocks`、`violated_articles` 和 `message`。
  - L0 通过后，结果含 `effective_rollout`（`mode`、`scope`）及 `preflight`。其中 `l0_ok: true`，`shadow_replay` 含历史通过数 `passed`、总数 `total`、逐项 `boundary_checks` 和综合结论 `all_passed`。
  - 试跑成功返回 `validated`，回放失败返回 `rejected` 和 `shadow_replay_failed`。正式提案回放失败报错，成功返回 `mr_created` 或 `already_exists`、`sop_mr_url`、`issue_comment_url` 和可用的 `pipeline_url`。
  - SOP 候选 MR 创建后若受保护门禁流水线启动失败，工具错误包含已创建的 MR URL 和脱敏后的失败原因。

### 6. `propose_skill_change` 知识契约提案

来源项目至少绑定一个获准服务。真实用户须在 `issue_comment` 回合拥有 Developer 或更高权限。系统仅接受运行中的 `verification_result` 回合。

| 字段 | 契约 |
| --- | --- |
| `target_path`、`base_content_sha256` | 目标限 `skills/**/*.md`，既有文件绑定发布版原文的 64 位小写十六进制摘要，新文件绑定 `null`。 |
| `content`、`title`、`rationale` | 完整 UTF-8 Markdown 最多 32 KiB。标题和理由去除首尾空白后分别为 1–120、1–4,000 字符。 |
| `cited_lesson_ids`、`cited_evidence_urls` | 各最多 10 条，合计至少一条。经验须有效且可读，实证逐项回查 GitLab。系统限本项目经验和本轮回执实证。 |
| `dry_run` | 默认 `false`，试跑与正式提案共用授权、实证、基线和契约校验。 |

基线漂移返回 `base_changed` 和预期、实际摘要。相同内容、文档违规、敏感内容或冻结契约缺失返回 `rejected`。试跑成功返回 `validated`。上述结果均保持 GitLab 原状。`preflight` 提供契约计数、回归或缺失项、行级 Diff 和删改的正文条款。`covered` 要求全部冻结条件通过，`new_unfrozen` 允许直接进入人工重点审核。

正式提案按原单、路径和内容复用候选，打开的 MR 触发受保护门禁。原单的知识契约提案卡关联引用、Diff 与候选，标签为 `bot::waiting-approval`。返回 `mr_created` 或 `already_exists`，包括 `skill_mr_url`、可用的 `pipeline_url`、`issue_comment_url`、`target_path`、`content_sha256`、`contract_coverage` 和 `preflight`。合入须通过独立门禁和人工审核。
