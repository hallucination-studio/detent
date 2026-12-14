# 02 · Bot 入口与零改 DSH 运行时适配

本模块定义 `bot/` 服务与 `dsh/ops.patch.yml` 的工程边界。核心策略是**直接嵌入原版 `@deepseek-ai/dsh-sdk-client`（`0.2.3-alpha.4`，零源码改动）**，充分发挥原版 DSH 的持久会话、上下文压缩、子代理委派与 Skill 热发现能力；同时保持 `bot/` 极度克制，**零自研业务状态机、零自研工作流编排引擎**。

---

## 一、`bot/` 服务职责边界（零业务状态机铁律）

首版将 **Webhook 入口、按单串行调度器、DSH Worker 启动器与 Streamable HTTP MCP 服务端** 合在同一个轻量化 Node.js 服务中（Node 版本遵循 DSH 要求 `^24.22.3 || >=26.13.1`），SQLite 仅持久化按单收件箱与事件去重记录 `inbox`、确认卡 `proposals` 和经验 `lessons`。

> **防膨胀硬约束**：`bot/` 严禁维护业务交付状态机（如追踪“当前处于灰度第几步”“等待某角色签字倒计时”）或实现定时任务编排引擎。业务流水线的执行态唯一真相源在 **GitLab Pipeline / Deployment**，长周期认知上下文的唯一承载在 **原版 DSH 持久化会话**。

| 子组件 | 核心职责 |
| --- | --- |
| **Webhook 入口** | 校验 `X-Gitlab-Token`；过滤 Bot 自身账号回声；受理两类事件——① 人工事件（有正文的 Issue 打开或重开、评论、批准动作、SOP 变更诉求），按 GitLab API 实时校验发言人身份与项目权限；② 系统事件（GitLab Pipeline / Job / Deployment / Environment 状态变更、灰度熔断告警、固定验收回调），验签来源并关联 `projectId:issueIid`；受理后快速返回 `202` |
| **同单串行调度器** | 按 `issue_key = <projectId>:<issueIid>` 分桶维护持久化收件箱；同单串行、跨单并行。同一发言人连续排队的普通评论按时间合并，重复正文保留一次，绑定最后一个事件。批准、回调及带执行 ID 的事件单独消费；验收与复盘回调按 `(projectId, issueIid, executionId)` 唯一键去重 |
| **DSH Worker 启动器** | 分配固定 `worktree` 与 `sessionHome`；签发本轮短期 `BOT_TURN_TOKEN`；白名单构造 `workerEnv`；执行 `runIssue(job)` 并施加外层硬超时与结果收口 |
| **MCP 服务端** | 通过 Streamable HTTP 暴露六个交付与进化工具；验签 `Authorization: Bearer <BOT_TURN_TOKEN>` 锁定调用者与工单边界 |

Bot 启动发布与候选 MR 门禁时，使用专用 `DETENT_PIPELINE_TOKEN` 调用 `POST /projects/:id/pipeline`。请求体只含受保护默认分支 `ref` 和类型化 `inputs`，其中 `mr_iid` 为 `number`。该令牌仅保留在 Bot 进程。

`propose_sop_change`、`propose_skill_change`、附带知识提案的 `record_lesson` 与候选 MR 的 `open` 在同一进程内按仓库、默认分支、轨道、MR 编号和头 SHA 共享门禁请求及成功回执。创建失败可重试。外部首次打开触发门禁，`update` 和 `reopen` 即使头 SHA 相同也重新验证。

`pipeline_event` 的 `origin` 取自有效发布卡的父流水线（`delivery_parent`）、其 GitLab 桥接的子流水线（`delivery_child`）或业务 MR 关联（`mr_pipeline`）。存在子流水线时只消费子流水线通知。同一工单、流水线、来源和状态的待处理通知合并，失败或取消在同一事务内清除该流水线排队的手动通知。

子流水线的 `manual` 经确认卡与基线复验后直接更新授权评论，保持 `bot::deploying`。其余关联的 `manual` 和所有关联的 `failed`、`canceled` 触发 DSH 研判。轮末更新进度评论，复查 Issue 标签后保留已有的 `bot::blocked` 或 `bot::done`。

