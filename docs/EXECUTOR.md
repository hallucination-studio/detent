# 执行端只兑现被批准的变化

假定实验室里的每个程序都会犯错。即便它能改写自己的提示、加载新插件、运行任意 Shell，仍无法取得生产钥匙。可信端必须能独立回答“谁同意了什么，现场是否仍然匹配，实际发生了什么”。

## observe · 先把只读做实

预授权绑定人、资源、用途、受众和有效期。连接器使用目标侧只读账号或只读副本，限制可达目标、时间窗、行数、字节数、耗时和频率。返回来源、采样时间、覆盖范围与裁剪标记。无法保证物理只读就拒绝。命令名、SQL 首词或 HTTP 方法都不足以证明只读。

> 用跳板机帮我看一下 Kafka 正常不正常。

JumpServer 只读入口在获准资产上获取有界观测。DSH 现场决定看什么。先分清集群可用性与消费进度，核对样本时间、分区副本和消费积压趋势。若跳板机未配置，换看已授权监控，明确哪些节点没核实。若只有一张过期绿图，结论仍是未知。整个回答不需要 `check_kafka`。

用 `observe_capabilities` 发现可见资源与计划模板，以 `observe_resource({resourceKey, adapterId, input})` 请求已登记读取，以 `observe_plan` / `prepare_plan` 发现并实例化 `hub/plans/*.yaml` 模板。不同项目的同名适配器必须消歧。`observe_git_read` 读取固定修订，`observe_http` 只访问登记的只读路径。来源缺失、响应截断、样本停滞或冲突时都要说明覆盖缺口。

## 通用适配器与组合步骤

[核心架构](CORE.md)规定 Commit、Authorize、Run、Exchange、Wake 五种原语及 `http`、`ssh`、`git`、`pinned-cli` 四类载体的边界。清单的 `carrier` 开放 `http`、`ssh`、`pinned-cli` 及三者的 `pipeline` 组合。产品协议与 SOP 见[双栈预设](../examples/hub-presets/README.md)与 [`adapters/pinned-cli/`](../examples/hub-presets/adapters/pinned-cli/README.md)，静态守卫禁止在执行内核新增厂商分支。

### L1 ConnectionEnvelope

在专用清算库应用 `003_step_outputs.sql`。宿主用 `DETENT_CONNECTIONS_FILE` 读取 YAML 或 JSON 数组，或用优先级更高的 `DETENT_CONNECTIONS` 提供 JSON 数组。每个 binding 唯一。`resolveConnection` 按环境变量名解析独立的读写身份。地址、方法、资源类型、路径模板、查询名、签名配方、注入位置、凭据消费者、SSH 认证模式（`ephemeral` 或 `static-key`）和 `pinned-cli` 绝对路径二进制/子命令/环境变量注入由宿主限定。HTTP 认证配方覆盖 `oauth2-client-credentials`（真实 HTTPS/受许可源 `POST` 换票与 TTL 缓存、令牌自动入脱敏集合）、`mtls`（真实 `node:https` 双向 TLS，`rejectUnauthorized: true`）、`sigv4`（强制 `host` 与 RFC3986 排序查询串）；分页支持 `page`、`cursor` 与 `link`（含 SSRF 源校验与环检测）。`pinned-cli` 通过 `executor/exchange/cli.ts` 以 `shell: false` 与最小环境执行，校验标量参数、拒绝 `\0` 与选项注入、按 30s 默认/300s 上限和 2 MiB 输出上限执行并脱敏。新项目可共用一个连接，项目只能选择获准的资源和操作。

注册和发送都检查 `samePathTemplate`。普通参数可从输入、先前读取或任务结果中取得，按单个路径段编码。字面路径与 `{resource.*}` 必须逐字一致。候选不得覆盖资源槽。跨连接读和固定归档的 `resourceOverride` 只能映射到已有可信槽。凭据仅在出站时注入，短期凭据由指定的下一载体一次性消费。

