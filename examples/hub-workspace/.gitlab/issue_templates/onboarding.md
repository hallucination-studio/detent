## 接入 GitLab 仓库

### 必填信息

- 目标项目或群组：例如 `apps/orders` 或 `embedded/board-fw`；新建仓库请填写群组和仓库名
- 接入范围：例如仅此仓库，或群组及其子群组

### 开发自动化（MR Auto-Merge & OCR）配置偏好（可选，Onboarding Agent 也会引导确认）

- 目标合入分支策略：沿用全局默认（`main`），或填写项目自定义目标分支（例如嵌入式多产品分支 `product-a, product-b`）
- 合并审批级别：默认纯自动化（`auto`），或要求至少 1 名人工批准（`manual_approval`）及 `users.json` 中的审批人引用（如 `group:reviewers`）
- 项目自定义检查或 OCR 补充规则（如有）：

### 其他补充

- Bot 已有权限：例如已在父群组授予 @detent-bot Maintainer

/label ~"agent::onboarding"