---

`/callbacks/verification` 对原始请求体验证 HMAC-SHA256。`rules_published` 含 40 位小写十六进制 `revision` 和 1–50 个 `{projectId, issueIid, gapId}`。任一项目越权整批拒绝。每条来源须命中原单 Bot 发布的缺口标题和精确尾标，缺失或冒用的条目跳过。`inbox` 按工单和 `rules:<revision>:<gapId>` 去重。

`system:rules_published` 的 `speakerId` 为零，仅开放上下文和本项目经验读取。复验刷新活动卡并作废过期或漂移的清单。既有失效卡保持失效，已完成标签保持原状。普通答复等待人工确认，缺口和运行失败均显示阻断。

系统回合以运行中的 `inbox` 事件锁定证据范围。签名验收回调提供执行实证，关联流水线事件提供流水线 ID、来源和作业诊断。`record_lesson` 用已有 `proposals` 的发布记录、桥接关系和 GitLab 关联事实核实故障及恢复归属。`lessons.execution` 保存执行或故障锚点，正文保存核验来源、恢复实证与可选知识 MR 回执。原单复盘回写后即开放检索。验收、SOP 和知识契约审查卡按标题与尾部标记过滤回声。

## 二、零改 DSH 启动契约与五项底层不变量

### 1. 标准 Worker 调用形态

每张 Issue 拥有独立且**确定性固定**的工作目录与会话目录（例如 `<dataRoot>/issues/<projectId>-<issueIid>/worktree` 与 `.../session-home`）：

```ts
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'

export async function runIssue(job: IssueRunJob) {
  await using dsh = new DeepSeekHarness({
    profile: 'sdk',
    patches: job.patches,
    cwd: job.worktree,
    processCwd: job.worktree,
    dshHome: job.sessionHome,
    env: job.workerEnv,
  })
  const session = job.hasPersistedSession
    ? await dsh.resumeSession(job.sessionId)
    : dsh.session(job.sessionId)
  const result = await session.run(JSON.stringify({ eventKind: job.actor.eventKind, ...job.event }))
  if (result.finishReason !== 'completed') throw Error('worker ended')
  return extractTurnResponse(result.events, result.finalResponse)
}
```

### 2. 五项必须守住的 DSH 底层契约

1. **固定 `cwd` 防止会话寻址漂移**
   - DSH 主会话日志落盘在 `<dshHome>/sessions/<projectKey(初始 cwd)>/<encodeSegment(sessionId)>/session.v4.jsonl.zstd`，`resumeSession()` 沿用创建时持久化的工作目录。
   - 每张 Issue 必须使用固定 `job.worktree` 路径（不在每次唤醒时生成随机临时目录），确保跨轮次恢复稳定命中同一会话目录。
2. **正确判定 `hasPersistedSession` 与 `session.lock`**
   - `dsh.session(id)` 仅构造内存句柄，首次 `run()` 物化前磁盘无日志；POSIX 下 `session.lock` 在进程正常退出后仍保留在磁盘上（DSH 通过内核进程级文件锁判断占用）。
   - 判定是否走 `resumeSession` 必须依据 `session.v4.jsonl.zstd`，**严禁通过 `session.lock` 是否存在做判断，也严禁手动删除 `session.lock`**。
