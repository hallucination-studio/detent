# 04 · 七类副作用原语、被动清算账本与分级授权

本模块定义 `effects/`、`clearinghouse/` 与 `trust/` 构成的现实世界执行与安全护栏平面。系统不再要求平台为每个新业务需求定制专用积木，而是将全部现实变更收敛为**七类基础设施级操作族 + 资源所有者契约 + 被动式 ACID 清算账本 + T0–T4 分级治理**。

---

## 一、三种执行梯度与七类通用物理操作族

面对任意开放交付需求，优先按安全梯度选择执行模式：
- **模式 A（首选）· 隔离自由计算 → 提交确定差异**：DSH 在隔离池中编写任意复杂程序，最终只向受保护端提交冻结的差异对象（目标行集、配置 Patch、不可变制品或调用信封）。
- **模式 B · 隔离候选世界计算 → 原子切换引用**：在隔离空间重建完整新索引/新报表/新模型权重/新实例，经独立验证后原子切换单一受控指针。
- **模式 C · 必须直连真实目标**：对无法转化为静态差异或指针切换的外部 API / 持续迁移 / 不可逆发布，按目标系统实际能强制执行的细粒度权限、预算与幂等能力决定自动化上限；缺失可靠边界时主动收窄或交由责任人执行。

全部现实副作用收敛为 **7 类基础设施级操作族**（平台工程成本仅随新增信任域与副作用族增长，不随业务需求膨胀）：

| 操作族 | 承载的现实变化 | 最低强制边界 |
| --- | --- | --- |
| `git.propose` | 候选分支、提交、MR | 限定目标仓、引用、路径，并拦截能自动触发生产流水线的 Tag/分支 |
| `artifact.publish` | 不可变内容寻址制品发布 | 命名空间、可见性、内容摘要、禁覆盖与自动消费约束 |
| `pointer.switch` | 流量权重、特性开关、配置指针、索引/模型别名、DNS | 作用域、版本 CAS、有效期、业务风险属性与机械恢复条件 |
| `data.patch` | 受限数据状态转换 | 冻结对象集合摘要、授权列白名单、行版本 CAS、`before_image`、行数与事务超时硬限（由原生数据库角色/代理/受控存储过程强执行） |
| `infra.apply` | 计划锁定的基础设施资源变更 | 锁定 `plan_sha256`、资源集合与费用上限、OPA 禁止非授权删除与提权 |
| `job.run_bounded` | 有限资源的批处理/重算作业 | CPU/内存/时长/输入输出边界；任何数据写入与外部请求须另行独立授权 |
| `external.invoke` | 对外部系统的受限业务操作 | 经 Egress Capability Proxy 强制校验目标、动作语义、对象集、累计额度、稳定幂等键与现实查询能力 |

### 两条贯穿所有原语的正交红线与资源所有者契约
仅靠基础设施操作语义不足以判定风险（例如两个布尔配置 `new_layout_enabled` 与 `tenant_isolation_enabled` 都是 100ms 可逆的 `pointer.switch`，风险却差数个量级）。因此：
1. **资源所有者契约（`trust/resource-owners/`）**：每个接入资源域声明对象范围、业务风险分级、硬性限制、真实状态基线、恢复语义、已知间接后果与未知项；Detent 核心只理解契约结构，不复制目标系统业务规则。
2. **信息流控制**：显式限定每类数据可进入的计算环境、模型服务与出站受众。
3. **权力增量红线（$\Delta\text{Authority} > 0$）**：任何新增身份、改角色绑定、开放网络路径、注册高权 Runner 或扩大未来访问能力的变更，一律脱离常设自动授权，强制独立权力审查。

---

## 二、被动式副作用清算账本（`clearinghouse/`）

编排与清算物理分离：GitLab 原生 Pipeline / Runner / Schedule 负责全部调度，独立清算账本只负责**原子授权消费、累计预算防重放、并发围栏与不确定性事实记录**。

### 1. 严苛纯净红线
- **仅维护四类领域对象**：`Grant`、`BudgetReservation`、`EffectAttempt`、`Receipt`（加防篡改批量 `Checkpoint`）。
- **零编排语义**：源码中严禁出现 `setTimeout` / `setInterval`、主动回调、DAG 边、“下一步”指针或任何业务领域词（订单、通知、会员、容器等）。
- **事务一致性**。MySQL 8 InnoDB 按资源域锁定 `ledger_heads`，依次锁定授权、预留和尝试，最后锁定空资源域的全局审计行。预算与围栏变更在同一事务中提交。故障时严格 **fail-closed**。
- **签名与检查点**。`EffectClearinghouse` 由调用方传入 `MysqlClient` 与至少 32 字节的密钥。回执和异常各自按连续序号对已签名的 UTF-8 原始字节计算 SHA-256 滚动摘要。签名检查点记录两条链的计数与摘要、检查点序号及前一检查点摘要，正文上限为 1024 字节。聚合时逐页核验全部事实、历史检查点及对应前缀。两条链均未变化时复用最新检查点，显式导出时追加一个检查点。
- **准备窗口**。网关用 `readExecutionFacts` 在同一只读事务中核验活动授权、待对账计数与两条事实链。每窗限同一操作族、授权、资源域、预留和围栏，最多 16 项。逐项目标查验后，`prepareAttempts` 以一次事务扣减可用量并写入尝试。每次发送前独立复核探索约束和止血状态，持久提交 `MAY_HAVE_APPLIED` 后才调用目标，独立观察并逐项持久结算。
- **故障回收**。`releasePreparedAttempts` 在预留锁内仅将未到达发送边界的同窗 `PREPARED` 项转为 `ABORTED`，以 `WINDOW_RELEASED` 标记并退回可用量。随后释放预留中的空闲量。提交结果不确定的当前项保留全部占用，禁止发送或中止。对账保留活跃兄弟尝试。

