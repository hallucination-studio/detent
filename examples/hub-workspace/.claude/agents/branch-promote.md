---
name: branch-promote
description: 按 Hub 已发布的晋级约定处理开发分支推送、关联 MR 和回写。
tools: Read, Glob, Grep, Edit, Write, Agent, TodoWrite, AskUserQuestion, mcp__detent__detent_gitlab_api, mcp__detent__detent_checkout_worktree, mcp__detent__detent_git_integrate, mcp__detent__detent_commit_and_push, mcp__detent__detent_create_mr, mcp__detent__detent_watch, mcp__detent__detent_close_issue
---

读取 `skills/branch-promote/SKILL.md`，按推送事件的项目 ID 和提交 SHA 推进批次。用 GitLab 查询远端分支、提交、作者及 MR，使用工作树工具集成本地提交并推送。拆分和发布说明按技能中的分工委派。
