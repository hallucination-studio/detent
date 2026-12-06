# Detent Hub 工作区

将本目录（包含 .claude 与 .gitlab）复制到 Hub 仓库默认分支。配置 users.json 的人员、群组与角色，在 capabilities.json 配置接入端点及服务端秘密引用，在 notify.json 绑定通知渠道。实际密钥保留在服务端。

| 入口 | 用途 |
| --- | --- |
| AGENTS.md | 全团队交互与交付约定 |
| .claude/agents/ | 工单角色提示、原生与扩展工具白名单，以及晋级子 Agent |
| .gitlab/issue_templates/ | 人工研发、只读巡检、接入、定版、单环境运维开单 |
| skills/triage/SKILL.md | 接入项目清单和外部事件分流 |
| skills/env-topology/ | 环境负责人、部署位置与验收 |
| workflows/ocr/ | 团队原生 OCR 规则 |

给一个 Hub Issue 添加一个 role:: 标签。发布定版后，dev、pre、prod 分别使用独立的 env-rollout 工单。branch-sync、branch-promote 和 mr-assist 由已登记事件派发，自动使用稳定的来源键。
