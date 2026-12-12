# 核心架构总纲

本系统是一个围绕 **GitLab Issue** 运转的高自主、可自进化持续交付 Bot。整体采用**单一经验仓**形态，直接嵌入**原版 DeepSeek Harness（DSH，源码零改动）**承载模型调用、Agent Loop、上下文压缩、子代理委派、Skill 热发现与会话持久化，并以 **GitLab 原生 CI/Protected Environments** 承载全部机械执行与安全门禁——**零自研工作流编排引擎**。

---

## 一、经验仓拓扑与宪政分层

所有交付智能、流程契约、领域知识与生产门禁收敛在同一经验仓内，按**“宪政分层 + 凭据物理隔离”**划清变更权限：

| 层次与位置 | 职责 | 维护与演进权限 | 生产凭据 |
| --- | --- | --- | --- |
| **`bot/`** | 接入 GitLab Webhook（评论/审批/流水线与部署事件），验明身份，按单串行唤醒 DSH，并提供极薄高内聚 MCP 工具服务（**零业务状态机**） | 人 | 无（仅持协作、只读、候选 MR 与专用流水线启动凭据） |
| **`dsh/ops.patch.yml`** | 配置官方 `sdk` profile 的只读技能根、模型工具与受控 MCP 服务 | 人 | 无 |
| **L0 · `constitution/`** | 不可变安全宪法与静态图校验器，以数学规则约束所有通往生产的路径不得绕过核心安全底线 | **仅人（受保护分支，Bot 永不可提 MR）** | 无 |
| **L1 · `policy/blocks/` 与根 `.gitlab-ci.yml`** | 平台认证的参数化 CI 执行积木、环境与审批人策略、以及无状态 SOP-to-CI 编译器（生成 GitLab 原生动态子流水线） | **仅人（受保护分支，Bot 永不可提 MR）** | **唯一持有生产部署凭据的平面** |
| **L2 · `sop/`** | **声明式持续交付 SOP**（初始开箱预置蓝图与服务覆盖；严禁内联任意 Shell，仅组合 L1 白名单积木与声明参数） | 初始预置；**用户可发 Issue 由 DSH 提受控 MR，经宪法/回放门禁与人审合入** | 无 |
| **L3 · `skills/`** | 声明发布、排障、红队审计、流程推演等领域约束与验收知识（反剧本）；按只读版本发布给 Worker 加载 | 人维护，Bot 可基于实证提关联原单 MR，须人审合入 | 无 |

---

## 二、系统总览与双闭环

系统由**渐进式持续交付环**与**知识/流程双轨进化环**组成。核心哲学为**“硬轨道 × 自由灵魂”**：阶段内部高度自治，跨风险边界绝对机械，所有人类可见的事实、确认卡、实测证据、流程图 Diff 与复盘结论全部沉淀在原 GitLab Issue 上：

