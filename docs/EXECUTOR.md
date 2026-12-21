# 执行端只兑现被批准的变化

假定实验室里的每个程序都会犯错。即便它能改写自己的提示、加载新插件、运行任意 Shell，仍无法取得生产钥匙。可信端必须能独立回答“谁同意了什么，现场是否仍然匹配，实际发生了什么”。

## observe · 先把只读做实

预授权绑定人、资源、用途、受众和有效期。连接器使用目标侧只读账号或只读副本，限制可达目标、时间窗、行数、字节数、耗时和频率。返回来源、采样时间、覆盖范围与裁剪标记。无法保证物理只读就拒绝。命令名、SQL 首词或 HTTP 方法都不足以证明只读。

> 用跳板机帮我看一下 Kafka 正常不正常。

JumpServer 只读入口在获准资产上获取有界观测。DSH 现场决定看什么。先分清集群可用性与消费进度，核对样本时间、分区副本和消费积压趋势。若跳板机未配置，换看已授权监控，明确哪些节点没核实。若只有一张过期绿图，结论仍是未知。整个回答不需要 `check_kafka`。

用 `observe_capabilities` 发现可见资源，用 `observe_resource({resourceKey, adapterId, input})` 请求已登记读取。不同项目的同名适配器必须消歧。`observe_git_read` 读取固定修订，`observe_http` 只访问登记的只读路径。来源缺失、响应截断、样本停滞或冲突时都要说明覆盖缺口。

DSH 和 `run_observe_code` 可直接调用以下四个只读工具。`observe_capabilities` 的 `carriers` 列出当前可见的连接与操作。未声明密级的直连按 `restricted` 处理。每次读取都要核实身份、受众与资源权限，发现操作不授予执行权。

| 工具 | 读取边界 |
| --- | --- |
| `observe_http` | 旧 `source` 只接受 GET、HEAD。指定 `binding` 时，路径和方法必须唯一匹配已登记的固定读操作。POST 另需 `readOnlyPost: true`，可传 `headers` 和 `body`。带资源槽的路径由已绑定的适配器展开。 |
| `observe_cli` | 指定 `binding`、`operation`、`args`，可传 `env`、`stdin`。使用快照时一并提供可见的 `repoSlot` 别名、完整 `commitSha`，可选 `subpath`。若来源已固定修订，提交必须一致。 |
| `observe_sql` | 指定 `binding`、单条 `sql`，可传有序标量数组 `params`。支持 SELECT、SHOW、DESCRIBE、EXPLAIN。内置 MySQL 驱动禁用多语句，在只读事务内执行，完成后回滚并断开。`generic` 必须由宿主提供只读 `sqlRunner`。 |
| `observe_ssh` | 指定 `binding`、`operation`、`command`，可传 `stdin`。直连仅开放 `static-key`。可选 `targetHost` 必须是默认主机或位于 `allowedHosts` 内，使用相同的主机公钥约束。 |

响应先脱敏再按观测预算裁剪。超长对象返回 `_truncated`、脱敏后的 `byteLength`、至多 64 个键和 UTF-8 安全的 `excerpt`。预算放不下空预览时省略数据，保留 `truncated: true`。截断样本不足以确认终态。

## 通用适配器与原子变更

[核心架构](CORE.md)规定 Commit、Authorize、Run、Exchange、Wake 五种原语及各载体的边界。模块的 `meta.carrier` 开放 `http`、`ssh`、`pinned-cli` 及三者的 `pipeline` 组合。产品协议与 SOP 见[双栈预设](../examples/hub-presets/README.md)与 [`adapters/pinned-cli/`](../examples/hub-presets/adapters/pinned-cli/README.md)，静态守卫禁止在执行内核新增厂商分支。

### L1 ConnectionEnvelope

在专用清算库应用 `003_step_outputs.sql`。宿主用 `DETENT_CONNECTIONS_FILE` 读取 YAML 或 JSON 数组，或用优先级更高的 `DETENT_CONNECTIONS` 提供 JSON 数组。每个 binding 唯一。`resolveConnection` 按环境变量名解析独立的读写身份。地址、方法、资源类型、路径模板、查询名、签名配方、注入位置、凭据消费者、SSH 认证模式（`ephemeral` 或 `static-key`）和 `pinned-cli` 绝对路径二进制/子命令/环境变量注入由宿主限定。HTTP 认证配方覆盖 `oauth2-client-credentials`（真实 HTTPS/受许可源 `POST` 换票与 TTL 缓存、令牌自动入脱敏集合）、`mtls`（真实 `node:https` 双向 TLS，`rejectUnauthorized: true`）、`sigv4`（强制 `host` 与 RFC3986 排序查询串）；分页支持 `page`、`cursor` 与 `link`（含 SSRF 源校验与环检测）。`pinned-cli` 通过 `executor/exchange/cli.ts` 以 `shell: false` 与最小环境执行，校验标量参数、拒绝 `\0` 与选项注入、按 30s 默认/300s 上限和 2 MiB 输出上限执行并脱敏。新项目可共用一个连接，项目只能选择获准的资源和操作。

