# 执行端只兑现被批准的变化

假定实验室里的每个程序都会犯错。即便它能改写自己的提示、加载新插件、运行任意 Shell，仍无法取得生产钥匙。可信端必须能独立回答“谁同意了什么，现场是否仍然匹配，实际发生了什么”。

## observe · 先把只读做实

预授权绑定人、资源、用途、受众和有效期。连接器使用目标侧只读账号或只读副本，限制可达目标、时间窗、行数、字节数、耗时和频率。返回来源、采样时间、覆盖范围与裁剪标记。无法保证物理只读就拒绝。命令名、SQL 首词或 HTTP 方法都不足以证明只读。

> 用跳板机帮我看一下 Kafka 正常不正常。

JumpServer 只读入口在获准资产上获取有界观测。DSH 现场决定看什么。先分清集群可用性与消费进度，核对样本时间、分区副本和消费积压趋势。若跳板机未配置，换看已授权监控，明确哪些节点没核实。若只有一张过期绿图，结论仍是未知。整个回答不需要 `check_kafka`。

| `connectors/` | 不可替代的能力 |
| --- | --- |
| `jumpserver` | 通用资产观测与独立授权执行，读写身份隔离，可用于任意技术栈 |
| `git` | 读代码，按指定基线推分支、提 PR 或 MR |
| `db` | 有界只读查询，按冻结行集和版本做 CAS 修补 |
| `http` | 监控与日志观测，按目的地、内容和配额控制出站 |
| `deploy` | 指针切换、灰度比例和固定回滚锚点 |

新增产品先用现有能力解决。只有出现新的物理权限或原子性要求才扩连接器。模型提供候选数据，连接器不接收任意带权脚本。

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

[RelayStore](../executor/relay/store.ts) 在控制库中按权限域、来源、讨论串、发言人和受众隔离任务。匹配事件时，删除等待项与写入唤醒同事务提交。逾期轮询至少间隔一分钟。接管已接收的唤醒时沿用同一 DSH 消息标识，只有持有有效租约和当前代次的进程可结清。默认修复上限为 3 次提交、同一失败指纹 2 次、总时长 45 分钟。现有 GitLab 文件收件箱仍按单写运行，迁移数据库不会自动启动轮询或切换投递路径。

[独立止血服务](../effects/src/kill-switch-server.ts)只接受签名、范围明确的缩权请求。独立数据库追加保护记录，目标写入口负责执行保护。模型、通道或账本全部离线也能止血。服务不提供解除保护的接口。

## 私人实验室的交付条件

复用 [Seatbelt 与 Linux Rootless 驱动](../runtime/src/isolation/)。工作区、会话目录和临时目录独占可写，受信输入只读。提供 Git、Shell、文件工具和本地实验。宿主控制套接字、生产写凭据、账本与隐藏验收集均不可达。子代理、PTC 和动态 MCP 共享同一物理上限。

默认拒绝任意外网，只放行受限观测入口与 Model Proxy。代理在实验室外注入 `DEEPSEEK_API_KEY`，固定上游、模型、请求类型、预算和有效期，拒绝任意转发。实验室只见短期会话凭据。Linux 使用断网命名空间和两个固定回环转接，macOS 用 Seatbelt 按端口放行。两者在 execve 前重建环境白名单。只读网关的部署契约见 [README](../README.md)。完成实机隔离验收前，不得把真实凭据交给启动环境。

## Step 2 接入契约

### 人和记录

可信通道在 Lab 外以只写一次的文件封存规范化候选、独立讨论串绑定和决定。文件名、类型和正文一起签名。短码只用于定位。项目、权限域、发言人、线程、受众和内部属性来自可信会话。决定人由 GitLab 回读原评论或本机交互终端 UID 给出，必须出现在目标的批准名单中。模型文字不参与卡片拼装。评论可附说明，批准或查证指令须独占正文一行，整条评论只能有一条有效指令。GitLab 创建结果不明时凭独占文件和签名根评论查证，找不到证据不再次创建。

