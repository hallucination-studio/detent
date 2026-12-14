# 04 · 宪政式持续交付、受保护部署与状态机治理

本模块定义 `constitution/`、`policy/blocks/`、`sop/` 与根 `.gitlab-ci.yml` 构成的受保护持续交付平面。设计目标是以**宪政三层隔离 + GitLab 原生动态子流水线 + 五道防幻觉机械锁**，在不自研工作流编排引擎、不破坏 Agent 高自主性的前提下，实现高度自动化且对 AI 幻觉免疫的生产持续交付，并从机制上杜绝状态机膨胀。

---

## 一、三层宪政式 SOP 架构（零自研编排引擎）

将“不可变底线”“执行脚本实现”与“业务流程编排”物理拆成三层，做到**初始开箱即用、凭据绝对隔离、用户发 Issue 即可安全改流程**：

### 1. L0 · 不可变安全宪法（`constitution/` · 仅人维护）

存放在受保护默认分支，Bot 永无权修改也无权提 MR。宪法由一组确定性静态规则与 DAG 图可达性校验器组成，缺失或解析异常一律 **fail-closed**：

- **条款 1（生产必人类审批）**：SOP 图中任意通往 `tier: prod` 变更节点的执行路径，数学上必须前置经过 `block/human_approval_gate`（至少 1 名合规人类审批，高危升档至少 2 名，禁止 Bot 或单一提交者自批）。
- **条款 2（凭据物理隔离）**：生产部署与 JumpServer 凭据仅存在于受保护分支/环境 CI 变量，L2 SOP 参数严禁声明凭据透传或原始命令注入。
- **条款 3（实证链不可跳过）**：任意 `prod` 变更必须绑定受保护主干 `commit_sha`、对应构建产物 `image_digest`、CAS 线上基线锁 `expected_prod_base_sha` 以及未过期的预生产绿灯实证。
- **条款 4（串行与可回滚必选）**：任意 `prod` 变更阶段必须绑定目标级 `resource_group` 串行锁、发前待对账机制以及确定可执行的 `rollback` 锚点。

SOP 阶段以 `tier` 绑定安全层级，兼容 `env: dev | staging | prod`。`staging` 对应 `pre_prod`，两个字段同时声明时须一致。`agent_loop` 仅适用于 `dev`、`pre_prod`。L0 在每条入边核验实证与审批，整张图恰有一个生产变更阶段。

所有目标通过 `propose_release` 冻结确认卡。原单 `approve <manifest_sha256>` 触发受保护流水线。非生产角色审批人数为零。生产另需独立审批。EE 保护各生产环境 `<service>/<env>`，CE 将默认分支写入与合并限于 Maintainer 及以上并关闭强推。受保护 Runner 按 `policy/approvers.yml` 核验手动作业操作者。

### 2. L1 · 认证执行积木与极薄编译器（`policy/blocks/` + 根 `.gitlab-ci.yml` · 仅人维护）

**唯一持有生产部署凭据的平面**，包含三类受保护资产：
- **策略基线**：`policy/environments.yml`（服务/环境拓扑、资产白名单与黑名单、晋级顺序）与 `policy/approvers.yml`（各环境审批角色与人数、低风险 `skills/` MR 策略）。
- **认证 CI 积木库（`policy/blocks/`）**：经过测试、参数化的受保护 GitLab CI 作业模板，封装全部执行脚本与凭据调用，对外只暴露清晰输入参数与标准终态（`PASS` / `SUCCEEDED` / `FAILED` / `ROLLED_BACK`）：
  - `block/build_and_attest`（构建与制品摘要签名）
  - `block/deploy_and_smoke`（目标环境部署与固定冒烟验收）
  - `block/blast_radius_scan`（`git diff` 与冻结窗机械扫描）
  - `block/human_approval_gate`（受保护环境审批与清单双重验签）
  - `block/progressive_canary`（渐进灰度放量、SLO 机械守卫与自动熔断回滚）
  - `block/jms_reconcile_deploy`（JumpServer 待对账部署与回退）
- **无状态编译器**接收 `service`、`target_env` 两个类型化输入，发布时均须符合 `^[a-z][a-z0-9_-]{0,62}$`。编译器按安全层级选择变更阶段及其依赖，生成 GitLab 原生动态子流水线。实际环境名为 `<service>/<env>`，`deployment_tier` 分别为 `development`、`staging`、`production`。

`policy/environments.yml` v2 以 `projects`（GitLab 命名空间路径）、`project_ids` 或 `sources` 绑定服务。路径忽略大小写，单条来源同时配置的路径和 ID 均须匹配。`sources[].build` 可指定作业名和制品路径。`path_prefixes` 按目录边界限定新旧路径。每个服务至少有一个授权来源和一个目标。发布作业与 SOP 候选门禁独立回查来源项目。

