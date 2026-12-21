---
name: branch-promotion
description: 收到分支推送或流水线事件时，按 hub 项目 promotion 配置核对差异、流水线与门禁，决定安全晋级或止步回报。
---

1. 读 `projects/<project>.yaml` 的 `promotion`，确认事件匹配 `sourceBranch`，核对 `targetBranch`、`requiredJobs`、`allowedPaths`、`openOperation` 和 `mergeOperation`。
2. 用 `observe_resource` 查两条分支的实时 HEAD。若只读快照的 HEAD 对应目标 SHA，且源分支引用对应源 SHA，优先运行 `git diff HEAD..origin/<sourceBranch>`。用 `observe_resource` 核对差异、冲突及源分支该 SHA 的流水线和必需作业。
3. 若流水线仍在运行，用 `register_watch` 为该流水线登记 `adapter` 监视，结束本轮。唤醒后重新核对。
4. 必需作业失败、路径越界、有冲突或证据不足时，停止写入。报告源和目标 SHA，按实际情况列出失败作业及脱敏日志摘要、越界路径、冲突或证据缺口。
5. 仅当该 SHA 的流水线和全部必需作业通过、其余门禁满足时，查找这对分支的开放 MR。已有则复用，否则用 `prepare` 提交 `promotion.openOperation`，沿用默认标题。确认 MR 编号后，用 `prepare` 提交 `promotion.mergeOperation`。两次都用 `expectedSourceSha` 锁定已核实的源 SHA，合并时再用 `expectedTargetSha` 锁定目标 SHA。由可信执行端独立复核并按委托执行。
6. 回读合并 SHA、第一父提交与合并时间。目标前移就停止晋级并报告。结果未知只查原回执，禁止重发。

用 `run_observe_code` 并行调用当前受众可用的 `observe_resource`、`observe_http`、`observe_cli`、`observe_sql`、`observe_ssh`，核实来源、时间与覆盖。用 `workflow-ptc` 或 `subagent` 分开复核改动与未改样本。只在获准的只读范围内取证。

每次只用 `prepare` 或 `prepare_workspace` 提一个原子变更，传入现场核实的完整 SHA 和时间。等待单个结果用 `register_watch`，多个结果用 `register_watches`，共享 `barrier.groupId`。全部就绪用 `mode: all`，任一信号触发复查用 `mode: any`。登记后结束本轮，唤醒后重验身份、受众、基线与必需条件。

用 `record_delivery_evidence` 分别登记 `engineering`、`runtime`、`business` 的来源、采样时间、结论和缺口。执行回执由可信端记录。用 `delivery_status` 检查尚缺的证据。