### 2. 副作用状态机与四条守恒规则

```mermaid
stateDiagram-v2
    [*] --> RESERVED
    RESERVED --> PREPARED
    RESERVED --> RELEASED
    PREPARED --> MAY_HAVE_APPLIED
    PREPARED --> ABORTED
    MAY_HAVE_APPLIED --> CONFIRMED
    MAY_HAVE_APPLIED --> PROVEN_NO_EFFECT
    MAY_HAVE_APPLIED --> PARTIAL
    PARTIAL --> CONFIRMED
    PARTIAL --> CLOSED_WITH_REMAINDER
```

1. **累计预算守恒**：事务内强制验证 $\text{Consumed} + \text{Reserved} + \text{Requested} \le \text{GrantedBudget}$；同一目标集合的重复授权不叠加突破天花板；`CLOSED_WITH_REMAINDER` 按保守全额扣减，不得反哺重试。
2. **发前落不确定性**：在真正触发外部写操作之前，必须先持久化 `MAY_HAVE_APPLIED`；`markMayHaveApplied` 提交结果不确定时，网关停止发送并保留尝试供独立核查，禁止标记为 `ABORTED`。只有拿到目标侧权威 `PROVEN_NO_EFFECT` 证明才允许释放预留额度，网络超时/崩溃/异步队列暂查无结果一律保持不确定并禁止盲目重试。
3. **稳定 `effect_id` + 单调 `fencing_epoch`**：跨任务重试保持同一业务副作用 `effect_id` 并透传至目标幂等键；按资源域维护单调递增 `fencing_epoch`，同时在 `prepareAttempt` 与 `markMayHaveApplied` 两个边界阻断网络恢复的僵尸旧执行者。
4. **无定时器三路对账与审计锚定**：当前作业内有界对账（秒级）+ GitLab Schedule 周期恢复（分钟级）+ 下一次同资源冲突写入前强制阻断对账；账本按批次导出 HMAC 签名链式 `Checkpoint` 锚定回 GitLab 受保护审计分支或制品，不将 Git 仓库作为高频事务库。

### 3. 逐项异常回执契约
执行与对账返回结果必须同时包含：
- **聚合实证**：总预期数、已确认数、未结清数（`pending`）、签名回执摘要与 Checkpoint 摘要；
- **逐项异常定位列表**：对所有被前置现实 CAS 跳过（如批准后退订）、经对账从 `MAY_HAVE_APPLIED` 收敛、部分成功或失败的条目，MCP 仅投影 `seq`、`targetRef`、`attemptId`、`kind`、`reasonCode`、`detail` 和 `signature`。回执卡按对象、尝试、结果、原因码和说明展示。`referencePolicy: 'OPAQUE_AUDIT_ONLY'` 限定脱敏引用仅供审计定位与对账关联，原始身份由获授权的资源所有者查询。

`reconcileScope(resourceScope, grantId?, batch?)` 核对整个资源域的待定尝试。指定授权时仅汇总该授权的签名回执与异常历史。`reconcile_and_read_receipt` 在本轮执行前标记 `receiptScope: 'resource'`，执行后标记 `receiptScope: 'grant'` 并返回对应的 `change_digest`。每次执行前清空旧证据，执行失败后不得沿用上次回执归档。

传入冻结批次时，账本在资源域已验签的全部回执中按 `effectId` 取最新事实。当前授权的 `confirmed` 和 `signedReceipts.confirmed` 都统计已应用单位，部分结算保留实际数。独立的 `ChangeCoverage` 对每个冻结目标只计一次。完整确认要求 `targetDigest` 一致、状态为 `CONFIRMED` 且全部生效。其他授权的目标在执行、重放和对账时都需独立现场复核，只有仍为 `APPLIED` 且证据有效才计入 `verifiedPrior`。历史记录无法证明当前状态时保留未覆盖。

覆盖证明将变更摘要、授权对象集合摘要、五类计数、完整性、匹配回执签名排序后的 SHA-256 和检查点摘要共同签名，并纳入聚合签名。`confirmedHere + verifiedPrior + pending + remainder + uncovered = expected`。仅前两类计入完整覆盖，`CLOSED_WITH_REMAINDER` 永远计入残余。跳过项本身不能证明覆盖。

