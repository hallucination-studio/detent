# 执行端如何兑现一次授权

可信端必须独立回答三个问题。请求来自谁，具体批准了什么，目标实际发生了什么。类型、枚举和默认值以[共享契约](../executor/contracts.ts)为准。

## L1 Keyring 留在宿主

`executor/keyring/` 读取 `DETENT_KEYRING_FILE` 或 `DETENT_KEYRING`。`KeyringConfig.services` 中的 `id` 唯一。由宿主配置地址、身份、密级和可用范围。下面的 YAML 可作为文件配置，令牌由宿主环境提供。

```yaml
services:
  - kind: git
    id: code
    provider: gitlab
    origin: https://git.example.org
    readTokenEnv: GITLAB_READ_TOKEN
    writeTokenEnv: GITLAB_WRITE_TOKEN
  - kind: http
    id: delivery
    origin: https://release.example.org
    level: confidential
    read: {kind: bearer, tokenEnv: RELEASE_READ_TOKEN}
    write: {kind: bearer, tokenEnv: RELEASE_WRITE_TOKEN}
```

| 载体 | 宿主限定 | 请求提供 |
| --- | --- | --- |
| `http` | `origin`、读写认证、TLS、拒绝路径和重定向范围 | `method`、`path`，按需传 `query`、`headers`、`body` 或 `multipart` |
| `git` | 提供方、实例、读写令牌、保护分支和工作分支前缀 | `action` 及对应仓库、分支、提交或 MR 信息 |
| `ssh` | 主机、公钥、账号约束和 `auth` | `command` 及获准的主机、资产和账号 |
| `sql` | 数据库、只读身份、TLS、可读范围和结果上限 | `sql` 与可选 `params` |
| `cli` | 绝对路径 `binary`、子命令、环境、可选容器和输出上限 | `args` 与获准的输入，可选冻结目录 `bundle` |

HTTP、SSH 和 CLI 可在 Keyring 绑定 `environment`。省略时网关采用宿主绑定的环境，显式指定其他环境会收到 `ENVIRONMENT_MISMATCH`。`detent services` 与 Lab 上下文按受众公开服务地址、环境、分支范围、可读命令和允许的子命令或数据库范围。自举完成后，上下文还列出可见项目的仓库和环境名称。

HTTP、SSH 和 CLI 服务的 `defaultTimeoutMs` 默认 30000，最大 600000。HTTP 的 `maxResponseBytes` 默认 2 MiB，最多 64 MiB。HTTP 和 Git 保留脱敏错误正文，最多 256 KiB，HTTP 还受服务上限约束。超出时标记 `truncated`。GET 和 HEAD 默认允许最多三次同源重定向，每次校验服务路径范围和拒绝前缀。`allowRedirects: false` 禁止重定向。跨源还须显式设置 `allowRedirects: true` 并配置 `allowedRedirectOrigins`，跳转后不转发身份凭据，也禁止跳回原站。

```sh
detent http delivery POST /input --data-raw @request.txt --content-type text/plain
detent http delivery POST /files --multipart name=report --multipart file=@report.bin\;type=application/octet-stream
detent http delivery GET /report --output report.bin
detent git source api_get --json '{"repo":42,"path":"/repository/archive.tar.gz"}' --output source.tar.gz
detent cli tools --environment prod --env MODE=check --bundle ./input -- plan
```

`--output` 默认请求 Base64，成功保存后返回路径、字节数与 SHA-256。错误响应不会覆盖文件。宿主在编码前检查原始凭据。Lab 可以组装输入和计算摘要，无法自行持有服务身份、约束外部网络，也无法保证批准后仍使用同一份文件。网关负责这些边界。

Git 服务摘要公开 `provider` 和 `apiPathPrefix`。`api_get` 的 `path` 相对于该前缀，默认 GitLab 服务传 `/projects/42/issues`，省略 `/api/v4`。原生工具和 CLI 会给 `projects/42/hooks` 这类相对路径补上开头的 `/`。可指定 `--response-mode auto|json|text|base64`。二进制响应上限为 64 MiB，其他模式为 8 MiB。除 SQL 外，`--environment` 选择治理环境。`cli` 的 `--env` 用于进程变量，其他支持环境的载体可用它作为别名。文本输入与表单值用 `@@` 表示开头的字面量 `@`。

CLI 服务显式设置 `allowBundle: true` 后接收 1 至 256 个文件，解码总量至多 16 MiB。单文件上限 4 MiB，契约中编码后内容还限 4194304 个字符，二进制文件因此至多 3 MiB。禁止链接、空目录、路径穿越和 `.git`。批准卡列出前 32 项，执行使用完整冻结请求。

