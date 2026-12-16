# 核心架构总纲

> **最高架构准则**：给原版 DSH 接近无限的隔离工程创造力，让它在任务发生时临时发明程序、实验与解决方案；把安全刀刃从“限制 AI 能写什么语言/组合什么积木”彻底转向“限制现实世界实际发生的副作用、信息流与权力增量”。

Detent 是一个以 **单一 GitLab Repo** 为所见即所得协作与原生调度中心、以 **原版 DeepSeek Harness（DSH，零源码改动）** 为自主工程主体、以 **独立多维验证 + 目标侧强制授权 + 被动式副作用清算账本** 为现实安全边界的开放式持续交付系统。

---

## 一、核心元模型：四原语 × 三证明 × 两类授权

系统不预设“所有交付都必须表现为容器镜像发布”。无论面对线上数据修补、热配切换、在线索引、模型权重、多仓大版本联调、公共 SDK 发布、P0 应急止血还是端到端需求改码上线，底层均统一表达为四个通用对象：

| 对象 | 回答的核心问题 | 权威承载 |
| --- | --- | --- |
| **`Intent`（交付意图）** | 为什么要改变世界？业务目标、约束与验收条件是什么？ | GitLab Issue 与受控上下文 |
| **`Change`（候选变更）** | 准备让世界发生什么具体变化？ | 具备确定内容摘要的 MR、冻结差异、配置 Patch、IaC Plan、批处理包或切换清单 |
| **`Grant`（有限授权）** | 谁在何种范围、预算、现实前提与期限内允许执行？ | 单次精确授权（类型 A）、受限探索授权（类型 B）或 T3-A 常设滚动授权派生的一次性 Grant |
| **`Receipt`（现实回执）** | 现实世界究竟发生了什么？异常项是谁？是否仍存在不确定性？ | 目标侧独立核验的 HMAC 签名回执（批量成功聚合 + 异常/跳过/对账项逐条脱敏定位） |

失败处置显式拆分为五种独立能力：**停止（Stop）**、**撤销（Undo）**、**补偿（Compensate）**、**恢复（Recover）**与**接受残余后果（Accept Residual）**。

任何真实交付均须独立满足三个不可互相替代的证明：
1. **变更正确性**：候选方案符合真实业务意图与已沉淀的业务约束；
2. **影响可控性**：即便候选方案存在缺陷，最坏现实后果仍被强制锁死在授权范围、信息流与预算内；
3. **执行真实性**：物理世界实际变更状态经过独立确认，不确定性被诚实记录而非伪造成功。

---

## 二、双速运行时与三平面全景拓扑

系统将**极速交互/开放工程计算**与**受保护现实执行/清算**物理拆分为双速通道，共享同一个 GitLab 协作工作面：

```mermaid
flowchart TB
    HUMAN["团队成员与资源所有者"]

    subgraph GL["单一 GitLab Repo · 所见即所得与原生调度中心"]
        ISSUE["Issue 意图与单写者实时总览 Note"]
        THREAD["按需展开的单元 Discussion Thread"]
        REPO["Branch / Commit / MR 液态与凝胶资产"]
        PIPE["Pipeline / Runner / Schedule / OIDC 原生调度"]
        EVIDENCE["Artifacts / Registry 实证与检查点"]
        HISTORY["Environment / Deployment / Release"]
    end

    HUMAN <--> ISSUE
    HUMAN <--> THREAD

    subgraph HOT["极速热通道 · 秒级反馈与物理隔离完整工程自由"]
        ENTRY["薄入口 身份绑定、信息流过滤与单写者投影"]
        DSH["原版 DSH 零改动 · 按权限域拆分的持久会话与子代理"]
        LAB["预热隔离计算池 内核/容器隔离 · 完整 Shell/FS/Code/Test"]
        READ["受限只读观测网关 密级与查询成本控制"]
    end

    ISSUE --> ENTRY --> DSH
    DSH <--> READ
    DSH <--> LAB
    LAB --> REPO
    LAB --> EVIDENCE

    subgraph VERIFY["独立验证平面 · 不信任候选者自证"]
        ORACLE["七重去相关预言机与资源所有者契约"]
        TWIN["六维差分验证 V0-V5 与出站捕获"]
        PREVIEW["三栏物理后果确认卡与反事实边界样本"]
    end

    REPO --> PIPE
    PIPE --> ORACLE
    PIPE --> TWIN
    ORACLE --> PREVIEW
    TWIN --> PREVIEW
    PREVIEW --> THREAD

    subgraph VAULT["受保护执行与清算平面 · 有限权力与诚实清算"]
        AUTH["单次授权 / 常设滚动授权 / 受限探索授权"]
        OIDC["短期工作负载身份 OIDC"]
        LEDGER["被动式副作用清算账本 原子额度与围栏代次"]
        ENFORCER["七类操作族与目标侧强制约束"]
        GUARD["目标侧独立 P0 服务 · 仅缩权机械止血保护"]
    end

    PREVIEW --> AUTH
    THREAD --> AUTH
    AUTH --> OIDC --> LEDGER --> ENFORCER
    GUARD --> ENFORCER

    ENFORCER --> WORLD["真实世界 应用、数据、配置、云、外部系统"]
    WORLD --> RECEIPT["独立现实核验与签名回执 含异常逐项定位"]
    RECEIPT --> LEDGER
    RECEIPT --> HISTORY
    RECEIPT --> EVIDENCE
    HISTORY --> ENTRY
```