3. **显式白名单构造 `workerEnv`**
   - `env: job.workerEnv` 完整替换父进程环境。白名单包含运行基础变量、模型配置、`BOT_MCP_URL`、`BOT_TURN_TOKEN`、可选只读 `BOT_SKILLS_DIR`、原生推理档位 `BOT_REASONING_EFFORT` 和正整数输出上限 `BOT_MAX_TOKENS`。
   - 兼容网关的 `BOT_THINKING_FORMAT` 默认由 pi-ai 识别。启用推理时，`openai` 使用 `reasoning_effort`，`qwen` 使用 `enable_thinking: true` 和 `reasoning_effort`，`deepseek` 使用 `thinking: { type: 'enabled' }`。
   - `dashscope.aliyuncs.com` 及其子域默认使用 `qwen` 和 `max_tokens`。DashScope 的 `deepseek-*` 将 `minimal/low` 映射为 `low`，`medium/high/xhigh` 映射为 `high`，`max` 保持原值，`off` 发送 `enable_thinking: false`。
   - `BOT_MAX_TOKENS_FIELD` 可指定 `max_tokens` 或 `max_completion_tokens`。仅显式配置 `BOT_THINKING_BUDGET_FIELD` 时指定预算字段，取值为 `thinking_budget`、`thinking_token_budget` 或 `thinking_budget_tokens`。
   - 启动前确认 `cwd` 与 `job.sessionHome` 下均不存在 `.credentials.yaml` 或 `.env`，避免托管凭据覆盖本轮传入的 `BOT_TURN_TOKEN`。
4. **同单串行 + 外层硬超时 + 终态检查**
   - DSH 的 `session.lock` 对“活着但卡住”的子进程没有租约超时；`bot/` 必须为 `session.run()` 施加上限硬超时（超时释放 `dsh` 并终止子进程），同时通过按 `issue_key` 串行队列避免双进程并发争抢同一 `sessionHome`。
   - `session.run()` resolve 后必须检查 `RunResult.finishReason`（如区分正常收口、`max-tokens`、错误或取消），不得仅凭 Promise 成功认定交付成功。
   - 批处理回合按顺序合并根会话中无工具调用的回复，只取文本块，相邻重复正文保留一次。没有正文时使用 SDK 的 `finalResponse`。子代理结束通知后的补充结论与主答复一起回写，整轮为单个澄清 JSON（可带单个 `json` 围栏）时渲染选项卡。整轮 `capability_gap` 对象同样接受单个 `json` 围栏。严格结构、脱敏或声明式检查失败时按普通脱敏文本显示。
5. **崩溃自动修复与外部写幂等**
   - Worker 异常崩溃后，下一次 `resumeSession()` 会由 DSH 自动截断撕裂的 Zstd 尾帧，并将悬空工具调用补记为 `TOOL_OUTCOME_UNKNOWN`。DSH 本身不提供 GitLab 副作用恰好一次保证，因此所有有写副作用的 MCP 工具（评论、提案卡、经验写入、提 MR）必须在 `bot/` 服务端按确定性幂等键防重。

---

## 三、零源码改动释放原版 DSH 潜力

不二次封装私有 Agent 框架，而是把原版 DSH 的四项原生能力完整对接到持续交付全周期：

1. **长生命周期“交付总控大脑”**
   - 借助原版 DSH 的持久化会话、Zstd 恢复与自动上下文压缩，一张 Issue 跨越数小时乃至数天的“开发 → Staging 内环排障 → 审批 → 灰度值守 → 复盘”全周期，始终唤醒同一会话大脑。GitLab 的流水线与部署 Webhook 充当事件脉冲，彻底免除自研业务状态机。
2. **原生子代理专家团（破除单模型盲区与上下文膨胀）**
   - 高风险或生产发布、涉及重要取舍的 SOP 变更，均需在提案前由只读子代理独立审查反例。多作业失败或根因不明时，子代理独立分析证据。具备明确机械错误码的单点拒绝可由根会话直接诊断。
   - 子代理仅在结束答复中一次性返回发现、证据和未知项，写入和提案由根会话负责。
3. **低风险内环无人值守自愈**
   - 在 SOP 标记为 `autonomy: agent_loop` 的低风险阶段（如 Dev/Test/Staging），构建或冒烟失败由 GitLab Webhook 自动唤醒同一 DSH 会话；DSH 自主诊断根因、协助补齐缺口或驱动重试，直至跨过客观绿灯实证门禁，再带着干净的双栏确认卡请人类审批。
