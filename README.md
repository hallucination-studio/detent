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
npm run start:im
npm run start:runtime
```

- CLI 绑定本机 UID。`--speaker` 和 `--domain` 只分开上下文，不能提高 `DETENT_CLI_CEILING`。`--repo` 来自本机可信只读仓，默认取 HEAD。只交付已提交的快照，私有修改随会话清理。仓内不得含凭据或隐藏验收集。
- GitLab 支持 `POST /webhook` 和 `POST /webhooks/gitlab`，使用 `X-Gitlab-Token` 验证；通用 Webhook 入口支持 `POST /webhooks/:source`（HMAC-SHA256 或 Bearer，经 `DETENT_WEBHOOK_SOURCES` / `DETENT_WEBHOOK_SOURCES_FILE` 配置，落入 `MysqlWebhookInbox` 并唤醒匹配等待项）。探活使用 `GET /healthz`。`npm run start:im` 启动通用签名 HTTP Webhook IM 通道。`POST /webhooks/im/approval` 接收签名决定。启用执行须配置至少 32 字符的 `DETENT_IM_APPROVAL_SECRET`，并通过 `DETENT_IM_ALLOWED_APPROVERS` 或 `DETENT_IM_ACCESS_CHECK_URL` 独立核验审批人。每个进程以一个 hub、一个权限域和一套只读源为边界，接收 hub、受保护清单中的业务与配置仓以及 `GITLAB_ADDITIONAL_PROJECT_IDS` 的事件。额外接收事件不会授予写入权限。读账号和评论账号分开。配置独立的 `GITLAB_REPLY_KEY`（至少 32 个随机字符），在目标实例确认内部 Note 和 Discussion 回复可见性后才启用 `GITLAB_INTERNAL_NOTES_VERIFIED`。外部入口通过受信 TLS 反向代理接入。
- 同一发言人、权限域、项目、主题、讨论串、密级和内部属性在当前进程复用同一工位，最长 15 分钟。进程重启或到期后新建工位。一个来源事件是一轮，超过两秒可在同一条回复显示进展，结束后定格。普通对话不建看板，不改标签，不关闭讨论。
- 控制库应用 [005_deliveries.sql](executor/migrations/005_deliveries.sql) 后，`DeliveryStore` 按会话任务保存变更编号和工程、执行、运行态、业务四层证据。执行成功后仍待业务验收。等待与对账按权限域和通道领取，长作业退避至到期。`MysqlSealStore.withLock` 使用数据库时钟，每 10 秒续租 30 秒。
- 控制面启用 `control` MySQL 角色后，Webhook 收件箱（`MysqlWebhookInbox`）、出站投递与跨范围卡片续跑（`DeliveryOutbox`）、异步对账（`ReconcileQueue`）、会话写者租约（`SessionWriterLeaseStore`，单调推进 `cases.session_writer_epoch`）、执行封存（`MysqlSealStore` + 可选 `DETENT_ARTIFACT_DIR` 对象卸载）与定时调度去重（`ScheduleFireStore` / `cron-parser`）全部经数据库持久化协作。本地 `channels/gitlab/inbox.ts` 已移除。`DETENT_REPLY_DIR` 存放独占回复创建凭据。Webhook 入队 `MysqlWebhookInbox` 后立即返回 `202` 并由后台轮询消费（不再同步等待内联 `204`/`409` 结果；`GITLAB_WEBHOOK_ACK_MS` 仅保留参数校验）。轮换密钥前排空旧事件。
- 仅给允许发送到模型服务、也允许在目标协作空间展示的源配置观测权限。`DETENT_SOURCE_LEVEL` 默认 `confidential`。不得把不能约束将来受众扩大的项目用于敏感输出。

### 运行边界

`executor/lab/workspace.ts` 在独占的 `DSH_HOME` 下生成 `profiles/colleague`，SDK 通过启动器执行 `dsh --profile colleague`。每次复制六个 Cordis 插件（含本地磁盘打包提案插件 `prepare_workspace`），编译版从 `dist/colleague` 取相同补丁和预装技能。原版 `0.3.0-rc.4` 默认通过 `deepseek-official` 走 `deepseek-flash`（也可设 `DETENT_MODEL_PROVIDER=openai-compatible` 与 `DETENT_MODEL_NAME`），只拿短期代理令牌。真实密钥只由代理写入固定上游请求。每个工位默认最多 256 次推理、每次 8192 个输出 token、累计 524288 个。代理在发送前预扣，流中断保留预扣。

### 跨工位保留什么

默认关掉工位就清理。要跨重启保留经历、经验和已验证的手艺，把 `DETENT_MEMORY_DIR` 设为宿主账号独占的 `0700` 目录，使用无符号链接的绝对路径，放在仓库和共享可读路径之外。按通道、权限域、项目、发言人、受众和内部属性分区。同一分区的不同讨论可以检索历史，定时任务另按主题和讨论串分开。每次重建工作区、临时目录和配置。按历史中最高密级管理备份和清理。

经验只提示本次先查什么。预装技能与受保护 `hub` 仓 `skills/<name>/`（含安全嵌套的 `templates/`、`references/`、`scripts/`）由 `registerHubSkillProvider` / `stageHubSkills` 统一只读挂载。`DETENT_SKILLS_DIR` 仅放面向所有分区的核准技能，不得与记忆目录重叠。详见[学习与恢复规则](docs/COLLEAGUE.md#learning--让经验能被推翻)。恢复目标仍须重新验权、观测和取得本次变更所需的授权。

### 隔离与观测

macOS 默认使用 `/usr/bin/sandbox-exec`。Linux 单机先用 `docker build -f docker/dsh-lab.Dockerfile -t detent-dsh:0.3.0-rc.4 .` 准备本机镜像和 Rootless Docker（支持在 hub `projects/<id>.yaml` 中通过 `labImage` 按项目指定自定义工具链 OCI 镜像），保持 `--network=none` 并经两个固定目的地的 Unix 套接字转接回环端口。4 个旧占位驱动已删除，仅保留 `linux-rootless` 与 `macos-seatbelt`；独立 Zone 2 运行时由 `npm run start:runtime`（[runtime/src/runtime/main.ts](runtime/src/runtime/main.ts)）以 stdio JSON-RPC 提供。DSH 内层文件策略在隔离启动时允许自由实验，外层边界约束 Shell、PTC 和子代理。不要在宿主裸跑该隔离补丁。生产启动失败即停止。

JumpServer v4 通过 `DETENT_CONNECTIONS_FILE` / `DETENT_CONNECTIONS` 登记的 L1 连接直连原生接口，巡检按登记选择 KoKo 或只读作业。目标侧须保证巡检账号与命令物理只读，拒绝列表优先。

监控只访问登记的固定路径，路径本身禁止查询串。窗口配置必须与实际窗口相符。时间戳按秒、毫秒或 ISO 解析，多个序列取各自末次样本中最早的一个。时间未知、过期、倒退或停采时保留覆盖缺口。`observe` 通过短期 Bearer 提供只读工具和 `detent://observe/capabilities`，每次读前、返回前重验授权。

