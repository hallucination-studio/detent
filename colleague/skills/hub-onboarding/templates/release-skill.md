---
name: release
description: 从业务仓或 hub 发版，冻结提交、等待流水线、更新配置并验证存活实例。
---

# 一次发版

1. 用 `observe_capabilities` 核对项目和受众。按同一修订读 `projects/`、`adapters/`、`policies/`、`audiences/` 和 `skills/`。确认负责人、回退锚点、现有分支、Tag、Release、MR 和作业，避免重复。
2. 用 `observe_resource` 读取 main 的完整 SHA，固定它创建 release 分支，核对分支头，再用同一 SHA 创建 Tag 和 Release。标签已指向别处就停。每项写入都需对应的预览与一次性授权。
3. 例如等待流水线 81 时，向 `register_watch` 传入 `{"kind":"adapter","resourceKey":"example.app_repo","adapterId":"gitlab.pipeline","targetId":"81","input":{"pipelineId":81}}`。把示例换为实际值。已终态就读结果，否则结束本轮。定时复查用 `{"kind":"timer","targetId":"release-review","timeoutSeconds":600}`。醒来后重验身份、SHA、必需作业与镜像摘要。红灯或证据不足时停止晋级。
4. 用 `observe_git_read` 核实 Helm 仓的 values 分层。只改对应环境的 image.tag。在 Lab 运行 helm lint、helm template，对照未改环境。先验证开发环境，再单独提生产 MR。main 允许 Bot 和人合并，发送前仍要检查双端基线。
5. 用 `prepare_workspace` 提交验证过的文件。配置 MR 获准后，单独用 `prepare` 提议合并，传入实际 mrIid、expectedSourceSha 和 expectedTargetSha。等原编号的 `receipt_status` 确认，再从回执与 Git 回读交叉核实 mergeCommitSha、第一父提交和合并时间。目标前移或结果未知就停，禁止重发。
6. 只执行项目已登记的更新方式。向 JumpServer 作业提交已核实的 mergeCommitSha 作为 commitSha。查原任务编号和逐主机结果，部分成功时停止后续批次，不整批重跑。确认更新后，单独用监控探针检查 expectedRevision 和 notBefore，分别传入实际合并 SHA 与刚回读的作业开始时间。

   先核对 Application 的仓库、路径、环境和同步方式。手动同步用 `argocd.application-sync`，revision 取 mergeCommitSha，关闭 prune。自动同步只读回查，绝不额外调用 /sync。单独用 `argocd.application-health`，expectedRevision 传合并 SHA，notBefore 取回读的同步开始时间或自动同步时的合并时间。核实 Synced、Healthy 和实际版本。
7. 每项操作都由对应负责人或已授权的确定性门禁独立决定。断线后按原编号查证。只有新鲜的实例样本及原业务问题复测通过才能报告恢复。

用 `run_observe_code` 并行调用当前受众可用的 `observe_resource`、`observe_http`、`observe_cli`、`observe_sql`、`observe_ssh`，核实来源、时间与覆盖。用 `workflow-ptc` 或 `subagent` 分开复核改动与未改样本。只在获准的只读范围内取证。

每次只用 `prepare` 或 `prepare_workspace` 提一个原子变更，传入现场核实的完整 SHA 和时间。等待单个结果用 `register_watch`，多个结果用 `register_watches`，共享 `barrier.groupId`。全部就绪用 `mode: all`，任一信号触发复查用 `mode: any`。登记后结束本轮，唤醒后重验身份、受众、基线与必需条件。

用 `record_delivery_evidence` 分别登记 `engineering`、`runtime`、`business` 的来源、采样时间、结论和缺口。执行回执由可信端记录。用 `delivery_status` 检查尚缺的证据。

把团队确认的流程、适用范围、来源提交、验证时间和反例写入项目记忆及受审 Skill。下次重取现场证据和授权。