受保护的清单由 `parseAdapterManifest` 读取。以下示例从宿主指定的连接获取一个已登记资源的样本。

```yaml
id: inspect
version: 1
binding: metrics
carrier: http
effect: read
resourceType: service
level: internal
reads:
  - id: current
    operation: sample
    path: "/services/{resource.id}/status"
freshness:
  sampleTimePath: /timestamp
  maxStalenessSeconds: 120
```

宿主的 `operations` 中须为 `sample` 登记相同的资源类型、路径模板、`GET` 与 `read`。资源标识取自可信配置的 `resourceSlots.id`。调用者的参数和模块返回值都不能覆盖它。可选的 `.mjs` 函数在限时（默认 300ms、上限 5000ms）、默认 2 MiB 输出上限、空环境的 Node 子进程内处理冻结的 JSON。连接器 `bounds.timeoutMs` 默认 30000ms、上限 300000ms。此处的权限限制与实验室物理隔离分别验收。临时凭据只在载体之间通过一次性句柄传递。观察结果记录来源、样本时间、过期和裁剪情况。

写入端用 `createAdapterTarget` 绑定受保护清单与连接。按目标协议配置版本条件、幂等头、任务编号提取和独立回查。宿主封存与围栏只能约束经过该宿主的请求，原生接口的原子条件仍需单独核实。接收请求后未能确认结果时，按已封存的请求和任务编号查证。业务恢复还需独立的带时间样本和显式核验。

组合变更按零起始序号引用已确认的前序步骤。例如 `{"$fromStep":{"stepOrdinal":0,"outputPath":"/revision","type":"git-commit"}}` 读取核实过的版本，`{"$runtimeFact":{"stepOrdinal":1,"field":"dispatchedAt"}}` 读取账本进入可能已发送状态的时间。它不能证明目标已经收到了请求。模板与前序步骤的稳定标识共同决定本步的操作标识，同一计划可用于不同基线，首次解析时封存实际载荷与现场基线，回查时必须复用。回执只签署输出摘要，完整输出随确认状态原子写入尝试记录。

`authorityFromVerifier` 通过 `ApprovalSourceVerifier` 让可信身份源对指定变化、讨论串和决定来源的摘要作出确认，并可核对身份保证级别与受众。`status` 与 `lookupOnly` 始终只读。`advance`（及 `channels/executor.ts` 的 `reconcile(executor, id)`）对已授权记录执行对账并在组合步骤前序已确认时立即派发下一步，即使 `.composite` 封存尚未建立也能续推。`canAutoApprove` 支持按所有子步骤均允许委托且策略检查全部通过来核验组合委托。`Seals` 支持 `SealBackend`（如 control 库的 `MysqlSealStore`）实现零本地文件 HA 封存，并在记录超出 512 KiB（`DEFAULT_INLINE_LIMIT`）时经 `ArtifactStore` 卸载并验签读取。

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

[清算内核](../clearinghouse/src/ledger.ts)保留授权、预留、尝试、回执与签名检查点。它不主动发请求、不调度业务。复合授权按序号核对动作与目标，依赖步骤必须已确认。批准评论全局只消费一次。策略按前一代次和新摘要推进，签发时核对显式指定的代次。跨范围的资源键有交集时，未决尝试占用该资源。业务键只有在未发送即终止或证明确实未生效后才可复用。

`readFactsSinceCheckpoint` 核对全局计数、最新检查点签名和两条增量链，只返回该检查点以后的事实。它不复验此前每条记录的正文。签发检查点和汇总回执仍会复验完整历史。账本故障时关闭写入口。

