# 02 · 极薄入口、双速运行时与物理隔离原版 DSH

本模块定义 `runtime/` 的运行时拓扑、双速调度策略与原版 `@deepseek-ai/dsh-sdk-client` 的物理隔离边界。核心目标是**以物理隔离而非阉割工具守住安全**，同时兼顾日常秒级响应与开放工程创造力。

---

## 一、双速运行时架构

所有用户事件与系统回调由轻量化入口统一验权并路由，按任务性质自动分流至两条物理边界清晰的速度通道：

| 通道 | 承载场景 | 目标首响 / 启动 | 运行形态 | 允许能力 |
| --- | --- | --- | --- | --- |
| **热通道 A · 极速交互与观测** | 日常答疑、日志/指标诊断、流水线排查、历史经验与先例检索、方案草案 | 首响 ≤ 3–5s | 常驻轻量化 DSH 运行时 + 受控只读观测网关 | 不建分支、不启流水线；只读事实查询受发言人与受众双密级、查询成本与出站白名单限制 |
| **热通道 B · 物理隔离工程池** | 写临时分析/修复程序、改业务代码、造测试与故障模拟、执行离线验证、Preview、提业务 MR | 首响 ≤ 8s，≤ 15s 分配隔离环境 | 预热干净基础镜像与依赖缓存、按任务重建隔离边界的计算池 | **完整开放 `tool-fs`、`tool-fs-search`、`tool-bash`、`tool-todo` 与原生子代理**；默认零生产凭据、禁连生产网 |
| **受保护通道（GitLab Runner）** | 独立多维验证、真实资源授权执行、现实对账与签名检查点锚定 | 条件齐备后 ≤ 30–60s 启动 | 受保护默认分支 Runner + OIDC 短期身份 | 独占目标执行通道与清算账本调用权；绝不与不可信候选脚本共享高权执行上下文 |

- **预热复用红线**：热通道 B 仅允许复用干净的基础镜像与只读依赖缓存；**严禁跨任务复用带有历史会话、工作区文件、环境变量或私有数据的运行实例**。
- **进度流式投影**：热通道 B 在长周期多步探索中持续将结构化阶段事件（读取源码、编写脚本、本地测试、触发独立验证）节流上报至 `gitlab/` 单写者总览 Note。

---

## 二、原版 DSH 零改动与开放工程配置（`dsh/lab.patch.yml`）

继续零源码改动嵌入原版 `@deepseek-ai/dsh-sdk-client@0.2.3-alpha.4`（Node `^24.22.3 || >=26.13.1`），充分发挥其原生持久会话、Zstd 恢复、上下文压缩、子代理委派与只读技能发现：

1. **开放工程工具集**：
   - 保持 `tool-fs`（`read` / `write` / `edit` / `apply_patch`）、`tool-fs-search`（`glob` / `grep`）、`tool-bash`、`tool-todo` 与原生子代理工具启用；
   - macOS 和 Linux 启动器均注入 `lab-bash`，默认 `timeoutMs: 30000`，显式超时上限 `maxTimeoutMs: 600000`（600 秒）。`tool-bash` 只在前台执行（`enableRunInBackground: false`）。
   - 两套配置均保留 `time-context`、`tool-todo`、`tool-subagent`、`tool-subagent-control` 和 `tool-subagent-fork`，禁用桌面交付与本地文件引用提示插件 `deliverable-file-references`、`file-reference-local`。
   - 继续关闭宿主机无关或旁路套件：`plugin-manager`、`tool-plugin-manager`、`tool-cordis`、`session-telemetry-otel`、`tool-pwsh`、`tool-jobs`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`schedule`、`tool-schedule`、`goal` 套件、`tool-web`、`tool-ask-user`、`present`、`office-kit`、`tool-agent-team` 与 `mcp-resources`。
2. **指令与技能隔离**：
   - `agent-instructions` 将 `projectRootMarkers` 与 `localInstructionFileCandidates` 置空，仅加载工作区 `cwd/AGENTS.md`（符号链接至发布版精简通用边界契约，反剧本、零单场景提示）；
   - `skill-filesystem` 仅加载只读发布版 `skills/` 目录，支持热发现。
