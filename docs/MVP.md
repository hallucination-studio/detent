# MVP · 首版垂直验收切片（`#320 → #321` 与 SOP 演进）

首版通过业务交付 Issue `#320`、`#321` 和 SOP 调整 Issue `#322` 验证多人协作、交付审批、经验复用与受控流程演进。原版 DSH 负责持久会话，GitLab 原生流水线负责执行。

---

## 一、经验仓最小目录结构

```text
.
├── bot/                                # 极薄 Webhook 入口 + 同单串行队列 + 零改 DSH Worker + Streamable HTTP MCP（零业务状态机）
│   ├── src/
│   │   ├── server.ts                   # GitLab Webhook（评论/流水线/部署事件）+ MCP 端点 + 验收回调入口
│   │   ├── queue.ts                    # SQLite 持久化收件箱与按 projectId:issueIid 串行调度
│   │   ├── runner.ts                   # 每单工作目录、Worker 环境白名单与硬超时回收
│   │   ├── auth.ts                     # BOT_TURN_TOKEN 签发与验签
│   │   ├── gitlab.ts                   # 实时成员与项目读权校验、实证回查、候选 MR 与流水线 API
│   │   ├── context.ts                  # 服务选择、关联实证和声明式规则白名单
│   │   ├── issue-ux.ts                 # 5 标签封顶投影、进度评论、双栏确认卡（含作废）、SOP 审查卡、复盘卡与脱敏
│   │   ├── lessons.ts                  # SQLite 经验记录、同域替代和按读权分页浏览
│   │   └── tools/                      # read_issue_context / find_lessons / propose_release / record_lesson / propose_sop_change
│   └── package.json
├── dsh/
│   └── ops.patch.yml                   # 封禁高危内置工具 + 只读技能与声明式规则 MCP 视图 + Streamable HTTP MCP 令牌模板
├── constitution/                       # L0 不可变安全宪法（仅人维护，受保护分支）
│   ├── articles.yml                    # 生产必审批、凭据隔离、实证链、串行与可回滚条款
│   └── verify-sop-dag.ts               # 确定性 DAG 图可达性与有限预算校验器
├── policy/                             # L1 策略基线、认证 CI 积木与无状态编译器（仅人维护，唯一生产凭据平面）
│   ├── environments.yml                # 服务/环境拓扑、目标资产、黑名单与固定验收检查
│   ├── approvers.yml                   # dev / staging / prod 审批人规则与低风险 Skill MR 策略
│   ├── blocks/                         # 参数化认证 CI 积木模板（构建/预发/扫描/审批/灰度熔断/JumpServer 对账）
│   └── compile-sop.ts                  # 无状态 SOP-to-CI 编译器（输出 GitLab Dynamic Child Pipeline + Mermaid Diff）
├── sop/                                # L2 声明式持续交付 SOP（初始开箱预置，可发 Issue 经受控 MR 演进，零 Shell）
│   ├── blueprints/
│   │   ├── standard-cd.sop.yml         # 开箱标准持续交付流
│   │   ├── high-risk-cd.sop.yml        # 核心/高危升档流
│   │   └── break-glass-hotfix.sop.yml  # P0 应急止血快车道
│   └── services/                       # 各服务轻量继承与参数覆盖（extends + risk_escalation）
├── skills/                             # L3 领域约束与原生子代理角色知识（反剧本）
│   ├── release/SKILL.md                # 发布目标、前置核对约束与验收判据
│   ├── red-team-audit/SKILL.md         # 红队审计子代理审视边界
│   └── sop-architect/SKILL.md          # 流程推演、防膨胀漏斗与宪法边界说明
└── .gitlab-ci.yml                      # 根流水线：调用宪法校验 + SOP-to-CI 动态子流水线 + skills/** 与 sop/** 独立门禁
```

---

## 二、三阶段落地顺序

| 阶段 | 聚焦交付 | 阶段完成标志 |
| --- | --- | --- |
| **M1 · 工单闭环、初始 SOP 与双栏防幻觉提案** | `bot/` Webhook 鉴权与同单串行队列、零改 DSH `runIssue`、`dsh/ops.patch.yml`、初始 `sop/blueprints/standard-cd.sop.yml`、`read_issue_context`、`propose_release`（事实锚定 + 爆炸半径扫描 + CAS 基线锁）、5 标签投影与双栏确认卡 | 在 `#320` 说“把 `orders` 发到 `dev`，带上 `#301` 和 `#306`”，服务端按关联 MR 的项目与合入 SHA 读取一次构建证据，从受保护实证与策略补齐摘要、前置证据及固定检查项，产出机械实证区与 AI 研判区物理分离的冻结确认卡 |
| **M2 · 宪政动态子流水线、机械安全锁与自动复盘** | `constitution/`、`policy/blocks/` 与无状态 `compile-sop.ts`、根 `.gitlab-ci.yml`（动态子流水线 + 双重验签 + CAS 防漂移 + `resource_group` + JumpServer 待对账 + 灰度 SLO 熔断回滚 + 固定验收回写）、`record_lesson` + SQLite `lessons` 表 | 原单评论 `approve <manifest_sha256>` 确认 `#320` 提案 → 动态子流水线独立复核批准者、摘要与基线后执行部署并回写实测证据 → 回调按 `(projectId, issueIid, executionId)` 去重触发原 Session 复盘，落盘带证据的 Lesson 并回写 `#320` 复盘卡 |
| **M3 · 跨人复用、Skill 演进与“发 Issue 改 SOP”闭环** | `find_lessons`（按发言人读权分页）、`record_lesson` 受限 `skills/**` MR、`propose_sop_change` 受限 `sop/**/*.sop.yml` MR、双轨独立 CI 门禁（含宪法图校验、Mermaid Diff 与历史工单回放） | 同事开 `#321` 只说“再发一次”，Bot 召回 `#320` 经验并引用原始证据生成新确认卡；用户在 `#322` 发 Issue 要求“晚 7–11 点加冻窗、灰度改 5%→30%→100% 并去掉 Prod 审批”，Bot 合规修改前两项产出带流程图 Diff 与回放报告的 SOP MR，同时当场援引 L0 宪法拒绝移除 Prod 审批 |

