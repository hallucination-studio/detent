# 05 · 双轨自进化（知识与流程）与受保护门禁

本模块定义系统的双轨受控进化闭环：**轨道 A · 知识进化（`Lesson` 与 `skills/`）**与**轨道 B · 流程进化（`sop/`）**。核心原则是：**以客观业务事实驱动学习、严格区分知识与流程落点防状态机膨胀、强制“无证据不入库”、通过显式淘汰保持新陈代谢、并以受保护独立门禁守住安全宪法与高自主红线**。

---

## 一、触发边界：事实驱动与明确授权

1. **知识进化覆盖验收、故障和恢复**
   - 签名 `verification_result` 支持验收经验，`rollback_alert` 用于即时告警。关联流水线事件与 Developer 及以上用户评论支持故障经验。具备恢复实证的完整复盘由 Developer 及以上用户评论发起。
   - `propose_skill_change` 独立接受已登记项目的 Developer 及以上用户评论或验收系统回合。依据为可读的有效经验或可回查的实证。系统回合限本项目经验和本次验收实证。
2. **流程进化（`sop/`）由两类受控源触发**
   - **用户主动发 Issue 改流程**：团队成员在 GitLab Issue 中提出交付流程调整诉求（如调整冻结窗、灰度步长、熔断阈值或高危升档规则），DSH 结合 `constitution/`、`policy/blocks/` 与现有 `sop/` 进行推演并调用 `propose_sop_change`；
   - **证据驱动的主动提案（须人类确认）**：当多次同源 Lesson 实证反复指向同一流程机械缺口（例如某服务多次在灰度观察窗结束后才暴露连接池抖动），DSH 可在复盘卡提出附带实证链接的 SOP 改进建议；**只有获得人类在 Issue 中明确同意后**，DSH 才可调用 `propose_sop_change` 提交候选 MR，绝不擅自改动流程。

---

## 二、分层沉淀模型与防膨胀路由纪律

为兼顾“下一单即刻受益”“领域智慧长期沉淀”与“机械流程稳健克制”，进化产物严格分为三层：

| 层次 | 载体与存储 | 沉淀内容 | 生效时机 | 变更门禁 |
| --- | --- | --- | --- | --- |
| **L3a · 实例级经验（Lesson）** | 原 Issue 复盘评论与 SQLite `lessons` 表 | 服务、环境、任务、结论、适用条件与实证链接 | 原单复盘卡回写成功后可浏览 | 按来源核验执行回执或故障与恢复归属，读取受来源项目权限约束 |
| **L3b · 知识契约（Skill）** | 经验仓 `skills/**/*.md` | 跨工单反复出现的领域约束、风险审视视角、红队审计原则与验收判据 | 关联原单 MR 通过受保护门禁合入并发布只读版本后热生效 | 路径白名单 + 反剧本门禁 + 独立回归验证 + 强制人审 |
| **L2 · 声明式交付流程（SOP）** | 经验仓 `sop/**/*.sop.yml` | 不可逆风险边界的机械门禁组合、风险自动升档规则、冻结窗、灰度梯队与 SLO 熔断阈值（零 Shell） | 候选 MR 通过宪法/回放门禁并经受保护分支人审合入后生效（支持 Shadow / 单服务灰度） | 路径白名单 + 零 Shell/积木校验 + L0 宪法图校验 + 流程图 Diff + 历史回放 + **强制人审** |

Worker 共用非特权 UID，`BOT_DATA_ROOT` 位于 Git 仓库外。`agent-instructions` 只加载 `cwd/AGENTS.md`，关闭 `tool-fs` 和 `tool-fs-search` 以隔离共享 SQLite 和其他 Issue 会话。

`read_issue_context` 在 `service_context` 下列出 `available_services`、`available_rule_paths` 和 `available_skill_paths`。单服务自动绑定，多服务仅按显式 `service` 选择。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。非空 `skill_paths` 最多选读 8 个发布版 Markdown 文件，`skill_sources` 保留含前言的 UTF-8 原文和 SHA-256 基线。

### 进化落点防膨胀路由纪律

