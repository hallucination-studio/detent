# Detent 开发与审查规范

本仓库是围绕 **单一 GitLab Repo** 运转、基于 **原版 DeepSeek Harness（DSH，零源码改动）** 的高自主开放式持续交付系统。最高架构准则见 [设计准则](design.md)，全景总纲见 [核心架构总纲](docs/CORE.md)，分模块契约与实测基线见：
- [01 · 单一 GitLab Repo 所见即所得工作面与调度中心](docs/modules/01-gitlab-workspace-ux.md)
- [02 · 极薄入口、双速运行时与物理隔离原版 DSH](docs/modules/02-dsh-isolated-runtime.md)
- [03 · 通用能力 MCP、多维孪生与七重去相关验证](docs/modules/03-capability-mcp-and-oracles.md)
- [04 · 七类副作用原语、被动清算账本与分级授权](docs/modules/04-effect-clearinghouse-and-guards.md)
- [05 · 液态 → 凝胶 → 晶态：可执行自进化与防熵增代谢](docs/modules/05-liquid-to-crystal-evolution.md)
- [MVP · 新架构垂直验收矩阵](docs/MVP.md)
- [实测基线 · `#323 → #324` 实验报告](docs/experiments/323-324-report.md)

## 最高架构准则

> **给原版 DSH 接近无限的隔离工程创造力，让它在任务发生时临时发明程序、实验与解决方案；把安全刀刃从“限制 AI 能写什么语言/组合什么积木”彻底转向“限制现实世界实际发生的副作用、信息流与权力增量”。**

## 核心工程红线

1. **原版 DSH 零源码改动 × 物理隔离释放完整工程能力**：模型循环、上下文压缩、原生子代理委派、Skill 热发现与会话恢复直接使用原版 `@deepseek-ai/dsh-sdk-client`。计算工程池通过**跨平台内核/容器物理隔离**（macOS 开发态 `sandbox-exec` / Linux 生产态 rootless 容器或 MicroVM）开放完整的 `tool-fs`、`tool-fs-search`、`tool-bash` 与本地实验能力；严格隔离宿主机、清算账本、隐藏验收集与生产凭据，禁止以阉割工程工具替代物理隔离。
2. **单一 GitLab Repo 所见即所得 × 零自研工作流编排引擎**：GitLab 原生对象承载全部协作、版本、并发调度（Pipeline / Runner / `resource_group` / Schedule / OIDC）与审计投影。一单支持多个并行交付单元，采用**单写者总览 Note**（不覆写用户原始正文，节流同步深度任务进度）+ **延迟展开讨论串** + **4 类通知预算**，严禁刷屏评论；批准严格区分**代码合入 ≠ 启动作业 ≠ 具体生产副作用**，支持原生强身份动作与服务端全量绑定的短定位码，遵循 CE/EE 能力探测基线。
3. **四原语、七类操作族与三条安全铁律**：底层统一抽象为 `Intent / Change / Grant / Receipt`，失败处置拆分为停止、撤销、补偿、恢复与接受残余后果五类。一切真实副作用收敛为七类基础设施级操作族（`git.propose`、`artifact.publish`、`pointer.switch`、`data.patch`、`infra.apply`、`job.run_bounded`、`external.invoke`）+ 资源所有者契约，并强制叠加**信息流与 Issue 受众密级控制**及 **$\Delta\text{Authority} > 0$ 独立权力审查**。跨权限域任务拆分为独立 DSH Session，杜绝高密级上下文跨人污染。
4. **编排与清算物理分离**：独立维护极简、纯被动、事务一致的**副作用清算账本（`clearinghouse/`）**，仅承载 `Grant`、`BudgetReservation`、`EffectAttempt`、`Receipt` 与签名检查点；强制实现 `RESERVED → PREPARED → MAY_HAVE_APPLIED → CONFIRMED / PROVEN_NO_EFFECT / PARTIAL → CLOSED_WITH_REMAINDER`、原子累计预算守恒、唯一稳定 `effect_id` 与单调 `fencing_epoch`。账本源码严禁出现定时器、DAG 边、“下一步”指针或任何业务领域词；故障严格 fail-closed，与目标侧独立**仅缩权** P0 止血通道解耦。正常批量执行输出聚合回执，所有被跳过、待对账恢复或失败的异常项必须逐项返回脱敏定位引用与原因码。
5. **去相关独立验证与分级授权（T0–T4）**：绝不信任候选者自证。验证平面实施六维差分（V0–V5 降级阶梯，降级同步收紧授权，未观测必标未知）与七重去相关预言机（多粒度守恒、两轮清房盲测、隐藏 Holdout 事故集、验证器 `5/5` 变异自检、反事实极端样本首屏、负向未受影响实证、三类目的微切片）。授权支持单次精确授权（类型 A）、受限探索授权（类型 B）与正向准入的 T3-A 常设滚动授权预算。
6. **液态 → 凝胶 → 晶态自进化代谢**：首次任务脚本默认保持液态（仅存任务分支/隔离归档，配精简结构化索引控制先例读取 Token，绝不直入主干）；满足长期价值评估与维护责任后经 MR 晋级为凝胶（`solutions/` + `evaluations/`），高频稳定任务结晶为无模型确定性 CI 自动化（如容器渐进发布作为 `solutions/release/` 晶态特化方案运行）。**成熟度 ⊥ 权限**，合并入仓绝不自动赋予生产执行权；TTL 到期或契约漂移时先撤销自动推荐资格并保留审计证据。
7. **服务端身份强绑定、反剧本与活文档**：MCP 服务端仅信任入口签发的短期 `BOT_TURN_TOKEN`，异常一律 fail-closed；MCP 仅暴露通用无业务耦合原语，禁止在 Prompt、Skill 或工具描述中编写步骤化剧本；文档仅正向描述当前架构契约与不变量，架构或接口变更在同一提交同步对应文档与本文件。

