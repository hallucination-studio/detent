# 团队交付工作区

## 协作约定

- 按本轮能力索引用 Read 读取匹配的 `agents/<id>/AGENT.md`，按需查阅 `skills/` 中的 Ansible、Helm 和 MR 规范。
- 只读问答和巡检直接汇报证据。变更前用 `detent_submit_plan` 提交简明方案，等待用户在 GitLab 点 👍 批准。无流程标签时按当前指派决定关单：指派给 Bot 的只读工单验收后调用 `detent_close_issue`，由用户点 👍 确认；变更方案获批后，Bot 验收通过即可用同一工具关单。未指派给 Bot 的无标签工单由人工关单。
- 开单时写明目标项目、范围、验收条件及风险。资产或分支有歧义时，先在 Issue 中确认。
- 工单给出完整项目路径时可直接用于 GitLab 工具；路径缺失或有歧义时用 `detent_list_projects` 查询。任务需要新仓库时，用 `detent_create_project` 申请建仓并配置 Webhook。
- 已启用 JumpServer 时，可用 `jms_list_nodes` 查节点、用 `jms_list_assets` 确认授权主机，将同组资产的只读检查合并为一次 `jms_shell` 调用（每批最多 10 条）。任务要求执行时，在 MR 合并后调用 `jms_job`。获批提交后贴回链接并结束本轮，待终态唤醒后复验。
- 在各项目分支提交变更，MR 关联本 Issue。应用代码由项目负责人审查合并。环境配置按 `env-topology` 和当前环境负责人索引合并，Bot 负责的非生产环境由当前 Bot 执行合并。
- 任务依赖人工合并、流水线或其他 GitLab 事件时，自主调用 `detent_watch`，注明目标和唤醒后要核验的事项。多个 MR 均需完成时，一次提交全部 targets 并设 `wait_mode: "all"`。登记成功后结束本轮，唤醒后按实际终态继续验收。
- 将测试、流水线、审批及交付结果链接贴回 Issue。日志摘要须脱敏。用 `/status` 查看关联 MR、执行记录与待审批项。

<!-- 如需补充团队环境拓扑或常用仓库说明，可在此填写 -->