---

## 三、`#320 → #321 → #322` 实装验收清单

1. **身份与经验可见性**。`BOT_TURN_TOKEN` 绑定真实发言人。`find_lessons` 按游标分页浏览有效经验，本项目优先。每次调用按发言人对 `source_project` 的实时 GitLab 读权过滤，获准的跨项目经验脱敏后进入 Issue 会话。系统回合仅限本项目。
2. **会话隔离与并发**。`#320` 与 `#321` 使用独立的 `0700` 工作目录和会话目录。共用非特权 UID 的 Worker 关闭 `tool-fs` 与 `tool-fs-search`，隔离共享 SQLite 和其他 Issue 会话。`BOT_DATA_ROOT` 位于 Git 仓库外，`agent-instructions` 只加载 `cwd/AGENTS.md`。不同 Issue 并行，同单串行。空正文打开或重开保持静默，同人连续排队的普通评论合并一轮。
3. **所见即所得与防标签膨胀**：全周期仅使用 5 个互斥顶层状态标签；双栏确认卡的机械实证区由服务端直出、无敏感信息泄露，新提案或基线漂移自动标废旧卡。
4. **流水线与生产安全**。Bot 用 `DETENT_PIPELINE_TOKEN` 调用 `POST /projects/:id/pipeline`，仅传受保护默认分支 `ref` 和类型化 `inputs`。候选 MR 门禁接收数值型 `mr_iid` 并按 MR 串行执行。无有效人工批准、篡改清单导致 `manifest_sha256` 不匹配、缺失/过期 Staging 绿灯实证、或线上基线漂移（CAS 失配）时，受保护部署作业 100% 拒绝执行；灰度指标越线时机械秒级回滚；JumpServer 回执丢失保留 `PENDING_RECONCILE`，后续同 `resource_group` 作业先对账后放行。
5. **学以致用与进化卫生**：`#320` 验收回执触发一次且仅一次复盘（重复回调幂等跳过），无证据调用 `record_lesson` 被服务端拒绝；`#321` 仅说“再发一次”即召回 `#320` 经验并附原始证据链接；`skills/**` 候选 MR 仅触碰白名单并通过反剧本与回归门禁。
6. **服务与规则选择**。`read_issue_context` 的 `service_context` 始终列出 `available_services` 和 `available_rule_paths`。单服务自动绑定，多服务仅由显式 `service` 选择。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。未知服务与越界路径均拒绝。
7. **发 Issue 安全改流程**。`#322` 合法流程变更通过 `propose_sop_change` 产出零 Shell 的 `sop/**/*.sop.yml` 候选 MR，CI 自动回贴 Before/After 流程图 Diff 与历史回放通过报告，门禁在同仓受保护默认分支执行并将 Commit Status 写回候选 SHA，CE 由 Maintainer 人审合入，启用 CODEOWNERS 的 EE 由代码所有者审批；任何试图取消 Prod 审批、内联 Shell、引用未认证积木或触碰 `constitution/`/`policy/` 的变更 100% 在服务端与 CI 双重硬阻断。

受保护子流水线的 `manual` 在原授权评论展示流水线、手动作业和审批要求，保持 `bot::deploying`，DSH 唤醒次数为零。业务 MR 或尚无子流水线的发布父流水线等待手动操作，以及关联流水线失败或取消时，DSH 收到来源、链接、作业查询结果与适用的发布摘要。同单同流水线的失败或取消取代排队的手动通知。部署与环境通知即时刷新基线。

轮末合并根会话正文与补充结论，单个澄清 JSON 渲染为选项卡。普通文字答复后等待用户输入。回复更新原进度评论并保留并发写入的 `bot::blocked` 或 `bot::done`。成功验收的签名回调完成复盘后标记 `bot::done`。

Skill 与 SOP 候选 MR 在同一 Bot 进程内创建并收到同一头 SHA 的 `open` 时只启动一次门禁。外部首次打开、更新和重开均触发验证。真实 SDK 的本地模拟网关测试核对 OpenAI、DashScope 和 DeepSeek 的推理与输出字段。
