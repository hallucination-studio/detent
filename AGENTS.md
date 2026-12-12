# Detent 开发与审查规范

本仓库是围绕 **GitLab Issue** 运转的高自主、可自进化持续交付 Bot 经验仓。不可变核心边界见[核心架构总纲](docs/CORE.md)，分模块设计见：
- [01 · GitLab Issue 所见即所得体验](docs/modules/01-gitlab-issue-ux.md)
- [02 · Bot 入口与零改 DSH 运行时](docs/modules/02-dsh-runtime-and-bot.md)
- [03 · 交付与进化 MCP 工具集](docs/modules/03-delivery-mcp-tools.md)
- [04 · 宪政式持续交付与状态机治理](docs/modules/04-protected-deployment.md)
- [05 · 双轨自进化与受保护门禁](docs/modules/05-self-evolution-rsi.md)
- [MVP · 首版垂直验收切片（#320 → #321 与 SOP 演进）](docs/MVP.md)

## 核心工程红线

1. **原版 DSH 零源码改动 & 零自研编排引擎**：模型调用、Agent Loop、上下文压缩、子代理委派与会话持久化直接使用原版 `@deepseek-ai/dsh-sdk-client`（经只读 `dsh/ops.patch.yml` 收口模型可用工具）；持续交付 DAG 编排、手动审批门禁、冻结窗与串行锁直接使用 GitLab 原生动态子流水线与受保护环境，绝不二次封装私有 Agent 引擎或自研工作流编排平台。
2. **凭据物理隔离与宪政防幻觉护栏**：`bot/` 与 DSH Worker 永不持有生产执行凭据；`constitution/`、`policy/blocks/` 与根 `.gitlab-ci.yml` 仅由人在受保护默认分支维护，且是唯一持有生产部署凭据的平面。跨入生产必须经过实证链核验、爆炸半径自动升档、CAS 基线防漂移、独立批准与 `manifest_sha256` 双重验签及灰度指标越线秒级机械回滚。
3. **身份由服务端令牌绑定**：MCP 服务端仅信任入口签发的短期 `BOT_TURN_TOKEN`，绝不信任模型入参中的用户名、角色或免审声明；权限与策略校验异常一律 fail-closed。
4. **GitLab Issue 所见即所得**：所有进度状态、双栏防幻觉发布确认卡、知识契约提案和审查卡、SOP 变更审查卡（含流程图 Diff 与回放报告）、实测验收证据与复盘经验均在原 Issue 清晰呈现；顶层互斥状态标签严格封顶 5 个，首屏用业务语言、细节进折叠、输出强制脱敏。
5. **无证据不入库、双轨路径隔离与状态机防膨胀**：`record_lesson` 按来源核实实证，以项目、工单和服务端核验的执行或故障锚点幂等；Bot 提起的受控候选 MR 仅允许经对应独立门禁触碰 `skills/**/*.md`（知识契约，须过回归门禁与人审合入）与零任意 Shell 的 `sop/**/*.sop.yml`（声明式流程，须过 L0 宪法图校验、历史回放与人审合入），绝不触碰 `constitution/`、`policy/`、`.gitlab-ci.yml`、`dsh/` 或 `bot/`。状态机严格遵循四层防膨胀决策漏斗，`bot/` 保持零业务状态机，`sop/` 保持非图灵完备有限 DAG。

Bot 与 Worker 共用非特权 UID。启动时核验 `BOT_DATA_ROOT` 的配置路径与真实路径均位于 Git 仓库之外。每单目录权限为 `0700`，`agent-instructions` 只加载链接到发布版 `dsh/AGENTS.md` 的 `cwd/AGENTS.md`。关闭 `tool-fs` 和 `tool-fs-search`，隔离共享 SQLite 与其他 Issue 会话。只读 `skill-filesystem` 提供领域技能。

`read_issue_context` 始终在 `service_context` 下列出 `available_services`、`available_rule_paths` 和 `available_skill_paths`。`available_services` 仅列出当前项目获准的服务。唯一服务自动绑定，多服务按显式 `service` 选择。未绑定时 `service` 与 `sop_path` 为 `null`，经验检索仍按读权开放。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。非空 `skill_paths` 最多选读 8 个发布版 Markdown 文件，`skill_sources` 保留含前言的 UTF-8 原文和 SHA-256 基线。继承规则和参数约束见蓝图与积木清册注释。

`issue.timeline` 按时间正序呈现最近 20 条带作者和链接的有效评论，过滤本轮受理占位并折叠历史卡片的 JSON、流程图、知识契约 Diff 与 Shadow SOP 旁路对账。顶层 `open_capability_gaps` 仅收录原单 Bot 卡片中经结构、内容和缺口 ID 核验的缺口。`active_proposal` 取自原单当前有效确认卡。`linked_items` 保留各 MR 的实证和 `matches_default_head`，`release_candidate` 与 `pre_env_evidence` 仅复用本项目受保护默认分支头的关联 MR 实证。同次读取按项目和流水线 ID 复用失败诊断。

`find_lessons` 按游标分页浏览已回写原单的有效经验，可按 `service` 精确筛选。每次调用按发言人对 `source_project` 的实时 GitLab 读权过滤，授权的跨项目经验经脱敏进入当前 Issue 会话。系统回合仅限本项目。

交付 MCP 固定六个工具。`record_lesson` 的 `execution` 绑定签名验收回调，`incident` 接受关联流水线系统事件或 Developer 及以上用户评论，`postmortem` 仅接受此类用户评论。故障和恢复链接逐条核验原单归属，修复 MR 与提交还须在受保护默认分支可达。经验与原单复盘卡独立于可选知识 MR 持久化。

`propose_skill_change` 接受获准项目的 Developer 及以上用户评论或验收系统回合，引用可读经验或可核验实证。系统引用限本项目经验与本轮回执。技能路径逐级排除符号链接，单文件上限 32 KiB，原文或其 JSON 表示触发脱敏即拒读。内容基线漂移、预检拒绝和试跑均保持 GitLab 原状。知识门禁与 Bot 共用 `policy/skill-verify.ts`，逐项核验冻结契约，`new_unfrozen` 进入重点人审。两轨均要求 CE 受保护分支 Maintainer 合入或 EE CODEOWNERS 审批。

空正文的 Issue 打开或重开事件静默受理，同单连续排队的同人评论合为一轮，绑定最后一条事件。每轮合并根会话的纯文本答复，整轮为单个澄清 JSON 时渲染选项卡。只读子代理负责高风险或生产发布与重要 SOP 取舍的反例审查，以及多作业或原因不明的故障诊断，发现仅在结束答复中返回。

整轮 `capability_gap` 声明以项目、工单、类型、能力标识、服务与目标环境确定缺口 ID。原单按 Bot 作者和精确尾标幂等更新。受保护规则发布原子切换只读版本后，按提交中的 `Detent-Gap` 引用投递签名 `rules_published`。入口核验项目白名单与原单卡片，按修订和缺口去重。复验只读，旧卡保持失效，成功等待确认，仍有缺口或执行失败则阻断，保留 `bot::done`。

`BOT_REASONING_EFFORT`、`BOT_MAX_TOKENS` 控制原生推理与输出上限。兼容网关支持 `BOT_THINKING_FORMAT`、`BOT_MAX_TOKENS_FIELD` 和显式指定的 `BOT_THINKING_BUDGET_FIELD`。DashScope 自动采用 `qwen` 和 `max_tokens`，`deepseek-*` 的启用档位映射为 `low`、`high` 或 `max`。

`policy/environments.yml` v2 通过 `projects`、`project_ids` 或 `sources` 绑定来源项目。Bot、受保护作业和候选门禁共用项目与服务授权。单仓多服务可各自指定构建作业、制品路径和风险扫描前缀。有效 SOP 按服务指定路径、`sop/services/<service>.sop.yml`、标准蓝图解析，并注入服务身份。指定路径或已有文件校验失败即阻断。

目标名独立于 `dev`、`pre_prod`、`prod` 安全层级。`requires` 与每目标至多八个 `dependencies` 组成全局无环图，生产目标须沿同服务前置链可追溯到预生产目标。跨服务依赖只采信受保护默认分支最新部署的 `SUCCEEDED` 回执及对应来源仓当前部署 SHA。清单按服务和目标冻结回执，最早期限生效，漂移或回滚使确认卡作废。各目标均由 `propose_release` 冻结确认卡，原单 `approve <manifest_sha256>` 启动受保护流水线。非生产目标 `min_approvals` 为零。生产核验全部直接前置实证与独立审批，风险升档只收紧角色、人数、放量、观察期和回滚阈值。

迁移文件和 SQL 路径触发 `ddl` 升档。生产允许兼容性 Expand 变更，新增的删表、删列、截断、改列类型及表列重命名一律触发 `irreversible_ddl_blocked`。非生产目标保留升档标记。

GitLab `resource_group` 与 `ReconcileLedger` 共用 `lock_domain`，默认 `<service>/<env>`。同域服务共享排他锁与待对账阻断。受保护作业结清物理状态并复测后写入签名 `detent-evidence/receipt.json` 和阶段实证，更新部署记录和原单，再投递回调。仅 `SUCCEEDED` 可作晋级实证。回调重试复用已结清的执行。

Bot 通过经验仓的 `POST /projects/:id/pipeline` 启动发布和候选 MR 门禁。专用 Maintainer 项目令牌 `DETENT_PIPELINE_TOKEN` 仅用于该端点，请求体只含受保护默认分支 `ref` 和类型化 `inputs`。`mr_iid` 为 `number`，候选门禁按 MR 串行执行。流水线来源为 `api`。

受保护门禁、发布编译、动态子流水线和只读规则发布作业通过 `node scripts/ensure-deps.ts` 按运行环境与依赖清单内容复用只读的根包依赖。`verify-default` 每次独立执行全工作区 `npm ci --ignore-scripts --no-audit --no-fund`。

同一 Bot 进程内，候选工具与 `open` 按仓库、默认分支、轨道、MR 和头 SHA 复用门禁。外部首次打开、`update` 和 `reopen` 触发验证。

受保护发布子流水线的 `manual` 经桥接与有效卡核验后原地更新授权进度。业务 MR 和尚无子流水线的发布父流水线的 `manual`、关联流水线的 `failed` 与 `canceled` 进入 DSH。同单同流水线的失败或取消取代排队的手动通知。轮末更新进度评论并保留已写入的 `bot::blocked` 或 `bot::done`。

SOP 变更提案要求真实用户评论及 Developer 或更高权限。`propose_sop_change` 按规范化的生效模式和范围计算候选幂等键并校验，返回 `effective_rollout` 与 `preflight`。七项历史回放与候选放量、冻结时刻及逐条风险规则的边界核验分别计数，均须通过。蓝图变更覆盖全部登记服务的有效 SOP。`mode: shadow` 专属 `sop/experiments/*.sop.yml`，允许继承蓝图或服务 SOP。旁路对账仅进入卡片折叠区与阶段实证，真实清单摘要保持不变。放量波次不同的结果为 `not_observable`。`dry_run: true` 与候选拒绝仅返回校验结果，保留原单评论、标签和 MR 状态。

流水线失败诊断最多包含五个作业，单作业读取上限为 4 MiB，每段脱敏日志尾部限 4,000 字符。确认卡冻结生产比较基线 `expected_prod_base_sha` 与目标基线 `target_baseline_sha`，任一漂移即作废。`rollback_sha` 取目标基线。生产目标使用自身最近的有效部署。非生产目标缺少部署时以请求 SHA 为目标基线，缺少生产部署时以目标基线为比较基线。

## 高自主性 Agent 与活文档铁律

- **不在 Prompt、Skill 或工具描述里教 Agent 一步步走路**：`skills/**/SKILL.md` 与 MCP 工具描述只声明业务目标、领域约束、硬边界与验收判据，禁止编写步骤化操作剧本、工具调用顺序/参数套路或针对单用例/单报错的补丁话术。
- **文档正向描述当前架构与边界**：直接描述当前系统行为、契约与不变量，保持简洁克制，删去否定式历史对比、废弃概念与实现流水账；架构或工具契约变更在同一提交同步对应模块文档与本文件。
- **小步垂直验证**：每批聚焦一个清晰模块或验收里程碑，先用单测固定权限、幂等、`manifest_sha256` + CAS 验签、L0 宪法图校验与“无证据不入库”不变量，再用真实 GitLab Issue 与受保护动态子流水线端到端验收。