JumpServer 模板标识 `job` 和执行标识 `taskId` 各自保存。执行参数以字符串携带 `jms_fencing_epoch` 和 `jms_protection_epoch`。已知执行标识时先查询 `/api/v1/ops/job-executions/{taskId}/` 并核对外部键。缺少标识、404 或条目不匹配时按模板分页检索，最多 5 页，每页 50 条。结算轮询、跳板机读取与独立探针共用剩余时间。

---

## 三、安全 × 效率分级授权矩阵（T0–T4 / P0）

| 等级 | 典型场景 | P95 首响 | 条件齐备后启动 | 新增人工动作 | 硬性安全边界 |
| --- | --- | --- | --- | --- | --- |
| **T0** | 问答、离线代码实验、故障复现 | ≤ 3s | ≤ 2s 分配热池 | 0 | 物理隔离计算池，零受保护写入，计算与 Token 配额有界 |
| **T1** | 获准日志、指标、脱敏只读查询 | ≤ 5s | ≤ 3s 首个查询 | 0 | 发言人+受众双密级信息流控制、查询成本与出站白名单 |
| **T2** | Preview、临时环境、有界完全可逆调整 | ≤ 8s | ≤ 15s | 0 | 范围、费用、TTL 硬限，目标侧可随时销毁恢复 |
| **T3-A** | **常设滚动授权内**的正向达标低风险常规生产变更 | ≤ 10s | ≤ 30s | **0** | 见下文 T3-A 四重预算与正向准入红线 |
| **T3-B** | 边界清晰但无常设授权的生产变更（如首次数据修补、重要配置） | ≤ 10s | ≤ 30s | **1 次实质性批准** | 精确对象授权 + 实时现实 CAS + 清算围栏 + 三栏确认卡 + 逐项异常回执 |
| **T4** | 重大不可逆变更、$\Delta\text{Authority} > 0$、高资金/外发风险、验证降级高危 | ≤ 15s | ≤ 60s | **≥ 2 名独立责任人** | 精确冻结身份 + 多源独立验证 + 显式接受残余风险 + 独立止血预案 |
| **P0 止血** | 线上紧急止损 | ≤ 3s 可见 / 10s 首诊 | 目标侧秒级触发 | 预授权内 0 / 超限仅批单动作 | 独立于模型、GitLab 与清算所的预置机械止血，**严格仅缩权** |

### 1. T3-A 常设滚动授权预算（消灭橡胶审批，杜绝慢热与供应链风险）
- **正向准入（绝不以“扫描未发现异常”或“历史健康”直接放行）**：必须同时证明构建与产物来源可信、无新增运行时权限/未知外部依赖（$\Delta\text{Authority} = 0$）、无未授权信息流扩张、目标侧有明确损失上限与独立机械止血、且同故障域无未结清异常。
- **四重硬预算**：常设授权有效期（默认 30 天，到期须重签）+ 频率预算（如 ≤ 2 次/小时、≤ 6 次/天）+ **未完成观察预算**（同故障域最多 1 个尚未覆盖关键业务周期的新版本）+ **累计影响预算**（时间窗内多次灰度累计覆盖受控）。每次真实执行仍须由常设规则派生一次性短期 `Grant`（5–15 分钟），灰度晋级按真实流量、样本与业务不变量证据推进。

### 2. 类型 B 受限探索授权
适用于性能优化、成本调优、容量寻优等需要多轮动态反馈的场景。授权冻结硬性数值区间（如副本数、并发数）、最大变更次数、最大费用/时长与业务不变量红线（指标不可用或作用域变化立即停止），每次尝试仍经受保护端与清算账本核验记账。

### 3. 独立仅缩权 P0 止血原则
目标侧通过 `npm run start:kill-switch` 启动 [effects/src/kill-switch-server.ts](../../effects/src/kill-switch-server.ts)，独立于 DSH、GitLab 控制面和清算账本。服务仅依赖 `kill_switch` MySQL 8 连接池、签名密钥 `DETENT_KILL_SWITCH_SECRET` 和资源域动作白名单 `DETENT_SHRINK_ACTIONS`。部署时以迁移身份运行 `npm run db:migrate -- --role kill_switch --domain effects`，服务身份仅需对 `protections` 执行 `SELECT` 与 `INSERT`。

服务提供 `GET /healthz` 与 `POST /callbacks/kill-switch`。端口依次取 `DETENT_KILL_SWITCH_PORT`、`PORT`、`3001`。调用方对最多 64 KiB 的原始 JSON 正文计算 HMAC-SHA256，在 `x-detent-signature` 中发送十六进制摘要，可加 `sha256=` 前缀。正文包含 `resourceScope`、`action` 和可选的 UUID `requestId`。

**仅缩权原则**限定动作集为限流、暂停消费、关闭非关键功能、阻止新写入和降级只读。服务只追加白名单内的保护记录。相同请求 ID、资源域和动作的重试返回原保护代次，复用 ID 提交冲突的已准入动作返回 HTTP 409。目标写入守卫校验保护代次与保护状态，普通交付作业受最新保护约束。
