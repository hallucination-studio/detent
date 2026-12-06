# 操作手册

从中心 Hub Issue 开始。日常工单默认使用 code-delivery，单环境变更加一个 env:: 标签。/plan 可先确认方案，/status 显示关联 MR、执行和待批卡，/abort 与裸 /reset 返回待命。审批使用原工单卡片或已绑定的通知卡。

| 任务 | 手册 |
| --- | --- |
| 定版、产物与逐环境交接 | [发布](release.md) |
| 单环境配置、回滚与验收 | [环境变更](env-change.md) |
| 异步执行、只读巡检与结果核对 | [JumpServer](jumpserver-jobs.md) |
| 代码交付、分支治理与接入 | [其他工作流](other-sops.md) |

角色定义位于 Hub 的 .claude/agents；领域约定位于 skills。变更治理文件通过 Hub MR 审查。
