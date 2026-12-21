# Detent 核心架构

**让原版 DSH 自己决定怎样做工程。让独立执行端决定一项具体变化能否落地。**

目录表示责任归属，运行时按凭据和受众隔离。离线协议和真实交付分别[验收](ROADMAP.md)。

## 四层信任边界

| 层 | 谁决定什么 |
| --- | --- |
| L1 · 宿主信任锚 | 固定身份源、密钥、连接地址、允许的操作、SSH 公钥和止血入口。`ConnectionEnvelope` 给出权限上限。 |
| K · 不变内核 | 核对身份和资源范围，冻结载荷、记账、执行、查证。平台名、环境拓扑和发布 SOP 留在内核外。 |
| L2/L3 · 受保护的 hub | `projects/` 绑定资源和负责人，`adapters/` 描述协议，`policies/` 收紧审批，`audiences/` 记录受众，`skills/` 沉淀做法。 |
| W · 私人工作区 | 原版 DSH 在物理隔离的 Lab 里读授权快照、试验、提出候选。任何脚本和对话都拿不到生产钥匙。 |

内核只保留五种原语。**Commit** 冻结候选与证据，记录一次性效果。**Authorize** 核对强身份、委托与止血条件。**Run** 让代码在受限环境运行。**Exchange** 按连接上限发请求并独立回读。**Wake** 按事件或时间唤醒原任务并重新验权。

读操作可通过 `http`、`pinned-cli`、`sql`、`ssh` 直接调用。宿主为每个连接设定权限上限，观测端逐次核验身份与受众。`sql` 只用只读账号，内置驱动开启只读事务。`http` 发送受约束请求，`ssh` 支持 `ephemeral` 一次性凭据与 `static-key` 公钥模式，`git` 处理固定提交和受控候选，`pinned-cli` 通过宿主锁定的绝对路径二进制（无 Shell、`envSecrets`/`envInjections` 注入与脱敏）执行 `baseline → apply → verify`。适配器模块开放 `http`、`ssh`、`pinned-cli` 及三者的 `pipeline` 组合。见[双栈预设](../examples/hub-presets/README.md)与 [`adapters/pinned-cli/`](../examples/hub-presets/adapters/pinned-cli/README.md)。

## 三块，各守一个边界

```mermaid
flowchart LR
  H["人"] <--> C["channels · GitLab / IM Webhook / CLI"]
  subgraph Lab["executor/lab · 不可信的私人工作区"]
    D["colleague · 原版 DSH + Cordis"]
    W["Git 副本、Shell、PTC、子代理"]
    D <--> W
  end
  subgraph Trusted["executor · 独立可信端"]
    O["observe · 只读身份"]
    E["prepare / authorize / commit & verify"]
    B["clearinghouse · 被动账本"]
    E <--> B
  end
  C <-->|"按受众分离的会话"| D
  D <-->|"有界观测"| O
  D -->|"候选变化"| E
  E -->|"可信预览与签名回执"| C
  C -->|"人类强身份决定"| E
  E -->|"脱敏结果"| D
  D <-->|"仅推理"| P["Model Proxy · 持有模型密钥"]
  O <-->|"物理只读"| T["共享目标"]
  E -->|"一次性授权、CAS 与围栏"| T
  K["独立 Kill Switch"] -->|"仅缩权"| T
```

- **[colleague/](COLLEAGUE.md)** 是原版 DSH 的 Profile 和 Cordis Bundle。负责认路、提出可证伪的假设、写代码、跑实验、解释结果。陌生任务可以长出新程序，无需给平台加一个意图分支。
- **[executor/](EXECUTOR.md)** 在实验室外持有生产钥匙。它建立隔离环境，限制信息流，独立生成预览、验明授权、执行并查证。客户流程通过受保护的 hub 适配。账本只保存事实，止血服务独立运行。
- **`channels/`** 识别人和受众。GitLab 在 Issue 或 MR 的原时间线和讨论串自然回复，长分析保留段落与代码；`channels/im/main.ts` 提供通用签名 HTTP Webhook IM 适配器，通过 `POST /webhooks/im/approval` 验证签名决定与独立审批人身份，缺少核验配置时拒绝启动执行模式；`channels/webhooks/generic.ts` 提供 `POST /webhooks/:source`；`channels/scheduler.ts` 基于 `cron-parser` 与 `schedule_fires` 驱动 `hub` 定时任务；CLI 让人直接喊一声“老周，帮我看看”，也用于盲测。各通道走同一权限边界，不能拿评论凭据改代码或执行生产动作。