---

## 三、引擎仓、协作中心仓与业务应用仓

“单一 GitLab Repo”指团队的交付协作中心。平台开发、协作治理和业务代码分别归属三类仓库。

| 仓库 | 职责 |
| --- | --- |
| **Detent Engine Repo（本仓库）** | 维护 `gitlab/`、`runtime/`、`verification/`、`effects/`、`clearinghouse/`、`storage/`、DSH 配置、引擎测试与构建脚本。通过 [Dockerfile](../docker/) 构建控制面、隔离工程池和受保护 Runner 的 OCI 镜像。仓内治理与演化样例供开发和契约测试使用。 |
| **Collaborative Hub Repo（协作中心仓）** | 团队在这里通过 Issue、讨论串和 MR 协作，维护治理契约与演化成果。GitLab 使用[轻量 CI 模板](../templates/hub/.gitlab-ci.yml)调度镜像内的校验器和受保护作业。仓内零引擎源码。 |
| **Business Application Repos（业务应用仓）** | 各自维护业务源码、测试、构建和应用 MR。Hub 的交付单元通过 MR、提交 SHA 和制品摘要关联业务变更。 |

独立 Hub 的目录布局如下。每个资源域由唯一的所有者契约定义，常设授权列表可为空，四类演化目录按需建立。

```text
hub/
├── README.md                           # 团队协作说明
├── .gitlab-ci.yml                      # Hub 校验与五类受保护作业
├── .gitlab/
│   ├── CODEOWNERS                      # 覆盖 /trust/ 与 /.gitlab-ci.yml
│   └── issue_templates/                # 交付意图与验收条件
├── trust/
│   ├── resource-owners/                # 资源域、不变量、密级与恢复契约
│   └── authorization/standing-grants.yml  # 仅 T3-A 资源域可配置常设授权
├── knowledge/                          # 经确认的约束与经验
├── skills/                             # 只读发现的领域知识
├── solutions/                          # 凝胶与晶态方案，合入不授予生产权
└── evaluations/                        # 独立反例、脱敏夹具与回归断言
```

[Hub 校验器](../scripts/verify-hub-repo.ts)检查 CI、CODEOWNERS、治理契约与已有演化成果。受保护作业从引擎仓构建的[不可变镜像](../docker/protected-runner.Dockerfile)启动。GitLab 与引擎各组件的职责边界如下。

| 职责域 | 核心负责 | 绝对不负责 |
| --- | --- | --- |
| **GitLab** | 工作面、版本、原生并发/定时调度、审批上下文与审计锚定 | 替代真实资源状态或充当高频事务库 |
| **`gitlab/` 入口与投影** | 身份与受众密级鉴权、事件路由、单写者总览与进度投影 | 自研业务流程状态机或编排调度 |
| **`runtime/` + 原版 DSH** | 双速计算调度、内核/容器隔离、研究、编程、实验与液态归档 | 持有生产凭据或自行扩大授权 |
| **`verification/`** | 六维差分（V0–V5）、七重预言机、变异自检与确认卡生成 | 放宽受保护门禁或向候选泄露隐藏真值 |
| **`clearinghouse/`** | 授权消费、累计预算原子扣减、冲突围栏代次与签名回执 | 定时器、主动调度、DAG 边或任何业务概念 |
| **`effects/` + 目标资源侧** | 七类操作族执行、资源所有者契约强制、真实基线 CAS 与仅缩权止血 | 依赖模型口头承诺维持生产安全 |

[控制面](../gitlab/src/server.ts) 的各 Pod 共用 MySQL 8 控制库，周期扫描未领取或租约过期的队列。总览投影默认按数据库、项目和 Issue 获取 MySQL 命名锁，在锁内重读、合并和发布 Note。