4. **规则与经验可见性**
   - `read_issue_context` 在 `service_context` 下列出 `available_services`、`available_rule_paths` 与 `available_skill_paths`。单服务自动绑定，多服务仅按显式 `service` 选择。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。非空 `skill_paths` 最多选读 8 个发布版 Markdown 文件，`skill_sources` 保留含前言的 UTF-8 原文和 SHA-256 基线。
   - 技能原文只来自发布根下的普通 Markdown 文件，逐级排除符号链接。单文件最大 32 KiB，UTF-8 解码失败或内容触发脱敏时拒绝返回。
   - `find_lessons` 按游标分页浏览有效经验。每次调用按当前发言人对 `source_project` 的实时 GitLab 读权过滤。获准的跨项目经验经脱敏进入本单会话，系统回合仅限当前项目。

---

## 四、短期作用域令牌与身份绑定

DSH 调用 MCP 仅发送工具名与模型生成的参数。为杜绝模型通过参数伪造调用者身份：

1. 每次启动 `runIssue(job)` 前，`bot/` 使用本地密钥签发一枚短有效期（如 15 分钟）的 `BOT_TURN_TOKEN`（HMAC-SHA256 / JWT），内嵌不可篡改载荷：
   - `projectId`、`issueIid`（限定本工单）；
   - `speakerId`、`speakerUsername`（本次已验明的触发人，或受限系统事件主体 `system:pipeline_event` / `system:verify_callback`）；
   - `triggerEventId`、`eventKind`（`issue_comment` / `approval_event` / `pipeline_event` / `rollback_alert` / `verification_result` / `rules_published`）、`exp`。
2. 令牌仅通过 `workerEnv.BOT_TURN_TOKEN` 传入 DSH 的 `mcp-manager` 连接头；普通子进程即便开启也会被 DSH 过滤掉名称含 `TOKEN/SECRET/KEY/PASSWORD` 的环境变量。
3. 详见 [03 · 交付与进化 MCP 工具集](03-delivery-mcp-tools.md) 的服务端验签规则。

---

## 五、只读 `dsh/ops.patch.yml` 生产基线配置

在 Linux 和 macOS 上，Bot 与 Worker 共用非特权 UID。Runner 初始化时检查 `BOT_DATA_ROOT` 配置路径和真实路径的各级目录，遇 `.git` 文件或目录即拒绝启动。数据根须位于 Git 仓库外，每单目录、工作目录和会话目录权限均为 `0700`。

[生产补丁](../../dsh/ops.patch.yml) 将 `agent-instructions` 的 `projectRootMarkers` 和本地覆盖候选设为空列表，工作区指令仅取 `cwd/AGENTS.md`，链接到发布版 `dsh/AGENTS.md`。`maxBytes` 为 65536。关闭 `tool-fs` 和 `tool-fs-search`，防止模型读取共享 SQLite 和其他 Issue 会话。真实 SDK 测试核验工作区指令及模型可用的只读技能、原生子代理、`todo_write` 与 delivery MCP 工具。

- **流水线诊断**包含 `kind`、`status`、`origin`、`pipeline_id`、`pipeline_url`、`jobs_query_status`（`ok` 或 `query_failed`）、`failed_jobs` 与 `manual_jobs`。关联发布的 `release` 包含清单摘要、服务、目标环境、风险等级、升档标记、审批角色、最低人数与确认卡评论 ID。
- **作业证据**在 `failed_jobs` 中保留最多五个失败、取消或手动作业，`manual_jobs` 单列手动作业元数据。失败或取消作业附最多 4,000 字符的脱敏日志尾部。每个作业流式保留末尾 32 KiB。读取超过 4 MiB 或滚动窗口无法保留脱敏上下文时返回 `[trace truncated]`。日志不可读时保留作业元数据，作业查询失败时两个数组均为空。
- **Skill 与规则热生效**：DSH 的 `skill-filesystem` 在每次 `agent/pre-step` 自动校验只读 `skills/` 目录摘要并在调用 `skill(name)` 时实时读取最新正文；团队合入新的 Skill 或 SOP 发布后，新旧 Issue 均可直接读取最新契约，无需重启服务。