```mermaid
flowchart TB
    HUMAN["团队成员（GitLab Issue）"] <-->|"所见即所得：交付推进 / 双栏确认卡 / 发 Issue 改 SOP"| ISSUE["GitLab Issue（事实与对话唯一工作面）"]
    ISSUE -->|"Webhook（评论 / 批准 / 改流程指令）"| BOT["极薄 bot/（鉴权 + 同单串行队列 + MCP）"]
    BOT <-->|"短期作用域令牌 · 长周期持久会话 · Zstd 恢复"| DSH["原版 DSH Worker（零源码改动 · 每单独立 worktree 与 sessionHome）"]
    DSH -.->|"自主委派原生子代理"| SUB["专家子代理团（红队审计 / SRE 排障 / SOP 推演）"]
    BOT <-->|"read_issue_context 规则与技能原文白名单"| RULES["发布版 L0 宪法、L1 目录、L2 SOP 与 L3 技能"]

    subgraph CD_RING ["渐进式持续交付环（GitLab 原生动态子流水线 · 零自研编排引擎）"]
        COMPILER["SOP-to-CI 编译器 + L0 宪法校验"] -->|"Dynamic Child Pipeline"| INNER["内环（L4 自治）：构建签名 + Dev/Staging 自主排障与固定冒烟"]
        INNER -->|"客观实证 + 爆炸半径自动升档"| GATE["准入边界（L2 机械）：双栏确认卡 + CAS 防漂移 + 人工强审批"]
        GATE -->|"Protected Env + resource_group + 待对账"| CANARY["Prod 灰度（L3 机械看护）：渐进放量 + 指标越线秒级自动回滚"]
    end

    BOT -->|"propose_release：冻结 manifest_sha256"| GATE
    HUMAN -->|"人工确认批准"| GATE
    INNER -.->|"构建/冒烟事件唤醒"| BOT
    CANARY -.->|"验收回执 / 熔断事件唤醒"| BOT

    subgraph EVO_RING ["双轨受控进化环（知识 + 流程）"]
        LESSONS["L3 已验证经验"]
        SKILLMR["skills/** 候选 MR"] -->|"路径白名单 + 反剧本 + 契约回归 + 人审"| SKILLS_PUB["发布只读 skills/"]
        SOPMR["L2 sop/**/*.sop.yml 候选 MR（零 Shell）"] -->|"Schema + 宪法图校验 + 流程图 Diff + 历史回放"| SOP_PUB["人审合入（支持 Shadow / 单服务灰度）"]
    end

    DSH -->|"验收、故障与恢复复盘 record_lesson"| LESSONS
    DSH -->|"可读经验或实证 propose_skill_change"| SKILLMR
    LESSONS -->|"find_lessons 按发言人读权分页"| DSH
    DSH -->|"用户发 Issue / 证据提案：propose_sop_change"| SOPMR
    SKILLS_PUB -->|"只读 skill-filesystem"| DSH
    SOP_PUB --> RULES
```

---

## 三、五条不可变核心铁律

以下五条边界构成系统底座，后续所有模块扩展与流程演进均不得突破：

1. **GitLab Issue 即所见即所得的工作面**
   - 团队成员只在 GitLab Issue 中推进交付、审阅双栏确认卡、查看实测证据、复盘经验以及发起 SOP 流程调整，不引入平行审批或编排后台。
   - 一张 Issue 唯一映射一个持久化 DSH Session（由 `projectId + issueIid` 定位），贯通需求、内环排障、审批、灰度、复盘全生命周期；不同 Issue 独立工作目录并行运转。

2. **原版 DSH 零改动 + 零自研编排引擎**
   - 模型循环、上下文压缩、子代理委派、Skill 热发现与 Zstd 崩溃恢复完全交给原版 DSH；DAG 编排、手动门禁、环境审批、冻结窗与并发锁完全交给 GitLab 原生能力，项目只维护极薄胶水层与无状态 SOP-to-CI 编译器。
   - Bot 与 Worker 共用非特权 UID。`BOT_DATA_ROOT` 的配置路径与真实路径均在 Git 仓库外。`agent-instructions` 只加载 `cwd/AGENTS.md` 指向的发布版工作契约。关闭 `tool-fs` 和 `tool-fs-search`，隔离共享 SQLite 和其他 Issue 会话。领域技能由只读 `skill-filesystem` 提供。
   - `read_issue_context` 在 `service_context` 下列出 `available_services`、`available_rule_paths` 和 `available_skill_paths`。可选服务以当前 GitLab 项目的授权为准。唯一服务自动绑定，多服务按显式 `service` 选择，未登记项目仍可读取工单与获准经验。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。非空 `skill_paths` 最多选读 8 个发布版 Markdown 文件，`skill_sources` 保留含前言的 UTF-8 原文和 SHA-256 基线。