3. **模型与推理透传**：
   - 支持 `deepseek-official` 与 `openai-compatible` 双路由，透传 `BOT_REASONING_EFFORT`、`BOT_MAX_TOKENS`、`BOT_THINKING_FORMAT`、`BOT_MAX_TOKENS_FIELD` 与 `BOT_THINKING_BUDGET_FIELD`。
   - `BOT_MODEL_COMPAT` 可省略，设置时仅接受 `dashscope`。直连 DashScope 域名或显式指定该协议时，代理后仍使用 `qwen` 思考格式、`max_tokens` 和 DeepSeek 推理档位映射。Linux 工程池仅透传校验通过的值。
   - `hot-chat` 默认推理强度为 `low`、输出上限为 2048 token，显式配置优先。`lab` 保留上游默认值。默认热会话从首次 `turn/start` 起最多运行 60 秒，含初始化总计最多 80 秒。显式 `timeoutMs` 覆盖整个调用，所有期限均受 `binding.exp` 限制。
   - `hot-chat` 在无活动子代理时记录 `fruitlessWaits`。首次 `wait_agent` 默认等待上限为 2500 毫秒，工具返回或子代理启动时取消该计时。同轮第二次空等或调用时剩余期限不足 10 秒立即返回 `DSH_SPIN_ABORTED`。诊断分别记录 `harnessInitMs`、`turnMs` 和 `subagentWaitMs`。

---

## 三、跨平台物理隔离契约

当开放 `tool-fs` 与 `tool-bash` 后，安全底线不再依赖“不给工具”，而是依赖**操作系统/虚拟化内核级物理隔离**：

| 环境 | 隔离实现驱动 | 强制物理边界 |
| --- | --- | --- |
| **Linux 生产 / CI** | Rootless 容器（`--read-only` 根文件系统 + 无特权能力 + 独立网络命名空间）/ gVisor / Kata / Firecracker MicroVM | 仅挂载当前任务 `0700` 可写工作区与只读快照/只读液态先例；零宿主机卷、零清算库挂载、零生产网路由、CPU/内存/磁盘/时长硬配额 |
| **macOS 本地开发与实测** | 内核 `sandbox-exec` Seatbelt 约束整个 DSH 运行时与全部 `bash` 子进程 | 默认拒绝一切文件读写与跨进程探测；仅放行当前任务工作区/会话/临时目录可写，放行只读快照与只读液态先例，放行最小系统只读路径（`/`、`/dev`、`/bin`、`/usr`、`/System`、`/Library`、`/opt/homebrew`、`/private/etc`、`/private/var/db/timezone`、`/private/var/db/dyld`、`/private/preboot` 及运行依赖）；内核级拒绝读取清算数据库凭据与签名密钥、隐藏真值与宿主机其他目录 |

Linux 工程池使用 [docker/dsh-lab.Dockerfile](../../docker/dsh-lab.Dockerfile) 构建独立的原版 DSH 镜像。在仓库根目录运行 `docker build -f docker/dsh-lab.Dockerfile -t detent-dsh:0.2.3-alpha.4 .`，将镜像预装到启动器使用的 rootless Docker 守护进程中。工程池与[控制面镜像](../../docker/detent.Dockerfile) 均支持构建参数 `NODE_BASE_IMAGE`，默认 `node:24-slim`。驱动通过当前用户的 `/run/user/<uid>/docker.sock` 核验 rootless 模式，启动时使用 `--pull=never` 与 `--user 0:0`（在 rootless 用户命名空间内映射为宿主机非特权启动者 UID/GID，配合 `--read-only` 与 `--cap-drop=ALL` 保持 `0700` 挂载目录归属一致）。

控制面分别在 `prod-deps`、`builder` 和 `static-assets` 阶段冻结依赖、编译产物与静态资源的权限，最终层只设置 `/app` 目录自身的权限。工程池在安装原版 DSH 的同一层将 `/opt/dsh` 设为只读。两套镜像默认以 `node` 运行。

| 启动器变量 | 用途与默认值 |
| --- | --- |
| `DETENT_LINUX_DOCKER_BIN` | Docker CLI 路径，默认 `/usr/bin/docker` |
| `DETENT_LINUX_DSH_IMAGE` | 预装的工程池镜像，默认 `detent-dsh:0.2.3-alpha.4` |
| `DETENT_LINUX_PROXY_NETWORK` | 仅连接 MCP 与推理代理的内部网络，如 `detent-internal`。驱动核验 `Internal=true`，留空时使用 `--network=none` |

