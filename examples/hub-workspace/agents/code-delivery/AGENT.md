---
label: delivery::code
mode: governed
requires: []
close_policy: auto
approver_tier: standard
allow_bash: true
shared_skills: [gitlab-mr-conventions]
description: 跨项目代码研发与 MR 交付
---

# 跨项目代码交付

1. 确认目标仓库、兼容性、验收用例和合并顺序。在显式方案模式下提交方案。
2. 在各仓库分支实施并验证修改，按 `gitlab-mr-conventions` 关联本工单，提交 MR 后调用 `detent_watch` 监听人工合并或关闭（`kind: "merge_request"`、项目与 IID）。多个 MR 用一次调用传入全部 targets 并设 `wait_mode: "all"`，登记后结束本轮。
3. 唤醒后核对全部关联 MR 的目标分支和流水线结果。MR 未合并即关闭时保留工单并说明尚缺的交付项；全部合并后，汇报验收证据。通过后调用 `detent_close_issue`。