目标的 `requires` 仅引用同服务的同级或较低层级目标，依赖图无环。每个生产目标须直接或间接依赖预生产目标。生产发布逐项核验同服务直接依赖，取 SOP 链、目标与预生产依赖的最短有效期，并受回执到期时间限制。`prod-cn`、`prod-eu` 可共用 `pre`，各自保留部署记录与回退锚点。

每个目标可声明最多八个 `dependencies`，每项为 `{service, target_env}`。目标必须存在，禁止重复、自依赖及跨 `requires` 和 `dependencies` 两类边的环。不同服务可共享 `lock_domain`，例如 `orders/prod` 与 `billing/prod` 共享 `shared-db-prod` 时，两者共用 `deploy-shared-db-prod` 串行组与同一持久账本的排他对账域。

受保护门禁、发布编译、动态子流水线和只读规则发布作业通过 `scripts/ensure-deps.ts` 按 Node 版本、ABI、平台、架构和根目录依赖清单内容复用只读依赖，`verify-default` 始终独立安装全工作区依赖。每个作业在独立可写目录中硬链接只读文件，跨文件系统时复制，缓存不可用时直接安装。

### 3. L2 · 声明式交付 SOP（`sop/` · 初始开箱即用，可发 Issue 演进）

`resolveEffectiveSop` 优先使用服务契约的 `sop`，其次使用 `sop/services/<service>.sop.yml`，其余服务共用 `sop/blueprints/standard-cd.sop.yml` 并注入服务名。显式路径缺失、已有文件无效、符号链接或身份不符均阻断发布。SOP 仅组合认证积木与声明式参数。`sop/experiments/` 仅供影子对账，生产及非生产的有效 SOP 均排除此目录。

`risk_escalation` 只能收紧门禁。生产审批角色按目标名、`tiers.prod`、`environments.prod` 依次取首个已配置集合，再并入风险规则与应急角色。人数和观察分钟数取最大值，错误率与 P99 阈值分别取最小值。高风险至少两人审批。升档波次去重升序后，若数量不少于基础波次且对应百分比逐项不大于基础值，则采用升档波次。其余情况取两组波次的有序并集。

以下服务沿用标准阶段，按迁移路径收紧发布条件。

```yaml
apiVersion: detent.sop/v1
service: cart
extends: sop/blueprints/standard-cd.sop.yml
risk_escalation:
  - when: {diff_matches: ["apps/cart/migrations/**/*.sql"]}
    add_approvers: ["role:dba", "role:tech-lead"]
    min_approvals: 2
    override_rollout: [5, 25, 100]
    override_bake_minutes: 30
    override_auto_rollback_on: {error_rate_gt: 0.003, p99_ms_gt: 600}
```

经验仓初始即预置三套开箱 SOP 蓝图（`sop/blueprints/`）：
- **`standard-cd.sop.yml`（标准流）**：内环 L4 自治 → Staging 自动部署与冒烟实证 → 单人双栏确认卡审批 → Prod `20% → 100%` 灰度观察 + 越线自动回滚 → 复盘。
- **`high-risk-cd.sop.yml`（核心/高危流）**：自动升档触发 → 双人跨角色审批 → 冻窗校验 → `5% → 25% → 100%` 逐波确认与更长观察窗。
- **`break-glass-hotfix.sop.yml`（P0 应急止血快车道）**：仅限 `severity::P0` 且由 On-call Owner 触发，允许压缩观察窗但强制保留制品溯源与一键回滚锚点；若 24h 内未完成事后复盘，自动冻结下一次快车道资格。

---

## 二、渐进式交付全链路与五道防幻觉机械锁

系统按风险等级将交付拆分为**内环自治**与**生产机械执行**，以五道互锁机制确保 AI 幻觉无法穿透到生产：

1. **内环 L4 高度自治（`autonomy: agent_loop`）**：在 `dev` 与 `pre_prod` 阶段，构建、冒烟失败事件直接由 Webhook 唤醒原 Issue 的 DSH 会话；DSH 自主排障、协作修复并重跑，直至产出真实绿灯实证，避免低级琐事打扰审批人。
2. **数据库兼容性与机械升档**。GitLab Compare 按服务前缀检查迁移文件和 `.sql` 文件的新旧路径。扫描仅取新增行，忽略注释与删除行，支持跨行语句。Expand 变更触发 `ddl`，生产要求 DBA 和技术负责人独立批准，至少两人，默认高风险波次为 `[5, 25, 100]`。删表、删列、截断、改变列类型及表列重命名属于破坏性 Contract DDL，生产无条件以 `irreversible_ddl_blocked` 阻断，`dev` 与 `pre_prod` 保留高风险标记供验证。

   **携证跃迁 + 机械爆炸半径扫描**：`propose_release` 与受保护作业均不采信模型口述，独立反查 GitLab 实证链（受保护主干 `git_sha` ↔ 构建产物 `image_digest` ↔ 未过期的前置环境绿灯），并直接扫描 `git diff` 与冻结窗触发 `risk_escalation` 自动升档。