稳定效果标识由资源范围、目标、动作、现场版本和载荷摘要计算。清算的累计预算按资源范围、目标和运营方指定的 `budgetKey` 分组。行修补的变更摘要和尝试摘要还绑定排序后的主键集。修改行集、版本、会话或授权编号不能重置同一组预算。单次额度为冻结行数或一次动作。条件退回使用独立登记动作，额度为一。批次由运营方划定，Lab 无法选择。

### 目标适配入口

每个 `origin` 是运营方预先核准、受 TLS 保护的固定入口。测试允许本机回环 HTTP。禁止重定向、请求自动重试和代理重放。GitLab REST v4、JumpServer v4 和声明式 HTTP 由可信宿主直接连接。各入口的版本条件和查证方式见下文。原有网关继续使用下列契约。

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
| JumpServer | `asset` 和 `action` 绑定固定资产模板，`fields` 只接受枚举或有界整数。目标按结构化参数调用，不拼 Shell。 |
| Git | `base` 是目标分支，`paths` 为可写文件或以 `/`、`/**` 结尾的目录前缀。提交 `{base:完整提交号,files:路径到完整文件内容的映射}`。候选适配器从固定的 `start_sha` 创建新分支并发起 MR。默认前缀为 `detent/`。禁止跟随链接、触及保护分支、强推和合入。 |
| DB | 登记 `keys` 和可选 `values`，候选为主键到新值的映射。目标返回 `{key,version,value}` 行数组。可使用 [registeredRows](../executor/connectors/db.ts) 连接具有字符串主键 id、数值 version、文本 value 的登记表。 |
| HTTP | 固定 `url`、`method`、`quota` 和 `fields`。由登记目的地自身执行幂等和限额检查，其他地址、请求头和字段不可传入。 |
| Deploy | 固定 `artifact` 和 `anchor` 两个 SHA-256。目标回读 `current` 和 `anchor` 的制品与权重，并从实际制品核验 `verified` 哈希集合。普通候选只需 `{weight}`。带 `condition` 的动作仅接收空对象，退路和权重完全来自核实后的锚点。 |

条件动作登记 `source,threshold,windows,windowMs,samples`。可信指标源按 UTC 毫秒对齐，返回从旧到新的 `{source,start,end,samples,complete,value}` 数组。只接受授权之后连续、完整、样本数准确且全部严格高于阈值的最新窗口。窗口变化不改变基线摘要，发送前与目标写入时均重新判定，锚点变化使原批准失效。

### GitLab 候选分支与合并请求

`gitlabMergeRequestTarget` 的授权仅覆盖提出候选。受保护基线由 GitLab 和人另行决定是否合入，执行端绝不更新基线、强推或合入。GitLab 提交接口用完整 `start_sha` 固定父提交，建分支和提交合为一次写入。创建 MR 是第二次写入。发送前复核基线、有效期、围栏和独立止血。预检失败封存零写入证明。预检后基线仍可能移动，止血也可能生效，REST 调用之间没有跨系统事务。MR 验收仅表示请求已打开或已合入，业务状态另查。

同一资源范围使用同一可信宿主和持久目录 `DETENT_CHANGE_DIR/gitlab-targets`。独占文件串行化发送，按用途派生的 HMAC 密钥签名。发送前原子替换围栏并落盘，按效果标识只写一次地记录请求摘要。不可回退目录、跨主机抢锁或清除未决记录。候选命名空间须限制为专用账号写入，禁止非受信用户改分支、伪造回执或通过候选触发有特权的流水线。若提交回执丢失，目标仅在原签名请求、同代围栏、分支头两个标记及发送条件均可核实时补齐缺失的 MR，绝不重发提交。执行端对账仅用 GET，缺少 MR 时保留未知。

### 故障恢复

`reserveAndAcquireEpoch` 可在同一事务里写入首条 PREPARED 尝试。只有成功持久化 MAY_HAVE_APPLIED 的原调用方才能发送一次。过期且仍为 PREPARED 的尝试可在查证时中止。MAY_HAVE_APPLIED 或 PARTIAL 只按原效果标识只读对账。没有终局证据时保留占用。授权登记或卡片投递中断后禁止靠再次投票恢复执行，核查台账后重新预览。当前不提供跨进程自动恢复条件监视、密钥轮换或第三方目标的内置特权脚本。

