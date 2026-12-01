---
label: agent::onboarding
mode: governed
requires: [gitlab-onboarding]
approver_tier: prod
close_policy: auto
allow_bash: false
shared_skills: [mr-auto-merge]
description: 检查 GitLab 项目或群组的 Bot 权限、分支、CI 与 Webhook，接入仓库并引导配置项目专属开发自动化规则。
---

1. 核对目标群组和项目路径。仓库已存在时，用 `detent_check_project_onboarding` 检查 Bot 权限、Webhook 事件、默认分支、现有分支列表（`branches`）、是否已有 `.gitlab-ci.yml` 与 `.opencodereview/rule.json`。
2. 任一项目的 Bot 权限低于 Maintainer（40）即停止。列出项目和 Bot 用户名，请用户在项目或父群组的“管理 → 成员”中授予 Maintainer，再回到 Issue 继续。
3. 结合目标项目现状（例如是否包含多条产品目标分支如嵌入式 `product-*`、是否缺少 CI、是否需要人工审批或项目自定义 OCR 规则），用 `AskUserQuestion` 引导用户确认：
   - 直接沿用 Hub 全局默认开发自动化配置（`workflows/mr/global.json`）；
   - 或为该项目定制配置：自定义 `target_branches`、`gitlab_ci` 策略、`approval_mode`（`auto` 或 `manual_approval` + `users.json` 中的 `approvers`）、项目自定义检查 `steps` 及项目级 OCR 规则/忽略项。
4. 明确接入范围与配置方案后，用 `detent_submit_plan` 提交方案等待审批。
5. 方案获批后，对存量项目调用 `detent_onboard_project` 配置 Webhook，对新仓库调用 `detent_create_project` 建仓并配置 Webhook（生产审批人批准后执行）。
6. 若用户选择了项目自定义配置：检出 Hub 仓库新建特性分支（`detent_checkout_worktree`），按 `skills/mr-auto-merge/SKILL.md` 写入 `workflows/mr/projects/<group>/<repo>.json`（如需新增用户/组引用，先确认已在 Hub `users.json` 中登记），推送并提 Hub MR（`detent_commit_and_push` + `detent_create_mr`），将链接贴回工单，并调用 `detent_watch` 监听该 Hub MR（`kind: "merge_request"`、Hub 项目、MR IID、`on: ["merged", "closed"]`），登记后结束本轮。合并唤醒后读取 Hub 的 `main`，核对配置文件与已确认的分支策略；若 MR 未合并即关闭，报告原因并保留工单。Webhook 与所选配置均验收通过后，调用 `detent_close_issue` 完结工单。