## 把工程交还给 DSH

Step 1 入口为 `dsh --profile colleague`；Zone 2 独立进程入口为 `npm run start:runtime`（[runtime/src/runtime/main.ts](../runtime/src/runtime/main.ts)，stdio JSON-RPC，`assertZeroExternalSecrets` 环境白名单隔离）。保持上游源码不变，使用原生模型循环、压缩、子代理、技能发现和恢复。新增代码只补上现场事实、证据收口和可信边界。

| 工程问题 | 原生能力与约束 |
| --- | --- |
| 历史太长，凭什么相信摘要？ | `compaction-basic` 管当前注意力。`session-query` 用 `traceSession` 找源会话，用 `readEvent` 取当时的原始证据。Session Projection 从事件重建任务视图。 |
| 如何挑战自己的判断？ | `subagent-fork` 继承上下文深挖，`subagent-spawn` 从零父上下文独立检验。`agent/turn-stopping` 核对验收，缺证时用 `agent.steer()` 纠偏。 |
| 从没见过这套系统怎么办？ | `mcp-resources`、`skill-filesystem` 按需发现。`tool-fs`、`tool-fs-search`、`tool-bash`、`ptc-runtime` 和 `workflow-ptc` 支持当场编程与试验（`tool-cordis` 在 `colleague/cordis.patch.yml` 中保持禁用）。 |
| 谁记得还欠什么？ | `goal` 默认 `disarmed`，`schedule` 唤醒复查，权限重新核定。`0.3.0-rc.4`（`cordis@4.2.1`）未提供独立的 `progress-updates` 包，且 `action-cards` 在 `colleague/cordis.patch.yml` 中保持禁用。进展由 `todo_write`、工作流的 `phase/log` 与 SDK 的 `session.event/session.status` 承载。`repeat-tool-reminder` 提醒空转。 |
| 一次工具调用意味着什么？ | `ToolExecutionToken` 关联本次调用，`tools/pre-execute` 和 `tools.guard()` 只能收紧。`ApprovalService` 的 `allowed-once` 只覆盖该次工具请求。生产授权由执行端独立核验。 |

### hub 与原生编排

hub 不定义流程 DSL。YAML 和 JSON 仅用于 `rootOwners`、`projects/`、`audiences/` 静态登记。`adapters/` 和 `policies/` 只加载隔离执行的 `.mjs` 纯函数。DSH 从 `skills/` 读取团队做法，用 `run_observe_code` 做只读 PTC 取证，用 `workflow-ptc` 组织工程任务。每次变化单独冻结、授权与回读。

## 一次改变共享现实的请求

`observe` 在既有只读授权内工作。其余三个动词是 `prepare`、`authorize`、`commit & verify`。最后一个动词分两段取证，分别回答“写了什么”和“原问题解决了吗”。

```mermaid
sequenceDiagram
  actor H as 人
  participant C as channels
  participant D as colleague
  participant E as executor
  participant B as clearinghouse
  participant T as 共享目标
  D->>E: prepare · 候选变化
  E->>T: 只读核实目标与版本
  T-->>E: 当前事实
  E-->>C: 冻结 PreparedChange 并直出批准卡
  C-->>H: 展示影响、未知与退路
  H->>C: 强身份确认指定变化
  C->>E: authorize · 传递可核验的决定
  E->>B: 登记精确的一次性授权
  E->>E: commit · 复核摘要、期限、现场版本与止血状态
  alt 已过期或漂移
    E-->>C: stale · 停止并重新预览
  else 仍匹配
    E->>B: 原子保留预算、分配围栏并准备
    E->>B: 持久化 MAY_HAVE_APPLIED
    B-->>E: 确认已提交
    E->>T: 携稳定标识、围栏与版本条件执行一次
    alt 结果可证
      T-->>E: 目标侧证据
      E->>T: verify · 独立回读
      E->>B: 按实结算
      E-->>D: 已核实的执行结果
      D->>E: observe · 复查原业务验收条件
      D-->>C: 交付结论与剩余问题
    else 回执丢失
      E-->>C: unknown · 保留占用，仅查证
      E->>T: 按稳定标识只读对账
    end
  end
```