- **白名单 `workerEnv`**：完整替换父进程环境，仅传入运行基础变量、模型网关参数、`BOT_MCP_URL` 与本轮短期 `BOT_TURN_TOKEN`。清算密钥、GitLab 高权令牌、目标管理员凭据绝对禁止进入 Worker 进程环境；启动前核验工作区与会话目录不存在 `.env` 或 `.credentials.yaml`。
- **单轮生命周期**：入口用一次 `runExclusive` 包住 MCP 和 DSH，共用权限为 `0700` 的临时工作区、会话目录和临时文件目录。外层硬超时约束 `session.run()` 并核验 `finishReason`，退出时清理全部临时目录。MySQL 凭据与快照密钥仅留在宿主侧。
- **MySQL 8 租约**：`runtime_units` 固定单元与权限域的绑定。项目、Issue 和权限域共同标识 `runtime_domains` 热行，密级只升不降。两种模式共用租约，同一管理器排队，跨实例冲突返回 `SESSION_LEASE_HELD`。租期默认 45 秒，默认每 10 秒仅续写热行，以数据库时间、持有者和代次为准。
- **原版会话恢复**：`runtime_sessions` 按模式分开。每轮校验清单与摘要，在新会话目录按原始 `project_segment` 还原主、子会话的 `session.v4.jsonl.zstd`，恢复后将工作目录切至本轮路径。轮末仅在明文摘要变化时复核租约、按版本条件写回一次并释放租约。清单与压缩日志默认合计上限 4 MiB。可选 `DETENT_SESSION_ENCRYPTION_KEY` 为 64 位十六进制字符串，AES-256-GCM 将日志与项目、Issue、权限域、模式、会话和版本绑定。

---

运行时通过可选的 `onTiming` 或 `DETENT_TELEMETRY=1` 输出带 UTC 时间戳和白名单原因码的阶段诊断。耗时使用 `performance.now()`，单位毫秒。DSH 统计启动准备、初始化、首个根会话事件、运行、`wait_agent` 累计等待及本轮观测到的活跃子代理数与峰值。会话分别计量租约获取、快照恢复和写回。MCP 在独立的 `timings` 中记录工具总耗时及所有租约校验的累计耗时。诊断仅投影固定字段，禁止写入会话正文、推理、工具参数、原始异常或凭据。

## 四、按权限域拆分多 DSH Session 与短期令牌

1. **一单多权限域会话模型**：
   - 保留单张 Issue 的统一业务视角，但不再把跨越不同数据密级、不同仓库权限域或不同计算环境的任务强行塞入同一个永久 DSH Session；
   - 普通同权限域思考与复核继续交给 DSH 原生子代理；凡涉及**不同项目读权、不同数据密级或不同计算环境**的工作单元，分配独立 DSH Session 与独立隔离工作区，由 GitLab Job 或热通道计算池承载生命周期。
   - 任何跨会话返回中心 Issue 的结果必须经信息流密级校验，禁止低权限会话继承高权限历史上下文。
2. **重要事实脱离 Session 可恢复**：即便清空全部 DSH Session，系统依然能仅凭 GitLab、清算账本、目标系统与签名回执完整还原“已发生什么、已授权什么、哪些未结清、当前能否继续”。
3. **短期作用域 `BOT_TURN_TOKEN`**：每次唤醒由入口签发短期 HMAC 令牌，绑定 `{ projectId, issueIid, unitId, trustDomain, speakerId, speakerUsername, audienceLevel, triggerEventId, eventKind, exp }`，经传输层注入 MCP `Authorization` 头；服务端绝不采信模型参数中的身份声明，异常一律 fail-closed。
   - `hot-chat` 有效期 120 秒，仅注册 `read_task_context`。`lab` 有效期 1800 秒，提供[五个通用 MCP 工具](03-capability-mcp-and-oracles.md)。仅 `lab` 要求同时提供 `verifier`、`gateway` 和 `clearinghouse`，缺项即返回 `LAB_DEPENDENCIES_REQUIRED`。运行时按令牌剩余时间收紧执行期限，余量充足时预留 2 秒关闭时间。过期立即拒绝并返回 `EXPIRED_TURN_TOKEN`。
   - `read_task_context` 返回 `mode` 和实际注册的 `available_tools`。提供方按本轮受众过滤单元、待批提案和观测摘要后传入 `taskFacts`，启动时经 `runtimeTaskFactsSchema` 严格校验并生成只读快照。未提供时省略 `task_facts`。这些事实不授予执行权限。
   - [单轮 MCP 服务](../../runtime/src/mcp-server.ts) 默认监听本机回环地址的动态端口。`listen.host` 和 `listen.port` 指定绑定地址，`listen.publicUrl` 指定容器或代理可达的完整 MCP 地址。控制面提供方的 `prepareTurn` 可返回该端点、额外只读路径和轮末清理函数。
   - 运行遥测将未缓存输入、缓存读写与输出分别计数。未完成轮次从末次 `turn/end` 提取脱敏诊断。[开放交付基准](../../scripts/run-live-open-delivery.ts) 在执行结束后离线分析根会话与子代理事件，分别统计模型重试、失败等待、工具累计时长与并发跨度。