## 运行与验收契约

- 全量验收前运行 `npm run test:contract`，60 秒内验证 JumpServer 请求与回执、跨授权累计预算、GitLab 并发投影和热会话边界。可选 `-- --live` 仅对已配置的端点发起只读检查。
- `npm run e2e:contract` 复用上述本地契约入口。[统一验收驱动](scripts/e2e/main.ts) 的 `npm run e2e:fast` 在 300 秒内验证恢复、真实灰度与回滚、受限授权和双 Pod 并行交付。`npm run e2e:live` 追加开放交付基准。两者均会操作实测目标和临时 Issue。每个场景最多 30 次 GitLab API 请求，人工操作校验 `DETENT_E2E_HUMAN_TOKEN` 身份。`--resume` 仅复用同一 HEAD 和模式下通过的场景，脱敏状态和报告原子写入 Git 工作树及 Downloads 外的 `0600` 文件。
- `conversation` 按发言人、讨论串和受众绑定 `chat-*` 队列键。对话只能更新自己的状态与讨论串。审批、执行和回执归属独立的 `delivery`，可见交付单元优先决定标签。Issue 锁内正常发布只查找一次总览 Note。
- `parallel-units` 先确认建单对话完成，再并发投递回执与人工评论。验收要求总览 Note 和对话单元标识不变，评论轮次完成时间晚于建单轮次。两轮共用 30 次请求预算。
- `BOT_MODEL_COMPAT` 仅接受 `dashscope`。`hot-chat` 默认推理强度为 `low`，输出上限为 2048 token，默认轮次另给至多 20 秒初始化余量，始终受 `binding.exp` 限制。无活动子代理时首次等待默认最多 2.5 秒，重复等待立即报 `DSH_SPIN_ABORTED`。`read_task_context` 返回模式、已注册工具和可选的受众过滤只读 `task_facts`。
- Detent Engine Repo 维护平台源码、测试和 OCI 镜像构建。GitLab CE/EE 使用引擎仓 `.gitlab-ci.yml` 的 `verify-default` 以 `npm ci --prefer-offline` 校验锁文件，安装后并行运行测试与静态检查及构建，按单调时钟分步计时并汇合两路退出码。`detent-ci` 的 npm 缓存卷只供非受保护 Runner 使用，与 `detent-protected` 物理分离。Vitest 默认使用 4 个 worker。
- 独立 Collaborative Hub Repo 承载 Issue、MR、`trust/` 治理契约和四类演化资产，保持零引擎源码。使用 [`templates/hub/.gitlab-ci.yml`](templates/hub/.gitlab-ci.yml)，MR 和默认分支推送仅运行镜像内的 `verify-hub-repo.js`，无 OIDC、依赖安装或引擎测试。引擎仓可用 [`node scripts/verify-hub-repo.ts <dir>`](scripts/verify-hub-repo.ts) 校验 Hub。
- 两仓五类受保护作业使用 `DETENT_PROTECTED_RUNNER_IMAGE` 和 `artifacts.access: none`。[不可变镜像](docker/protected-runner.Dockerfile) 将生产依赖、`dist/`、`manifest.json`、`package.json` 和 `package-lock.json` 冻结在 `/opt/detent-runner`。Hub 通过镜像内的 `dist/scripts/run-protected-job.js` 调用 `verifyImmutableRunnerImage`，仅核验镜像内的 Node、ABI、包清单、锁文件和编译产物，禁止回退。引擎仓 TS 入口保留源码比对，仅缺少清单且未启用 `DETENT_PROTECTED_IMMUTABLE=1` 时可安装依赖并加载 TS。两仓摘要不符一律拒绝。
- 测试分为无数据库单测、worker 独占复用库、`{ isolated: true }` 新库三层。复用库按迁移签名分组，租约结束后关闭客户端，在单事务内逆外键清空、恢复并核验账本初始行。异常立即淘汰并删库。迁移、审计篡改、锁压力与重叠租约独立建库，套件结束清理池。三个大批量故障注入文件可并行执行。
- 控制面与运行时的结构化诊断仅含 UTC 时间、固定事件与阶段、状态、计数、单调耗时和白名单原因码。未知错误归为 `INTERNAL_ERROR`，禁止输出错误原文、提示、推理、工具参数、路径或凭据。投递失败保留 `inbox.failure=DELIVERY_FAILED`。
- 镜像依赖、编译产物和静态文件分别在生成阶段冻结权限。控制面最终阶段仅修改 `/app` 目录本身，工程池在安装层冻结 `/opt/dsh`。两者默认使用 `USER node`。
- `storage/` 提供中性 MySQL 8 基础设施。生产配置仅取角色专属变量，连接使用 TLS 与严格 UTC 会话。`withAdvisoryLock` 按数据库名与逻辑锁名限定作用域，同一专用连接负责获取和释放锁，锁状态不确定时销毁连接。仅在确认回滚后有界重试锁冲突，提交结果不确定时禁止自动重放。集成测试仅创建和清理本次生成的 `detent_test_*` 库。
- GitLab 控制面使用 `control` 连接池，仅维护 `inbox`、`approval_proposals`、`approval_votes` 三张业务表。各 Pod 默认每 15 秒扫描未领取和租约过期的待办队列，退出时停止扫描并排空投递。队列按数据库时间续租，接管先重放已领取前缀，完成时核对持有者与租约代次。审批按版本与投票人集合复核，漂移先提交失效再拒绝。CLI 默认复用 `control` 池的 MySQL 命名锁实现 `serializeIssue`，无需额外建表。各 Pod 在同一项目和 Issue 的锁内重读、合并和发布总览 Note。
- `DETENT_CONTROL_PROVIDER` 指向默认导出对象或工厂的受信模块。`prepareTurn` 在会话租约内准备 MCP 端点，轮末调用可选的 `finalize` 和本轮 `close`，排空投递后调用提供方的 `close`。`TurnOutcome` 保留 `waiting_approval` 和 `deploying`，仅 `done` 关闭讨论串。
- 目标侧独立 P0 服务 [effects/src/kill-switch-server.ts](effects/src/kill-switch-server.ts) 通过 `npm run start:kill-switch` 启动，仅依赖 `kill_switch` 连接池、`DETENT_KILL_SWITCH_SECRET` 与 `DETENT_SHRINK_ACTIONS`。控制面配置独立止血密钥时复用相同的仅缩权回调。
- `npm run db:migrate -- --role <role> --domain <domain>` 按角色和迁移域部署。控制库应用 `gitlab`、`runtime`，止血库应用 `effects`。[docker/detent.Dockerfile](docker/detent.Dockerfile) 构建控制面、独立 P0 与迁移作业共用的非特权镜像。[docker/dsh-lab.Dockerfile](docker/dsh-lab.Dockerfile) 单独构建 Linux rootless 工程池使用的原版 DSH 镜像。两者均支持构建参数 `NODE_BASE_IMAGE`，默认 `node:24-slim`。
- `EffectClearinghouse` 接收 `MysqlClient` 和至少 32 字节的显式签名密钥。资源域行锁保护预算与围栏，全局审计行锁保护连续序号与 SHA-256 滚动摘要。聚合回执复用已验签且两条链均未变化的检查点。`markMayHaveApplied` 提交结果不确定时禁止发送和中止，保留持久状态供独立核查。
- `readExecutionFacts` 在一次只读事务中核验授权和两条审计链。网关按操作族划分最多 16 项的准备窗口，逐项查验现实、复核止血与授权、持久化发送边界及结算。异常仅回收尚未到达发送边界的同窗 `PREPARED` 项。
- 授权回执按已应用单位计数，资源回执汇总全域。签名 `ChangeCoverage` 按冻结目标计数，跨授权确认必须同时匹配 `effectId`、`targetDigest` 和现场已生效证据。回执已结清且完整覆盖才投影完成。偏好变化、残余、摘要漂移和历史回滚均阻断。
- `pointer.switch` 的可选 `currentStepPercent` 必须与资源契约一致。同版本仅允许从已知流量严格递增。[容器发布](solutions/release/src/batch.ts) 按起止流量绑定切换标识，`rollbackSha` 固定原始恢复锚点。`wave-5 → wave-30 → wave-100` 逐波复核现场 SHA、流量与制品，后续波次复用首次制品回执。
- JumpServer 模板 `job` 与执行 `taskId` 分离。请求传递字符串 `jms_fencing_epoch` 和 `jms_protection_epoch`，按执行 ID 优先查证，回退列表最多 5 页、每页 50 项。轮询与探针共用绝对截止时间。
- 发布验收在注入故障前绑定故障环境与 staging 的 JumpServer 模板。设置任一 `JUMPSERVER_JOB_ID_{DEV,STAGING,PROD}` 时按环境取值，缺项拒绝执行。仅共用模板时设置 `JUMPSERVER_JOB_ID`。报告分别记录 `canaryMs` 和 `wavesMs`。
- 运行时通过 `control` 连接池使用独立的 `runtime` 迁移。每轮 MCP 与 DSH 共用一次 `runExclusive`，退出清空临时目录。按单元、权限域、模式快照依次加锁，续租仅写 `runtime_domains`。轮末仅在摘要变化时校验租约与版本并写一次 `runtime_sessions`，保留原始项目目录名与主、子会话 Zstd 日志。
- `liquid_artifacts` 仅追加，脚本与实证各限 512 KiB。按受众筛选先例时只读标识和最多 2048 字节的索引，授权文件仅在当前轮只读展开。
- 原版 DSH `0.2.3-alpha.4` 的两套配置均禁用桌面提示插件 `deliverable-file-references` 和 `file-reference-local`，保留时间上下文、待办和原生子代理。工程池 `lab-bash` 仅前台执行（`enableRunInBackground: false`），默认 30 秒，显式 `timeoutMs` 上限 600 秒。
- `hot-chat` 的令牌有效期为 120 秒，仅注册 `read_task_context`。`lab` 的令牌有效期为 1800 秒。仅 `lab` 启动 MCP 时必须提供 `verifier`、`gateway` 和 `clearinghouse`。单轮 MCP 通过 `listen.host`、`listen.port` 绑定地址，`listen.publicUrl` 指定 DSH 可达的端点。运行期限受令牌到期时间约束，余量充足时预留关闭时间。
- `verify_effect` 仅接受 `candidate_file_path`、`batch` 二者之一。`reconcile_and_read_receipt` 对整个资源域对账，执行前返回资源视图，执行后以 `receiptScope: 'grant'` 和 `change_digest` 标定当前授权。异常仅投影审计白名单，以 `targetRef` 和 `attemptId` 关联，遵守 `referencePolicy: 'OPAQUE_AUDIT_ONLY'`。
- 临时入口脚本与复现实证须脱敏归档。`archive_liquid_artifact` 要求本次授权回执已结清，未结清返回 `SETTLED_RECEIPT_REQUIRED`。[开放交付基准](scripts/run-live-open-delivery.ts) 由 `npm run bench:live` 启动，脚本调用观测仅用于诊断，宿主补存不计入代理归档。
- `bench:live` 的 Linux rootless 代理可选启用，`DETENT_LAB_PROXY_URL` 和 `DETENT_LAB_TURNS_DIR` 必须成对设置。仅在当前用户独占的目录内原子发布 `0600` 单轮路由，认证字段只存摘要，轮末清理。代理转发保留 `BOT_MODEL_COMPAT=dashscope`。