### Wave B1 原生连接器

执行端从 `DETENT_TARGETS` 读取固定的 `origin`、`policy`、`readKey` 和 `writeKey`。后两项为宿主环境变量名。Hub 中的登记仍须落在宿主授权内。同一资源的所有写请求必须使用同一个可信宿主、持久目录和围栏。执行端先重算计划和版本，核实止血状态，再封存尝试。断线后仅凭只读证据结算。缺少独立业务探针时，写入成功仍显示交付受阻。

- `git` 候选允许 128 个路径，每个文件最多 256 KiB。用 `null` 或 `deleteFiles` 删除已存在的文件。显式列出点文件或隐藏目录，例如 `.gitlab-ci.yml`、`.github/workflows/`。任何层级均禁止 `.git`。自选 `branchName` 必须匹配 `allowedBranchPrefixes`。
- 设置 `GITLAB_OBSERVE_PROJECTS` 后，`observe_gitlab` 用只读身份按受众读取允许的项目编号或完整路径。作业日志保留脱敏后的尾部。合并门禁独立遍历每页 100 个作业，最多十页，缺页时停止。
- `gitlab_ops` 通过 `op` 选定操作。建仓登记 `namespaceId`、`namespacePath` 和 `path`，其他操作登记 `projectId`。初始化用 `defaultBranch`，分支和标签用 `ref`，发版另登记 `tagName`，Webhook 用 `webhookUrl` 和宿主密钥，MR 用 `mrIid`。写入文件遵守 `allowedPaths`。修复默认禁止删除测试、删除 CI 或将 CI 设为允许失败或手动。对存量分支提交时复核分支头并附文件版本，回读核对父提交和双标记。GitLab 提交接口无法保证存量分支的整支原子比较更新。
- `merge_mr` 与人工 Maintainer 共用目标分支。发送前核对两端 SHA、冲突和流水线，PUT 使用源 SHA。若目标在合并窗口前移，回执记录 `CONCURRENT_TARGET_ADVANCE` 和实际第一父提交。请复核合并结果，禁止重发。
- `JUMPSERVER_API_VERSION=v4` 开启权限资产发现与只读探测。只读身份可用 Bearer 或 Access Key 签名。用 `JUMPSERVER_READ_OPERATIONS` 精确匹配命令，或用 `JUMPSERVER_READ_PREFIXES` 授予受限参数范围。KoKo 生产接入请配置 `JUMPSERVER_KOKO_HOST_KEY`，缺少固定公钥时无法认证 SSH 服务端。
- `jumpserver_v4` 固定 `assetIds`、`account`、`fields` 和 `channel`。`job_center` 选 `template_job`、`playbook_job` 或 `command_job`。模板用 `jobTemplateId` 和外部键。仓库作业用 `projectId`、完整 `commitSha` 和 `playbookPath` 或 `command`。`shell` 选 `shell_command`，支持 `koko` 和 `adhoc`。命令中用 `{slot}` 引用枚举或有界整数。资产基线绑定登记范围，运行结果按任务和主机回读。只有部分主机成功时保留剩余额度，禁止整批重跑。
- `http` 登记附加 `http` 对象后直连 REST。填写 `readPath`、`writePath`、`writeMethod`、可选的 `reconcilePath` 和 `idempotencyHeader`。写地址和方法须匹配已授权的 `action.url` 与 `action.method`。读取 JSON 按规范化摘要比对，存在强 ETag 时发送 `If-Match`。没有目标端条件更新时，读写之间仍有竞争窗口。202、回执丢失和含义不明的冲突保留未知。对账地址可包含 `{effectId}`，否则回执须返回匹配的 `effectId`。

### Hub 受保护修订

仅解析固定提交。保留 `observe/` 和 `targets/`。新增目录使用以下约定。