设置 `containerImage` 后由 `dockerBin`（默认 `/usr/bin/docker`）同步启动本地已有镜像，入口为 `binary`。`containerNetwork` 可选 `none`、`bridge`（默认）或 `host`。目录只读挂到 `/workspace`，环境变量按名称传递。无容器时，文件权限为 0400 或 0500，工作目录优先使用服务的 `cwd`。宿主文件权限无法隔离同一用户。仅为能安全处理不可信目录、已有只读身份的工具开放自动读取。

`push_files` 要求调用方提供 `repo`、`branch`、`baseSha`、`commitMessage` 和 `changes`。每项变更包含 `path` 和 `content`，删除时用 `null`，可另给 `encoding` 和 `mode`。自动执行时基线过期返回 `STALE`，自动读取遇到无效响应返回 `INVALID_RESPONSE`。发送结果不明时只查证，原始错误留在可信端。

SSH 支持 `static-key` 和 `http-minted-ephemeral`。后者按 `issuerServiceId` 找到签发服务，向 `mintPath` 发出 POST，通过 `usernamePath` 与 `passwordPaths` 取临时身份。`maxTtlSeconds` 默认 60，最高 300。例如 JumpServer KoKo 换票在宿主内存中完成。临时口令不得进入 Lab、提案、日志或卡片。

需要在同一身份下隔离资产查询与宿主换票时，HTTP 服务可设 `readPathPrefixes: [/assets]`。GET 和 HEAD 在初次请求和每次重定向时仅允许该路径和其子路径，原有拒绝前缀仍生效。不要为只读服务配置 `write`。宿主使用固定的 `mintPath` 发出换票请求。SSH 可设置 `readCommands: [whoami, uptime]` 取代 `readCommandPrefixes`，按命令原文精确匹配，附加参数也需要审批。两个可选列表留空数组会关闭对应的自动读取，省略字段沿用原行为。

## Lab 可以写到哪里

`executor/lab/workspace.ts` 为当前分区建立私人副本。Linux 和 macOS 使用原版 DSH 的 `workspace-write`，`approval: never` 拒绝提权。工具可写工作区、会话主目录和临时目录。DSH 守护进程独占配置目录 `dsh/` 和历史目录的写权限。上下文提供 `lab.workspace`、`lab.tmpDir` 与 `hub.path`。

- 每个案件只复用自己的 Room 和单会话 Lab。启动时同步受权仓库，向 Lab 提供固定版本的只读快照 `../repos/<alias>`。DSH 自行创建和管理可写副本。
- 记忆按个人或讨论串分区。共享讨论串只交接脱敏的原生会话日志。跨 Pod 保存时，先写入文件和清单，再用 `setCursor` 原子更新会话指针。恢复旧清单时跳过已停用的 `learning/` 条目。
- 优先使用 `labsDir` 或 `DETENT_LABS_DIR`。显式路径指向根目录、`/tmp` 或系统临时目录及其子目录时拒绝启动。默认在持久目录旁创建 `labs`，其中 `memory/.repo-mirrors` 与 `memory` 共用同一位置。缺少安全的持久路径时，依次尝试当前目录和用户主目录下的 `.cache/detent-labs`。
- 启动前解析真实路径。配置、历史、hub、仓库快照、插件、上下文和 `bin/detent` 与任一可写根重叠时拒绝启动。Shell 环境清除 `DSH_HOME`、`DETENT_HISTORY_DIR` 和 `DETENT_ROOM_STORAGE`。
- 预检配置启用 `isolation` 时，macOS 实际执行 Seatbelt 探针，Linux 先测试 Bubblewrap，再尝试 Landlock。探测有超时限制，无法执行沙箱时预检失败。
- 如果 Linux 容器允许用户命名空间但拒绝嵌套挂载 procfs，部署方可以显式设置 `DETENT_BWRAP_EMPTY_PROC=1`。原版 DSH 通过 `sandbox.runnerCommand` 调用 `/usr/bin/bwrap`，仍创建独立 PID 空间，改挂空的只读 `/proc`。依赖 procfs 的工具（如 `ps`）可能无法工作。预检只测试所选运行器。命令启动时如隔离失败或 DSH 的基础挂载参数不匹配，运行器直接退出。上线前在目标节点验证工作区可写、受保护目录拒写和会话命令实际执行。
- `labImage` 和 `labResources` 保留为治理元数据。`DETENT_ALLOWED_LAB_IMAGES` 校验镜像声明。本地驱动不启动项目镜像，资源限额与多租户读隔离由部署环境提供。
- 启动器按白名单清理环境。文件读取、外网与回环开放，可沿用不带认证信息的网络代理。生产凭据、模型密钥和宿主控制接口须置于工作节点可及范围外。
- `model-proxy.ts` 保管上游密钥。Shell 清除模型会话变量。模型代理保留上游 429、503、504 状态，只有 429 和 503 可携带一至四位数字的 `Retry-After`，错误正文不出代理。GitLab 资格检查暂时不可用时，代理返回 503 和 `Retry-After: 1`，未核实资格前不向上游发出请求。
- `detent` 通过会话级 `DETENT_GATEWAY_URL` 和 `DETENT_GATEWAY_TOKEN` 访问网关。中继将本地回环请求转发到 `executor/gateway/` 的 Unix 套接字，会话关闭时销毁连接。

