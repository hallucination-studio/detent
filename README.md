# Detent

> 给它一间完全自由的实验室，和一把它永远拿不到的生产钥匙。

Detent 让原版 DSH 在隔离的可写 Lab 里做工程。你可以在 GitLab、IM 或终端里说“这个项目第一次发版，帮我把流程跑通”。它读仓库、装依赖、写脚本、跑验证，把下次可复用的做法交回团队的 `hub`。

触及共享系统时，Lab 内的 `detent` CLI 把请求送到棘轮网关（Ratchet Gateway）。生产钥匙由宿主 Keyring 保管。网关独立决定直接执行、冻结待批或拒绝。执行后，同事要拿新样本回答最初的问题。

## 从空 hub 开始

1. 在可信宿主登记根负责人、服务和存储配置。给通道、执行端、模型代理与独立止血服务分别注入所需的最小权限。
2. 准备受保护的 `hub` 仓。可以从零文件开始。在 Issue 里说明业务目标、项目位置和谁能批准，凭据留在宿主。
3. DSH 在 Lab 中调查项目，按需通过 MR 补齐文档、脚本、Skill 和可选的 `governance.yaml`。根负责人核实首个治理变更。可信端核实已合入 MR 与独立审批后激活修订。
4. 之后用同一套入口处理业务任务。需要拍板时，核对卡片上的目标、变化、未知和退路。发出请求后断线，只查证原尝试，禁止重发。

[治理样例](docs/GOVERNANCE_EXAMPLE.yaml)展示项目与生产环境负责人、四种唤醒和一条自动合并委托。使用前按现场替换身份和仓库编号，核实分支、允许路径与流水线要求。只想接收事件时，省去 `autoApprove`。

## 宿主启动检查

使用满足 [package.json](package.json) 的 Node.js、Git、MySQL 8 及经过实机验证的隔离驱动。安装依赖后，在可信宿主配置以下变量。

| 配置 | 启动前核对 |
| --- | --- |
| `DETENT_KEYRING_FILE` 或 `DETENT_KEYRING` | 二选一。文件用 YAML 或 JSON，内联用 JSON。服务通过环境变量名引用凭据。见 [Keyring 示例](docs/EXECUTOR.md)。 |
| `DETENT_ROOT_OWNERS` | 至少一位可核验的根负责人，例如 `gitlab:101,gitlab:102`。 |
| `DETENT_GIT_REPO` | 可选本地仓库目录。空目录可自举。若有根目录治理文件，预检按共享契约校验。 |
| `DETENT_STORAGE_PROFILE` | 默认 `development`，生产显式设置 `production`。 |
| `DETENT_MEMORY_DIR` | 使用临时目录之外的专用 0700 目录，Lab 默认放在同级的 `labs` 目录。 |
| `DETENT_ALLOWED_LAB_IMAGES` | 可选。校验项目镜像元数据，填写逗号分隔的镜像、前缀或摘要。 |

