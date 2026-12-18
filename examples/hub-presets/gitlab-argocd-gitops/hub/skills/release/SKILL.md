---
name: release
description: 从业务仓或 hub 发起 order_api 发版，按已核实的配置仓合并提交更新生产并查证。
---

先用 `observe_capabilities` 核对受众、项目、环境负责人和允许的操作。读受保护的项目、策略和计划。用 `observe_resource` 查重，按 main 的确切 SHA 建 release 分支、Tag 和 Release。用 `register_watch` 的 adapter 类型等待 gitlab.pipeline，核对实际 SHA 和必需作业。失败就停，先取失败日志复现。

只改目标环境的 image.tag，在 Lab 运行 helm lint 和 helm template，对照未改环境，再提配置 MR。先从 Application 的 spec 核实仓库、环境、路径和同步策略。人工同步选 `plans/release-prod-sync.yaml`，只向对应应用提交已核实的合并 SHA，保留 prune 关闭。已开启自动同步时选 `plans/release-prod-autosync.yaml`，只合并后回读，绝不额外调用 /sync。检查新鲜的 Synced、Healthy 和期望版本，另取业务探针验证实际恢复。

把示例 MR 号换为核实过的编号，补上 expectedSourceSha 和 expectedTargetSha。用 `prepare` 提交 composite 的 steps，保留 `$fromStep` 和 `$runtimeFact`。按卡片由合格负责人独立决定。目标前移就停止。断线后只查 `receipt_status`，不重发。报告工程验证、执行结果和业务恢复分别有哪些证据。