### 用 Hub 仓库补齐观测

GitLab 和登记的观测源优先使用 HTTPS。明文 HTTP 只允许回环地址、RFC1918 私网 IPv4 和宿主按顺序从 `GITLAB_BASE_URL`、`GITLAB_URL`、`JUMPSERVER_BASE_URL` 取到的第一个已配置主机。HTTP 会明文传输令牌，仅在可信网络使用。出站 Markdown 另按调用方明确提供的项目根地址核准链接。

宿主可通过 `LabConfig.sources.repos` 按别名设置 `repo`、`level` 和可选的 `ref`、`remoteUrl`、`readToken`。工位只挂载当前受众可见的快照，路径为工作区下的同名只读目录。默认仓库放在 `hub`，已配置同名别名时以别名为准。`context.json` 的 `revisions` 记录各提交。`observe_git_read` 可传 `repo`，省略时读取默认仓或唯一可见的别名仓。Bash 子进程不继承观测和模型代理的令牌与地址。

`DETENT_GIT_REPO` 指向可信仓库，`DETENT_GIT_REF` 指向受保护分支，默认 HEAD。配置 `DETENT_GIT_REMOTE` 时请改用专用可写镜像目录，HTTPS 抓取使用 `GITLAB_READ_TOKEN`。每轮固定一次提交，变更须经 GitLab 已合入 MR 审批核实后激活（失败自动回滚）。仅加载已提交的普通文件，单文件上限 512 KiB。`skills/<name>/` 允许安全嵌套 `templates/`、`references/`、`scripts/`；`projects/<id>.yaml` 支持 `labImage` 与 `schedules`（`cron-parser` 校验）。多仓快照经通用 Git 克隆（`resolveRepoRemote`/`canAccessRepo`）挂载，不再硬编码 GitLab 接口。请保护合入权限，审核读取地址、凭据用途、受众与 Skill 内容。