[RelayStore](../executor/relay/store.ts) 与 [control-plane.ts](../executor/relay/control-plane.ts) 在 control 库中实现完整的 HA 持久化：按权限域、来源、讨论串、发言人和受众隔离 `watches`（含 `cancelWatch`、`expireWatch`、`listOpenWatches`、`expireOverdueWatches` 与 `enqueueOverdueWatchWakeups`），通过 `MysqlWebhookInbox`（`source`、`last_error`、`FAILED`）、`DeliveryOutbox`（回复/运行中评论/卡片/跨范围 `onCardSettled` 续跑/路由通知）、`ReconcileQueue`（`nextAttemptAt` 与 `expireOverdue`，替代旧内存 `activeReconciles` 定时器）、`SessionWriterLeaseStore`（同事务单调推进 `cases.session_writer_epoch`）、`MysqlSealStore`（实现 `SealBackend`）与 `ScheduleFireStore`（`003_triggers.sql` 的 `schedule_fires` 防多副本重触发）提供跨副本恢复与围栏。`RelayStore` 默认修复上限为 3 次提交（GitLab 协作入口显式覆盖为 4 次）、同一失败指纹 2 次、总时长 45 分钟。旧本地文件 `channels/gitlab/inbox.ts` 已删除（事件 Schema 与 `gitlabEventKey` 移至 `channels/gitlab/events.ts`）。

[独立止血服务](../effects/src/kill-switch-server.ts)只接受签名、范围明确的缩权请求。独立数据库追加保护记录，目标写入口负责执行保护。模型、通道或账本全部离线也能止血。服务不提供解除保护的接口。

## 私人实验室的交付条件

复用 [Seatbelt 与 Linux Rootless 两个平台驱动](../runtime/src/isolation/)（已删除旧的 4 个占位驱动）。工作区、会话目录和临时目录独占可写，受信输入只读；`hub` 项目登记的 `labImage`（经校验的 OCI 引用）可在 `linux-rootless` 上按项目切换工具链镜像。受众可见的关联仓通过通用 Git 克隆/抓取（`resolveRepoRemote` 与 `canAccessRepo`，与 GitLab 解耦）同步为 `../repos/<alias>` 只读快照并写入 `context.json` 的 `repoSnapshots`。`executor/lab/workspace.ts` 接入 `ExecutionSshService`、`MuxSession`、`RuntimeBridge`、`SessionStore` 与 `SessionWriterLeaseStore`（`executionMode: 'direct' | 'ssh-helper'`）。Zone 2 独立进程 `runtime/src/runtime/main.ts`（`npm run start:runtime`）以 stdio JSON-RPC 运行并强制 `assertZeroExternalSecrets` 环境白名单。宿主控制套接字、生产写凭据、账本与隐藏验收集均不可达。子代理、PTC 和动态 MCP 共享同一物理上限。

默认拒绝任意外网，只放行受限观测入口与 Model Proxy。代理在实验室外注入 `DEEPSEEK_API_KEY`，固定上游、模型、请求类型、预算和有效期，拒绝任意转发。实验室只见短期会话凭据。Linux 使用断网命名空间和两个固定回环转接，macOS 用 Seatbelt 按端口放行。两者在 execve 前重建环境白名单。只读网关的部署契约见 [README](../README.md)。完成实机隔离验收前，不得把真实凭据交给启动环境。

## Step 2 接入契约

### 人和记录

可信通道在 Lab 外以只写一次的文件封存规范化候选、独立讨论串绑定和决定。文件名、类型和正文一起签名。短码只用于定位。项目、权限域、发言人、线程、受众和内部属性来自可信会话。决定人由 GitLab 回读原评论或本机交互终端 UID 给出，必须出现在目标的批准名单中。模型文字不参与卡片拼装。评论可附说明，批准或查证指令须独占正文一行，整条评论只能有一条有效指令。GitLab 创建结果不明时凭独占文件和签名根评论查证，找不到证据不再次创建。

稳定效果标识由资源范围、目标、动作、现场版本和载荷摘要计算。清算的累计预算按资源范围、目标和运营方指定的 `budgetKey` 分组。行修补的变更摘要和尝试摘要还绑定排序后的主键集。修改行集、版本、会话或授权编号不能重置同一组预算。单次额度为冻结行数或一次动作。条件退回使用独立登记动作，额度为一。批次由运营方划定，Lab 无法选择。

