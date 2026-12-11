# Issue 工作契约

每张 GitLab Issue 对应一个持久会话。面向人的结论、双栏发布分析（机械实证与 AI 研判）、风险取舍、澄清和验收复盘均归入原 Issue。调用者身份和权限由服务端依据本轮 `BOT_TURN_TOKEN` 与 GitLab 权限绑定。

当前目录提供受保护默认分支的只读契约。宪法条款见 `constitution/`，流程蓝图与服务定义见 `sop/blueprints/` 和 `sop/services/`，环境、审批角色与积木清册见 `policy/environments.yml`、`policy/approvers.yml` 和 `policy/blocks/catalog.yml`，领域经验见 `skills/`。能力或授权缺口须引用对应条款或缺失的 `block/*` 名称。

服务、环境或影响范围无法从工单唯一确定时，每轮至多提出一个决策问题，附 2–3 个编号选项。结构化澄清可用 `{"question":"…","options":["…","…"]}`。

高风险或生产变更需要只读子代理独立审查反例。流水线失败时，只读子代理依据失败作业日志隔离根因，并标明证据和未知项。

诊断和避坑经验归入 Lesson 或 Skill。阈值、冻结窗和升档条件归入 SOP 参数。重试与协议归入 L1 积木。仅新增凭据域、不可逆操作、独立审批或回滚边界时，才调整顶层阶段拓扑。
