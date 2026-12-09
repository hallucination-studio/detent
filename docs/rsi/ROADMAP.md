# Detent 高自主 RSI Agent 里程碑计划

本计划是 [CORE.md](./CORE.md) 的分阶段落地路线图。所有里程碑严格复用现有四个包（`@detent/core`、`@detent/claude-code-bridge`、`@detent/delivery`、`@detent/notify`）、MySQL 8、GitLab Hub、JumpServer 与 NotifyHub，服务于 [docs/sops/](../sops/README.md) 既有的四组 SOP。

**通用交付纪律（遵循 [AGENTS.md](../../AGENTS.md)）**：
- 每个提交批聚焦单一主题、控制在 **20 个文件内**，先用单测固定不变量，再用真实 MySQL 与并发黑盒 E2E 验证外部结果。
- 每次提交通过 L1（`npm run check`：`tsc`、`knip`、`lint-guard`、`vitest run`）、开发期使用 L2（`open-code-review-delegate` + `--prompts` 静态反剧本门禁），里程碑合入前执行 L3 核对。
- 每个里程碑均可独立上线并立即提升现有生产 SOP 稳定性与自主效率，全程保持现有 E2E 用例不回退。

---

## 里程碑总览

```mermaid
flowchart LR
    M1["M1 · 安全地基与动作止动槽\n权限 / JMS 隔离 / 四态入箱 / UNCONFIRMED 对账"] --> M2["M2 · 生产环内核\n六对象账本 / 可重建观察投影 / Mission 三态收口"]
    M2 --> M3["M3 · RSI 双环闭环\n偏差触发 / 相似检索 / 窄 Manifest / 独立裁判 / SHA 回退"]
    M3 --> M4["M4 · SOP 全覆盖与演化卫生\n四组 SOP 并发黑盒 / 换源验证 / 精简淘汰与归因"]
```

| 里程碑 | 核心目标 | 建议批次 | 独立交付价值 |
| --- | --- | --- | --- |
| **M1 · 安全地基与动作止动槽** | 落实 `Decision → 单向 Guard → Action`、JMS 读写隔离、`UNCONFIRMED` 远端对账与实体写冲突保护。 | 3 批 | 消灭现有高危安全与恢复缺口，把机械止动槽焊死在代码层。 |
| **M2 · 生产环内核与可重建观察** | 落地 4 张最小 RSI 表、绑定「事实截面 + 资产 SHA」的高内聚观察/Handoff，以及 Mission 统一三态收口。 | 3 批 | 4 组 SOP 观察更聚合、跨单 Handoff 零失真、重启零副作用，并开始沉淀可追溯证据。 |
| **M3 · RSI 演化闭环打通** | 跑通偏差归并触发 → 相似轨迹检索 → 窄 Manifest 候选 MR → 独立离线裁判（含 `incomparable`）→ SHA 切换与一键回退。 | 3 批 | 跑通高自主 RSI 北极星闭环，实现真正可验证、可归因、可回退的自演化。 |
| **M4 · SOP 全覆盖与演化卫生** | 补齐四组 SOP 并发黑盒反例库、换源兼容验证，以及资产合并/淘汰防通胀机制与活文档同步。 | 2 批 | 系统长期可演进不膨胀，4 组 SOP 全部受并发黑盒不变量保护。 |

---

## M1 · 安全地基与动作止动槽

