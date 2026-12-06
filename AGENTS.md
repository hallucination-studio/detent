# AGENTS.md — Detent AI 开发导航与质量门禁

本文档为 Detent 项目的 AI Coding Agent 入口指南。具体系统架构、分层红线与自动化审查规则分别由架构文档与 OCR 规则文件作为单一事实源维护，不在此处重复堆砌。

---

## 一、 核心规范与架构文档索引（Single Source of Truth）

修改代码前，请按需查阅对应事实源：

- **系统架构、无状态 Pod 生命周期与 MySQL 增量模型**：[docs/DESIGN.md](docs/DESIGN.md)
- **用户交互与黑盒验收**遵循 [设计第十章](docs/DESIGN.md#十-产品交互与用户体验准则user-first-principles)，覆盖审批卡、重置、身份、跨仓引用和路径脱敏。
- **持久化路由**：WebhookJournal 在 202 前写库。Hub Issue、关联 MR 和监听按确定路径处理，其余由只读 triage 读取 Hub Markdown 后派单。
- **统一轮次**：SessionOrchestrator 在唯一的 Hub Issue 会话上处理方案、提问、审批和关闭。TurnRuntime 持租维护 transcript、工作树与两阶段收件箱。审批结果及不确定的远端操作可恢复和审计。
- **角色与交付**：role::<name> 对应 .claude/agents/<name>.md 的最小工具集。branch-sync、branch-promote 和 mr-assist 分别治理回流、晋级和 MR 讨论。定版使用 release，并通过 detent_spawn_issue 逐站派发独立的 dev、pre、prod 工单。领域知识位于 skills/。
- **权限与环境**：生产变更、目标仓访问、受管 GitLab 接口、执行账本和外部 MCP 地址绑定遵循 [架构设计](docs/DESIGN.md)。
- **环境变量与 Hub 工作区规范示例**：[.env.example](.env.example)、[examples/hub-workspace/AGENTS.md](examples/hub-workspace/AGENTS.md)

---

## 二、 质量门禁（提交前检查 + 本地原生 OCR 审查）

### 2.1 提交前本地自动门禁（Pre-Commit）
- 仓库已配置 [`.githooks/pre-commit`](.githooks/pre-commit)（通过 `npm run prepare` 或 `git config core.hooksPath .githooks` 启用）。
- 每次 `git commit` 前必须完整通过：
  ```bash
  npm run check
  ```
  串联执行：`tsc --noEmit`（严格类型检查）+ `knip`（跨文件死代码、未用导出、未用依赖扫描）+ `vitest run`（全量单元测试）。
- 严禁使用 `--no-verify` 跳过本地门禁；生产目录 `src/` 严禁混入 `InMemory*` 测试假实现。

### 2.2 推送前必须运行本地原生 `ocr review`（Pre-Push OCR Review）
在执行 `git push` 或提交 Merge Request 之前，必须直接使用本地原生 `ocr review` CLI（结合 [`.opencodereview/rule.json`](.opencodereview/rule.json)）对待推送变更进行审查：

- **审查工作区未提交变更**：
  ```bash
  ocr review --audience agent -b "<变更背景>"
  ```
- **审查当前分支相对 `main` 的全部提交**：
  ```bash
  ocr review --audience agent --from main -b "<变更背景>"
  ```
- **审查单个 Commit**：
  ```bash
  ocr review --audience agent -c <commit> -b "<变更背景>"
  ```
- **大变更防截断输出（推荐）**：
  ```bash
  ocr review --audience agent --from main -b "<变更背景>" --output /tmp/ocr_out.txt
  ```
- **预览待审文件 / 调试规则命中**：
  ```bash
  ocr review --preview --from main
  ocr rules check <file-path>
  ```
- 修复所有 **Critical / High** 及合理的 **Medium** 问题，重跑 `npm run check` 通过后再执行 `git push`。

### 2.3 活文档同步原则
- 凡修改数据库表结构、状态机流转、扩展接口、审批权限边界或工具清单的变更，必须在同一次提交中同步更新 [docs/DESIGN.md](docs/DESIGN.md)、[docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) 与 [`.opencodereview/rule.json`](.opencodereview/rule.json)（如涉及入口或门禁流程变更，同步更新本文件）。