图示成功路径以每次持久化得到确认为前提。账本不可用或提交结果不明时，停止发送。明确无效的 `failed`、前提漂移的 `stale` 和可能已生效的 `unknown` 各有不同的下一步。恢复会话只能恢复调查，不能恢复一次性执行权。

## 交付证据与恢复

控制库的 [005_deliveries.sql](../executor/migrations/005_deliveries.sql) 为 `DeliveryStore` 增加按任务持久化的目标、验收条件、变更引用与四层事件。工程、执行、运行态和业务各取最近观测。执行成功或运行态正常仍需业务复查。存在执行记录时，业务通过样本须不早于最近执行。账本只记事实，不调度流程。

`findCaseByIdentity` 用完整身份查询无人值守预算。等待和对账按权限域与通道隔离，对账间隔逐步增至 300 秒，到期先领取并对未知结果做最后一次只读查证，更新卡片并通知原会话后关闭任务。`MysqlSealStore.withLock` 按 MySQL UTC 时间持有 30 秒租约，每 10 秒按持有者令牌续租。

路由、等待和工位优先使用 `trusted.currentHub()` 的生效版本。`project:` 限定既有项目的技能由上一版项目负责人或启动负责人核准，改归属、未知项目与全局技能须全局核准。Linux 宿主限制 `labResources`，项目用 `maxWatchTimeoutSeconds` 约束等待时长。宿主操作显式允许 `allowRepoSnapshot` 后，`pinned-cli` 才可将 `workdirRepo` 指向固定提交的只读副本。

`audiences/*.yaml` 由观测端加载，会话可显式绑定 `audiencePolicyId`。适配器 `capabilities` 无法对账或同时缺少 CAS 和幂等保障时，策略委托必须转人工。

每个进程的收件箱默认最多并发处理 4 件，`maxConcurrentInbox` 范围为 1–32。同一讨论串串行，跨副本仍由会话租约保护。定时任务以触发时隙区分 Case，同一时隙重送沿用原标识。GitLab 与 IM 各自处理本通道以及本权限域的 `schedule`、`webhook` 续跑。两个主通道应使用不同权限域，以免争抢相同的后台任务。

## 信息也会改变世界

每次读取先核实发言人的资格，再取任务允许的最小范围。GitLab 和 IM 默认允许同一通道、权限域、项目、主题、讨论串、受众与内部属性下的成员接力。共享任务与会话历史使用这七个维度，换人后先关闭旧 Lab，再按本人权限签发观测令牌并绑定候选。个人跨主题记忆始终按发言人分区。设置 `DETENT_SHARED_THREAD_SESSIONS=0` 可恢复按发言人分开的会话。定时任务、策略与通用 Webhook 保留各自身份。

历史内容按不可信数据处理。内部评论、私有日志和隐藏样本不能借压缩、子代理、模型出口或 Skill 进入更宽的受众。

发送前重读受众。按目的地和内容密级取交集，再做脱敏、Markdown 安全处理和 Quick Action 无害化。无法证明可发就停止，给出可公开的缺口。原始机械事实与模型研判分栏，批准卡从可信记录渲染，任何引用或复制都不产生权限。界面遵循[交互与呈现规范](DESIGN_SYSTEM.md)。

## 学习有三种寿命

经历留在原生 Session，经验附来源、范围、最近核实时间和反例，手艺从私人脚本长成有测试的 Skill。新证据能推翻旧经验。**成熟度与权限正交**，复用方法时重取事实、重新验权。

[设计准则](../design.md) · [同事如何做判断](COLLEAGUE.md) · [执行端如何守约](EXECUTOR.md) · [实施与验收](ROADMAP.md)
