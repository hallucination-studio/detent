# Detent 通用 RSI 运维与交付运行时｜设计总览与模块导航

> [!IMPORTANT]
> **当前严格处于纯设计定稿阶段，仓库未修改一行代码。**
> 全套设计由 Codex 对照 `detent` 实码、`arXiv:2608.25512`（Cordis）论文与 `deepseek-harness` 源码/回归测试完成**初稿起草 → 红队证伪 → 全量修复与精简**。每份模块文档严格控制在 **217–257 行**，便于按模块逐一过审。

---

## 一、核心定位与三大业务场景

**一句话架构原则**：把长期保存的对象定义为**“委托、实体、事实、条件、决定和动作”**，把随时可替换的对象定义为**“证据来源、探针、关联器和工作流版本”**。换 CI、换监控、Detent 重启，只改变后续证据从哪来，绝不丢失历史进度、已答决定或 RSI 经验。

- **S1 · 大规模发布看护与换 CI 自演化**：日均 30,000–50,000 MR（峰值 500–1,000 events/s）。Hub 领域控制单接收长期委托 → 热路径确定性消化常规流（零 LLM、零逐 MR 建单）→ 异常唤醒 Agent 并自主编写 QuickJS-Wasm `release-blocker-watcher`，经实时影子压测后沉淀入 Hub Git 并零打扰热晋升 → 换 CI 时原子切源、排空旧监听、以 `ReleaseAttestation/v1` 延续合并/发版准入，在途发布不中断。
- **S2 · 数百～数千服务即席排障与巡检自演化**：如“排查下支付链路 Kafka 服务有没有 lag”。无 Mission 时经现有 JMS `exec` 只读账号快速取证并关联近期发版/环境变更 → 重复调查自主沉淀为 Hub Git 中的 **`on_demand` 按需诊断组件（零后台负载）** → 纳入领域 Mission 后自主晋升为 `standing` 常驻共享巡检 → 换接 Prometheus/Kafka Exporter 时热改接数据源，在途调查不断裂。
- **S3 · 数百～数千服务上下线与环境变更**：上线、滚动升级、扩缩容、路由/限流/配置变更、安全下线共用版本化 Workflow，全部经现有 **JMS 任务中心**执行；沉淀入 Hub Git 经一次 Hub MR 评审后按环境与爆炸半径策略自动推进，prod/高危/跨信任边界仍由人拍板。

---

## 二、正面回答：Detent 重启后，RSI Loop 中的经验会不会丢？

**不会丢（已提交经验 RPO = 0，受影响分片恢复消费与有效提交目标 ≤ 30 s）。**
不依赖 LLM 对话内存或 QuickJS 进程堆内存；RSI 闭环按 **E1–E6 六层**拆解持久真源与恢复契约：

| 经验层 | 绝不能丢的内容与持久真源 | 重启后的恢复方式 |
| --- | --- | --- |
| **E1 · 观察与排障轨迹** | MySQL `rsi_investigation_trace` 追加查询意图、脱敏参数、观测值、发现、假设、排除项与理由，每次采样有独立 `attempt_id`（`INTENT → DISPATCH_STARTED → RESULT`）。 | 按原 `investigation_id` 顺序读回，完整解释“查过什么、为何排除”；已发无回执记未知，不覆盖原记录。 |
| **E2 · 模式聚类与负知识** | MySQL 持久模式聚类成员、`evidence_revision`、候选假设、历史失败反例与已证伪禁试项；关键结论经 `reflection_archive` 异步归档 Hub Git。 | 按成员去重续计；同前提下阻止重犯已被证伪的方案；迟到合并触发复核并联动失效旧报告。 |
| **E3 · 在途影子验证进度** | MySQL 按分片持久独立簇成员、混淆矩阵、覆盖区间与游标（如跑至第 18 分钟宕机）。 | 从各分片 `last_committed_seq` 断点续算，已跑有效分钟与样本不归零，停机空窗不虚计时长。 |
| **E4 · Wasm 组件窗口状态** | 宿主托管有界快照 `{ver, seq, val}`（滑窗、连续 lag、去抖），与该批事实、输出意图和游标**同事务落 MySQL**。 | QuickJS 堆可直接丢弃；重启验 `snapshot.seq ≤ last_committed_seq ≤ proven_prefix_end` 后秒级装载或确定性重播；超限毒键定向隔离不拖死整片。 |
| **E5 · 固化知识与拓扑资产** | Hub Git 不可变提交（`rsi/learned` 快进分支存只读资产；默认分支 MR 存 Workflow/策略），MySQL 记录 `applied_revision` 与校验后 OID。 | 多 Pod 按 SQL 指针独立回读并复算 `code_digest` / `content_digest` 预装，本地缓存与句柄均可重建。 |
| **E6 · 在途迁移、Workflow 与未知动作** | MySQL 强事务保存切源屏障、冻结 Workflow、卡槽、决定、派发阶段与 `UNCONFIRMED` 占位。 | 重启按原批准与远端证据唯一认领作业；对账前不重发、不补偿、不关单，已答决定不重问。 |