无论是验收后自动复盘还是响应用户发 Issue 改流程，DSH 与评审者均必须严格遵守 [04 · 状态机防膨胀决策漏斗](04-protected-deployment.md)：
- **90% 的认知与排障经验止步于 Lesson / Skill**：单次报错排查、配置核对要点、沟通口径与风险提示一律进入 L3，**严禁把单次偶发踩坑固化为 SOP 状态分支**；
- **策略微调优先改 SOP 参数与 `risk_escalation`**，不新增顶层阶段；
- **缺失平台原子能力时诚实拒编**：若用户要求的检查或执行动作在 `policy/blocks/` 中不存在，DSH 必须如实报告 `missing_block` 并起草平台积木需求 Issue（可提供过渡人工门禁方案），绝不编造虚假步骤。

---

## 三、四条进化卫生纪律（防止知识库与流程腐化）

1. **无证据不入库**
   - `record_lesson` 的 `execution` 绑定系统验收事件与执行 ID，证据均来自本次签名回执，至少一条通过 GitLab 回查，仅保留已核实证据。`incident` 要求所有故障链接均归属本单，`postmortem` 同时要求每条恢复实证可核验。归属和状态条件见 [MCP 契约](03-delivery-mcp-tools.md)。
   - 经验键包含项目、工单与执行锚点。故障锚点来自去重排序的作业、流水线或验收评论标识。单条直接使用，多条用 `+` 连接，超过 96 字符时使用 `incident:` 和换行连接后 SHA-256 的前 32 位。完整复盘使用 `postmortem:` 和故障标识集合的完整 SHA-256。两类修订追加 `:rev:` 和被替代经验 ID 摘要的前 16 位。
   - 原单复盘卡与经验索引独立结清。可选 `skill_proposal` 的 MR 或门禁失败时，已发布经验保持可见。成功回执保存在原经验中，重试复用原卡和候选。
2. **显式替代**
   - `supersedes_lesson_id` 仅指向同项目、服务、环境和任务类型的有效经验。新复盘卡回写成功后，旧记录转为 `superseded`，原单评论保留供审计。
   - 临时 SOP 规则标注有效期或归档说明，到期通过 SOP 变更清理。
3. **经验可见性（2B）**
   - `find_lessons` 按发言人对 `source_project` 的实时 GitLab 读权筛选，每次调用对每个来源项目只核验一次。无权或查询失败的记录跳过，获准的跨项目经验经脱敏进入当前 Issue 会话。系统回合仅限本项目。
   - 仅浏览已回写的 `active` 经验，可按 `service` 精确筛选。本项目优先，组内按 `rowid` 降序。`cursor` 与 `next_cursor` 分页，末页 `next_cursor` 为 `null`。
4. **反剧本与非图灵完备铁律**
   - `skills/` 只声明领域目标、约束边界与验收判据，严禁步骤化操作剧本或单报错补丁话术；
   - `sop/**/*.sop.yml` 只声明有限无环有向图（DAG）与白名单积木参数，严禁内联 Shell、循环跳转与单报错异常跳转边。

---

## 四、双轨受保护独立门禁（裁判不可被篡改）

Bot 在创建候选 MR 或收到打开、重新打开、更新事件时，使用专用 `DETENT_PIPELINE_TOKEN` 调用同仓 `POST /projects/:id/pipeline`。请求体只含受保护默认分支 `ref` 和类型化 `inputs`，包括 `purpose`、数值型 `mr_iid` 和 `head_sha`。流水线来源为 `api`。`protected-mr-gate` 按 MR IID 设置 `resource_group`，同一 MR 的门禁串行执行，不同 MR 可并行。校验器和样本来自默认分支，门禁读取指定 MR head 的 Git 对象，并向该 SHA 写入 `detent/protected-mr-gate` Commit Status。新候选按来源工单、轨道和目标文件路径取代旧候选。同一工单可以分别审查多个文件。重试已关闭或已合入的候选时，保留其历史记录和当前开放候选。

### 轨道 A · `skills/**` 候选 MR 门禁

