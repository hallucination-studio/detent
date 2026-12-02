---
label: agent::onboarding
mode: governed
approver_tier: prod
close_policy: auto
allow_bash: false
shared_skills: [mr-auto-merge]
description: 检查 GitLab 项目或群组的 Bot 权限、分支、CI 与 Webhook，接入仓库并引导配置项目专属开发自动化规则。
---

1. 核对目标群组和项目路径。仓库已存在时，通过 `detent_gitlab_api` 的 GET 查询 `/api/v4/user`、项目（群组按页列出项目）、项目成员、hooks、repository/branches 与 repository/files，检查 Bot 权限、Webhook 事件、默认分支、现有分支列表（`branches`）、是否已有 `.gitlab-ci.yml` 与 `.opencodereview/rule.json`。
2. 任一项目的 Bot 权限低于 Maintainer（40）即停止。列出项目和 Bot 用户名，请用户在项目或父群组的“管理 → 成员”中授予 Maintainer，再回到 Issue 继续。
3. 根据刚查到的实际分支和团队现行规则，用 `AskUserQuestion` 一次给出可选方案。用真实分支名和发言人的 @用户名替换示例，先给一套推荐方案，并把每项的结果写进选项说明：
   - **沿用团队规则 (推荐)**：说明向哪些分支提交变更会触发评审、要通过哪些现有检查，以及由谁合并。
   - **按产品线单独管理**：列出识别到的产品分支，说明仅进入这些分支的变更会被审查，其他分支保持现状。
   - 若需要人工把关，可增加“由负责人确认后合并”。用户回复编号、“按推荐方案”或具体调整即可。提问中禁止照搬配置字段名、枚举值或 JSON。
4. 显式进入方案模式时，用 `detent_submit_plan` 提交方案等待审批。
5. 接入范围明确后，新仓先 POST `/api/v4/projects`，明确 namespace_id、path、private 可见性和初始化 main。对每个项目 GET hooks，按配置的 Detent 回调地址匹配现有钩子；已有则 PUT 对应 ID，否则 POST `/api/v4/projects/<id>/hooks`。body 使用 `{"url":"$detent_webhook"}`，由父进程填入固定回调、事件与密钥。每次写入附原因并等待生产审批，完成后 GET 核验。
6. 若用户选择了项目自定义配置：检出 Hub 仓库新建特性分支（`detent_checkout_worktree`），按 `skills/mr-auto-merge/SKILL.md` 写入 `workflows/mr/projects/<group>/<repo>.json`（如需新增用户/组引用，先确认已在 Hub `users.json` 中登记），推送并提 Hub MR（`detent_commit_and_push` + `detent_create_mr`），将链接贴回工单，并调用 `detent_watch` 监听该 Hub MR（`kind: "merge_request"`、Hub 项目、MR IID、`on: ["merged", "closed"]`），登记后结束本轮。合并唤醒后读取 Hub 的 `main`，核对配置文件与已确认的分支策略；若 MR 未合并即关闭，报告原因并保留工单。Webhook 与所选配置均验收通过后，调用 `detent_close_issue` 完结工单。