HTTP 连接可通过 `caEnv` 指定 CA 的 PEM 内容或绝对路径。多头认证 `headers` 把每个头映射到独立环境变量，所有值均需脱敏。`oauth2-private-key-jwt` 支持 RS256、ES256，换票结果按有效期提前失效。SigV4 同时签署调用者的内容类型与扩展头。读操作显式开启 `allowTrustedSlashEncoding` 后，资源槽中的斜线编码为 `%2F`，仍然只占一个路径段。连接查询值上限 4096 字节，旧 HTTP 来源保留 256 字符上限。

`sql` 连接必须声明 `dialect`、`host`、`database`、`readUserEnv`、`readPasswordEnv`。可用 `sslCaEnv` 设置受信 CA。数据库端须将账号授权限定在可读的库表内，禁用文件访问和有副作用的例程。`allowedSchemas` 额外限制默认库与显式限定名，遇到无法区分库名的限定符时拒绝。默认端口 3306、超时 15 秒、最多 500 行和 256 KiB，观测端的更小预算优先。

CLI 操作默认严格匹配 `argsTemplate`，开启 `allowVariableArgs` 才接受额外参数。若配置 `allowedArgs`，追加的选项须匹配已登记的标志。只为能在目标侧保证只读的命令及身份开放直连。每次执行使用独立可写的 HOME 和 TMPDIR。`secretFiles` 将环境变量名映射到 `envSecrets` 的凭据别名，生成权限为 `0400` 的文件，结束时清理。HTTP 与 CLI 流水线步骤可通过 `authFromStep` 消费绑定到目标和操作的一次性凭据。CLI 单文件默认取令牌或口令，多文件通过 `secretFileOverrides` 将环境变量名映射到 `token`、`username` 或 `password`。

执行端仓库映射由调用方提供，或显式设置 `DETENT_CLI_REPOS` 为别名到绝对路径的 JSON 对象。观测端另从 `sources.repos` 选择当前受众可见的仓库。

`pinned-cli` 的渲染或流水线步骤可声明 `workdirRepo: { repoSlot: repo, commitSha: ... , subpath: ... }`。对应 L1 操作必须显式配置 `allowRepoSnapshot: true`。执行端用受信资源槽在宿主提供的 `repos` 映射中选仓，只接受完整提交 SHA。可选子目录须留在快照内。每次调用单独检出，移除写权限，退出后清理。宿主应只为可安全读取该仓内容的固定命令开启此项。

每次发送检查 `samePathTemplate`。普通参数可从输入、先前读取或任务结果中取得，按单个路径段编码。字面路径与 `{resource.*}` 必须逐字一致。候选不得覆盖资源槽。跨连接读和固定归档的 `resourceOverride` 只能映射到已有可信槽。凭据仅在出站时注入，短期凭据由指定的下一载体一次性消费。

受保护的适配器只接受 ES 模块。宿主在临时目录内隔离检查导出，同目录的源码与静态元数据一起计入摘要。只导出辅助函数的文件不会登记为操作。

```js
export const meta = { id: 'sample', version: 1, binding: 'svc', resourceType: 'node', carrier: 'http', effect: 'read' };
export const reads = () => [{ id: 'status', operation: 'status', path: '/nodes/{resource.id}' }];
```

`reads`、`reconcileReads`、`healthyReads` 返回具体请求数组。每轮只执行新 ID，直至没有新请求。用 `plan` 冻结基线，`render` 返回数组，或用 `nextStep` 返回 `{ step }` 或 `{ done: true }`。后者先运行 shared，再按 countResource 的每个 item 运行 target，每个作用域最多八步。共享输出和任务号传入各目标，目标间互不共享凭据。批量作业可声明 `perTarget: false`，仅在 shared 发送，按一份回执核对所有主机。每次发送都检查连接上限。凭据句柄留在宿主，模块只看到已签发标记。

`interpret` 和 `reconcile` 返回状态、任务号与核实输出。`verify` 和 `healthy` 返回布尔字段 passed，带新鲜度的核验还必须取得有效时间。观测数据可经 `transform` 处理。