## 从请求到批准卡

`executor/service.ts` 承载可信进程间的 `GatewayService` RPC。Lab 从 `listServices(owner)` 对应的可见摘要选择服务。网关从已验证的会话取得 `owner` 与 `sessionId`，调用 `dispatch(owner, sessionId, request, meta)`。以下两段分别是一次查询的请求和上下文。

```json
{"carrier":"http","serviceId":"delivery","method":"GET","path":"/releases/42"}
```

```json
{"project":"example_app","environment":"prod","summary":"核对发布任务 42 的实际状态"}
```

网关根据实际身份、权限域、受众和副作用判定档位。仅凭 HTTP 方法、SQL 首词、命令前缀或 `readOnly` 无法证明只读。禁止把调用者提供的地址或认证信息当作宿主授权。

- **AUTO** 在已有授权内执行。返回 `status`、`data`、`observedAt`、`taintLevel` 和可选的 `truncated`。样本的采集时间还要从来源核实。
- **DENY** 返回 `reason`，目标零写入。缺少可信身份、越权或无法满足保护条件时停止。
- **GATED** 生成 `ActionProposal`，冻结 `frozenRequest`、`requestDigest`、`policyDigest`、`effectId`、`resourceScope`、`protectionEpoch`、审批资格与期限。`executor/cards.ts` 从可信记录直接展示目标、变化、风险、未知和退路。

SSH 和 CLI 的 `--read-only` 仅接受符合自动读取条件的命令。原本需要审批的命令会返回 `READ_ONLY_NOT_PERMITTED`。确需变更时，按实际意图提交审批。

运行 `detent` 查看帮助，`detent schema git push_files` 可只查看指定动作的参数。用 `--project NAME` 指定 `context.json` 中 `hub.projects` 的治理项目名。仓库编号或路径仅在唯一匹配可见项目时转换为项目名。门禁返回后核对项目、环境、资源范围和审批人数。`awaitingTurnExit: true` 表示本轮结束后才会发布审批卡。独立提案可同轮提交，随后结束本轮，不要在本轮等待或轮询。

`detent_watch` 默认执行一次现场检查。终态直接返回，其余条件交给 `RelayStore`，单项返回 `{ watchId }`。调用方应结束本轮，等待异步唤醒。`waitSeconds` 接受 0 到 120 的整数，默认 0。本轮轮询最多 15 秒，以最早的目标期限为限。有待发审批卡时只做首次检查。

`detent status` 列出当前房间跟踪的可见提案。`detent status D-XXXXXXXX` 查询本会话可见提案的回执。开启共享讨论串时，同会话、同权限域、同项目、同主题、同讨论串且受众和内部属性相同的成员可以查看，只有原发言人可以撤回。尚无回执时返回 `waiting` 或当前房间内的 `canceled`，并附项目、环境与资源范围。若误触门禁，立即执行 `detent cancel D-XXXXXXXX`，确认撤回后再更正。只能撤回本轮尚未绑定、投票或结算的待送审提案。撤回只从本轮送审列表移除该编号，保留冻结记录。审批唤醒带回项目和环境，请按已确认的提案编号回读现场。

内置 `carrier: plan` 固定使用保留服务名 `plan`，无需 Keyring 配置。网关冻结最多 65536 个 UTF-8 字节的方案，批准卡分段展示脱敏全文。人工批准通过原有围栏、发送标记与清算流程生成回执，不调用外部服务，也不刷新变更时间。Lab 可以向 `POST /v1/plan-mode` 提交 `{"active":true}` 收紧权限，请求解除只读限制会收到 403。未配置会话锁时返回 501。配置了网关的 Lab 必须先确认锁定成功，才会开启原生规划态。

与任一 Keyring Git 服务同源的 HTTP 请求一律不能通过 JEV 自动批准。网关按协议、主机和端口比较来源。通道只在发言人或已批方案的审批人属于提案的 `eligibleApprovers` 时调用 JEV。即使模型返回 `allow`，`authorizeAutoReview` 仍须核验 `jev:<principal>` 的前缀和冻结名单中的身份。资格不符时保留人工审批卡。JEV 发送前检查附件解码内容，回复上限为 65536 字节。只有同一提供方才能复用宿主模型名，兼容接口必须指定模型。