| 路径 | 内容 |
| --- | --- |
| `projects/<id>.yml` | 业务和配置仓编号、项目和环境 Owners、晋级条件、JumpServer 资产与通道、探针。支持 YAML 和 JSON。 |
| `skills/<name>/` | `SKILL.md` 和单层 `scripts/`。每个脚本最多 64 KiB，只读放入对应 Lab。 |
| `capabilities/<system>/` | `http_source`、`http_target`、`jumpserver_target` 清单或 `jumpserver_template` 模板。写入口携带完整 `policy`，仅引用宿主 `*_READ_TOKEN`、`*_WRITE_TOKEN`，禁止内联密钥。 |
| `capabilities/<system>/checks/*.mjs` | 默认导出校验函数。独立 Node 权限进程最多运行 200 毫秒，禁止网络、其他模块和动态代码。异常和非法结果均拒绝。 |

调用方须在采纳修订前，用可信的 GitLab 作者和审批记录调用 `verifyHubEvolution`。冷启动依赖宿主 `bootstrapOwners`。既有项目按上一版项目负责人或启动负责人核准，全局变更和新增项目按上一版根负责人或启动负责人核准。作者、Bot 和本次新添的负责人无法自行授予权限。加载仓库本身不代表批准。显式调用 `evaluateCapabilityCheck` 后，用 `tightenApprovalPolicy` 取审批资格交集和最高人数要求。检查代码不能安装宿主插件或发放执行授权。

### 组合变更、投票与自动授权

对同一分区调用 `prepare('composite', { steps: [{ operation, candidate }, …], businessKey })`，按顺序冻结 2 至 6 个步骤。使用最严格的密级、最早的截止时间、审批人交集和最高人数要求。一个短码对应一份签名预览、一次预算预留和一份包含有序依赖的授权。每步验证资源键、围栏、版本和止血状态，发送前持久化可能生效标记。断线后按原编号查证，已确认步骤不重发，未知、部分完成、目标分支并发前移都会阻止后续写入。最后一步须独立验证业务状态。

`authorizeVote` 在签名审批串中校验不同的人及原始 Note。最后一票才签发授权。原处密级不足时，在 hub 新建机密 Issue，重新验证受众后绑定审批串。原处只给受限提示。投票变化保留最初可批准的时间。执行端在准备、授权及发送前执行适用的能力检查。检查放在 `capabilities/<system>/…/checks/*.mjs`，系统名可为连接器名称、git、gitlab、jms、jumpserver、项目 id 或全局 global。检查只可收紧资格、抬高人数或拒绝。策略委托须显式启用且未被检查加严，仍须领取一次性授权。Lab 没有投票、授权或执行工具。

### 已合入项目的动态入口

`DETENT_GIT_REPO` 和 `GITLAB_WRITE_TOKEN` 同时配置时，从受保护的 hub 固定修订生成登记。执行端信任 GitLab 的合入保护，加载时不自行证明 MR 审核历史。仅允许业务仓和 hub 作为调用项目。应用与配置仓均可提出候选，晋级依据源与目标分支、允许路径、精确 SHA、必需作业和 MR 冲突状态。启用自动晋级后，可为已验证的源分支提出 MR。共享合并时 GitLab 的 PUT 只接受源 SHA，执行端在发送前重读两个头，合并后核对第一父提交。CI 自愈只允许 Bot 自有的失败 MR 分支，按 Case 限制为最多四次、相同失败两次和 45 分钟。

环境更新默认使用 Job Center，巡检默认使用 shell。命令和 Playbook 从固定 GitLab 提交打包。配置 `commitSha` 或 `ref`，默认从 main 解析。需在组合变更中使用尚未合入的树时，非委托仓库作业可通过候选 `commitSha` 冻结已核准的 MR 源提交。模板作业应在 JumpServer 核对绑定资产与版本来源。配置 `probes.<env>` 的来源、路径和预期字段后，`<id>.probe.<env>` 通过已登记来源只读复查新鲜样本，可在候选传入 `version` 核对同名实际字段。

`register_watch` 先查现场，已完成就返回结果，仍在等待时持久登记并在本轮结束后关闭 Lab。GitLab 流水线按项目、编号、ref 或锁定 SHA 唤醒。MR、JumpServer 作业和定时复查由通道轮询，补查错过的流水线终态。唤醒通过 control 库租约领取，重新验证原发言人、受众和讨论串，再在原时间线上签名回复。没有可验证证据时明确保留未知。