写入端用 `createAdapterTarget` 绑定受保护模块与连接。按目标协议配置版本条件、幂等头、任务编号提取和独立回查。宿主封存与围栏只能约束经过该宿主的请求，原生接口的原子条件仍需单独核实。接收请求后未能确认结果时，按已封存的请求和任务编号查证。业务恢复还需独立的带时间样本和显式核验。

回执签署输出摘要，完整输出随确认状态原子写入尝试记录。

`authorityFromVerifier` 通过 `ApprovalSourceVerifier` 让可信身份源对指定变化、讨论串和决定来源的摘要作出确认，并可核对身份保证级别与受众。`status` 与 `lookupOnly` 始终只读。`advance` 仅对已授权记录查证。`Seals` 支持 `SealBackend`（如 control 库的 `MysqlSealStore`）实现零本地文件 HA 封存，并在记录超出 512 KiB（`DEFAULT_INLINE_LIMIT`）时经 `ArtifactStore` 卸载并验签读取。

## prepare → authorize → commit & verify

**prepare** 由可信端解析目标、规范化载荷、读取当前版本，并在实验室外封存载荷与不可变记录。

```ts
type PreparedChange = Readonly<{
  id: string
  target: string
  operation: string
  payloadDigest: string
  expectedVersion: string
  impact: string
  expiresAt: string
}>
```

可信端从同一份记录直接生成批准预览。首屏写清**要改变什么、最坏会怎样、怎么停或退**，带上范围、未知、到期时间和核验入口。示例为“把 A 版本流量从 5% 调至 30%。最多新增 25 个百分点的请求受影响。可退回已核实的 B 版本”。模型的解释、脚本和卡片截图都不能替代冻结记录。

**authorize** 在服务端查验人类强身份、资源权限和决定来源。一次性授权绑定批准人、记录 ID、目标、操作、载荷摘要、现场版本、影响上限和期限。撤销、改动或过期即失效。合入代码、回复“可以”、工具的 `allowed-once` 都不能替代授权。

条件动作必须事先封闭。例如人可以同时批准“接下来十分钟内，指定指标连续两个完整窗口越线时，最多一次退回指定锚点”。冻结指标来源、阈值、窗口、预算、目标版本和锚点。缺样本、条件未满足或锚点漂移就停。回退也走同一发送边界。

**commit & verify** 只接收可信记录引用。重算载荷摘要，复核身份、授权、期限、实时版本和止血代次。按稳定 `effectId` 登记尝试，原子预留跨授权累计预算，取得单调 `fencingEpoch`。先持久化 `MAY_HAVE_APPLIED`，确认提交后才允许调用连接器。对于直接改变线上状态的数据库、部署和外部调用，目标侧在写入时原子比较版本并拒绝旧围栏和保护代次，消除检查与写入之间的竞态。目标无法兑现这些条件时拒绝执行。

执行端独立回读，按已生效数量结算并签发回执。再由同事用 `observe` 从业务视角验证原目标。回执能证明切了流量，不能证明用户的错误率已经恢复。

## 断线时，先保住事实

| 结论 | 依据与处置 |
| --- | --- |
| `stale` | 授权前提已漂移且未发送。废弃预览，重读现场 |
| `failed` | 有明确拒绝或未生效证明。记录原因，按证据释放未用预算 |
| `unknown` | 发送边界提交不明，或可能已发送但缺少确证。保留占用，仅按稳定标识查证，不重发、不猜测失败 |
| `partial` | 只确认部分生效。逐项列出已生效、残余和未知，禁止整批重跑 |

[清算内核](../clearinghouse/src/ledger.ts)保留授权、预留、尝试、回执与签名检查点。它不主动发请求、不调度业务。批准评论全局只消费一次。策略按前一代次和新摘要推进，签发时核对显式指定的代次。跨范围的资源键有交集时，未决尝试占用该资源。业务键只有在未发送即终止或证明确实未生效后才可复用。

`readFactsSinceCheckpoint` 核对全局计数、最新检查点签名和两条增量链，只返回该检查点以后的事实。它不复验此前每条记录的正文。签发检查点和汇总回执仍会复验完整历史。账本故障时关闭写入口。