受保护 `hub` 仓由 `executor/hub.ts` 读取静态登记 `rootOwners.*`、`projects/*`、`audiences/*`（YAML 或 JSON）、隔离的纯函数模块 `adapters/<system>/**/*.mjs` 和 `policies/<scope>/**/*.mjs`，以及 `skills/<name>/SKILL.md` 与配套文件。连接凭据只在宿主经 `DETENT_CONNECTIONS_FILE` / `DETENT_CONNECTIONS` 配置并只引用环境变量名，缺失凭据时返回 `unconfigured`，不会发请求。`observe_http` 可另传 `query` 对象（仅限已登记参数名，最多 16 个，值限字符串或有限数字），`observe_capabilities` 列出可见资源和操作。DSH 按手册逐项取证、提议和等待。独立静态目标仍可通过宿主的 `DETENT_TARGETS` 登记；执行端与通道须指向同一受保护 `hub` 镜像。

项目可用 `labResources` 申请 CPU、内存和进程数，Linux 宿主逐项限额。`maxWatchTimeoutSeconds` 默认 3600，最高 86400。`pinned-cli` 仅在宿主操作允许 `allowRepoSnapshot` 时接受固定提交的 `workdirRepo`。

`SKILL.md` 可用 `project:` 指定既有项目，由上一版项目负责人或启动负责人批准。全局技能、未知项目和归属变化仍须全局核准。`audiences/*.yaml` 已接入观测，命名策略由会话显式指定 `audiencePolicyId`。适配器 `capabilities` 无法支持对账，或同时缺少 CAS 和幂等保障时，须人工审批。详见[执行端](docs/EXECUTOR.md)。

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
| [runtime/src/isolation/](runtime/src/isolation/) | macOS Seatbelt 与 Linux Rootless 驱动（支持 `labImage`）及 Zone 2 `runtime/src/runtime/main.ts` |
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

`npm run check` 汇总 `typecheck`、`deadcode`、`lint:guard`、`build` 与零外部依赖的 `test:unit`（`pre-commit` 运行此入口，离线/内网不可达时也可正常提交；`knip.json` 不含 `*/index.ts` barrel 入口或 `cron-parser` ignore，`scripts/lint-guard.ts` 同步强制检验 `knip.json`、`detent-cas-v1` 生产耦合、`ALLOW_UNVERIFIED_RELOAD`、占位标记与 `*.integration.test.ts` 命名）。`npm run test:integration`（以及汇总两层的 `npm run check:full`、CI 全量 `npm test`）运行 9 个真实 MySQL 8 集成测试文件（`*.integration.test.ts`），需要启用 TLS 的 MySQL 8 专用实例及按 [.env.example](.env.example) 配置的开发态 `MYSQL_*`（测试账号须能创建和删除临时 `detent_test_*` 库）。真实 DSH 端到端测试在回环端口启动确定性 Messages SSE、MCP 和测试源。独立盲测与 `order_api` 全生命周期北极星验收仍需要真实模型、真实外部系统与外部保管的未知样本。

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

异步等待需要已迁移的 control 库，运行 `npm run db:migrate -- --domain relay --role control`。配置 `DETENT_MEMORY_DIR` 后，等待期间关闭 Lab 并在原分区恢复同一会话。没有持久记忆时只能重建工作区。跨仓观测通过 `hub` 项目清单及 `DETENT_CONNECTIONS` / `GITLAB_ADDITIONAL_PROJECT_IDS` 登记对应项目。
