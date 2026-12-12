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
4. **GitLab Issue 所见即所得**：所有进度状态、双栏防幻觉发布确认卡、SOP 变更审查卡（含流程图 Diff 与回放报告）、实测验收证据与复盘经验均在原 Issue 清晰呈现；顶层互斥状态标签严格封顶 5 个，首屏用业务语言、细节进折叠、输出强制脱敏。
5. **无证据不入库、双轨路径隔离与状态机防膨胀**：`record_lesson` 强制校验客观证据存在且按 `(projectId, issueIid, executionId)` 幂等；Bot 提起的受控候选 MR 仅允许经对应独立门禁触碰 `skills/**/*.md`（知识契约）与零任意 Shell 的 `sop/**/*.sop.yml`（声明式流程，须过 L0 宪法图校验、历史回放与人审合入），绝不触碰 `constitution/`、`policy/`、`.gitlab-ci.yml`、`dsh/` 或 `bot/`。状态机严格遵循四层防膨胀决策漏斗，`bot/` 保持零业务状态机，`sop/` 保持非图灵完备有限 DAG。

Bot 与 Worker 共用非特权 UID。启动时核验 `BOT_DATA_ROOT` 的配置路径与真实路径均位于 Git 仓库之外。每单目录权限为 `0700`，`agent-instructions` 只加载链接到发布版 `dsh/AGENTS.md` 的 `cwd/AGENTS.md`。关闭 `tool-fs` 和 `tool-fs-search`，隔离共享 SQLite 与其他 Issue 会话。只读 `skill-filesystem` 提供领域技能。

`read_issue_context` 始终在 `service_context` 下列出 `available_services` 和 `available_rule_paths`。服务仅由显式 `service` 或唯一配置确定。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。继承规则和参数约束见蓝图与积木清册注释。

`find_lessons` 按游标分页浏览已回写原单的有效经验，可按 `service` 精确筛选。每次调用按发言人对 `source_project` 的实时 GitLab 读权过滤，授权的跨项目经验经脱敏进入当前 Issue 会话。系统回合仅限本项目。

空正文的 Issue 打开或重开事件静默受理，同单连续排队的同人评论合为一轮，绑定最后一条事件。可选 `BOT_REASONING_EFFORT`、`BOT_MAX_TOKENS` 控制原生推理与输出预算，兼容网关支持 `BOT_THINKING_FORMAT`。

三个环境的 `propose_release` 均由服务端锚定制品摘要、前置实证与验收项，冻结确认卡。原单显式确认 `approve <manifest_sha256>` 后启动受保护流水线。dev 和 staging 的 `min_approvals` 为零，prod 要求 Staging 绿灯、独立审批、满足升档角色和 CAS 基线复验。

Bot 通过经验仓的 `POST /projects/:id/pipeline` 启动发布和候选 MR 门禁。专用 Maintainer 项目令牌 `DETENT_PIPELINE_TOKEN` 仅用于该端点，请求体只含受保护默认分支 `ref` 和类型化 `inputs`。`mr_iid` 为 `number`，候选门禁按 MR 串行执行。流水线来源为 `api`。

SOP 变更提案要求真实用户评论及 Developer 或更高权限。流水线失败诊断最多包含五个作业，单作业读取上限为 4 MiB，每段脱敏日志尾部限 4,000 字符。生产基线来自默认分支上的成功生产部署，尚无生产部署时，dev 与 staging 采用本环境最近的有效部署，仅在目标环境也无部署记录时采用请求 SHA。

## 高自主性 Agent 与活文档铁律

- **不在 Prompt、Skill 或工具描述里教 Agent 一步步走路**：`skills/**/SKILL.md` 与 MCP 工具描述只声明业务目标、领域约束、硬边界与验收判据，禁止编写步骤化操作剧本、工具调用顺序/参数套路或针对单用例/单报错的补丁话术。
- **文档正向描述当前架构与边界**：直接描述当前系统行为、契约与不变量，保持简洁克制，删去否定式历史对比、废弃概念与实现流水账；架构或工具契约变更在同一提交同步对应模块文档与本文件。
- **小步垂直验证**：每批聚焦一个清晰模块或验收里程碑，先用单测固定权限、幂等、`manifest_sha256` + CAS 验签、L0 宪法图校验与“无证据不入库”不变量，再用真实 GitLab Issue 与受保护动态子流水线端到端验收。
