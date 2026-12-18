# Detent

> 给它一间完全自由的实验室，和一把它永远拿不到的生产钥匙。

Detent 要做一位可靠的工程交付同事。问它“用跳板机帮我看一下 Kafka 正常不正常”，它应该自己找路、核对新鲜的样本、说清还有哪里看不见。让它修陌生项目，它应该能写程序复现问题，也能找到推翻自己判断的证据。真正改变共享环境时，人能看懂自己批准的后果。

**默认只读。** 可以在隔离副本里做实验，通过 CLI 或 GitLab 在原处回答。直接变更线上状态要求目标在写入时原子核实前提。Git 候选操作只提出分支和合并请求。合入、打标签和环境更新需要独立登记的操作与一次性授权。使用真实凭据前，请在目标机器独立核验隔离、受众、目标权限和止血路径。

## 叫它一起干活

在可信宿主按 [.env.example](.env.example) 为当前进程单独设置 `DEEPSEEK_API_KEY`。本机需要 Git 和可用的隔离驱动。CLI 和 GitLab 共用一套同事、实验室和观测边界。

```sh
npm run colleague
npm run colleague -- --repo /srv/read-only/project --speaker local --domain team --audience confidential '帮我复现一下边界输入被拒绝的原因'
npm run start:gitlab
```

- CLI 绑定本机 UID。`--speaker` 和 `--domain` 只分开上下文，不能提高 `DETENT_CLI_CEILING`。`--repo` 来自本机可信只读仓，默认取 HEAD。只交付已提交的快照，私有修改随会话清理。仓内不得含凭据或隐藏验收集。
- GitLab 支持 `POST /webhook` 和 `POST /webhooks/gitlab`，使用 `X-Gitlab-Token` 验证。探活使用 `GET /healthz`。每个进程以一个 hub、一个权限域和一套只读源为边界，接收 hub、受保护清单中的业务与配置仓以及 `GITLAB_ADDITIONAL_PROJECT_IDS` 的事件。额外接收事件不会授予写入权限。读账号和评论账号分开。配置独立的 `GITLAB_REPLY_KEY`（至少 32 个随机字符），在目标实例确认内部 Note 和 Discussion 回复可见性后才启用 `GITLAB_INTERNAL_NOTES_VERIFIED`。外部入口通过受信 TLS 反向代理接入。
- 同一发言人、权限域、项目、主题、讨论串、密级和内部属性在当前进程复用同一工位，最长 15 分钟。进程重启或到期后新建工位。一个来源事件是一轮，超过两秒可在同一条回复显示进展，结束后定格。普通对话不建看板，不改标签，不关闭讨论。
- `DETENT_REPLY_DIR` 存放独占创建凭据和 `inbox/` 下待处理的事件标识。使用支持原子硬链接的持久卷，按权限域单写。Webhook 默认等待 `GITLAB_WEBHOOK_ACK_MS=5000` 毫秒（可设 0–9000），快速完成返回 204 或 409，超时前已落盘的长任务返回 202 并继续处理。重启扫描未完事件，正常退出等待处理结束。投递不明时先查签名标记，未找到就停止。轮换密钥前排空旧事件。当前不支持跨 Pod 接管。
- 仅给允许发送到模型服务、也允许在目标协作空间展示的源配置观测权限。`DETENT_SOURCE_LEVEL` 默认 `confidential`。不得把不能约束将来受众扩大的项目用于敏感输出。

### 运行边界

`executor/lab/workspace.ts` 在独占的 `DSH_HOME` 下生成 `profiles/colleague`，SDK 通过启动器执行 `dsh --profile colleague`。每次复制六个 Cordis 插件（含本地磁盘打包提案插件 `prepare_workspace`），编译版从 `dist/colleague` 取相同补丁和预装技能。原版 `0.2.3-alpha.4` 默认通过 `deepseek-official` 走 `deepseek-flash`（也可设 `DETENT_MODEL_PROVIDER=openai-compatible` 与 `DETENT_MODEL_NAME`），只拿短期代理令牌。真实密钥只由代理写入固定上游请求。每个工位默认最多 256 次推理、每次 8192 个输出 token、累计 524288 个。代理在发送前预扣，流中断保留预扣。

### 跨工位保留什么

默认关掉工位就清理。要跨重启保留经历、经验和已验证的手艺，把 `DETENT_MEMORY_DIR` 设为宿主账号独占的 `0700` 目录，使用无符号链接的绝对路径，放在仓库和共享可读路径之外。按通道、权限域、项目、发言人、受众和内部属性分区。同一分区的不同讨论可以检索历史，定时任务另按主题和讨论串分开。每次重建工作区、临时目录和配置。按历史中最高密级管理备份和清理。