### 目标适配入口

每个 `origin` 是运营方预先核准、受 TLS 保护的固定入口。测试允许本机回环 HTTP。禁止重定向、请求自动重试和代理重放。GitLab REST v4、JumpServer v4、声明式 HTTP、SSH 与 `pinned-cli` 由可信宿主直接连接。`channels/` 与 `executor/main.ts` 已移除 `gateway()`（`detent-cas-v1`）生产回退（`scripts/lint-guard.ts` 强制拦截），`executor/connectors/target.ts` 中的 `targetHandler` 与 `gateway` 仅保留用于故障注入与安全边界单测。下列契约仅描述单测与历史协议夹具：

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

[加载器](../executor/hub.ts)只读固定 Git 提交中的六个目录，不加载链接、内联凭据或超出 512 KiB（`HUB_FILE_MAX_BYTES`）的文件。宿主的 `DETENT_TARGETS` 仍可登记独立静态目标。动态适配器通过 `synthesizeHubRegistrations` 与 L1 取交集（支持 `http`、`ssh`、`pinned-cli` 并将 `cli://<binary>` 映射为 origin），严格模式拒绝缺失连接与载体不匹配。资源归属按绑定、类型和规范标识检查。跨项目共享需各方显式声明。

| 路径 | 内容 |
| --- | --- |
| `projects/<id>.yaml` | 项目和环境 Owners、非数字或数字 VCS `projectId`、晋级策略、可选 `labImage`（OCI 引用）与 `schedules`（`cron-parser` 校验的定时任务）、资源身份与允许的适配器。 |
| `adapters/<system>/` | 清单和同目录纯函数模块。摘要覆盖两者，变更后须重新核准。 |
| `policies/` | 声明式审批规则（`environments`、`allowedPaths`、`blockedPaths`、`delegation`、`timeWindows`、`effect`）和 `<scope>/checks/*.mjs`。由 `evaluateHubGovernance` 统一执行，只收紧不放松，异常时拒绝。 |
| `plans/<id>.yaml` | 有序操作与候选模板（含 `params`、`businessKey`、`level`、`scopes`）。经 `observe_plan` 与 `prepare_plan`（`buildCompositeFromPlan`）校验并提交为组合变更，计划文件本身不触发执行。 |
| `audiences/<id>.yaml` | 受众、密级（`maxClassification`、`includes`、`allowedProjects`、`allowsPersistentExternalHistory`）和投递目的地。经 `AccessResolver` 强制校验，未知策略 fail-closed，出站前重新核实。 |
| `skills/<name>/` | 带前置元数据的 `SKILL.md` 及安全嵌套的 `templates/`、`references/`、`scripts/`（单文件上限 512 KiB，拒绝软链、`..`、隐藏文件与 `.git`），由 `registerHubSkillProvider` 向对应 Lab 只读挂载。 |

调用方须在采纳修订前，用可信的 GitLab 已合入 MR 作者和独立审批人（`listMergedMergeRequestsForCommit` + `getMergeRequestApprovals`）调用 `HubRevisionManager.activate` 与 `verifyHubEvolution`。`channels/executor.ts` 的 `refreshHubRevision()` 在启动、Push Webhook 与定时轮询时实时核验并支持失败 `rollback()`，已移除 `HUB_REVISION_PINNED` 死锁与 `DETENT_HUB_ALLOW_UNVERIFIED_RELOAD` 逃生口。`allowUnverifiedInitial` 仅在首次冷启动（`!this.current`）生效。既有项目按上一版项目负责人或启动负责人核准，全局变更和新增项目按上一版根负责人或启动负责人核准。作者、Bot 和本次新添的负责人无法自行授予权限。

### 组合变更、投票与自动授权

