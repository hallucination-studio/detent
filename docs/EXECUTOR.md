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
| `sql` | 数据库、只读身份、可读范围和结果上限 | `sql` 与可选 `params` |
| `cli` | 宿主绝对路径 `binary`、子命令、环境和输出上限 | `args` 与获准的输入 |

SSH 支持 `static-key` 和 `http-minted-ephemeral`。后者按 `issuerServiceId` 找到签发服务，向 `mintPath` 发出 POST，通过 `usernamePath` 与 `passwordPaths` 取临时身份。`maxTtlSeconds` 默认 60，最高 300。例如 JumpServer KoKo 换票在宿主内存中完成。临时口令不得进入 Lab、提案、日志或卡片。

## Lab 可以写到哪里

`executor/lab/workspace.ts` 为当前分区建立私人副本。Linux Rootless 容器使用可写根文件系统、`--network=none`、`--ipc=private`、`--shm-size=256m`。宿主输入和 `/hub` 只读。`executor/lab/detent-cli.mjs` 只读挂载到 `/usr/local/bin/detent`。macOS 使用 [Seatbelt](../runtime/src/isolation/)。启动参数和物理隔离分别验收。

- 项目可在治理文件中申请 `labImage` 和 `labResources`，后者含 `cpus`、`memoryMb`、`pidsLimit`。宿主通过 `DETENT_ALLOWED_LAB_IMAGES` 与资源上限约束申请。
- `model-proxy.ts` 保管真实模型密钥。`artifact-proxy.ts` 为获准依赖源提供磁盘缓存与空闲超时。按会话读取标记和最高密级实施出站锁定，禁止把敏感内容送到依赖源。可通过 `DETENT_ARTIFACT_PROXY_SOCKET` 指定制品代理。
- Lab 只得到会话级 `DETENT_GATEWAY_URL` 和 `DETENT_GATEWAY_TOKEN`。中继通往 `executor/gateway/` 的 Unix 套接字服务。Lab 内的客户端和 Keyring 的宿主 `cli` 载体分属两个权限边界。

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

`GatewayCallMeta.precheck` 可用 HTTP 或 Git 回读核对 `expectedEtag` 或指定字段的 `expectedValue`。`reconcile` 可用 `matchPointer`、`matchValue`、`statusPointer` 与终态值查证原尝试。预读不能保证随后写入时版本仍一致。使用目标原生的条件写入、幂等与可核实状态，如实保留无法确认的范围。

## 谁能让请求生效

1. **人类决定。** 可信通道把提案绑定到原讨论串与根消息。执行端独立核实决定来源、审批人强身份和受众，对照 `eligibleApprovers` 与 `minApprovers` 去重记票。`authorizeVote` 达到票数才签发 `grantId`。短码只定位提案。
2. **显式委托。** 仅对生效 `governance.yaml` 中明确的 `autoApprove` 规则调用 `authorizeByPolicy`。例如 `gitlab_mr_merge` 约束项目、仓库、源分支、目标分支、流水线、必需作业和允许路径。独立核对实际 SHA、冲突与检查结果。`http_rule` 限定服务、方法与路径前缀，默认要求预检。自动授权仍在 `GATED` 内，结果可带 `autoApproved` 和 `receipt`。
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
