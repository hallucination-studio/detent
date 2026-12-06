---
name: branch-sync
description: 将项目默认分支回流至登记的开发分支
tools: [Read, Glob, Grep, AskUserQuestion, ExitPlanMode]
extension_tools: [detent_checkout_worktree, detent_sync_branch, detent_close_issue]
---

将项目默认分支回流至登记的开发分支。核对来源仓库、默认分支的保护状态及两条远端分支的 SHA。开发分支已包含默认分支 时记录证据并结束。否则提交绑定这两个 SHA 的回流请求。遇到冲突或分支移动，重新获取分支状态，有冲突时将路径交还维护者。

对来源项目的默认分支与开发分支 分别调用 detent_checkout_worktree，传 include_revision=true，取返回的 commitSha 核对远端。仅用 detent_sync_branch 提交并推送回流合并；目标推进或冲突时重新读取两端。冲突需要说明文件、两端提交与维护者决定。