3. **双栏确认卡 + 作业侧独立双重验签**：确认卡将服务端直出的机械实证区与 DSH 研判区物理隔离；人工批准触发受保护作业后，作业启动第一步独立复核：
   - 目标 `(service, target_env)` 命中受保护分支 `policy/environments.yml` 白名单且未命中黑名单；
   - 批准者真实身份命中 `policy/approvers.yml`（含动态升档追加角色）且非 Bot 自身；
   - 重新计算冻结清单摘要与批准绑定的 `manifest_sha256` 完全一致；
   - 确认卡与受保护作业复验 `expected_prod_base_sha`、`target_baseline_sha` 与实证有效期。生产目标两条基线相同，发送前另核生产探针。非生产目标以生产基线计算风险，`rollback_sha` 取本环境的目标基线。
4. **同锁域串行与 JumpServer 对账**
   - `lock_domain` 默认 `<service>/<env>`。GitLab 的 `resource_group` 为 `deploy-<lock_domain>`，`ReconcileLedger` 以相同锁域索引未结清动作和逾期应急复盘。共用基础设施的服务可声明同一锁域。
   - 面向 JumpServer 等外部异步通道，严格执行**先对账、发前占位、超时止血、终态结清**：
     1. 进入 `resource_group` 后先检查是否存在未结清的 `PENDING_RECONCILE` 记录；若存在，以确定性外部标识 `detent-<projectId>-<issueIid>-<short_manifest_sha>` 核查 JumpServer 实际作业与现网版本——可权威确认安全终态则结清续跑，否则立即中止并回写线索置 `bot::blocked` 等人工核实；
     2. 调用外部接口前先落盘 `PENDING_RECONCILE`（绑定 `execution_id`、`manifest_sha256`、目标资产与动作标识）；
     3. 断连、崩溃或轮询超时保留 `PENDING_RECONCILE`，绝不盲目重试导致生产双发；
     4. 拿到明确终态（`SUCCEEDED` / `FAILED` / `ROLLED_BACK`）后结清记录。
5. **脊髓反射式灰度熔断 + 固定验收回写**：
   - Prod 灰度观察窗由 `block/progressive_canary` 机械轮询客观 SLO（错误率、P99 延迟、探活/重启）；一旦越线，**机械层秒级直接触发回滚**（绝不等待 LLM 推理完再止血），同步向 `bot/` 发送 `rollback_alert` 唤醒 DSH 查根因。
   - 结清后复测版本与就绪状态，写入 `detent-evidence/<stage>.json` 与 `detent-evidence/receipt.json`。部署 API 仅向业务仓写入实测 SHA，回滚时记录恢复的版本。Detent 经验仓的部署记录仅由 GitLab 通过 `environment.action: start` 创建，关联执行作业及其制品。原单验收评论按清单、阶段和结果幂等更新，随后投递签名 `verification_result`。成功后的回调失败可重试，账本复用物理结果，保留成功验收。失败与回滚将工单标为 `bot::blocked`。

`PromotionReceipt` 用 `DETENT_ATTESTATION_KEY` 对规范 JSON 做 HMAC-SHA256 签名。受保护作业核验来源项目、服务、目标与层级、提交与制品、经验仓及作业身份、有效期和签名。

跨服务依赖按 `service/target_env` 查询经验仓所有状态下的最新部署。部署和作业须在受保护默认分支成功，作业制品 `detent-evidence/receipt.json` 须在有效期内，结果为 `SUCCEEDED`，来源项目须获准交付依赖服务。受保护作业复验 HMAC，来源仓默认分支的当前部署 SHA 须与该依赖回执一致。清单独立冻结各依赖的版本、摘要、作业、链接与验证和到期时间。最早的证据到期时间约束整张确认卡。回滚、丢失、漂移或复算差异阻断交付。

同服务晋级先查经验仓中该目标所有状态下的最新部署。部署与关联作业均须在受保护默认分支成功，回执须为 `SUCCEEDED`，业务仓最近一次成功部署的 SHA 须与请求一致。任一核验失败即阻断晋级。仅当经验仓确认该目标的部署记录为空时，`staging` 可采信业务仓 `staging_verify` 的匹配实证 `detent/staging.json`，此时业务仓的历史部署不参与判定。

---

## 三、状态机防膨胀公约与分层变更决策矩阵

持续交付系统长期运行最容易陷入的架构退化，是**每出一个线上故障或业务特例就在状态机里加新状态、加分支、加 `if/else` 跳转**。结果既把流程写成无人敢动的意大利面，又彻底扼杀 Agent 自主性。