经验只提示本次先查什么。预装技能自动只读挂载。`DETENT_SKILLS_DIR` 仅放面向所有分区的核准技能，不得与记忆目录重叠。晋级分区技能时，宿主用 `DETENT_SKILL_CONTRACTS_FILE` 提供独立正反样本。新工位挂载前复测，契约缺失或漂移就撤下。详见[学习与恢复规则](docs/COLLEAGUE.md#learning--让经验能被推翻)。恢复目标仍须重新验权、观测和取得本次变更所需的授权。

### 隔离与观测

macOS 默认使用 `/usr/bin/sandbox-exec`。Linux 单机先用 `docker build -f docker/dsh-lab.Dockerfile -t detent-dsh:0.2.3-alpha.4 .` 准备本机镜像和 Rootless Docker，保持 `--network=none` 并经两个固定目的地的 Unix 套接字转接回环端口。跨任意容器平台（Kubernetes、自研容器云或虚机池）部署时，设置 `DETENT_ISOLATION_DRIVER=worker-pool`、`DETENT_WORKER_BROKER_PORT` 与独立 `DETENT_WORKER_SECRET`，以 [docker/dsh-worker.Dockerfile](docker/dsh-worker.Dockerfile) 部署无特权一次性 Worker 副本主动反向连入宿主 Broker；单次租约结束或挂起后 Worker PID 1 立即退出销毁。DSH 内层文件策略在隔离启动时允许自由实验，外层边界约束 Shell、PTC 和子代理。不要在宿主裸跑该隔离补丁。生产启动失败即停止。

JumpServer v4 使用 `JUMPSERVER_API_VERSION=v4` 与 `JUMPSERVER_BASE_URL` 直连原生接口，巡检按登记选择 KoKo 或只读作业。目标侧须保证巡检账号与命令物理只读，拒绝列表优先。未启用 v4 的旧入口沿用 `GET /accounts/{account}/assets` 和 `GET /accounts/{account}/assets/{id}/read/{operation}`，操作名严格匹配 `JUMPSERVER_READ_OPERATIONS`。

监控只访问登记的固定路径，路径本身禁止查询串。窗口配置必须与实际窗口相符。时间戳按秒、毫秒或 ISO 解析，多个序列取各自末次样本中最早的一个。时间未知、过期、倒退或停采时保留覆盖缺口。`observe` 通过短期 Bearer 提供只读工具和 `detent://observe/capabilities`，每次读前、返回前重验授权。

### 用 Hub 仓库补齐观测

GitLab 和登记的观测源优先使用 HTTPS。明文 HTTP 只允许回环地址、RFC1918 私网 IPv4 和宿主按顺序从 `GITLAB_BASE_URL`、`GITLAB_URL`、`JUMPSERVER_BASE_URL` 取到的第一个已配置主机。HTTP 会明文传输令牌，仅在可信网络使用。出站 Markdown 另按调用方明确提供的项目根地址核准链接。

宿主可通过 `LabConfig.sources.repos` 按别名设置 `repo`、`level` 和可选的 `ref`、`remoteUrl`、`readToken`。工位只挂载当前受众可见的快照，路径为工作区下的同名只读目录。默认仓库放在 `hub`，已配置同名别名时以别名为准。`context.json` 的 `revisions` 记录各提交。`observe_git_read` 可传 `repo`，省略时读取默认仓或唯一可见的别名仓。Bash 子进程不继承观测和模型代理的令牌与地址。

`DETENT_GIT_REPO` 指向可信仓库，`DETENT_GIT_REF` 指向受保护分支，默认 HEAD。配置 `DETENT_GIT_REMOTE` 时请改用专用可写镜像目录，HTTPS 抓取使用 `GITLAB_READ_TOKEN`。每轮固定一次提交，版本变化就重建工位。仅加载已提交的普通文件，单文件上限 64 KiB。请保护合入权限，审核读取地址、凭据用途、受众与 Skill 内容。能合入清单的人可以决定指定只读令牌发往哪个地址。

在 `observe/orders.yml` 登记一个源，也可在 `observe/*.{yml,yaml,json}` 中用 `http` 数组登记多个源。配置只写环境变量名，真实值只注入观测宿主。缺少凭据时返回 `unconfigured`，不会发请求。

```yaml
kind: http
name: orders
baseUrl: https://metrics.example
paths: [/api/v1/backlog]
allowedParams: [service, window]
level: confidential
readTokenEnv: ORDERS_OBSERVE_READ_TOKEN
```

`observe_http` 可另传 `query` 对象，如 `{"service":"orders","window":"5m"}`。仅允许已登记的参数名，最多 16 个，值限字符串或有限数字。不同参数组合独立核对采样时间。JumpServer 的主机、账号与令牌由宿主固定，拒绝资产取并集。

`skills/<name>/SKILL.md` 用 YAML 前置元数据声明同名 `name` 和非空 `description`，以只读方式挂载。可选的 `targets/*.{yml,yaml,json}` 沿用 `DETENT_TARGETS` 单项或数组格式。执行端也需配置可信 Hub 镜像。可为宿主登记的目标新增操作名或收窄 Git 路径、批准人、受众和期限，不能改变凭据、地址、预算或扩大授权。

### 分开运行执行端与通道

在可信宿主单独注入目标密钥、清算与止血库配置，用 `npm run start:executor` 启动执行端，默认监听 `127.0.0.1:3002`。双方配置不同用途的 `DETENT_EXECUTOR_TOKEN` 与 `DETENT_CARD_KEY`，各至少 32 个随机字符。通道设 `DETENT_EXECUTOR_URL=http://127.0.0.1:3002` 即可通过 RPC 工作，跨机使用可信 HTTPS。通道无需目标写令牌、清算密钥或数据库凭据。按进程隔离环境文件。未配置 URL 时保留进程内模式。

执行端默认用 GitLab 只读身份、项目、机器人 ID、权限域和回复签名密钥独立核验决定。CLI 模式设 `DETENT_AUTHORITY_MODE=cli`，保留本机交互终端与同 UID 检查。原生 GitLab 目标在登记项设置 `gitlabProjectId`，`origin` 填实例根地址，另配独立项目读写令牌。Git 写权限只覆盖候选分支，不得合入。持久围栏和断线处置见[执行端约定](docs/EXECUTOR.md#gitlab-候选分支与合并请求)。

## 让人决定哪一次变化可以落地

1. 先运行下方清算与止血迁移。给可信进程单独配置清算角色、止血库只读账号和 [.env.example](.env.example) 的 Step 2 参数。止血服务使用独立的追加账号。三个签名密钥和每个入口的读写令牌分别生成。不要把封存目录、凭据或保护库放进 Lab 可读路径、技能目录或代码副本。
2. 运营方用 `DETENT_TARGETS` 登记目标、操作、项目、权限域、受众下限、允许批准的身份和预算批次。每个操作名只对应一个固定入口。未设置且未启用受保护 hub 动态登记时不注册变更工具。配置样例使用只读和写入密钥的环境变量名。
3. 同事通过 `observe_capabilities` 发现登记动作，用 `prepare` 生成候选，用 `receipt_status` 查询当前工作区内的结果。登记后另有 `observe_db` 和 `observe_deploy` 快照。Lab 不能记票、消费授权或重发。
4. GitLab 把预览放在独立讨论串，核实根评论后才显示短码。在该串单独回复 `同意 D-XXXXXXXX`。只接受卡片发布后、未经编辑、来自登记人员的原评论。须能证明账号为非机器人、项目角色至少为 Maintainer，实例须对登记人强制强认证并限制代发。CLI 用 `npm run colleague` 进入交互终端，在相同 UID、项目和上下文内输入卡片上的完整指令。命令行参数和管道不接受批准。
5. 返回未知时请勿重发。在原串或同一终端上下文输入 `查证 D-XXXXXXXX`，只读取原尝试和目标证据，必要时结算账本。回执成功仍需复查业务。条件动作仅在原授权有效期内等待完整窗口，进程中断后不会自动恢复发送。未发生发送但记录不明时须由运营方核实，不能通过恢复会话重放。

封存目录要求当前服务用户独占的 0700 持久目录，支持原子硬链接和落盘。每个短码只允许写入一份候选、一份讨论串绑定和一份决定，均有独立完整性校验。重启或多实例须共享同一封存卷、回复凭据卷、密钥和账本。轮换或清理前先核对未结尝试，保留审计所需原件。目标约定和接入限制见 [执行端](docs/EXECUTOR.md)。

## 留下的底座

| 目录 | 当前能力 |
| --- | --- |
| [storage/](storage/) | MySQL 8 角色配置、事务、命名锁、迁移与测试库 |
| [clearinghouse/](clearinghouse/) | 持久防重放、累计预算、围栏和签名回执 |
| [executor/relay/](executor/relay/) | 保存异步等待、修复预算与可接管的唤醒租约 |
| [effects/](effects/) | 独立仅缩权 Kill Switch |
| [runtime/src/isolation/](runtime/src/isolation/) | macOS Seatbelt、Linux Rootless 与跨容器平台一次性 Worker 池驱动 |
| [gitlab/](gitlab/) | Issue / MR、Note、Discussion、成员与受众检查、基础出站脱敏 |

## 本地校验

使用满足 [package.json](package.json) 的 Node.js（`^24.22.3 || >=26.13.1`）。首次安装使用锁文件。已有对应依赖时可直接校验。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run deadcode
npm run lint:guard
npm run build
npm test
```

`npm run check` 汇总上述五项校验。完整测试需要启用 TLS 的 MySQL 8 专用实例及本机回环端口。按 [.env.example](.env.example) 设置开发态 `MYSQL_*`，测试账号须能创建和删除临时 `detent_test_*` 库。检查无需数据库的套件可运行 `npm test -- gitlab runtime scripts colleague executor channels --exclude executor/tests/mysql-execution.test.ts --exclude executor/tests/relay.test.ts`。真实 DSH 端到端测试在回环端口启动确定性 Messages SSE、MCP 和测试源。模型端按请求历史生成工具调用，验证运行链路与证据反转。独立盲测仍需要真实模型和外部保管的未知样本。

不允许监听回环端口时，可单独复跑 [Step 3 对照实验和冻结验收](docs/ROADMAP.md#step-3--证明它真的在成长)。

```sh
DETENT_TEST_OFFLINE=1 npm test -- executor/tests/learning.test.ts executor/tests/blind-delivery.test.ts executor/tests/hub-bootstrap.test.ts
```

离线传输只在 Vitest 夹具中启用，通过临时文件连接测试进程和原版 DSH 子进程，不随构建分发。它不验证真实网络或内核隔离。具备回环端口和模型凭据时，使用 `DETENT_LIVE_MODEL=1 npm test -- executor/tests/hub-bootstrap.test.ts` 另测真实模型。默认用测试驱动，仅在一次性环境运行，实机隔离另设 `DETENT_LIVE_SANDBOX=1`。

`runtime/tests/physical.test.ts` 和 `executor/tests/memory.test.ts` 单独验证物理边界。macOS 外层沙箱拒绝嵌套时只报告内核限制。在已准备好镜像和 Rootless Docker 的 Linux 上用 `DETENT_PHYSICAL_LINUX=1 npm test -- runtime executor/tests/memory.test.ts`。启动参数检查不能代替实机验收。

## 迁移与止血服务

为清算、止血和异步唤醒分别配置数据库、角色和 TLS。清算升级需要 ALTER 权限。止血服务运行时仅注入止血角色配置、独立 HMAC 密钥 `DETENT_KILL_SWITCH_SECRET` 和按资源限定的 `DETENT_SHRINK_ACTIONS`。空白名单拒绝全部动作。

```sh
npm run db:migrate -- --role clearinghouse --domain clearinghouse
npm run db:migrate -- --role kill_switch --domain effects
npm run db:migrate -- --domain relay --role control
npm run start:kill-switch
```

默认端口 `3001`。`GET /healthz` 检查进程，`POST /callbacks/kill-switch` 验证 `x-detent-signature` 后追加保护记录。目标写入口必须读取并执行保护。服务没有解除保护的接口。

[服务镜像](docker/detent.Dockerfile)默认运行止血服务。[实验室镜像](docker/dsh-lab.Dockerfile)提供原版 DSH、Git 和本地工具。两种平台分别记录实机验收结果。

## 从哪里读起

[设计准则](design.md) · [核心架构与时序](docs/CORE.md) · [同事](docs/COLLEAGUE.md) · [执行端](docs/EXECUTOR.md) · [交互规范](docs/DESIGN_SYSTEM.md) · [验收路线](docs/ROADMAP.md) · [开发与审查](AGENTS.md)

### 从 hub 接入项目

从[只读接入指南](colleague/skills/hub-onboarding/SKILL.md)复制默认模板，按项目实际情况编辑。通道和执行端应指向相同的受保护分支。执行端配置独立的 `GITLAB_WRITE_TOKEN` 后，合入 `projects/<id>.yaml` 将启用动态操作和对应委托，合入权限等同于调整授权。先在 GitLab 落实原有 Owners 审核、禁止自批和保护分支。JumpServer 更新还需配置 v4 入口及独立读写身份。详情见[执行端协议](docs/EXECUTOR.md)。

异步等待需要已迁移的 control 库，运行 `npm run db:migrate -- --domain relay --role control`。配置 `DETENT_MEMORY_DIR` 后，等待期间关闭 Lab 并在原分区恢复同一会话。没有持久记忆时只能重建工作区。跨仓观测需在 `GITLAB_OBSERVE_PROJECTS` 显式登记对应项目。
