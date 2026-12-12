# 03 · 交付与进化 MCP 工具集

本模块定义 `bot/` 向 DSH 暴露的五个高内聚 MCP 工具。设计遵循三项铁律：**权限与身份由服务端绑定令牌裁决**、**工具只提供事实锚定与受控边界，不在描述里编写操作剧本**、以及**绝不把细粒度状态机步进暴露成碎片化工具**（保持工具面克制，防止状态机膨胀）。

---

## 一、统一鉴权与边界约束

所有工具挂载在同一个受控 Streamable HTTP MCP 端点下，执行任何工具前必须通过统一前置中间件：

1. **强制验签令牌**：解析 HTTP 请求头 `Authorization: Bearer <BOT_TURN_TOKEN>`，校验签名与过期时间，还原 `{ projectId, issueIid, speakerId, speakerUsername, triggerEventId, eventKind }`。令牌缺失、无效或过期一律拒绝。
2. **忽略模型入参中的身份与免审声明**：即使模型在工具参数里写入管理员用户名、声称“已通过测试”或“风险极低可跳过审批”，服务端只认令牌中的 `speakerId`、GitLab 实时成员权限与受保护分支策略。
3. **事实缺口**。关联资源的权限、实证或平台能力缺口用 `access_denied`、`not_found`、`evidence_expired`、`missing_block`、`constitution_violation` 或 `unknown` 标明。经验浏览只返回授权结果。

共用非特权 UID 的 Worker 关闭 `tool-fs` 与 `tool-fs-search`，隔离共享 SQLite 和其他 Issue 会话。`BOT_DATA_ROOT` 位于 Git 仓库外，`agent-instructions` 只加载 `cwd/AGENTS.md`。MCP 输出统一脱敏。

Bot 仅用 `DETENT_PIPELINE_TOKEN` 调用经验仓 `POST /projects/:id/pipeline`。请求体只含受保护默认分支 `ref` 和类型化 `inputs`。候选门禁的 `mr_iid` 为 `number`。

---

## 二、五个高内聚工具契约

### 1. `read_issue_context` 读取工单、实证与发布规则

服务端按令牌绑定的 `(projectId, issueIid)` 读取 `issue` 和最近的非系统评论。所有参数均可选。

| 参数 | 契约 |
| --- | --- |
| `service` | 配置中的服务标识，1–63 字符。仅有一个服务时自动绑定。多服务且省略时 `service` 为 `null`，选择独立于工单与评论文本。未知服务返回 `unknown_service`。 |
| `rule_paths` | 最多 32 个白名单路径，每个 1–180 字符。逐项核验，去重后选读。任一路径越界即返回 `unknown_rule_path`。 |
| `include_rules` | 默认 `false`。为 `true` 时返回全部白名单 YAML，仍校验显式 `rule_paths`。 |
| `include_linked_mrs` | 默认 `true`。解析显式 Issue、MR 引用与关联 MR，跨项目读取须通过发言人权限核验。 |
| `include_recent_releases` | `recent_releases` 返回的近期部署数量，默认 5，范围 0–10。 |

`service_context` 始终包含 `service`、排序后的 `available_services` 与 `available_rule_paths`、`protected_default_head`、`sop_path`、`current_prod_sha` 和 `freeze`。服务确定后提供有效 `sop`，以及含环境目标、固定检查项、禁用资产和审批角色的 `policy_context`。冻结窗约束发布准入，机械回滚由指标越线触发。

选读或全量读取时，顶层 `rules` 按路径返回声明式 YAML 原文，范围为宪法条款、环境策略、审批角色、积木清册和 `sop/blueprints/`、`sop/services/` 下的直接 SOP 文件。标准蓝图注释说明继承合并，积木清册注释说明环境绑定与阈值单位。

`linked_items` 包含关联工单、MR 合入 SHA、流水线状态和实证缺口。`failed`、`canceled` 或 `manual` 的 MR 流水线附最多五个作业，每段脱敏日志尾部最多 4,000 字符。服务确定后，同项目同 SHA 共享受保护分支、构建摘要和 Staging 实证查询。`pre_env_evidence` 按作业 ID 去重。

### 2. `find_lessons` 按发言人读权分页浏览经验

只返回 `state=active` 且已有原单复盘链接的经验。可选 `service` 精确匹配服务，省略时浏览所有授权服务。当前项目优先，组内按 `rowid` 降序。`limit` 默认为 20，范围 1–50。

采用 2B 权限模型。每次调用按当前发言人对 `source_project` 的实时 GitLab 读权筛选，同一来源项目在本次调用内只核验一次。拒绝或查询异常的记录跳过，授权的跨项目经验脱敏后进入当前 Issue 会话。系统回合（`speakerId=0`）仅限当前项目。

