# Detent 极简 Kubernetes 部署与 GitLab 交付接管指南

面向 K8s `v1.27+`（已在 `tools` 集群实测验证）：**0 个迁移 Job、0 个 CA ConfigMap、0 个 TLS Secret、0 个 `bwrap` / Landlock 依赖**。

## 最终拓扑（2 个 Deployment + 2 个 Service + 1 个 Secret + 1 个 PVC）

| 资源 | 作用 |
| --- | --- |
| `Deployment/detent-kill-switch` + `Service:3001` | 独立 P0 止血服务，启动自动幂等迁移 `effects` 表 |
| `Deployment/detent` + `Service:3000` | 同 Pod 三容器：`executor`（`127.0.0.1:3002`，独占生产 Keyring，自动迁移全部 19 张表）+ `gitlab`（`3000`，对话/Webhook/模型代理）+ `lab`（**零凭据容器即沙箱**，只读挂载 `/var/lib/detent/ro`） |
| `Secret/detent-env` | 单组 `MYSQL_*`（1 个账号、1 个库）+ 应用密钥与 Keyring（模板见 [secret.example.yaml](secret.example.yaml)） |
| `PVC/detent-gitlab-artifacts` | 复用现有 RWX CephFS 卷，挂载 `/var/lib/detent/rw` |

> 三份 `001_init.sql`（`clearinghouse` 7 张、`effects` 2 张、`executor` 10 张）表名零冲突、无跨库外键，`detent_schema_migrations` 按 `domain` 做复合主键；`tools/detent` 现有 `detent_control` 库启动后原地补齐剩余 9 张表，不动旧数据。

## 为什么不用 `bwrap`？

2026-12-30 在 `tools` 集群两个运行时上用无凭据临时 Pod 实测 `DETENT_BWRAP_EMPTY_PROC=1`：
- `devtools-jenkins-1`（containerd `1.6.33`）：`bwrap: No permissions to create a new namespace`
- `awx1`（containerd `1.7.13`，`max_user_ns=63893`，无 `/sys/kernel/security/lsm`）：同样报错 `bwrap: No permissions to create a new namespace`

因此改用 `DETENT_RUNTIME_MODE=zone2` + `DETENT_ISOLATION_DRIVER=container`：
- `lab` 容器不带任何 DB / GitLab / 模型 / Keyring 凭据（启动时 `assertZeroExternalSecrets` 强制校验）；
- `hub`、`repos`、DSH 配置、插件、`bin/detent`、`context.json` 全部放在 `/var/lib/detent/ro`，kubelet 以 **`readOnly: true`** 挂载进 `lab`；
- Pod 默认 `shareProcessNamespace: false`，`lab` 看不到 `gitlab` 和 `executor` 的 `/proc`；
- 工程命令原生 Linux 速度执行、完整 `/proc`（`ps` 等正常），无需 `privileged: true` 或 `hostUsers: false`。

## 首次部署与现网切流步骤

1. 构建并推送镜像（`docker/detent.Dockerfile`），将 `kill-switch.yaml`、`detent.yaml` 里的 `replace-with-release-tag` 替换为不可变镜像标签/摘要。
2. 参考 [secret.example.yaml](secret.example.yaml) 在集群内创建 `Secret/detent-env`（保留现网 `detent-env-7c567f034fd2` 用于回退，不删旧 Secret）。
3. 预检渲染：
   ```sh
   kubectl kustomize deploy/k8s
   ```
4. 部署并检查就绪（`executor` 仅监听 `127.0.0.1:3002`，不对外暴露）：
   ```sh
   kubectl --context tools -n detent apply -k deploy/k8s
   kubectl --context tools -n detent rollout status deployment/detent-kill-switch
   kubectl --context tools -n detent rollout status deployment/detent
   ```
5. 切流前记下 `deployment/detent` 修订 18 镜像与旧 Secret 名称，需要回退时用 `kubectl rollout undo deployment/detent`。

## 接管 GitLab 所有服务交付

1. 平台代码不硬编码任何项目或发布流程。所有目标仓库和交付规则都在受保护 `hub` 仓的 `governance.yaml` 声明（`projects`、`wakeups`、`autoApprove`）。
2. 在 `detent-env` 的 `DETENT_KEYRING` 中配置 GitLab 与各环境所需的最小身份凭据（仅注入 `executor` 容器，不进 `gitlab` 和 `lab`）。
3. 为待接管仓库配置指向 `http://<gitlab-ingress>/webhooks/gitlab` 的 Webhook（沿用 `GITLAB_WEBHOOK_SECRET`）。
4. 先接 1 个非核心项目跑通完整链路（Issue/MR Webhook → `lab` 工程命令 → 审批卡 → `executor` 执行 → 回读核实），再分批扩到全部服务。
5. 如现网日志出现 `INBOX_PERMANENT_CONFLICT ... WRONG_TARGET`，核对对应项目的 Hook 投递目标与 `GITLAB_PROJECT_ID` / `governance.yaml` 登记是否一致。

## 取舍说明

- **单库免 CA**：三个服务共用同一个 MySQL 账号和库，默认走无 CA 校验的 TLS（不用挂载 `mysql-ca.pem`，同时兼容 MySQL 8 `caching_sha2_password`）。如需校验证书链，只需额外设置 `MYSQL_SSL_CA`；如需恢复分库分账号，只需重新设置 `DETENT_{CONTROL,CLEARINGHOUSE,KILL_SWITCH}_MYSQL_*`。
- **核心底线不变**：生产 Keyring 密钥不进 `lab`、`AUTO / GATED / DENY` 审批、一次性 `Grant`、账本防重放、独立 `kill-switch` 进程均保持原样。
- **跨租户与同 Pod 回环**：`lab` 和 `gitlab` 共享 Pod 网络回环，`executor` 无令牌访问一律返回 `403`；若未来需要强多租户隔离，请为不同租户部署独立 `detent` Pod / 命名空间。
