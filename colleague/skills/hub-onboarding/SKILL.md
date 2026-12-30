---
name: hub-onboarding
description: 接手团队工程仓，从空仓或已有约定出发，把核实过的协作方式留给下一位同事。
---

先看当前上下文中的 `hub`、`repoSnapshots` 和可见 `services`。需要查看治理契约时调用 `detent_services({ schema: "governance" })`（或 `detent schema governance`），查看元数据契约时调用 `detent_services({ schema: "meta" })`（或 `detent schema meta`）。空仓可以直接在私人工作区起草，已有仓库先读团队说明、工具和技能，保留现有布局。

调用外部服务前先核对 `services` 摘要字段：Git 实例优先使用 `detent git`（`api_get` 路径相对 `apiPathPrefix`，不要手拼 `/api/v4` 打到原始 HTTP 服务）；带有 `requiredMintParams` 的临时凭据 SSH 服务，先取得所需参数（例如资产查询后的 `assetId`）再通过 `--mint-params` 或对应参数传入，不要盲目试错。彼此独立的待审批操作（如为多个仓库配置 webhook）可在同一回合一并提交后再等待审批。

普通文件可以记录团队约定。需要登记负责人、项目、唤醒条件或自动批准规则时，在仓库根目录维护可选的 `governance.yaml`。只写已经核实的身份与资源，凭据留在宿主。没有治理文件时由启动负责人审核。

把可复用的做法、服务调用配方（例如跳板机资产检索与换票参数、代码托管平台 API 路径前缀与常用接口、不含凭据的拓扑约定）和边界放在可由团队和 Detent 通过 `hub` MR 演进的 `skills/<name>/SKILL.md` 中，文件开头用 YAML 声明同名的 `name` 和简短的 `description`。接口变化时直接提 MR 更新对应技能，避免后续会话重复探测。在副本验证脚本和对照样本，通过获准的 Git 服务提交 MR，由上一版独立负责人核准。合入后核对实际生效的修订和服务状态。