`meta.precheck` 和 `meta.reconcile` 仅用于门禁请求，方案与 AUTO 请求不接受这两个字段。每次回读须显式指定可见的 `serviceId`、匹配的 `carrier`（HTTP 或 Git）和 `path`，不跟随重定向。预检核对 JSON 全文或 `jsonPointer` 指向的值，可指定 `expectedValue` 和 `expectedEtag`。查证时 `matchPointer` 与 `matchValue` 必须成对，可单独判定成功。否则须给出互不重叠的 `successValues` 或 `failureValues`，与 `statusPointer` 指向的值或整个响应比较。

参数错误返回 HTTP 400 和 `issues`。网关拒绝保留 `DENY / denied / reason`，可附 `issues`。按 `path` 区分 `request`、`meta.precheck` 和 `meta.reconcile`，按 `code` 定位原因。可见服务载体不符时给出 `expectedCarrier` 和 `providedCarrier`。回读服务不存在或不可见时统一返回 `AUDIENCE_DENIED`。预检失败只报告类别和适用的 HTTP `status`，不返回响应正文、比较值或原始错误。

预读不能保证随后写入时版本仍一致。使用目标原生的条件写入、幂等与可核实状态，如实保留无法确认的范围。

门禁写入优先用显式幂等键去重，其次使用请求与基线摘要。两者均缺失时，效果绑定提案编号。同一提案的回执丢失只能查证。自动写入仍受止血与账本可用性约束，未指定幂等键时，发送前失败或目标明确拒绝且未生效才可重试。

## 谁能让请求生效

`DETENT_AUTHORITY_MODE=auto` 按提案所属通道核验，允许同时启用 GitLab、IM 与显式开启的本机 CLI。无人值守提案优先使用绑定的 GitLab 审批位置，IM 串使用已配置的 IM 签名验证。未配置对应身份时拒绝授权。固定单一来源可指定 `gitlab`、`im` 或 `cli`。

1. **人类决定。** 可信通道把提案绑定到原讨论串与根消息。执行端独立核实决定来源、审批人强身份和受众，对照 `eligibleApprovers` 与 `minApprovers` 去重记票。`authorizeVote` 达到票数才签发 `grantId`。短码只定位提案。达到票数前，可信通道核验拒绝者后调用 `rejectVote`（也可通过经执行端认证的 `POST /proposals/:id/reject` 提交 `{"approver":"…"}`）。拒绝与授权共用投票锁，拒绝后人类和策略均无法授权。
2. **显式委托。** 仅对生效 `governance.yaml` 中明确的 `autoApprove` 规则调用 `authorizeByPolicy`。例如 `gitlab_mr_merge` 约束项目、仓库、源分支、目标分支、流水线、必需作业和允许路径。独立核对实际 SHA、冲突与检查结果。`http_rule` 限定服务、方法与路径前缀，默认要求预检。工作分支原有 `AUTO` 分类优先。自动授权仍在 `GATED` 内，授权和发送前分别实时复核规则。默认由网关在本次调用中完成授权和执行，直接返回 `autoApproved: true` 和 `receipt`。需要人工批准的提案在本轮结束后直接生成批准卡。
3. **执行一次。** `commit(id, grantId)` 只接收冻结记录引用与一次性授权。复核摘要、期限、基线、预算、围栏和止血代次。先持久化发送边界，确认后才允许发出请求。模型、Lab 脚本、复制的卡片和历史会话都不能代投票或直接消费授权。

## 回执和断线查证

`ExecutionReceipt` 关联 `proposalId`、`effectId`、`requestDigest`、`executedAt` 以及 `appliedCount` 与 `totalCount`。用 `receipt(id)` 读取回执，用 `reconcile(effectId)` 对原尝试做只读查证。回执缺失时禁止推断未发送。

| 状态 | 处置 |
| --- | --- |
| `waiting` | 等待可核验结果，保留原标识。 |
| `stale` | 前提漂移，重读现场并重新预览。 |
| `failed` | 报告已证实的失败，按实际结果结算。 |
| `unknown` | 保留占用，仅查证，禁止重发。 |
| `partial` | 分列已生效、未生效与未知项，禁止整批重跑。 |
| `confirmed` | 记录执行事实，另取变更后的业务样本。 |

控制、清算和止血各使用一份初始 SQL，见[启动与迁移](../README.md)。[账本](../clearinghouse/src/)被动记录授权、预留、尝试、回执和检查点。它不主动访问目标。[止血服务](../effects/src/kill-switch-server.ts)独立接受签名缩权请求，写入口必须执行保护。账本不可用或提交不明时停止写入。

审批结算后，通道把真实回执放进 `APPROVAL_SETTLED` 唤醒。重新核实身份和受众后，由[同事](COLLEAGUE.md)读回版本、运行状态与原问题样本。执行确认和业务恢复分别报告。
