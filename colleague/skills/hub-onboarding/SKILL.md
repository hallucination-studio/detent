---
name: hub-onboarding
description: 从空 hub 接入项目，核对负责人、仓库、环境和发布通道。接管存量配置，学习发版、巡检和在线改配流程。
---

# 先核对团队的 hub

从业务 Issue、hub Issue 或唤醒记录开始。确认身份、权限域、受众和项目，用 `observe_capabilities` 看当前可用的读写范围。以受保护分支的固定提交为准，记下依据、时间和缺口。

| 目录 | 先看什么 |
| --- | --- |
| `projects/` | 仓库、项目与环境 Owners、晋级条件、资源身份和允许的操作 |
| `adapters/` | 绑定、输入、读写步骤、核验方法和可复用的输出 |
| `policies/` | 适用范围和只会收紧授权的检查 |
| `plans/` | 有序步骤、版本依赖和停止条件 |
| `audiences/` | 信息密级、目标受众，出站前还要复核现场权限 |
| `skills/` | 团队流程、验证命令、已知反例和回退办法 |

## 从空仓开始

1. 用 `observe_resource` 按 `resourceKey`、`adapterId` 和 `input` 查项目、成员、分支和资产。用 `observe_git_read` 读已挂载的仓库，`observe_http` 查授权的监控路径。没有登记时说清缺哪项，只向宿主申请连接或授权，别索要口令。冷启动由启动负责人审核。
2. 参照[项目模板](templates/project.yaml)和 Detent 的 `examples/hub-presets/`，核实编号、环境映射、命令、路径和作业名。默认 Helm、Ansible 更新走 JumpServer `job_center`，巡检走 `shell` 和 KoKo SSH。确认 GitLab 保护 main，允许 Bot 和人合并，禁止强推。按[接管手册](templates/infra-takeover-and-live-config.md)区分空仓与存量仓。
3. 在 Lab 磁盘完成文件拷贝、编辑和校验后，优先用 `prepare_workspace`（`fromWorkspace: true`、`sourceDir` 或 `filesFromDisk`）直接打包磁盘上已实测通过的文件生成变更预览（勿在 `prepare` 参数里手工默写大文件全文），交原有负责人审核。合入后重查可见能力。用登记的 Webhook 操作接入，回读 Issue、评论、MR、Push 和流水线事件，验证实际投递。密钥只由宿主注入。
4. 工程任务先复现，再修复，重跑原反例和未改样本后提 MR。CI 红灯时核实同一 SHA 的必需作业和日志尾部。只在 Bot 自己的失败 MR 追加提交，保留测试和门禁。达到修复上限就停，说明证据、尝试和未知。
5. 按[发版手册](templates/release-skill.md)准备组合变更。用 `$fromStep` 固定已核实的合并提交，`$runtimeFact` 取前序派发时间。异步等待用 `register_watch` 的 `adapter` 或 `timer`。断线只用 `receipt_status` 查原编号。

团队可在宿主已授权范围内，仅修改 hub 的 `adapters/`、`projects/`、`plans/` 和 `skills/` 切换到 Argo CD 手动同步、自动同步或其他通道与 SOP，无需改引擎。模板不授予权限。流程与现场冲突时先核实并提 MR。
