---
name: release
description: 从业务仓或 hub 发起 order_api 发版，按已核实的配置仓合并提交更新生产并查证。
---

先用 `observe_capabilities` 核对受众、项目、环境负责人和允许的操作。读受保护的项目、策略和计划。用 `observe_resource` 查重，按 main 的确切 SHA 建 release 分支、Tag 和 Release。用 `register_watch` 的 adapter 类型等待 gitlab.pipeline，核对实际 SHA 和必需作业。失败就停，先取失败日志复现。

只改目标环境的 image.tag，在 Lab 运行 helm lint 和 helm template，对照未改环境，再提配置 MR。选 `plans/release-prod.yaml`。第 0 步合入 Helm MR，第 1 步通过 JumpServer `job_center` 在生产执行机上运行固定提交的 Helm 作业，第 2 步回读监控。先核实探针的 version 对应配置仓提交。Ansible 走独立的 playbook-job，先做语法、清单和主机范围检查。逐台核实结果，部分成功就暂停。主机巡检走 `shell`，只使用已登记的 KoKo 命令。

把示例 MR 号换为核实过的编号，补上 expectedSourceSha 和 expectedTargetSha。用 `prepare` 提交 composite 的 steps，保留 `$fromStep` 和 `$runtimeFact`。按卡片由合格负责人独立决定。目标前移就停止。断线后只查 `receipt_status`，不重发。报告工程验证、执行结果和业务恢复分别有哪些证据。