[运行时存储](../runtime/migrations/001_init.sql) 使用 MySQL 8 控制库的独立迁移域。`runtime_units` 固定单元权限域，`runtime_domains` 维护密级高水位与租约，`runtime_sessions` 按模式保存原生快照，`liquid_artifacts` 追加脱敏先例。MCP 与 DSH 共用本轮临时工作区，轮末清理，跨 Pod 恢复无需持久本地目录。

目标侧通过 `npm run start:kill-switch` 独立启动 [P0 服务](../effects/src/kill-switch-server.ts)。服务仅使用 `kill_switch` 连接池、独立签名密钥和按资源域配置的缩权动作白名单，向 `protections` 追加保护记录。目标侧写入守卫按保护代次执行约束。

---

## 四、六条核心架构不变量

1. **无限工程创造 × 物理隔离**：工程计算池完整开放 `tool-fs`、`tool-fs-search`、`tool-bash`，通过内核/容器隔离切断宿主机、清算库、隐藏真值与生产凭据可达性。
2. **七类操作族 + 两条正交红线**：一切真实变更经由 `git.propose`、`artifact.publish`、`pointer.switch`、`data.patch`、`infra.apply`、`job.run_bounded`、`external.invoke` 执行，全局叠加**信息流/受众密级控制**与 **$\Delta\text{Authority} > 0$ 独立权力审查**。
3. **不信任候选者自证**：验证深度 V0–V5 降级必收紧授权，未观测必标未知；核心验证器须通过 `5/5` 变异测试自检，辅以两轮清房盲测、隐藏事故集与反事实边界样本。
4. **编排与清算物理分离**：清算账本仅维持 `RESERVED → PREPARED → MAY_HAVE_APPLIED → CONFIRMED / PROVEN_NO_EFFECT / PARTIAL → CLOSED_WITH_REMAINDER`；账本故障严格 fail-closed，与目标侧独立**仅缩权**止血解耦。
5. **安全 × 效率分级治理（T0–T4）**：T0/T1/T2 零人工审批秒级响应；T3-A 以正向准入 + 四重风险预算的常设滚动授权消灭橡胶审批；类型 B 受限探索授权支持安全围栏内自主调优；T3-B/T4 聚焦实质性物理后果审批。
6. **液态 → 凝胶 → 晶态代谢**：首次一次性脚本默认保持液态并生成精简索引（控制先例复用 Token 开销），严禁直入主干；按长期价值晋级凝胶或结晶为无 LLM 确定性自动化，并严格坚持**成熟度 ⊥ 权限**与 TTL 退化治理。

---

## 五、模块架构地图

| 文档 | 覆盖范围 | 核心契约要点 |
| --- | --- | --- |
| [01 · 单一 GitLab Repo 工作面与调度](modules/01-gitlab-workspace-ux.md) | `gitlab/` 与人类交互面 | 单写者总览 Note、进度节流流式投影、延迟讨论串、4 通知预算、三权批准、短定位码、受众密级、CE/EE 能力基线 |
| [02 · 极薄入口、双速运行时与隔离 DSH](modules/02-dsh-isolated-runtime.md) | `runtime/` 与 `dsh/` | 原版 DSH 零改动、热通道 A/B 分流、跨平台内核/容器隔离契约、按权限域多 Session、短期令牌与遥测 |
| [03 · 通用能力 MCP 与七重去相关验证](modules/03-capability-mcp-and-oracles.md) | `verification/` 与通用 MCP | 5 个无业务耦合 MCP 工具、六维差分（V0–V5）、七重去相关预言机、变异自检、三栏确认卡、精简液态先例索引 |
| [04 · 七类操作族、被动清算与分级授权](modules/04-effect-clearinghouse-and-guards.md) | `effects/`、`clearinghouse/`、`trust/` | 三种执行梯度、7 类操作族、资源契约、被动 ACID 账本与围栏代次、逐项异常回执、T0–T4 / T3-A / 类型 B 授权与仅缩权 P0 |
| [05 · 液态到晶态可执行自进化代谢](modules/05-liquid-to-crystal-evolution.md) | `solutions/`、`evaluations/`、`knowledge/`、`skills/` | 四类进化资产、液态/凝胶/晶态生命周期、长期价值晋级、成熟度 ⊥ 权限、合并退役与潜规则沉淀 |
| [MVP · 新架构垂直验收矩阵](MVP.md) | 全系统端到端验收切片 | `#323 → #324` 开放交付、`solutions/release/` 容器发布、T3-A 常设/类型 B 探索授权、真实 GitLab 闭环与故障注入 |