返回 `{ lessons, next_cursor }`。仅当还有授权记录时，`next_cursor` 指向本页最后一条返回记录的位置，可作为下页 `cursor`。末页为 `null`，格式错误返回 `invalid_cursor`。

每项包含 `lesson_id`、`source_issue_url`、`issue_comment_url`、`updated_at`、`service`、`env`、`task_type`、`conclusion`、`applicability` 和 `evidence_urls`。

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
  - `checks?: string[]`（可选，名称须来自目标环境策略。服务端自动补齐，清单始终包含完整固定检查项。）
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
  1. **执行与实证绑定**。仅接受 `speakerId=0` 的 `verification_result`，事件 ID 须为 `execution:<execution_id>`。证据链接须在本次执行的签名回执中，至少一条通过 GitLab 回查，仅保留核实的链接。
  2. **按执行幂等**。以 `(projectId, issueIid, execution_id)` 去重，重复验收返回 `already_recorded`。
  3. **双写与替代**。原 Issue 复盘卡发布成功后记录 `note_url`。`supersedes_lesson_id` 须指向同项目、服务、环境和任务类型下已发布的有效经验，回写成功后旧经验转为 `superseded`。
  4. **受限 `skills/**` 候选 MR**：当包含 `skill_proposal` 时，服务端强制校验 `target_path` 规范化后严格落在 `skills/**/*.md` 白名单内（拒绝 `..`、`constitution/`、`policy/`、`sop/`、`.gitlab-ci.yml`、`dsh/`、`bot/` 等一切越界路径），使用低权仅提 MR 身份创建关联原 Issue URL 的 MR，**绝不执行合入**。
- **结构化输出**：
  - `lesson_id`、`issue_comment_url`、`skill_mr_url?`、`status: 'recorded' | 'already_recorded'`。
  - 知识候选 MR 创建后若受保护门禁流水线启动失败，工具错误包含已创建的 MR URL 和脱敏后的失败原因。

### 5. `propose_sop_change` —— 受控声明式 SOP 演进提案

响应用户在 Issue 中的流程变更诉求（或经用户确认的证据驱动流程提案），经服务端前置宪政与白名单校验后，向 `sop/**/*.sop.yml` 发起候选 MR。**本工具绝不执行合入，也绝不允许生成任何可执行脚本**。

- **输入参数**：
  - `target_sop_path: string`（必须落在 `sop/**/*.sop.yml`）
  - `yaml_content: string`（完整声明式 SOP YAML）
  - `rationale: string`（变更背景与影响说明）
  - `rollout_mode: 'shadow' | 'scoped' | 'default'`（建议生效模式）
  - `cited_evidence_urls?: string[]`（可选，本项目可核实的流水线、已成功或失败的作业、提交，或当前 Issue 的 Bot 评论或验收评论链接 `#note_<id>`。）
- **服务端执行逻辑**：
  1. **权限与路径硬白名单**：服务端验证本轮为真实用户的 `issue_comment`，且 `speakerId` 具有项目 Developer 或更高权限；强制校验 `target_sop_path` 规范化后严格命中 `sop/**/*.sop.yml`（拒绝触碰 `constitution/`、`policy/`、`.gitlab-ci.yml`、`dsh/`、`bot/`、`skills/`）。
  2. **零 Shell 与 L1 积木白名单校验**：解析 `yaml_content` 校验 Schema 合法性与**非图灵完备有限 DAG 约束**（禁止任意内联 Shell、循环跳转、任意表达式与超预算阶段膨胀）；逐项核验引用的 `uses: block/*` 均存在于受保护默认分支 `policy/blocks/` 清册中，若引用了不存在的积木，立即返回 `status: 'rejected', reason: 'missing_block', missing_blocks: [...]`（迫使 Agent 诚实披露能力缺口而非编造假步骤）。
  3. **前置 L0 安全宪法图校验**：直接加载受保护默认分支 `constitution/` 规则对新 SOP 执行静态图可达性校验；一旦发现任一通往 `prod` 的路径绕过制品溯源、Staging 实证、人工审批、串行锁或回滚定义，立即返回 `status: 'rejected', reason: 'constitution_violation', violated_articles: [...]`，**绝不创建违规 MR**。
  4. **幂等创建候选 MR**：以 `(projectId, issueIid, target_sop_path, content_sha256)` 幂等推送独立候选分支并创建关联原 Issue URL 的 MR，触发受保护 CI 门禁执行二次独立宪法验审、SOP-to-CI 编译干跑、Before/After Mermaid 流程图 Diff 生成与历史工单回放，最终将审查卡回写原 Issue。
- **结构化输出**：
  - `status: 'mr_created' | 'already_exists' | 'rejected'`、`sop_mr_url?`、`pipeline_url?`、`reason?`、`missing_blocks?`、`violated_articles?`。
  - SOP 候选 MR 创建后若受保护门禁流水线启动失败，工具错误包含已创建的 MR URL 和脱敏后的失败原因。