**目标**：在不改模型自主形态的前提下，先把现有高危权限口、入箱语义与外部写对账全部加固到 [CORE.md 规则 3–5](./CORE.md#四七条不可妥协的核心规则) 的标准。

### 拆分批次
1. **M1.1 · 前置鉴权与四态入箱**（`@detent/core`）
   - `WatchEngine.registerWatches` 改造为整批逐目标、逐端点前置实时鉴权，授权不足零业务 GET、零同步、零唤醒。
   - `SessionOrchestrator` 评论 `/plan` 在抢占、改主体、持租前完成实时 Hub 权限拦截。
   - `enqueueSessionInbox` 改为四态结果（`inserted`、`existing_same`、`conflicting_payload`、`target_unavailable`），消除布尔返回歧义。
2. **M1.2 · JMS 读写彻底隔离与全量资产分页**（`@detent/delivery`）
   - 分离 `readonly_auth`/`readonly_account` 与 `job_auth`/`job_account`，封闭 `jms_exec` 写直执与跨通道凭证回落；无法证明读写分离时停用受影响能力。
   - 补齐资产分页遍历（`listAssetPage`），跨页去重且半次扫描不误删。
3. **M1.3 · 四层止动槽、`UNCONFIRMED` 对账器与写冲突保护**（`@detent/core`、`@detent/delivery`、`@detent/notify`）
   - `approval_requests` 明确区分交互裁决与具体动作许可，许可绑定冻结目标摘要与精确版本（Break-glass 仅记录被点名的豁免条件）；动作执行器显式声明版本围栏能力（远端原子校验 vs 写前复核）。
   - `delivery_executions` 补齐 `dispatch_phase` 与 `UNCONFIRMED` 远端作业对账器，发包后断连/杀 Pod 先认领再处置，零盲重发。
   - 父进程单向 Guard 增加同目标实体（同环境/资产集/受保护分支）写冲突保护：存在在途或 `UNCONFIRMED` 写动作时拦截新写并暴露为事实。

### M1 验收门禁
- 真实 MySQL 双连接测试覆盖四态入箱、跨端相反投票 CAS、同目标写冲突拦截与杀 Pod 后 `UNCONFIRMED` 认领（每批准至多 1 次远端受理）。
- 越权 Watch、越权评论 `/plan`、JMS 旧写直执与同凭证回落单测全红转绿；现有全套单测与目标黑盒 E2E 无回归。

---

## M2 · 生产环内核、可重建观察面与 Mission 三态收口

**目标**：让生产交付环运转在六对象账本之上，确保每次模型决策“看见什么可重建”、事实入账与唤醒解耦、四组 SOP 共用同一收口逻辑。

### 拆分批次
1. **M2.1 · 最小账本与可见域裁剪**（`@detent/core`）
   - 落地 `rsi_entities`、`rsi_facts`、`rsi_conditions`、`rsi_asset_versions` 四张逻辑表及仓储接口。
   - 实现按主体授权范围裁剪的实体/事实读层与统一脱敏，确保越权主体不可见任何存在性或详情。
2. **M2.2 · 可重建高内聚观察投影与 Handoff 载荷**（`@detent/core`、`@detent/delivery`、`@detent/claude-code-bridge`）
   - 围绕四组 SOP 提炼高内聚聚合只读观察面（发布全貌与上游证据、前置环境准入快照、JMS 巡检证据、多 MR/CI 状态），返回结构化事实、缺口 `UNKNOWN`、纯计算条件与候选下一步。
   - 每次影响提案、决定或收口的观察视图与跨工单 Handoff 绑定「事实截面 + 资产 SHA」并留痕，支持事后精确重建模型可见输入。
3. **M2.3 · 事实入账与唤醒解耦 + Mission 三态收口**（`@detent/core`、`@detent/delivery`）
   - `issue_sessions` 持久化委托目标、等待原因与锁定资产 SHA；审批回执、JMS 状态、上游 Handoff 先入账更新事实，由 Mission 裁决是否启轮。
   - 统一四组 SOP 收口判定：验收证据齐备则完成、有可执行工作则继续、只能等待外部变化则持久化等待原因后安全退出短命沙箱；重算 `rsi_conditions` 零外部副作用。

### M2 验收门禁
- 真实 MySQL + 黑盒跑通至少两组代表性 SOP（发布逐环境交接 + JMS 巡检/部署）：实体、事实、条件与观察截面完整落库。
- 故障注入：清空 `rsi_conditions` 并杀 Pod 重启，纯函数重算结果完全一致且零重复发卡/零重复作业；任意一次历史提案均可回溯当时喂给模型的事实截面与资产 SHA；跨项目越权主体零泄露。

---

## M3 · RSI 双环演化闭环打通（北极星里程碑）

**目标**：打通独立于生产环的 RSI 演化闭环，跑通“偏差发现 → 相似检索 → 候选资产 MR → 独立离线裁判 → 受控发布与一键回退”的完整实证链。

### 拆分批次
1. **M3.1 · 偏差触发与相似轨迹检索**（`@detent/core`、`@detent/claude-code-bridge`）
   - 在委托收口、对账结算与人工纠正节点捕获可定位偏差（反复 `UNKNOWN`、批准后 Guard 拒绝、作业成功但现场复验失败、绑定提案的人工打回），按偏差指纹归并/创建独立改进 Hub Issue（生产环与演化环权限物理隔离）。
   - 提供结构化历史轨迹检索能力（按 SOP、条件、实体、结果、资产 SHA 筛选同类失败案例与同类成功反例，并下钻到原事实截面与模型可见投影）。
2. **M3.2 · 窄 Manifest 资产接口与静态反剧本门禁**（`@detent/core`、Hub 模板、`.opencodereview/rule.json`）
   - 定义 Hub Git 受控目录（如 `rsi/`）的 Manifest 规范，仅承接四类合法资产（已注册只读适配器的观察组合、纯函数条件、声明式领域契约、回归反例），运行时按完整 commit SHA 不可变装载。
   - 扩展 `review:rules -- --prompts` 与静态检查：一票否决候选资产中的操作步骤剧本、工具调用顺序教学、补丁话术及越权声明。
3. **M3.3 · 独立离线裁判、受控生效与一键回退**（`@detent/core`）
   - 实现独立离线对比引擎：在同一历史事实截面上并行评估基线 SHA 与候选 SHA，验证修复触发案例且不误伤反例；若候选依赖历史未采集的新事实，诚实标为 `incomparable` 交只读试采或黑盒补证。
   - 打通 Hub MR 评审合入 → 切换活动 SHA（新委托生效、在途委托保持原 SHA）→ 委托结果归因 → 一键切回上一已批准 SHA（明确区分资产版本回退与生产业务回滚）。

### M3 验收门禁（北极星端到端黑盒）
- 构造一条真实 SOP 失误或漏检（例如前置环境准入漏核验或巡检遗漏关键证据），端到端自动与人工协同跑完：
  1. 偏差归并建改进单，检索出同类失败与成功案例及原观察截面；
  2. Agent 基于证据提候选 MR（附触发案例与反例），通过反剧本静态门禁且无法自审/提权；
  3. 独立裁判输出离线对照报告（含 `incomparable` 路径单测验证）；
  4. 评审合入并切换活动 SHA 后，新发起的同类 SOP 委托按新 SHA 自主交付并记录归因，进行中的旧委托维持原 SHA 不中断；
  5. 一键切回旧 SHA 后新委托立即恢复旧行为，脱敏扫描确认 Hub Git 与改进单零私仓敏感信息泄露。

---

## M4 · 四组 SOP 全覆盖、换源验证与演化卫生

**目标**：把全部四组 SOP 纳入并发黑盒回归保护，验证换源不丢账本，并补齐防规则膨胀的合并/淘汰闭环与仓库活文档同步。

### 拆分批次
1. **M4.1 · 四组 SOP 并发黑盒反例库与换源验证**（`scripts/e2e/`、`@detent/core`、`@detent/delivery`）
   - 为四组 SOP（`release`、`env-change`、`audit`/`jms_job`、`code-delivery`/`branch-promote`/`branch-sync`/`mr-assist`）补齐典型失败反例与并发黑盒回归（含杀 Pod、双端并发投票、发后断连、同环境写冲突、跨项目越权）。
   - 验证更换外部证据源适配器时：历史实体、事实、已答决定完整保留，新委托走新源，在途委托按原源收口或由人显式接续。
2. **M4.2 · RSI 演化卫生（精简/淘汰）与活文档收口**（`@detent/core`、`docs/`、`AGENTS.md`）
   - 在 `/status` 与改进单暴露按资产 SHA 维度的归因统计（命中率、人工退回、漏检、回合效率）；支持发起“合并冗余 / 淘汰零命中资产”的反向演化 MR 并经回归反例证明无降级。
   - 同步收口 [docs/DESIGN.md](../DESIGN.md)、[docs/IMPLEMENTATION_PLAN.md](../IMPLEMENTATION_PLAN.md)、[AGENTS.md](../../AGENTS.md) 与 `.opencodereview/rule.json`，并按确认决定清理旧的过渡设计文档。

### M4 验收门禁
- 并发黑盒全套与真实 MySQL 测试全绿；反向“精简/淘汰”演化用例通过回归验证；L1 + L2 + L3 三级审查全部清零 Critical/High 问题。
