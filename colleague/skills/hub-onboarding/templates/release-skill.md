---
name: release
description: 从业务仓或 hub 发版，冻结提交、等待流水线、更新配置并验证存活实例。
---

# 一次发版

1. 用 `observe_capabilities` 核对项目和受众。按同一修订读 `projects/`、`adapters/`、`policies/`、`plans/`、`audiences/` 和 `skills/`。确认负责人、回退锚点、现有分支、Tag、Release、MR 和作业，避免重复。
2. 用 `observe_resource` 读取 main 的完整 SHA，固定它创建 release 分支，核对分支头，再用同一 SHA 创建 Tag 和 Release。标签已指向别处就停。每项写入都需对应的预览与一次性授权。
3. 例如等待流水线 81 时，向 `register_watch` 传入 `{"kind":"adapter","resourceKey":"example.app_repo","adapterId":"gitlab.pipeline","targetId":"81","input":{"pipelineId":81}}`。把示例换为实际值。已终态就读结果，否则结束本轮。定时复查用 `{"kind":"timer","targetId":"release-review","timeoutSeconds":600}`。醒来后重验身份、SHA、必需作业与镜像摘要。红灯或证据不足时停止晋级。
4. 用 `observe_git_read` 核实 Helm 仓的 values 分层。只改对应环境的 image.tag。在 Lab 运行 helm lint、helm template，对照未改环境。先验证开发环境，再单独提生产 MR。main 允许 Bot 和人合并，发送前仍要检查双端基线。
5. 读取实际计划，把 MR 编号和源、目标 SHA 填入第 0 步。调用 `prepare`，设 `operation` 为 `composite`，把有序的 `{operation, candidate}` 放入 `candidate.steps`。默认合并 Helm MR，接着用 JumpServer `job_center` 运行固定提交，最后用监控探针核对版本和时间。部署版本用 `{"$fromStep":{"stepOrdinal":0,"outputPath":"/mergeCommitSha","type":"git-commit"}}`，最早有效采样时间用 `{"$runtimeFact":{"stepOrdinal":1,"field":"dispatchedAt"}}`。不要部署浮动的 main。
6. 使用 Argo CD 时，手动同步把同一 SHA 传给 revision，核对操作成功、Synced、Healthy 和实际版本。开启 Auto-Sync 时省去同步写入，直接查 Application，时间下限取第 0 步。两种方式都要另查业务恢复。
7. 按卡片核对影响和退路，由同时具备各步资格的人独立决定。任何一步未确认或合并第一父提交改变，就停止后续动作。断线只用 `receipt_status` 查原编号。用 `observe_http` 或已登记的探针复验原问题，分别报告工程、执行和业务证据。

把团队确认的流程、适用范围、来源提交、验证时间和反例写入项目记忆及受审 Skill。下次重取现场证据和授权。
