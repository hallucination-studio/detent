# AGENTS.md — Detent AI 开发导航与质量门禁

本文档为 Detent 项目的 AI Coding Agent 入口指南。具体系统架构、分层红线与自动化审查规则分别由架构文档与 OCR 规则文件作为单一事实源维护，不在此处重复堆砌。

---

## 一、 核心规范与架构文档索引（Single Source of Truth）

修改代码前，请按需查阅对应事实源：

- **系统架构、无状态 Pod 生命周期与 MySQL 增量模型**：[docs/DESIGN.md](docs/DESIGN.md)
- **用户交互与黑盒验收**遵循 [设计第十章](docs/DESIGN.md#十-产品交互与用户体验准则user-first-principles)，覆盖审批卡、重置、身份、跨仓引用和路径脱敏。
- **Hub Issue 重开**的授权、实时状态与评论入箱顺序见架构设计第 6.1 节。Issue 与 MR 的沙箱、transcript 和轮次清理统一由 `TurnRuntime` 维护。
- **分阶段实施路线与验收标准**：[docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md)
- **代码架构红线、通用质量规则与单测规范（权威审查规则）**：[`.opencodereview/rule.json`](.opencodereview/rule.json)
  - 包含：`@detent/core` 零业务污染边界、无状态沙箱与 MySQL 增量写入、生产三道门禁、反过度设计/过度实现、反静默吞日志、严重性能隐患、反机械单元测试专项红线。
- **会话自主性与审批**：新 Issue 默认允许沙箱开发，`/plan` 进入方案模式，`/mode ask|auto|turbo` 按 Hub 权限切换外部操作审批。V7 Phase 4 在单条轮次评论中展示 Todo 和子智能体协作。Hub 使用根 AGENTS.md、skills/ 和原生 .claude/agents/，标签不参与工具审批分级。V7 Phase 3 以 `detent_gitlab_api`、`jms_exec` 和 `jms_job` 承接接入、巡检与交付。Claude bridge 先执行根守卫，再应用 SDK 日常权限与 PermissionRequest 裁决。Hub 可用 `.claude/settings.json` 声明 deny/ask。治理写入、生产直执、跨会话 MR 校验与审计边界见 [架构设计](docs/DESIGN.md) 的 `PermissionGate` 说明。
- **MR 会话与 OCR**：MR 接单、CI 修复和发版职责见 [设计第九章](docs/DESIGN.md#九-mr-会话hub-用户目录与原生-ocr)。Issue 与 MR 会话共用方案、工具和提问审批卡。
- **分支晋级**：显式接入的推送由父进程 PromotionController 持租约执行 Git 和 MR 状态流转。三个原生 Agent 分别负责拆单、异常归因和修复。晋级目标与修复策略读取 events.json，CI 与原生 OCR 通过后由父进程核验合并门禁。持久化、生产合并守卫与回流规则见设计第八章。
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