---

## 三、全局架构总图与九大锁定契约

```mermaid
flowchart TD
    S["Git、CI、工单、环境变更、聚合告警"] --> I["鉴权入口与批量入库"]
    I --> E["MySQL 分区事件流与分片游标"]
    E --> H["热路径：轻规格与 QuickJS-Wasm 组件"]
    H --> F["实体关系图、事实、条件与 E4 快照"]
    F --> G["聚合异常与语义决策门"]
    G --> M["慢路径：Mission、即席调查与 E1-E2 反思"]
    C["Hub 领域控制单"] --> M
    M --> P["CandidateArtifact 与可断点影子验证 E3"]
    P --> A["Hub Git：不可变资产、探针、Workflow 与拓扑 E5"]
    A --> T["宿主 Cordis 拓扑：整注册切流、SQL 围栏与排空"]
    T --> H
    T --> B["稳定 Capability Broker 注册表与共享观察"]
    H --> B
    M --> B
    B --> O["只读外部面：CI、工单、JMS 分页资产、JMS exec、指标"]
    O --> F
    B --> W["已评审 Workflow 与 PermissionGate"]
    W --> J["JMS 任务中心与受控 CI 自愈"]
    J --> L["动作账本、UNCONFIRMED 对账与现场复验 E6"]
    L --> F
    G --> D["统一决策：Hub 原卡与 NotifyHub IM"]
    D --> Q["双端投票 CAS、回写与审计"]
    Q --> M
```

**九大锁定契约（C1–C9）**：**C1** 通用领域无关内核 · **C2** 热/慢双层贯通（热路径零 LLM 零逐 MR 建单） · **C3** 宿主持有 Cordis 拓扑 + QuickJS-Wasm 零凭证沙箱 · **C4** 纯 MySQL 控制面与时间分区批流（零额外 MQ，原始遥测留在外部系统） · **C5** 复用并加固现有 JMS 双通道（封闭 `exec` 写直执与同凭证回退，补全量分页资产） · **C6** 读/诊断 100% 自主 + 写/变更经 Actuator 与 Hub MR 评审 Workflow 分级授权 · **C7** 多 CI `ReleaseAttestation/v1` 准入解耦与低风险 CI 自愈 · **C8** `on_demand`/`standing` 分离与 Hub Git 不可变沉淀 · **C9** 共享观察平面 + Hub 唯一领域控制单 + IM 高信号拍板。

---

## 四、模块详细设计导航（建议按序逐模块过审）

每份文档边界清晰、跨文档端口与 18 个规范字段完全对齐，且 `01+02` 的 TypeScript 契约块已通过严格类型检查：

