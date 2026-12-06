# 版本定版与部署交接

1. 创建 role::code-delivery 工单。填写项目、完整 SHA、Tag、发布说明、候选流水线及上一稳定版本。核对提交和当前流水线，按审批等级创建 Tag 和 Release。
2. GitLab 先把 Tag 锁到指定 SHA。相同 Tag 已存在时核验目标；冲突时停止。定版角色等待产物流水线完成并贴出产物摘要。服务端 DELIVERY_ENABLE_RELEASE_TOOLS 控制发版能力。
3. 用 detent_spawn_issue 派发 dev，记录子工单。每个 role::code-delivery 工单只负责其来源键中登记的一站。dev 验收成功后派发 pre，pre 成功后派发 prod。接力保持原项目和 SHA。
4. 在各站分别提交环境 MR、依据审批和合并 SHA 执行、核对实际运行镜像与健康探测。prod 由生产审批人处理。失败在本站记录并按已核定回退方案恢复。

审计时从定版工单沿子单链接检查各站 MR、执行记录、健康检查和批准人。
