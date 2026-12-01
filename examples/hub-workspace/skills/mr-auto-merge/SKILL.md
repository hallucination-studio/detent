---
name: mr-auto-merge
description: 开发自动化 MR 工作流、自定义目标分支（如嵌入式多产品分支）、OCR 三层规则与自动合并规范
---

# MR 开发自动化与 Auto-Merge 规范

## 场景边界

- **开发自动化（本规范）**：负责个人特性分支向目标集成分支（全局默认 `main`，项目可在 `workflows/mr/projects/<group>/<repo>.json` 自定义，例如嵌入式按产品线维护 `["product-a", "product-b"]`）的自动验收、描述标准化、Squash 合并与删除源分支。默认排除 `release/*` 作为源分支，避免与发版流程交叉。
- **发版交付**：从目标集成分支拉 release 分支、打 Tag 与多环境部署仍由 `delivery::release` 与 `delivery::env-change` 负责，与开发自动化形成闭环。

## 全局与项目自定义配置

- **全局默认**：`workflows/mr/global.json`（可直接编辑调整全局目标分支、CI 要求、审批级别、OCR 阻断级别及合并参数）。
- **项目级扁平覆写**：`workflows/mr/projects/<group>/<repo>.json`，只需填写需要覆盖的字段（如 `target_branches`、`approval_mode`、`approvers`、`notify_users`、`steps`、`ocr.rules`、`ocr.excludes`）。
- **OCR 三层规则追加叠加**：目标仓库 `.opencodereview/rule.json` + Hub 项目自定义规则 + Hub `workflows/ocr/global-rule.json` 自动叠加，`excludes` 取并集，默认保留 OCR 内置系统规则，无需修改目标仓库 `.gitlab-ci.yml`。
- **单 MR 覆写**：可通过标签 `detent::auto-merge` / `detent::no-auto-merge`，或在 MR 评论 `/auto-merge`、`/auto-merge cancel` 启停。

## 失败处置与安全红线

- **CI / 工程 / 环境类失败**：Bot 在源分支自动定位并修复（受 `MR_MAX_AUTO_FIX_ATTEMPTS` 上限保护）；若根因属于业务逻辑错误，不擅自修改业务代码，汇报证据交由作者修复。
- **OCR 业务逻辑阻断**：Bot 不修改业务代码，在 MR 发布结构化汇总评论与阻断项行内讨论串并通知作者及 `notify_users`。确认误报时，有权限成员解决全部阻断讨论串或评论 `/waive-ocr <原因>` 豁免。
- **生产路径保护**：涉及生产配置路径的 MR 始终禁止 Bot 自动合并，须由配置在 `users.json` 中的人类负责人人工审查合并。