3. **凭据物理隔离与防幻觉机械安全锁**
   - `bot/` 与 DSH Worker 永不持有生产执行凭据；只有受保护默认分支上的 L1 CI 积木可读取生产凭据。
   - Bot 仅用 `DETENT_PIPELINE_TOKEN` 调用经验仓 `POST /projects/:id/pipeline`，请求体仅含受保护默认分支 `ref` 和类型化 `inputs`。候选门禁以数值型 `mr_iid` 绑定 MR 并按 MR 串行执行。
   - `policy/environments.yml` v2 声明来源项目与服务绑定、构建实证位置、单仓路径范围和环境目标。Bot、发布作业和候选门禁按 GitLab 项目身份独立核验。服务可指定 SOP，默认使用同名服务文件或注入服务名的标准蓝图。
   - 目标名与 `dev`、`pre_prod`、`prod` 安全层级分离。服务内 `requires` 与跨服务 `dependencies` 构成全局无环图，每个生产目标沿同服务依赖链可达预生产目标。`propose_release` 冻结制品、前置实证、验收项与生产和目标两条基线。原单 `approve <manifest_sha256>` 启动受保护流水线，非生产目标的角色审批人数为零。
   - 同服务生产晋级绑定同一提交与制品。跨服务依赖分别绑定授权来源的当前部署 SHA 与最新成功验收回执，受保护作业复验签名与有效期。受保护作业验签 Detent 部署回执，`staging` 也支持来源仓的 `staging_verify` 实证。回滚和失败回执均阻断晋级。`rollback_sha` 取目标基线，区域生产目标各自复验基线。
   - `lock_domain` 决定 GitLab 串行锁和 JumpServer 对账范围，默认 `<service>/<env>`。共享同一域的服务相互排斥。兼容性 Expand DDL 触发高风险审批，破坏性 Contract DDL 在生产一律阻断。作业在原单回调前落盘阶段实证和签名回执，重试沿用已结清的物理结果。
   - 跨入生产执行由五道机械锁兜底：**携证跃迁**（直查 GitLab 实证链，不信 AI 口述）、**机械爆炸半径扫描**（DDL/核心域/冻窗自动升档）、**双栏确认卡**（机械实证区与 AI 研判区物理分离）、**CAS 基线防漂移 + 独立双重验签**、**灰度指标越线秒级机械回滚**（绝不等待 LLM 推理止血），配合 `resource_group` 串行与 JumpServer 待对账止血，确保零有效批准即零生产执行。

4. **调用者身份由服务端强制绑定**
   - DSH 调 MCP 仅传工具名与参数；`bot/` 在每次唤醒时按已验明的工单与当前触发主体签发短期 `BOT_TURN_TOKEN`，经传输层注入请求头。
   - L1 能力缺口在原单按稳定 ID 更新。受保护规则发布后，验签并核实原单卡片的 `rules_published` 回合只读复验，发布权始终绑定独立的人类确认。
   - Shadow SOP 限于 `sop/experiments/`。旁路对账与真实发布清单隔离，候选波次差异标为 `not_observable`。共享蓝图候选按全部登记服务的有效流程回放。
   - MCP 服务端一律只依据验签令牌与 GitLab 实时权限判定调用者身份与访问边界，绝不采信模型入参中的身份声明，异常一律 fail-closed。
   - `find_lessons` 按游标分页浏览有效经验。每次调用按发言人对各 `source_project` 的实时 GitLab 读权筛选。获准的跨项目经验经脱敏进入当前 Issue 会话，系统回合仅限当前项目。

5. **高自主（反剧本）与宪政双轨进化**
   - 不在 Prompt、Skill 或工具描述里教 Agent 一步步走路；只声明目标、约束、边界与验收判据，把低风险内环交给 DSH 自主闭环，把风险盲区交给原生子代理红蓝对抗。
   - `record_lesson` 按签名验收、关联故障或完整故障与恢复链核实证据。执行 ID 或服务端派生的故障锚点负责原单幂等。`skills/**`（知识契约）与 `sop/**/*.sop.yml`（声明式流程）均只能经受限通道提候选 MR 并通过受保护独立门禁与人审，且任何 SOP 变更绝不可突破 L0 安全宪法。

---

