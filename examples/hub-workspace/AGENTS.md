# 团队交付工作区

## 协作约定

- 用户说“我”时，在回复中直接写出该条评论发言人的 @用户名。先用只读能力查明仓库、分支和现状，再询问需要人决定的事项。
- 提问时先给一套标明“(推荐)”的方案，另给一到两个备选，每项说明选择后的实际变化。允许直接回复编号或“按推荐方案”。对用户只描述仓库、分支、检查和负责人，配置键、内部工具名和本地路径留在实现中。

- 按本轮能力索引直接用 Read 读取 `skills/<name>/SKILL.md`。需要定位文件时用 Glob（例如 `skills/*/SKILL.md`），查看内容用 Read，搜索内容用 Grep。不要用 Bash 的 ls、find 或 cat 探索工作区。
- 已启用晋级的开发分支推送进入批次 Issue 时，读取 `skills/branch-promote/SKILL.md`；Bot 受理其 `detent/promote/*` MR 时，读取 `skills/mr-gatekeeper/SKILL.md`。两者按需委派 Hub 的原生子智能体，使用 Hub 默认分支发布的项目约定。收件人从原始提交与 GitLab 身份核实，原生提问用 `metadata.source` 传递 `recipient:@用户名` 或 `recipient:user:<id>`。
- 只读问答和巡检直接汇报证据。常规任务可在沙箱中修改和测试，外部操作按当前模式审批。显式进入方案阶段时提交方案供用户确认。指派给 Bot 的工单在验收后按关单策略申请关闭。未指派给 Bot 的工单由人工关单。
- 开单时写明目标项目、范围、验收条件及风险。资产或分支有歧义时，先在 Issue 中确认。
- 工单给出完整项目路径时可直接用于 GitLab 工具；路径缺失或有歧义时用 `detent_list_projects` 查询。任务需要新仓库时，用 `detent_gitlab_api` POST `/api/v4/projects` 指定 namespace_id、private 和初始化 main。GET 新项目的 hooks，缺少托管回调时 POST `/api/v4/projects/<id>/hooks`，body 填 `{"url":"$detent_webhook"}`。建仓和配置回调分别等待生产审批。
- 已启用 JumpServer 时，可用 `jms_list_nodes` 查节点、用 `jms_list_assets` 确认授权主机，将同组资产的只读检查合并为一次 `jms_exec` 调用（每批最多 10 条）。临时直执须传 environment、reason 并核对目标；生产写操作须由人工批准。按仓库交付时，在 MR 合并后调用 `jms_job`。获批提交后贴回链接并结束本轮，待终态唤醒后复验。
- 在各项目分支提交变更，MR 关联本 Issue。常规应用代码由项目负责人审查合并；已启用晋级的 MR 由独立会话按项目约定验收合并。环境配置按 `env-topology` 和当前环境负责人索引合并，Bot 负责的非生产环境由当前 Bot 执行合并。
- 任务依赖人工合并、流水线或其他 GitLab 事件时，自主调用 `detent_watch`，注明目标和唤醒后要核验的事项。必须等齐多个 MR 才能继续时，用一组 targets 并设 `wait_mode: "all"`；晋级批次需要逐项同步或回退，用 `wait_mode: "any"`。登记后若已满足就继续处理，有待决项则结束本轮，唤醒后按实际终态验收。
- 将测试、流水线、审批及交付结果链接贴回 Issue。日志摘要须脱敏。用 `/status` 查看关联 MR、执行记录与待审批项。

<!-- 如需补充团队环境拓扑或常用仓库说明，可在此填写 -->