| 评审序 | 模块文档 | 行数 | 唯一负责的核心落地内容 |
| --- | --- | ---: | --- |
| **0** | [00 · 需求、共享契约与硬不变量](./00-requirements-and-invariants.md) | 253 | S1–S3 业务场景、C1–C9 契约、18 个全局字段、E1–E6 抗重启契约、全局 MySQL 统一锁序与三段式验收判据。 |
| **1** | [01 · 通用领域内核与 MySQL 分区数据面](./01-kernel-entity-and-data-plane.md) | 250 | `Mission`/`Investigation`/`Entity`/`Relation`/统一 `trace`、`release_root_id`、MySQL 分区批流与跨日 receipt、域内 `work_class` 公平调度、4 态 `enqueueSessionInbox`、`DROP PARTITION` 归档。 |
| **2** | [02 · Cordis 拓扑、Broker 与 QuickJS-Wasm 沙箱](./02-topology-broker-and-wasm-sandbox.md) | 257 | `CandidateArtifact` vs `PublishedAsset`、整注册原子切流与 4 阶段有序排空、逻辑订阅意图与句柄分离、QuickJS-Wasm 预算/微任务单步确定性/规范 JSON 往返、E4 `{ver, seq, val}` 快照与毒键隔离。 |
| **3** | [03 · RSI 经验闭环、抗重启影子与 Hub Git 发布](./03-rsi-experience-loop-and-hub-git.md) | 238 | E1–E3 持久化表与聚类/负知识账本、按分片续算的可重启影子引擎（区分 `historical_replay` 与 `live_paired_capture`）、`on_demand`/`standing` 晋升与熔断、`rsi/learned` + MR 不可变发布与多 Pod 校验装载。 |
| **4** | [04 · JMS 双通道、治理型 Workflow 与多 CI 准入](./04-jms-and-multi-ci-execution-plane.md) | 217 | 收口仓内 `hub-config.ts`/`tools.ts` 两处 JMS 漏口、`probe.jmsExec` 跨 Pod 配额、`actuator.jmsTask` 分阶段派发与未知作业认领、Workflow 爆炸半径与并发竞争补偿、`ReleaseAttestation/v1` 与 `enforcement` 远端原子门禁。 |
| **5** | [05 · 共享观察、决策门、权限加固与 IM 拍板](./05-decision-gate-and-human-control.md) | 253 | 共享观察去重与零跨租户泄露、静默内部轮次、`decision_key` / `(decision_key, generation)` / `approval_id` 三层隔离、Hub 单槽与 `PUBLISHING` 永久未知逃生口、IM 发送前互斥预占、现有 Watch 与评论 `/plan` 权限修复及 6 个高内聚工具。 |
| **6** | [06 · 在线换源迁移、13 批路线图与 W1–W9 验收](./06-migration-cutover-and-verification.md) | 236 | 换 CI 与换 Kafka 指标源统一迁移协议（`SealedBarrierRef` 封界收敛、短事务切换、重入排空与回退）、W1–W9（含子例与 W7 四竞态）及 E1–E6 杀 Pod 矩阵、13 批（≤20 文件/批）路线图与 P1a 精确 20 文件清单。 |
| **附** | [红队证伪审计报告（对照 `deepseek-harness`）](./REDTEAM-vs-deepseek-harness.md) | 149 | 对照 `deepseek-harness` 21 处源码/测试产出的 24 条反证（3 Fatal / 19 High / 2 Medium）、7 项删减复杂度与 22 条跨模块补丁——**已全部吸收进上述 `00`–`06`**。 |

---

## 五、经 `deepseek-harness` 红队证伪并已吸收的关键优化

本次证伪将初版隐藏的 **3 个致命设计死锁/漏洞** 与多处高危竞态全部提前消灭在文档阶段：

1. **消灭 R1（Fatal · 影子验证鸡生蛋死锁）**：拆出无 Git 坐标的 `CandidateArtifact`（仅影子可装）与含不可变 `git_sha + content_digest + report_digest` 的 `PublishedAsset`（生产可激活），彻底打通新组件首次影子验证。
2. **消灭 T1（Fatal · 多槽注册切单槽误杀）**：确立**整注册原子切流**（反查旧注册全部活动槽纳入修订，仍有活动路由引用时禁止 `ACTIVE → DRAINING`），避免切一槽把另一权威槽拉进排空。
3. **消灭 X1（Fatal · 同 SHA 新 attempt 转红的 TOCTOU 竞态）**：为每个门禁显式声明 `enforcement = remote_conditional | native_required_check | observation_only`，严格策略实查目标远端强制保护并绑定 attempt 集修订。
4. **堵住高危恢复与并发漏洞**：修复现有 `enqueueSessionInbox` 4 态歧义（**Q2**）、统一全局 MySQL 锁序消死锁（**Q3**）、增加域内 `work_class` 最低配额防热 MR 饿死巡检与影子（**Q1**）、收口微任务单步排空与规范 JSON 往返消 `-0`/getter 非确定性（**W1/W2**）、分离 `decision_key / generation / approval_id` 消 A→B→A 过期批准与 Hub `PUBLISHING` 永久占槽（**X3/X4**）、补齐 `SealedBarrierRef` 防热域切源无限重算（**T5**）。
5. **落袋 7 项减法精简**：合并 `rsi_episode_notes` 入版本化 `rsi_investigation_trace`；封报告时计算影子汇总与区间交并；草稿与发布共用不可变 blob；合并 `rsi_control_slots` 入 `rsi_domain_controls`；统一发送前互斥到 `(scope, send_key)` outbox；删冗余 Workflow 唯一索引；纯本地 timer/Wasm 句柄留进程内 owner 集合而非写 SQL 日志。

---

## 六、建议的逐模块过审方式

请直接从 [00 · 需求、共享契约与硬不变量](./00-requirements-and-invariants.md) 开始，按 **00 → 01 → 02 → 03 → 04 → 05 → 06** 的顺序告诉我“先过哪一篇”或直接指出某篇中你觉得有疑虑的点，我们逐模块打磨到你 100% 认可后再谈代码落地。