## 四、状态机防膨胀总原则（轨道克制，智能承压）

持续交付系统长期演进的最大腐化风险，是把本该由智能推理或局部逻辑处理的细节不断塞进顶层状态机，导致状态爆炸、规则僵化并摧毁 Agent 自主性。全系统严格遵循**“状态机只守不可逆边界，其余复杂度由智能与积木吸收”**原则：

1. **先轻后重四层漏斗（能用前一层解决，绝不惊动后一层）**：
   - **第一优先 · DSH 自治 + L3 `skills/` / `lessons`**：一切诊断、排障、沟通、风险研判与单次踩坑经验，全部交由 Agent 认知与知识层吸收，绝不进状态机。
   - **第二优先 · 调整 L2 SOP 参数与 `risk_escalation` 规则**：阈值、冻窗、灰度比例、审批角色、高危路径匹配等策略微调，仅改数据不改状态图。
   - **第三优先 · 封装进 L1 认证积木内部**：某阶段内新增探测协议、扫描规则或有界抖动重试，全部内聚在积木内部，对外只吐标准终态信号。
   - **最后手段 · 真正更新状态机拓扑**：**仅当出现新的跨安全域 / 跨凭据边界 / 跨权责主体人工挂起点 / 不可逆变更阶段**时，才允许增删或重构 SOP 顶层阶段（且同步审视合并冗余旧阶段）。
2. **三项硬预算**：`bot/` **零业务状态机**（SQLite 仅存 `inbox`、`proposals`、`lessons`）；Issue 顶层互斥状态标签**封顶 5 个**；`sop/*.sop.yml` 严格限定为**非图灵完备有限 DAG**（禁循环跳转、禁任意表达式、禁单报错分支）。详见 [04 · 宪政式持续交付与状态机治理](modules/04-protected-deployment.md)。

---

## 五、模块架构地图

核心架构向五个独立模块展开，配合首版 MVP 验收切片直接驱动开发：

| 文档 | 模块范围 | 关键设计要点 |
| --- | --- | --- |
| [01 · GitLab Issue 所见即所得体验](modules/01-gitlab-issue-ux.md) | 人类交互面与状态呈现 | 5 标签封顶状态投影、双栏防幻觉发布确认卡、SOP 变更审查卡（含流程图 Diff 与回放报告）、旧卡/漂移作废与脱敏 |
| [02 · Bot 入口与零改 DSH 运行时](modules/02-dsh-runtime-and-bot.md) | `bot/` 与 `dsh/ops.patch.yml` | 零业务状态机、评论/流水线/部署事件路由、长周期会话、原生专家子代理团、鉴权规则视图、短期令牌与 Zstd 恢复 |
| [03 · 交付与进化 MCP 工具集](modules/03-delivery-mcp-tools.md) | 6 个 MCP 工具契约 | `read_issue_context` / `find_lessons` / `propose_release`（事实锚定与爆炸半径扫描）/ `record_lesson` / `propose_sop_change` / `propose_skill_change` |
| [04 · 宪政式持续交付与状态机治理](modules/04-protected-deployment.md) | `constitution/`、`policy/blocks/`、`sop/` 与 `.gitlab-ci.yml` | L0/L1/L2 宪政分层、SOP-to-CI 动态子流水线、五道防幻觉机械锁、灰度秒级熔断、JumpServer 对账、**状态机防膨胀决策矩阵** |
| [05 · 双轨自进化与受保护门禁](modules/05-self-evolution-rsi.md) | 知识（`Lesson`/`skills/`）与流程（`sop/`）演进 | 验收与故障复盘、知识契约基线及人审、发 Issue 改 SOP 闭环、宪法图校验与历史回放门禁、SOP Shadow/灰度生效与防膨胀路由纪律 |
| [MVP · 首版垂直验收切片](MVP.md) | `#320 → #321` 与 SOP 变更切片 | 宪政经验仓最小目录、三阶段落地路线、防幻觉/并行/复用/改流程实装验收清单 |
