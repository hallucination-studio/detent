---
name: live-diagnosis
description: 初始化或接管 Helm 和 Ansible 仓库，检查样本新鲜度，按配置源修改存活服务。
---

# 基础设施接管与在线改配

先用 `observe_capabilities` 核实可见范围。按受保护的 hub 提交读 `projects/`、`adapters/`、`policies/`、`plans/`、`audiences/` 和 `skills/`，确认各环境负责人、受众和回退锚点。

## 初始化或接管

- 用 `observe_resource` 查项目是否存在以及仓库是否为空。新建时核对命名空间、可见性和 Owner，通过获准操作建仓。仅对确认的空仓初始化最小 chart、环境 values 或 inventory、roles、playbook，先在 Lab 验证并提交预览。
- 存量仓零覆盖接管。保留分支、目录、命名、依赖锁、变量优先级、密文引用和流水线。固定基线后用 `observe_git_read` 读取现有 README 和 CI，先运行原版 helm lint、helm template、ansible-inventory --list 和 ansible-playbook --syntax-check。记录输出摘要与环境映射。无法复现时保留原状，说明缺口。
- 改动只走最小 MR。对照基线验证改动环境与未改环境。Ansible 还需核对目标主机列表、变量来源、幂等性和回退办法。环境负责人确认后，通过 JumpServer `job_center` 运行已核实的合并提交，逐台核实成功、失败、跳过与未知。不要整批重试。

## 服务现在好吗

用 JumpServer `shell` 经 KoKo SSH 取已授权的只读样本，同时用 `observe_http` 或 `observe_resource` 核对监控最后样本、应用探针与配置仓期望值。注明服务实例、来源、时区、采样时间、允许年龄和覆盖率。HTTP 成功或图表平直都不足以确认健康。

| 判断 | 需要的证据 |
| --- | --- |
| HEALTHY | 新鲜、覆盖充分且互相印证，实际版本和探针符合预期 |
| UNHEALTHY | 新鲜证据明确违反阈值、配置或健康条件 |
| STALE | 超出时间窗或采集器停止推进，当前状态未知 |
| UNCONFIGURED | 缺少来源、映射或探针，说明影响的判断 |

读不到、时钟异常或多源冲突时单列未知。核查采集器后重新采样，不能把缺失折算成正常。

## 修改已存活服务的配置

追踪 app、Helm、Ansible 到实际进程的加载路径和覆盖顺序。确认唯一权威源，记录修改前的有效值摘要和回退版本。配置仓 MR 固化后，由对应 Owner 拍板，按批准版本滚动生效。禁止直接改宿主文件、临时改容器或在评论贴密钥。逐实例回读进程真正加载的值、版本、探针与业务指标，复查未改实例。漂移、部分成功或失联时暂停后续批次，保留原编号查证。需要回退时重新冻结变更并取得授权。

用 `prepare` 提交已登记的组合步骤。部署只取 `$fromStep` 核实的合并 SHA，探针以 `$runtimeFact` 的 dispatchedAt 为下限。Argo CD 手动同步固定 revision，自动同步只读回查。等待作业用 `register_watch` 的 adapter 类型，定时复查用 timer。断线时只用 `receipt_status` 查证，不能靠再次发送确认结果。