[RelayStore](../executor/relay/store.ts) 与 [control-plane.ts](../executor/relay/control-plane.ts) 在 control 库中实现完整的 HA 持久化：按权限域、来源、讨论串、发言人和受众隔离 `watches`（含 `cancelWatch`、`expireWatch`、`listOpenWatches`、`expireOverdueWatches` 与 `enqueueOverdueWatchWakeups`），通过 `MysqlWebhookInbox`（`source`、`last_error`、`FAILED`）、`DeliveryOutbox`（回复/运行中评论/卡片/跨范围 `onCardSettled` 续跑/路由通知）、`ReconcileQueue`（`nextAttemptAt` 与 `expireOverdue`，替代旧内存 `activeReconciles` 定时器）、`SessionWriterLeaseStore`（同事务单调推进 `cases.session_writer_epoch`）、`MysqlSealStore`（实现 `SealBackend`）与 `ScheduleFireStore`（`003_triggers.sql` 的 `schedule_fires` 防多副本重触发）提供跨副本恢复与围栏。`RelayStore` 默认修复上限为 3 次提交（GitLab 协作入口显式覆盖为 4 次）、同一失败指纹 2 次、总时长 45 分钟。旧本地文件 `channels/gitlab/inbox.ts` 已删除（事件 Schema 与 `gitlabEventKey` 移至 `channels/gitlab/events.ts`）。

应用 [005_deliveries.sql](../executor/migrations/005_deliveries.sql) 后，[DeliveryStore](../executor/relay/delivery-store.ts) 在 `case_deliveries` 保留目标、验收条件和最近 64 个不同变更编号，在 `case_delivery_events` 按工程、执行、运行态、业务分层记录来源、时间和证据引用。每层按观测时间、写入时间取最新值。执行、运行态或业务失败会阻塞交付。执行通过仍待验收，业务通过时间须不早于最近执行才能结清。通道自动记录执行回执，其他层由证据提供方通过 `recordEvidence` 写入。

`record_delivery_evidence` 只接受 `engineering`、`runtime`、`business` 三层的样本。每条须附状态、来源和摘要，可附证据引用和观测时间。执行层由可信执行回执写入。`delivery_status` 返回当前任务的目标、验收条件、阶段、变更引用和各层最新事件。模型记录的样本不产生授权。

`findCaseByIdentity` 按任务身份摘要取预算。等待和对账的领取、过期均按权限域和通道筛选。长任务退避间隔最高 300 秒，持续至 `expiresAt`。`MysqlSealStore.withLock` 使用 `UTC_TIMESTAMP(3)`，30 秒租约每 10 秒按持有者令牌续期，结束时等待续租完成再释放。

[独立止血服务](../effects/src/kill-switch-server.ts)只接受签名、范围明确的缩权请求。独立数据库追加保护记录，目标写入口负责执行保护。模型、通道或账本全部离线也能止血。服务不提供解除保护的接口。

## 私人实验室的交付条件

[平台驱动](../runtime/src/isolation/) 仅保留 macOS Seatbelt 和 Linux Rootless。工作区、会话目录和临时目录独占可写。受众可见的关联仓通过 `resolveRepoRemote` 与 `canAccessRepo` 取得只读快照，写入 `context.json` 的 `repoSnapshots`。`executor/lab/workspace.ts` 使用 `RuntimeBridge`、`SessionStore` 和写租约。Zone 2 独立入口 `npm run start:runtime` 通过 stdio JSON-RPC 工作，启动时检查环境白名单。

Model Proxy 在实验室外持有真实模型密钥。macOS 按端口放行，Linux 用断网命名空间和固定回环转接。子代理、PTC 和动态 MCP 共享同一上限。完成实机隔离验收前，不得把真实凭据交给启动环境。

Linux 按项目选择 `labImage`，可用 `DETENT_ALLOWED_LAB_IMAGES` 限定镜像。宿主可设置 `DETENT_DSH_HOST_DIR`，指定无凭据、无路径别名的专用绝对目录，只读挂载到 `/opt/dsh`。其中应安装锁定版本的 `node_modules`。镜像缺少 Node 时，目录还须提供适配目标架构与系统库的 `bin/node`。所需的 Bash、Git 和工程工具由镜像提供。

