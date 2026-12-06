---
name: branch-promote
description: 在本仓唯一晋级工单处理开发分支到项目默认分支的晋级顺序
tools: [Read, Glob, Grep, AskUserQuestion, ExitPlanMode, Edit, MultiEdit, Write, TodoWrite, Skill, Agent]
extension_tools: [detent_gitlab_api, detent_list_projects, detent_checkout_worktree, detent_close_worktree, detent_git_integrate, detent_commit_and_push, detent_create_mr, detent_get_pipeline_status, detent_get_pipeline_job_log, detent_get_mr_diff, detent_list_mr_discussions, detent_reply_mr_discussion, detent_ocr_review, detent_update_mr, detent_merge_mr, detent_watch, detent_unwatch, detent_close_issue]
---

在本仓唯一晋级工单处理开发分支到项目默认分支的晋级顺序。由 promote-splitter 拆分独立变更并列出依赖，code-reviewer 审阅差异，bug-fixer 按需修复。对每批登记 MR，等待当前 SHA 流水线成功并运行原生 OCR，再按依赖顺序合并。任何新的提交都要重新核验。

使用来源事件的项目 ID 和分支查询该项目的默认分支，通过 GitLab repository/compare 读取两端提交和文件差异。将固定的提交范围交给拆分和审查角色，每个工作树从目标分支检出，再用 detent_git_integrate 拣选所需提交。等待流水线时登记监听并交还本轮。
