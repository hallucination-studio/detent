# 单环境变更与回滚

使用 role::code-delivery 和单个 env::dev、env::pre 或 env::prod 标签开单。发布派生的 role::code-delivery 工单由来源键固定环境。记录资产、当前配置、目标值、维护窗口和回退条件。

按 skills/env-topology/SKILL.md 读回直接前置环境的版本和健康状态。给目标配置仓提交 MR，记录项目、分支、文件与完整 SHA。生产配置由有权人员合并。执行前核对 MR 已合并、合并提交、目标主机和批准人。资产黑名单取服务端与 Hub 的并集。

配置 owner 引用 users.json 中的 user:<id>、group:<id>、role:<role> 或 bot。非生产 Bot 托管环境可使用 bot，生产审批人须具备 prod_approver 资格。提交后保留 JumpServer 作业链接。回调到达后检查版本、Ready 副本数和真实探测响应，失败时执行已审查的回退方案并重新验证。