宿主可调用 [startArtifactProxy](../executor/lab/artifact-proxy.ts)，将私有目录中的 `0600` 套接字路径配置为 `DETENT_ARTIFACT_PROXY_SOCKET`。只向明确列入 `allowedOrigins` 的源发送 GET 和 HEAD，丢弃入站凭据，拒绝重定向和 CONNECT。默认每次 64 MiB、30 秒。Linux 仍使用 `--network=none`，由入口在回环随机端口转接并设置 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY`。要求 CONNECT 的 HTTPS 客户端无法通过此代理下载，需使用支持绝对 URL 请求的只读镜像源。

Linux 的 `labResources` 包含 `cpus`（正数，最高 32）、`memoryMb`（256–65536）和 `pidsLimit`（64–8192）。默认申请 2 CPU、2048 MiB、256 个进程。宿主用 `DETENT_MAX_LAB_CPUS`、`DETENT_MAX_LAB_MEMORY_MB`、`DETENT_MAX_LAB_PIDS` 逐项限制，默认上限依次为 4、4096、512。

## Step 2 接入契约

`channels/im/main.ts` 的 `POST /webhooks/im/approval` 验证签名、交互时效与原讨论绑定。执行模式需要至少 32 字符的 `DETENT_IM_APPROVAL_SECRET`，以及 `DETENT_IM_ALLOWED_APPROVERS` 或 `DETENT_IM_ACCESS_CHECK_URL`。两项身份检查同时配置时均须通过。

普通消息在 `POST /webhooks/im` 通过入站签名验证后，可单行回复“同意 D-1234ABCD”“拒绝 D-1234ABCD”或“查证 D-1234ABCD”。网关需附加 `approvalSignature`，即用审批密钥对规范化的 `{ interactionId, changeId, approverId, decision, timestamp, workspaceId }` 签名，格式为 `sha256=<hex>`。交互编号取消息编号，审批人取发言人，决定分别为 `approve`、`reject`、`inspect`。核对原讨论串和受众。已有投票或授权时拒绝改判。

远端执行端默认核实 GitLab 身份。`DETENT_AUTHORITY_MODE=cli` 使用本机身份，`im` 使用签名交互和独立审批人核对。目录回查还需配置 IM 消息签名密钥。经鉴权的只读 `hubInfo()` 只返回生效修订、项目 ID 和根负责人列表，未加载时返回空。RPC 业务错误只放行明确列出的代码，其他拒绝统一为 `EXECUTOR_REFUSED`。

### 人和记录

可信通道在 Lab 外以签名记录封存规范化候选、独立讨论串绑定和决定。文件名、类型和正文一起签名。短码只用于定位。项目、权限域、发言人、线程、受众和内部属性来自可信会话。决定人由 GitLab 回读原评论或本机交互终端 UID 给出，必须出现在目标的批准名单中。模型文字不参与卡片拼装。评论可附说明，批准或查证指令须独占正文一行，整条评论只能有一条有效指令。GitLab 创建讨论前先在共享 SealBackend 独占登记，无后端时使用本地独占文件。结果不明时仅凭签名根评论恢复，找不到证据不再次创建。

稳定效果标识由资源范围、目标、动作、现场版本和载荷摘要计算。清算的累计预算按资源范围、目标和运营方指定的 `budgetKey` 分组。行修补的变更摘要和尝试摘要还绑定排序后的主键集。修改行集、版本、会话或授权编号不能重置同一组预算。单次额度为冻结行数或一次动作。条件退回使用独立登记动作，额度为一。批次由运营方划定，Lab 无法选择。

### 目标适配入口

每个 `origin` 是运营方预先核准、受 TLS 保护的固定入口。测试允许本机回环 HTTP。默认禁止重定向。仅当 HTTP 连接显式开启 `allowRedirects` 时，GET 或 HEAD 只读请求可跟随至多三跳。跨源目标须列入 `allowedRedirectOrigins`，跨源后清除认证头和客户端身份。禁止请求自动重试和代理重放。GitLab REST v4、JumpServer v4、声明式 HTTP、SSH 与 `pinned-cli` 由可信宿主直接连接。`channels/` 与 `executor/main.ts` 已移除 `gateway()`（`detent-cas-v1`）生产回退（`scripts/lint-guard.ts` 强制拦截），`executor/connectors/target.ts` 中的 `targetHandler` 与 `gateway` 仅保留用于故障注入与安全边界单测。下列契约仅描述单测与历史协议夹具：

| 请求 | 目标负责的事实 |
| --- | --- |
| 只读 `GET /baseline` | 返回 `{contract:"detent-cas-v1",version,state,stop,stopVerified:true}`。现场版本必须随变化更新，不得复用。退路须实测，`stop` 是受众可见说明。条件动作另带最新完整 `metrics`。 |
| 独立写身份 `POST /effects` | 请求体为 [Dispatch](../executor/connectors/target.ts)，`Idempotency-Key` 等于 `effectId`。核实目标、动作、内容、配额、有效期、版本、单调围栏和保护代次。目标在原子边界内变更并留下唯一证据。完成接收只表示可查证。 |
| 只读 `GET /effects/{effectId}` | 按原标识返回 `{effectId,requestDigest,result,applied}`。摘要是按键排序的紧凑 JSON 请求体的 SHA-256。只有 `applied` 且数量为正能确认生效，`rejected` 或 `stale` 必须具有终局零变更证明。查无记录、超时和摘要不符都不释放预算。 |
| 只读 `GET /acceptance/{effectId}` | 用与写入口独立的原问题探针返回 `{effectId,recovered,observedAt}`。时间为 UTC，授权前、超过 60 秒、未来时间、身份不符或未恢复均保持受阻。 |

目标侧可把 [targetHandler](../executor/connectors/target.ts) 挂在独立受信入口的根路径。传入已具备原子守卫的适配器及两把不同的 Bearer 密钥。读取和执行使用不同身份，验收回调必须现场重测。该入口不挂载到 Lab、模型代理或 GitLab Webhook。大型 Git 变更按路径和签名呈现，审批前须按编号核对执行端封存的完整载荷。

[MySQL 目标实现](../executor/connectors/mysql-target.ts) 可作为事务型目标的写入口。用 `applyMigrations(targetClient, 'target', [targetMigration])` 在独立目标库创建围栏和审计表。保护库和该目标库须在同一个 MySQL 8 实例，使用 InnoDB。读写账号分开，都只读保护表。写入在 SERIALIZABLE 事务中锁住保护记录及空范围、资源围栏和实际目标，连同回执一起提交。操作实现只能使用传入的事务连接，严禁在事务回调中发送外部请求。直接改变线上状态的异构目标必须提供等价的原生原子检查，不能拿远端的先读后写代替。目标侧独立验证和部署由资源所有者负责。

| 能力 | 运营方登记内容和候选数据 |
| --- | --- |
| 适配器 | `resourceSlots` 固定资源，`input` 限制候选。任务编号只写一次，按登记的只读步骤查证。 |
| Git | `base` 是目标分支，`paths` 为可写文件或以 `/`、`/**` 结尾的目录前缀。提交 `{base:完整提交号,files:路径到完整文件内容的映射}`（可选 `deleteFiles,branchName,title,summary`）。候选适配器从固定的 `start_sha` 创建新分支并发起带语义标题与签名尾注的 MR。默认前缀为 `detent/`。禁止跟随链接、触及保护分支、强推和合入。 |
| DB | 登记 `keys` 和可选 `values`，候选为主键到新值的映射。目标返回 `{key,version,value}` 行数组。可使用 [registeredRows](../executor/connectors/db.ts) 连接具有字符串主键 id、数值 version、文本 value 的登记表。 |
| HTTP | 固定 `url`、`method`、`quota` 和 `fields`。由登记目的地自身执行幂等和限额检查，其他地址、请求头和字段不可传入。 |
| Deploy | 固定 `artifact` 和 `anchor` 两个 SHA-256。目标回读 `current` 和 `anchor` 的制品与权重，并从实际制品核验 `verified` 哈希集合。普通候选只需 `{weight}`。带 `condition` 的动作仅接收空对象，退路和权重完全来自核实后的锚点。 |

条件动作登记 `source,threshold,windows,windowMs,samples`。可信指标源按 UTC 毫秒对齐，返回从旧到新的 `{source,start,end,samples,complete,value}` 数组。只接受授权之后连续、完整、样本数准确且全部严格高于阈值的最新窗口。窗口变化不改变基线摘要，发送前与目标写入时均重新判定，锚点变化使原批准失效。

### GitLab 候选分支与合并请求

`gitlabMergeRequestTarget` 的授权仅覆盖提出候选。受保护基线由 GitLab 和人另行决定是否合入，执行端绝不更新基线、强推或合入。GitLab 提交接口用完整 `start_sha` 固定父提交，建分支和提交合为一次写入。创建 MR 是第二次写入。发送前复核基线、有效期、围栏和独立止血。预检失败封存零写入证明。预检后基线仍可能移动，止血也可能生效，REST 调用之间没有跨系统事务。MR 验收仅表示请求已打开或已合入，业务状态另查。

同一资源范围使用同一可信宿主和持久目录 `DETENT_CHANGE_DIR/gitlab-targets`。独占文件串行化发送，按用途派生的 HMAC 密钥签名。发送前原子替换围栏并落盘，按效果标识只写一次地记录请求摘要。不可回退目录、跨主机抢锁或清除未决记录。候选命名空间须限制为专用账号写入，禁止非受信用户改分支、伪造回执或通过候选触发有特权的流水线。若提交回执丢失，目标仅在原签名请求、同代围栏、分支头两个标记及发送条件均可核实时补齐缺失的 MR，绝不重发提交。执行端对账仅用 GET，缺少 MR 时保留未知。

### 故障恢复

`reserveAndAcquireEpoch` 可在同一事务里写入首条 PREPARED 尝试。只有成功持久化 MAY_HAVE_APPLIED 的原调用方才能发送一次。过期且仍为 PREPARED 的尝试可在查证时中止。MAY_HAVE_APPLIED 或 PARTIAL 只按原效果标识只读对账。没有终局证据时保留占用。授权登记或卡片投递中断后禁止靠再次投票恢复执行，核查台账后重新预览。当前不提供跨进程自动恢复条件监视、密钥轮换或第三方目标的内置特权脚本。

### 受保护的 hub 修订

[加载器](../executor/hub.ts)读取固定 Git 提交中的根负责人和五个目录。YAML 和 JSON 仅作静态登记，不加载链接、内联凭据或超出 512 KiB（`HUB_FILE_MAX_BYTES`）的文件。宿主的 `DETENT_TARGETS` 仍可登记独立静态目标。动态适配器通过 `synthesizeHubRegistrations` 与 L1 取交集（支持 `http`、`ssh`、`pinned-cli` 并将 `cli://<binary>` 映射为 origin），严格模式拒绝缺失连接与载体不匹配。资源归属按绑定、类型和规范标识检查。跨项目共享需各方显式声明。

| 路径 | 内容 |
| --- | --- |
| `rootOwners.{yaml,yml,json}` | 根负责人列表，或带 `owners` 的对象。 |
| `projects/<id>.{yaml,yml,json}` | 项目和环境 Owners、非数字或数字 VCS `projectId`、晋级策略、可选 `labImage`、`labResources`、`maxWatchTimeoutSeconds` 与 `schedules`（`cron-parser` 校验的定时任务）、资源身份与允许的适配器。 |
| `adapters/<system>/` | 仅 .mjs 纯函数，同目录依赖计入摘要。 |
| `policies/<scope>/` | 仅 .mjs 纯函数，默认导出由 `evaluateHubGovernance` 隔离执行，异常时拒绝。 |
| `audiences/<id>.{yaml,yml,json}` | 受众、密级（`maxClassification`、`includes`、`allowedProjects`、`allowsPersistentExternalHistory`）和投递目的地。观测端已加载策略，会话显式传入 `audiencePolicyId` 后由 `AccessResolver` 核对。已加载策略时未知 ID 被拒绝。IM 以工作区 ID 匹配项目或其仓库 ID，核对宿主 `DETENT_IM_AUDIENCE_POLICY_ID`、项目 `metadata.audiencePolicyId` 和消息 `audiencePolicyId` 指定的上限。 |
| `skills/<name>/` | 带前置元数据的 `SKILL.md` 及安全嵌套的 `templates/`、`references/`、`scripts/`（单文件上限 512 KiB，拒绝软链、`..`、隐藏文件与 `.git`），由 `registerHubSkillProvider` 向对应 Lab 只读挂载。 |

`SKILL.md` 前置元数据可声明 `project: <id>`。增删或同项目修改须由上一版项目负责人或启动负责人核准。未声明、项目不在上一版或变更归属时须全局核准。路由和等待检查优先读取 `trusted.currentHub()`，无生效版本时才从镜像加载并按宿主环境解析 `readTokenEnv`。

调用方须在采纳修订前，用可信的 GitLab 已合入 MR 作者和独立审批人（`listMergedMergeRequestsForCommit` + `getMergeRequestApprovals`）调用 `HubRevisionManager.activate` 与 `verifyHubEvolution`。`channels/executor.ts` 的 `refreshHubRevision()` 在启动、Push Webhook 与定时轮询时实时核验并支持失败 `rollback()`，已移除 `HUB_REVISION_PINNED` 死锁与 `DETENT_HUB_ALLOW_UNVERIFIED_RELOAD` 逃生口。`allowUnverifiedInitial` 仅在首次冷启动（`!this.current`）生效。既有项目按上一版项目负责人或启动负责人核准，全局变更和新增项目按上一版根负责人或启动负责人核准。作者、Bot 和本次新添的负责人无法自行授予权限。

### 原子变更、投票与自动授权

一次 `prepare` 只冻结一个操作。一项确认后，DSH 按手册核对回读、传入已证实的输出和时间，再单独申请下一项。断线只查证。

`authorizeVote` 在签名审批串中校验不同的人及原始 Note。最后一票才签发授权。原处密级不足时，在 hub 新建机密 Issue，重新验证受众后绑定审批串。原处只给受限提示。投票变化保留最初可批准的时间。执行端在准备、授权及发送前执行适用的能力检查。检查放在 `policies/<scope>/**/*.mjs`，作用域可为绑定、适配器、项目或全局 global。检查只可收紧资格、抬高人数或拒绝。适配器 `capabilities` 不可对账，或 `cas` 与 `idempotency` 均为 `none` 时，必须人工审批。策略委托须显式启用且未被检查加严，仍须领取一次性授权。Lab 没有投票、授权或执行工具。

### 已合入项目的动态入口

`DETENT_GIT_REPO` 配合连接配置或 GitLab 写身份启用动态登记。通道读取受保护修订，经 GitLab API 核实已合入 MR 审批后热切换并支持失败回滚。支持非数字 VCS `projectId` slug。GitLab 连接提供完整的 `groups`/`group`/`namespaces`、`delete_hook`、`delete_branch`、`delete_tag`、`retry_job`、`play_job`、`trigger_pipeline`、`cancel_pipeline`、`update_issue`、`update_mr`、`close_mr`、`commit_mrs`、`mr_approvals`、`commit_comment`。作业日志取有界脱敏尾部。内部 Note CI 自愈透传真实 `sourceNoteId`；`dev → main` 自动晋级失败原因（`red`/`conflict`/`advanced`/`stale`/`unverified`/`unknown`/`canceled`/`timeout`）通过 `reportPromotionOutcome` 写回 MR 或提交评论。

受托晋级需在资源上明确开启，且校验两端提交、变更范围、冲突、流水线与必需作业。main 允许 Bot 和人工合入。合并接口只能锁定源 SHA，回读合并提交的第一父提交发现目标前移时，保留 `CONCURRENT_TARGET_ADVANCE` 回执并停止后续部署。

默认更新用 JumpServer `job_center`，巡检走 `shell` 和 KoKo。固定提交归档中的生成文件默认跟随前缀，`generatedAtRoot` 可把入口留在根目录。瞬时任务有编号就封存，`saveTask.ifPresent` 允许尚未产生编号时由后续步骤封存。模板回执丢失时仅按效果标识查找唯一任务。主机别名无法逐一核对数量时保持未知，部分完成记录 `PARTIAL_HOSTS`，禁止整批重跑。

Argo CD 预设既可固定合并 SHA 手动同步，也可只等待自动同步。核对 Application 的实际版本、同步状态、健康和采样时间。应用状态和业务恢复分别取证。由 DSH 传入回读核实的提交和时间，不跟随浮动分支。

`register_watch` 支持 `kind: adapter` 和 `kind: timer`。前者携带资源、适配器、目标标识和输入，先查现场，仍在等待才持久登记。流水线轮询唤醒保留 `onPipelineEvent` 失败日志提取。等待默认 3600 秒，项目 `maxWatchTimeoutSeconds` 可设 60–86400 秒，超出上限的请求按上限登记。`channels/engine.ts` 按 `next_poll_at` 和截止时间筛选，先做现场检查，再处理超时。通用 Webhook（`POST /webhooks/:source`）验证 HMAC-SHA256 / Bearer 后写入 `MysqlWebhookInbox` 并唤醒匹配等待项。唤醒通过 control 库租约领取，重新核实发言人、受众与讨论串。`receipt_status` 只读取执行与交付结果，不能补发写请求。

`register_watches` 接受 2–16 个 `watches`，逐项验权和检查现场，再用一个事务登记未完成项。可选的 `barrier` 由 `groupId` 与 `mode` 组成。`all` 收齐同组结果后唤醒一次，`any` 在首项命中时关闭同组其余等待并唤醒一次。超时记录为未知，分组结果保存在 `barrierResults`。省略分组时各项独立等待。共享讨论串按登记人的身份重新验权。审批结算可在其他等待仍打开时继续，已阻塞的任务保持停止。

通用 Webhook 的 `hmac-sha256` 默认以 `hex` 验证原始正文。选择 `signatureFormat: timestamp-v1` 时，签名头为 `t=<Unix 秒>,v1=<hex>`，支持多个 v1，签名输入为时间戳、英文句点和原始正文字节。`maxSkewSeconds` 默认 300，上限 3600。指定 `timestampHeader` 时，该头须与 t 相同，普通 hex 模式也将该头时间戳和句点纳入签名。通过 `statusPath` 提取状态，`ignoreStatuses` 优先忽略，设置 `terminalStatuses` 后仅名单内状态能关闭等待或唤醒任务。
