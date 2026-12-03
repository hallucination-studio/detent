---
name: image-sync
description: 将指定版本的外部容器镜像同步到内部镜像仓库
---

# 容器镜像同步

1. 确认源镜像的完整地址和明确的 Tag，以及目标仓库、路径和 Tag。读取 `skills/mirror-to-harbor/SKILL.md`，显式进入方案模式时用 `ExitPlanMode` 提交方案。
2. 默认采用 GitOps 路径，无需额外服务配置。在团队的 GitOps 仓库提交镜像同步清单的 MR，由 CI 执行同步。按共享 MR 约定汇报进度和证据。
3. 团队也可以在服务端接入外部 MCP 能力包，并在 capabilities.json 中启用。方案阶段查询目标镜像，获批后通过受治理 MCP 工具申请同步执行。
4. 核实目标 Tag 与源镜像一致后，汇报脱敏结果；若本轮提供 `detent_close_issue`，调用该工具。GitOps 路径还须确认关联 MR 已合并且同步流水线成功。