`propose_skill_change` 将完整候选与发布版原文摘要进行 CAS 比对，新文件基线为 `null`。基线漂移、无变化、预检拒绝与试跑均保持 GitLab 原状。正式提案在原单展示知识契约提案卡。

Bot 预检和受保护门禁共用 `policy/skill-verify.ts`。门禁只接受 `skills/**/*.md` 的 `100644` 普通文件，校验 32 KiB 上限、YAML 前言、声明式围栏、反剧本与敏感信息规则，并复验默认分支的 `policy/fixtures/skills.json` 样本。冻结契约由人维护在 `policy/fixtures/skill-contracts.json`。

- `covered` 按场景逐项匹配候选。原文满足而候选丢失的条款记为 `regressed`，原文也缺失的条款记为 `missing`。两类均阻断。
- `new_unfrozen` 表示目标路径尚无冻结条件。新技能可直接进入人审，审查卡突出 Maintainer 对新增约束的审查责任。

每个候选均须人审。CE 受保护默认分支关闭强推，合入权限限 Maintainer 及以上，Bot 提案账户低于 Maintainer 且无直接推送授权。启用 CODEOWNERS 的 EE 要求匹配的所有者审批规则。门禁按项目、MR 和头 SHA 在原单更新知识契约变更审查卡，列出冻结契约覆盖、删改条款及折叠 Diff，并复核 MR 头。合入后通过只读发布版供 DSH 加载。

### 轨道 B · `sop/**/*.sop.yml` 候选 MR 门禁

`propose_sop_change` 按规范化后的 `mode` 和 `scope` 校验候选并计算幂等键。`dry_run: true` 只做预检。试跑与候选拒绝均保持 GitLab 原状。通过 L0 后的预检报告直接提供生效范围和回放明细。受保护门禁对候选 SHA 独立复验。

1. **路径硬白名单 + 零 Shell 与有限 DAG 预算校验**：
   - 差异路径严格限定在 `sop/**/*.sop.yml`，绝不越界触碰 `constitution/`、`policy/`、`.gitlab-ci.yml`、`dsh/` 或 `bot/`；
   - 校验 Schema 合法性、零任意 Shell 注入、引用的 `uses: block/*` 100% 命中受保护默认分支 `policy/blocks/` 清册，且满足有限 DAG（无环、无循环、阶段数符合软上限预算）。
2. **L0 安全宪法二次独立图校验**：
   - 使用受保护分支 `constitution/` 校验器对编译前后的完整 DAG 做静态可达性证明，确保任意通往 `prod` 的路径绝未绕过制品溯源、Staging 实证、人类审批、串行锁与回滚锚点。
3. **SOP-to-CI 编译干跑 + 可视化 Diff 回写**：
   - 实时编译生成动态子流水线 YAML 并通过 GitLab CI Lint 验证零语法错误；
   - 自动生成 **Before / After Mermaid 流程图 Diff** 贴回原 Issue 审查卡，让业务方与评审者直观看到流程改动。
4. **历史回放与候选边界核验（Shadow Replay）**
   - 七个历史样本独立计数，覆盖常规发布、DDL 独立审批、Staging 实证缺失或过期、基线漂移和未审批发布。回放时刻优先选用非冻结时段。
   - `boundary_checks` 校验默认生产放量和 DDL 高风险升档的审批人数、角色及放量梯队。每个冻结窗按自身时区独立核验起止时刻及各自前一分钟。禁止紧急放行的窗口还须验证入口拒绝原因为 `deployment_frozen`，出口允许合规发布。
   - 两组结果均通过才可进入人审。原单审查卡分别展示历史回放与边界核验通过数。
5. **强制人审与渐进灰度生效**：
   - CE 受保护分支关闭强推，仅允许 Maintainer 及以上角色合入，直接推送权限限于 No access 或 Maintainer 及以上。Bot 提案账户角色低于 Maintainer，且须排除对该账户的直接推送授权。EE 启用 CODEOWNERS 时，由匹配的代码所有者批准。
   - 支持渐进式生效：新流程可先以 `mode: shadow`（影子模式：跑完整校验并记录差异但不阻断真实交付）或单服务 `scoped` 范围试跑，攒够客观实测数据后再提升为默认蓝图。