数据库只需配置一组 `MYSQL_HOST`、`MYSQL_USER`、`MYSQL_PASSWORD`、`MYSQL_DATABASE`（端口默认 3306，单账号单库即可承载全部 19 张表，启动时自动按 domain 幂等建表，无强制 CA）。如需按角色拆库或启用 TLS，可按需覆盖 `DETENT_CONTROL_MYSQL_`、`DETENT_CLEARINGHOUSE_MYSQL_`、`DETENT_KILL_SWITCH_MYSQL_` 及 `SSL_CA`。极简 K8s 部署（2 个 Deployment、0 个迁移 Job、0 个 CA/TLS、零凭据容器即沙箱）见 [deploy/k8s/README.md](deploy/k8s/README.md)。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run preflight
```

默认预检只检查配置。成功不代表网络可达、凭据有效或隔离通过。为三个域分别准备空库，每个目录只应用一份 `001_init.sql`。迁移账号按域使用，运行进程无需建表权。

```sh
npm run db:migrate -- --domain clearinghouse --role clearinghouse
npm run db:migrate -- --domain effects --role kill_switch
npm run db:migrate -- --domain executor --role control
```

## 进程与隔离

在各自的进程环境中启动独立止血服务 `npm run start:kill-switch` 和执行端 `npm run start:executor`。按协作入口选择 `npm run start:gitlab`、`npm run start:im` 或 `npm run colleague`。宿主 CLI 用于发起对话。Lab 的 `PATH` 中的 `detent` 只持有当前会话的网关访问权。

Linux 和 macOS 使用原版 DSH 的 `workspace-write`，拒绝提权。工具可写工作区、会话主目录和临时目录。DSH 配置、历史、hub、仓库快照和 CLI 必须位于所有可写目录之外。可用 `DETENT_LABS_DIR` 指定安全的 Lab 根目录。主代理与子代理从上下文取得实际路径。启动器清理环境，Shell 仅保留会话网关访问权，模型密钥由模型代理保管。

工作节点允许读取本机账户可读的文件，并开放外网和回环。请将生产凭据、模型密钥和宿主控制接口置于工作节点可及范围外。需要跨租户隔离时，使用独立系统身份或虚拟机。Zone 2 独立进程入口为 `npm run start:runtime`，通过 stdio JSON-RPC 通信。接入真实凭据之前，在目标机器核实写保护、凭据边界、网络和止血路径。

## 开发与验收

`npm run check` 运行类型检查、死代码检查、架构守卫、构建和单测。`npm run test:integration` 需要专用 MySQL 8，只使用本轮 `detent_test_*` 临时库。真实交付通过[冻结内核盲测](docs/ROADMAP.md)验收，逐项记录平台改动、人工工程介入和目标侧结果。

[设计准则](design.md) · [核心架构](docs/CORE.md) · [同事](docs/COLLEAGUE.md) · [执行端](docs/EXECUTOR.md) · [交互规范](docs/DESIGN_SYSTEM.md) · [开发与审查](AGENTS.md)

### 真实端到端验收

Plan B 盲测从空 `hub` 启动原版 DSH。平台不预埋项目构建和发布流程。DSH 从业务仓学习如何使用原生 GitLab Tag、Release、Generic Package Registry 和 Release CI。第一轮交付 Python 服务到 K3s，第二轮在冻结内核上交付 Go 服务到 SSH 主机并验证回滚、再发布。

本机运行止血、执行端和 GitLab 通道，使用真实模型与物理隔离 Lab。专用 Linux Docker 主机运行 GitLab CE、GitLab Runner、MySQL 8、K3s、JumpServer v4（Core、Celery、KoKo、PostgreSQL、Redis）、Prometheus 和 target-node-01/02。第一台节点提供 Helm 和 Ansible，第二台用于对照。GitLab 与 Runner 的 Webhook 通过远端 socat 和单条 `ssh -R` 隧道返回本机，其余端口直连。

准备好 Python 3、Git、已核实主机密钥的免交互 SSH、Docker Compose 和受限测试网络。测试栈使用 HTTP、固定测试账号、特权 K3s 与 Shell Runner。请勿对公网开放或使用生产凭据。

```sh
cp e2e/.env.e2e.example e2e/.env.e2e
# 设置 E2E_REMOTE_HOST、E2E_SSH_TARGET 和 DEEPSEEK_API_KEY
npm run check
npm run e2e:up && npm run e2e:run
```

[配置样例](e2e/.env.e2e.example)列出所有端口。已有的 shell 变量优先于文件，模型设置可沿用根目录的 .env。只跑一项可用 `npm run e2e:run -- --case=order_api` 或 `npm run e2e:run -- --case=quota_ledger`。本机 Docker 可设置 `E2E_MODE=local`，并将 `E2E_REMOTE_HOST` 设为容器和 Pod 能直连的宿主 IP。查看[取证与清理说明](docs/ROADMAP.md#端到端验收命令)后再运行 `npm run e2e:down`。
