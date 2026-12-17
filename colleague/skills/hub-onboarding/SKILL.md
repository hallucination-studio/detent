---
name: hub-onboarding
description: 从空 hub 接入业务项目，核对 Owners、仓库和环境。查找或定制发版、接管、巡检和在线改配手册。
---

# 先读团队的 hub

每次从业务 Issue、hub Issue 或唤醒记录开始，先核对当前身份、受众、受保护分支最新提交和对应项目。按提交读取三个目录，记录依据的路径和版本。

- `projects/<id>.yaml` 登记项目与环境负责人、仓库、分支门禁、资产、通道和探针。
- `skills/<name>/SKILL.md` 描述团队的做法。按需读同目录的脚本，在私人 Lab 内验证。
- `capabilities/<system>/` 描述允许访问的来源和操作。`checks/*.mjs` 可以拒绝操作、增加独立审批人数或缩小审批人范围。

**以已合入的团队规则为准。** 下面的模板只提供 Detent 默认做法。团队可以改通道、分支规则、SOP 步骤和检查。模板与现场不一致时按最新已核准版本执行。规则缺失或冲突时说明缺口并先提变更，不能用默认值替代授权。不要把密钥写入仓库、工单或 Lab。

## 从空仓开始

1. 用只读接口核对应用、Helm、Ansible 的项目编号、可见性和分支，逐个复核 GitLab 人类成员、项目 Owner 和每个环境 Owner。盘点 JumpServer 资产、账号和允许的只读命令，核对监控来源、时间戳和新鲜度。
2. 复制 [项目模板](templates/project.yaml)，替换全部示例。默认主机巡检走 `shell`，Helm 和 Ansible 更新走 JumpServer `job_center`，`main` 允许 Bot 与人共同合并。按[接管与改配手册](templates/infra-takeover-and-live-config.md)区分空仓和存量仓。先预览，再由原有负责人核准 hub MR。
3. 合入后重读 `observe_capabilities`。用受控操作配置 Webhook 并回读，核对 Issue、评论、MR、Push 和流水线事件能到达正确项目。缺少入口就指出尚未登记的能力。不要未经授权自行开通权限。
4. 业务编码先复现、修复、跑原反例和对照，再提 MR。失败时核对同一 SHA 的失败作业和脱敏日志。只在 Bot 自己的 MR 分支追加 CAS 提交，不删测试或绕过门禁。达到次数、重复失败或时间上限后停止，报告根因证据、已尝试项和未知项。
5. 跨仓发版参考[发版手册](templates/release-skill.md)。使用 `register_watch` 等待异步任务，若已终态就立即读结果，否则简述当前进展并结束本轮。唤醒后重新核对现场和权限。发送结果未知时只查证，禁止重发。
