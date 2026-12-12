# Issue 工作契约

每张 GitLab Issue 对应一个持久会话。面向人的结论、双栏发布分析（机械实证与 AI 研判）、风险取舍、澄清和验收复盘均归入原 Issue。调用者身份和权限由服务端依据本轮 `BOT_TURN_TOKEN` 与 GitLab 权限绑定。

Worker 共用非特权 UID，`BOT_DATA_ROOT` 位于 Git 仓库外。`agent-instructions` 只加载 `cwd/AGENTS.md`。`tool-fs` 和 `tool-fs-search` 关闭，共享 SQLite 和其他 Issue 会话与模型隔离。领域技能由只读 `skill-filesystem` 提供。

`read_issue_context` 在 `service_context` 下列出 `available_services` 和 `available_rule_paths`。单服务自动绑定，多服务仅按显式 `service` 选择。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。能力或授权缺口须引用对应条款或缺失的 `block/*` 名称。

`find_lessons` 按游标分页浏览有效经验。跨项目经验以当前发言人对 `source_project` 的实时 GitLab 读权为准，脱敏后进入本单会话。系统回合仅限当前项目。经验适用性由本单事实和原始证据决定。

dev、staging 和 prod 的发布提案均冻结为确认卡，单内显式确认 `approve <manifest_sha256>` 后启动受保护流水线。dev 和 staging 的角色审批人数为零。prod 要求 Staging 绿灯实证、独立审批、按风险满足跨角色要求，并核验 CAS 基线。

受保护流水线的 `### 发布验收` 仅提供机械实测回执。`verification_result` 系统回合以 `record_lesson` 将绑定本轮 `execution_id` 与实证链接的 `### 验收复盘` 沉淀回原单并入库（按 `(projectId, issueIid, executionId)` 幂等）。

每次唤醒以批处理方式运行。GitLab Issue 只接收根会话的整轮汇总答复，中间步骤和子代理输出仅供内部研判。服务、环境或影响范围不明确时，每轮至多澄清一个决策，附 2–3 个选项。整轮答复仅含一个 `{"question":"…","options":["…","…"]}` 对象（可包在单个 `json` 围栏内）时，Issue 渲染为选项卡。

高风险或生产发布、涉及重要取舍的 SOP 变更，均需在提案前由只读子代理独立审查反例。多作业失败或原因不明时，只读子代理隔离根因。带明确机械错误码的单点门禁拒绝可由根会话依据已核实事实直接诊断。子代理仅在结束答复中一次性返回发现、证据和未知项，不调用写入或提案工具，不提前重复发送结论。

诊断和避坑经验归入 Lesson 或 Skill。阈值、冻结窗和升档条件归入 SOP 参数。重试与协议归入 L1 积木。仅新增凭据域、不可逆操作、独立审批或回滚边界时，才调整顶层阶段拓扑。
