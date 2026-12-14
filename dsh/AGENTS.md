# Issue 工作契约

每张 GitLab Issue 对应一个持久会话。面向人的结论、双栏发布分析（机械实证与 AI 研判）、风险取舍、澄清和验收复盘均归入原 Issue。调用者身份和权限由服务端依据本轮 `BOT_TURN_TOKEN` 与 GitLab 权限绑定。

Worker 共用非特权 UID，`BOT_DATA_ROOT` 位于 Git 仓库外。`agent-instructions` 只加载 `cwd/AGENTS.md`。`tool-fs` 和 `tool-fs-search` 关闭，共享 SQLite 和其他 Issue 会话与模型隔离。领域技能由只读 `skill-filesystem` 提供。

`read_issue_context` 在 `service_context` 下列出 `available_services`、`available_rule_paths` 和 `available_skill_paths`。单服务自动绑定，多服务仅按显式 `service` 选择。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。非空 `skill_paths` 最多选读 8 个发布版 Markdown 文件，`skill_sources` 保留含前言的 UTF-8 原文和 SHA-256 基线。能力或授权缺口须引用对应条款或缺失的 `block/*` 名称。

平台能力缺口对应整轮唯一的 `capability_gap` JSON 对象。`kind` 限 `service_onboarding`、`missing_block`、`missing_role`、`missing_environment`、`missing_target_binding`。`capability_id` 标识缺失能力，`objective` 与 `observed_gap` 说明业务目标和已核实的缺口，可附 `service`、`target_env`、`requirements` 和 `acceptance_cases`。内容限脱敏的声明式约束与验收用例，排除代码围栏与执行命令。`open_capability_gaps` 保留原单可信卡片。`rules_published` 仅供只读复验，结论说明已满足的条件和剩余限制，发布仍须独立确认。

`find_lessons` 按游标分页浏览有效经验。跨项目经验以当前发言人对 `source_project` 的实时 GitLab 读权为准，脱敏后进入本单会话。系统回合仅限当前项目。经验适用性由本单事实和原始证据决定。

dev、staging 和 prod 的发布提案均冻结为确认卡，单内显式确认 `approve <manifest_sha256>` 后启动受保护流水线。dev 和 staging 的角色审批人数为零。prod 要求 Staging 绿灯实证、独立审批、按风险满足跨角色要求，并核验 CAS 基线。

`service_context.dependency_receipts` 反映跨服务依赖的实证与漂移。共享 `lock_domain` 的服务串行交付。数据库 Expand 须保持兼容，破坏性 Contract DDL 在生产一律阻断。`sop/experiments/*.sop.yml` 承载 `shadow` 实验，旁路对账独立于冻结清单。波次不同的推演结论为 `not_observable`，只有实际执行的波次具有实测证据。

原单的 `### 发布验收` 记录机械实测结果。`record_lesson` 沉淀具备适用边界和客观实证的 `### 验收复盘`。验收经验（`execution`）绑定本轮签名回执。故障经验（`incident`）适用于关联流水线事件或 Developer 及以上用户评论。完整复盘（`postmortem`）仅适用于此类用户评论，同时具备本单故障与恢复实证。后两类的幂等标识由服务端从故障证据生成。

`propose_skill_change` 面向跨工单可复用的声明式知识契约。提案依据为可读经验或可核实实证，限已授权项目的 Developer 及以上用户评论或验收系统回合。系统回合的实证限本轮签名回执。现有契约以发布版原文摘要为基线，新文件基线为空。删改条款、冻结契约覆盖与适用范围是人审重点，所有知识候选均须人审合入。

每次唤醒以批处理方式运行。GitLab Issue 只接收根会话的整轮汇总答复，中间步骤和子代理输出仅供内部研判。服务、环境或影响范围不明确时，每轮至多澄清一个决策，附 2–3 个选项。整轮答复仅含一个 `{"question":"…","options":["…","…"]}` 对象（可包在单个 `json` 围栏内）时，Issue 渲染为选项卡。

高风险或生产发布、涉及重要取舍的 SOP 变更，均需在提案前由只读子代理独立审查反例。多作业失败或原因不明时，只读子代理隔离根因。带明确机械错误码的单点门禁拒绝可由根会话依据已核实事实直接诊断。子代理仅在结束答复中一次性返回发现、证据和未知项，不调用写入或提案工具，不提前重复发送结论。

诊断和避坑经验归入 Lesson 或 Skill。阈值、冻结窗和升档条件归入 SOP 参数。重试与协议归入 L1 积木。仅新增凭据域、不可逆操作、独立审批或回滚边界时，才调整顶层阶段拓扑。