对同一分区调用 `prepare('composite', { steps: [{ operation, candidate }, …], businessKey })`，按顺序冻结 2 至 6 个步骤。使用最严格的密级、最早的截止时间、审批人交集和最高人数要求。一个短码对应一份签名预览、一次预算预留和一份包含有序依赖的授权。每步验证资源键、围栏、版本和止血状态，发送前持久化可能生效标记。断线后按原编号查证，已确认步骤不重发，未知、部分完成、目标分支并发前移都会阻止后续写入。最后一步须独立验证业务状态。

`authorizeVote` 在签名审批串中校验不同的人及原始 Note。最后一票才签发授权。原处密级不足时，在 hub 新建机密 Issue，重新验证受众后绑定审批串。原处只给受限提示。投票变化保留最初可批准的时间。执行端在准备、授权及发送前执行适用的能力检查。检查放在 `policies/<scope>/checks/*.mjs`，作用域可为绑定、适配器、项目或全局 global。检查只可收紧资格、抬高人数或拒绝。策略委托须显式启用且未被检查加严，仍须领取一次性授权。Lab 没有投票、授权或执行工具。

### 已合入项目的动态入口

`DETENT_GIT_REPO` 配合连接配置或 GitLab 写身份启用动态登记。通道读取受保护修订，经 GitLab API 核实已合入 MR 审批后热切换并支持失败回滚。支持非数字 VCS `projectId` slug。GitLab 连接提供完整的 `groups`/`group`/`namespaces`、`delete_hook`、`delete_branch`、`delete_tag`、`retry_job`、`play_job`、`trigger_pipeline`、`cancel_pipeline`、`update_issue`、`update_mr`、`close_mr`、`commit_mrs`、`mr_approvals`、`commit_comment`。作业日志取有界脱敏尾部。内部 Note CI 自愈透传真实 `sourceNoteId`；`dev → main` 自动晋级失败原因（`red`/`conflict`/`advanced`/`stale`/`unverified`/`unknown`/`canceled`/`timeout`）通过 `reportPromotionOutcome` 写回 MR 或提交评论。

受托晋级需在资源上明确开启，且校验两端提交、变更范围、冲突、流水线与必需作业。main 允许 Bot 和人工合入。合并接口只能锁定源 SHA，回读合并提交的第一父提交发现目标前移时，保留 `CONCURRENT_TARGET_ADVANCE` 回执并停止后续部署。

默认更新用 JumpServer `job_center`，巡检走 `shell` 和 KoKo。固定提交归档中的生成文件默认跟随前缀，`generatedAtRoot` 可把入口留在根目录。瞬时任务有编号就封存，`saveTask.ifPresent` 允许尚未产生编号时由后续步骤封存。模板回执丢失时仅按效果标识查找唯一任务。主机别名无法逐一核对数量时保持未知，部分完成记录 `PARTIAL_HOSTS`，禁止整批重跑。

Argo CD 预设既可固定合并 SHA 手动同步，也可只等待自动同步。核对 Application 的实际版本、同步状态、健康和采样时间。应用状态和业务恢复分别取证。两套计划都用 `$fromStep` 传递核实后的提交，用 `$runtimeFact` 限定样本时间，不跟随浮动分支。

`register_watch` 支持 `kind: adapter` 和 `kind: timer`。前者携带资源、适配器、目标标识和输入，先查现场，仍在等待才持久登记；流水线轮询唤醒保留 `onPipelineEvent` 失败日志提取。`relay.ts` 周期性执行 `expireOverdueWatches` 与 `enqueueOverdueWatchWakeups`。通用 Webhook（`POST /webhooks/:source`）验证 HMAC-SHA256 / Bearer 后写入 `MysqlWebhookInbox` 并唤醒匹配等待项。唤醒通过 control 库租约领取，重新核实发言人、受众与讨论串。`receipt_status` 只读取执行与交付结果，不能补发写请求。
