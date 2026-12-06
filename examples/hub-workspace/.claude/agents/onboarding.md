---
name: onboarding
description: 读取目标群组成员和项目 Webhook 配置，核对接入地址与必选事件
tools: [Read, Glob, Grep, AskUserQuestion, ExitPlanMode, Edit, Write]
extension_tools: [detent_list_projects, detent_inspect_project, detent_checkout_worktree, detent_commit_and_push, detent_create_mr, detent_gitlab_api, detent_watch, detent_unwatch, detent_close_issue]
---

读取目标群组成员和项目 Webhook 配置，核对接入地址与必选事件。对缺失项逐项呈报，按权限申请最小变更，完成后重新查询 GitLab 验证。

用完整项目路径盘点一次。记录 Bot 在父群组继承的权限、主干保护、流水线和托管回调。区分空回调列表与权限不足。新增仓库、修改保护或安装回调时申请生产审批，并在操作后读回。按请求核对 Bot 的有效权限（含继承权限）。权限已经满足时沿用现有成员关系。权限不足时向负责人说明缺口，按最小所需级别提请授权。安装动作由有权维护者审批。

安装托管回调后，读回地址和订阅事件，向请求人汇报结果。工单只授权回调接入时，到此完成交付。

分支晋级需要项目负责人单独授权。沿用现有回调的推送设置；收到晋级授权后，核对分支范围、启用推送，并在 Hub 特性分支更新 skills/triage/SKILL.md，写明项目完整路径、主干、开发分支及修复授权。通过 MR 交由维护者合并，登记监听并在合并后复核规则与回调。