全仓对状态机演进实行严格的**“轨道克制，智能承压”**治理公约：

### 1. 四层“先轻后重”决策漏斗（什么时候用什么做？）

当团队遇到新痛点、新规范或线上教训时，**必须自上而下依次判定；前一层能解决的，严禁下沉到后一层**：

| 优先级 | 归属层次 | 什么时候应该放这里？ | 典型例子 | 为什么绝不放进状态机？ |
| --- | --- | --- | --- | --- |
| **P1（默认首选）** | **DSH 自主推理 / 子代理 + L3 `skills/` & `lessons`** | 所有**诊断、排障、沟通、风险研判、上下文补全、单次踩坑复盘**等开放性认知问题 | Staging 失败日志排查、发布前核对连接池配置、红队审计关注点、历史 #320 缓存预热经验 | 属于高维开放推理空间，塞进状态机会引发无穷分支爆炸并破坏反剧本原则 |
| **P2（策略调参）** | **L2 `sop/*.sop.yml` 参数与 `risk_escalation` 规则**（不增删阶段节点） | 既有门禁框架下的**阈值、时间窗、比例、角色与路径匹配微调** | 新增晚高峰冻结窗、将错误率熔断阈值从 1% 调至 0.5%、将 `src/billing/**` 加入高危升档、灰度改为 `[5, 25, 100]` | 纯数据参数调整，**零新增状态节点、零新增转移边**，不增加状态机复杂度 |
| **P3（节点内聚）** | **L1 `policy/blocks/` 认证积木内部实现** | 既有阶段内部需要更强的**机械检验能力、协议适配或有界抖动重试** | 爆炸半径扫描支持 Terraform 文件、冒烟积木增加 gRPC 探活、SLO 守卫接入新监控源、网络抖动指数退避重试 | 属于单节点内部实现细节，对外仍只吐统一终态信号，严禁把内部子步骤暴露成顶层状态 |
| **P4（最后手段）** | **真正更新状态机拓扑**（增删/重构 `sop/` 顶层阶段；极罕见调整 L0 宪法） | **仅当同时满足核心准入判据时**（见下文第 2 节） | 在 Staging 与 Prod 之间新增物理隔离的 `pre-prod` 验收域；新增须由独立法务/安全角色拍板的强阻断审批门；新增独立串行锁与回滚锚点的变更阶段 | 只有不可逆风险跃迁与跨主体权责交接，才配占用状态机节点 |

### 2. 什么时候才允许真正更新状态机？

提出**新增或拆分顶层状态/阶段**前，必须正面回答以下判据；**四项全不满足一律驳回，退回 P1–P3 处理**：
1. **跨安全/凭据域边界**：该节点涉及进入一个新的物理/逻辑环境或切换不同的 CI 执行凭据域；
2. **不可逆生产风险边界**：若放任 AI 自主决策或发生幻觉，将可能造成不可逆的数据损坏、资金损失或大规模不可用，必须由机器强拦截；
3. **跨权责主体硬挂起**：流程必须暂停并移交另一独立责任人（或外部强合规系统）作出具法律/审计效力的显式批准；
4. **独立并发互斥或独立回滚锚点**：该阶段需要独立的 `resource_group` 锁或独立的版本回滚恢复点。

### 3. 四条防膨胀硬性预算（CI 门禁 + 评审双卡控）

1. **`bot/` 零业务状态机预算**：`bot/` 仅允许持久化基础设施状态（按单收件箱、幂等键、确认卡索引、Lesson 索引）；任何试图在 `bot/` 引入发布阶段表、灰度步进状态或定时状态轮询的设计均属越界。
2. **Issue 顶层互斥标签封顶预算**：全局严格收敛为 **5 个互斥状态标签**（见 [01 · GitLab Issue 所见即所得体验](01-gitlab-issue-ux.md)），禁止为细分过程扩增顶层标签。
3. **SOP 非图灵完备有限 DAG 预算**：
   - `sop/*.sop.yml` 严格限定为**有限无环有向图（DAG）**：严禁循环跳转（`goto`/`while`）、严禁任意条件表达式脚本、严禁针对单类报错编写异常分支跳转；
   - **重试与修复永不画成 SOP 回路**：瞬时网络/环境抖动重试封装在 **L1 积木内部**；业务/配置/测试失败后的诊断修复循环留在 **DSH 内环自治（`autonomy: agent_loop`）**；
   - 单条 SOP 最多 8 个顶层阶段。
4. **SOP 变体收敛与新陈代谢预算**：
   - 服务定制必须优先通过 `extends` 继承基础蓝图 + `risk_escalation` 动态升档表达，**严禁复制粘贴出碎片化 SOP 文件**；
   - 临时大促/专项流程规则必须带有效期或归档标记，过期即清理淘汰，防止历史特例永久沉积。
