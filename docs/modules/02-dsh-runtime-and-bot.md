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
| **MCP 服务端** | 通过 Streamable HTTP 暴露五个高内聚交付与进化工具；验签 `Authorization: Bearer <BOT_TURN_TOKEN>` 锁定调用者与工单边界 |

Bot 启动发布与候选 MR 门禁时，使用专用 `DETENT_PIPELINE_TOKEN` 调用 `POST /projects/:id/pipeline`。请求体只含受保护默认分支 `ref` 和类型化 `inputs`，其中 `mr_iid` 为 `number`。该令牌仅保留在 Bot 进程。

---

## 二、零改 DSH 启动契约与五项底层不变量

### 1. 标准 Worker 调用形态

每张 Issue 拥有独立且**确定性固定**的工作目录与会话目录（例如 `<dataRoot>/issues/<projectId>-<issueIid>/worktree` 与 `.../session-home`）：

```ts
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'

export async function runIssue(job: IssueRunJob) {
  await using dsh = new DeepSeekHarness({
    profile: 'sdk',
    patches: [job.trustedProfilePath],
    cwd: job.worktree,
    processCwd: job.worktree,
    dshHome: job.sessionHome,
    env: job.workerEnv,
  })
  const session = job.hasPersistedSession
    ? await dsh.resumeSession(job.sessionId)
    : dsh.session(job.sessionId)
  return await session.run(JSON.stringify(job.event))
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
   - 传入 `env: job.workerEnv` 会**完整替换父进程环境**（而非继承合并）。`workerEnv` 必须仅包含本轮所需变量：模型凭据、`BOT_MCP_URL`、`BOT_TURN_TOKEN`（及可选只读 `BOT_SKILLS_DIR`），可选的原生推理档位 `BOT_REASONING_EFFORT`、正整数输出上限 `BOT_MAX_TOKENS`、兼容网关格式 `BOT_THINKING_FORMAT`，以及运行必需的基础变量（`PATH`、`HOME`、`LANG`、CA 证书路径）。
   - 启动前确认 `cwd` 与 `job.sessionHome` 下均不存在 `.credentials.yaml` 或 `.env`，避免托管凭据覆盖本轮传入的 `BOT_TURN_TOKEN`。
4. **同单串行 + 外层硬超时 + 终态检查**
   - DSH 的 `session.lock` 对“活着但卡住”的子进程没有租约超时；`bot/` 必须为 `session.run()` 施加上限硬超时（超时释放 `dsh` 并终止子进程），同时通过按 `issue_key` 串行队列避免双进程并发争抢同一 `sessionHome`。
   - `session.run()` resolve 后必须检查 `RunResult.finishReason`（如区分正常收口、`max-tokens`、错误或取消），不得仅凭 Promise 成功认定交付成功。
5. **崩溃自动修复与外部写幂等**
   - Worker 异常崩溃后，下一次 `resumeSession()` 会由 DSH 自动截断撕裂的 Zstd 尾帧，并将悬空工具调用补记为 `TOOL_OUTCOME_UNKNOWN`。DSH 本身不提供 GitLab 副作用恰好一次保证，因此所有有写副作用的 MCP 工具（评论、提案卡、经验写入、提 MR）必须在 `bot/` 服务端按确定性幂等键防重。

---

## 三、零源码改动释放原版 DSH 潜力

不二次封装私有 Agent 框架，而是把原版 DSH 的四项原生能力完整对接到持续交付全周期：

1. **长生命周期“交付总控大脑”**
   - 借助原版 DSH 的持久化会话、Zstd 恢复与自动上下文压缩，一张 Issue 跨越数小时乃至数天的“开发 → Staging 内环排障 → 审批 → 灰度值守 → 复盘”全周期，始终唤醒同一会话大脑。GitLab 的流水线与部署 Webhook 充当事件脉冲，彻底免除自研业务状态机。
2. **原生子代理专家团（破除单模型盲区与上下文膨胀）**
   - 通过只读 `skills/` 声明角色目标与约束边界（不写操作剧本），主 Agent 在关键风险节点自主委派隔离上下文的 DSH 只读子代理：
     - **红队审计子代理**：发起 Prod 确认卡前独立审查变更 Diff、配置改动与历史 Lesson，专职提出反例与潜在线上失效模式，抵消单模型确认偏误；
     - **SRE 排障子代理**：Staging 冒烟失败或 Prod 灰度触发机械熔断时，在独立上下文消化大段日志与监控快照，向主会话返回精炼根因与修复建议；
     - **流程推演子代理**：用户发 Issue 调整 SOP 时，独立对照 L0 宪法与历史工单推演流程副作用与边界漏洞。
3. **低风险内环无人值守自愈**
   - 在 SOP 标记为 `autonomy: agent_loop` 的低风险阶段（如 Dev/Test/Staging），构建或冒烟失败由 GitLab Webhook 自动唤醒同一 DSH 会话；DSH 自主诊断根因、协助补齐缺口或驱动重试，直至跨过客观绿灯实证门禁，再带着干净的双栏确认卡请人类审批。
4. **规则与经验可见性**
   - `read_issue_context` 在 `service_context` 下列出 `available_services` 与 `available_rule_paths`。单服务自动绑定，多服务仅按显式 `service` 选择。`rule_paths` 选读白名单 YAML，`include_rules: true` 返回全部。
   - `find_lessons` 按游标分页浏览有效经验。每次调用按当前发言人对 `source_project` 的实时 GitLab 读权过滤。获准的跨项目经验经脱敏进入本单会话，系统回合仅限当前项目。

---

## 四、短期作用域令牌与身份绑定

DSH 调用 MCP 仅发送工具名与模型生成的参数。为杜绝模型通过参数伪造调用者身份：

1. 每次启动 `runIssue(job)` 前，`bot/` 使用本地密钥签发一枚短有效期（如 15 分钟）的 `BOT_TURN_TOKEN`（HMAC-SHA256 / JWT），内嵌不可篡改载荷：
   - `projectId`、`issueIid`（限定本工单）；
   - `speakerId`、`speakerUsername`（本次已验明的触发人，或受限系统事件主体 `system:pipeline_event` / `system:verify_callback`）；
   - `triggerEventId`、`eventKind`（`issue_comment` / `approval_event` / `pipeline_event` / `rollback_alert` / `verification_result`）、`exp`。
2. 令牌仅通过 `workerEnv.BOT_TURN_TOKEN` 传入 DSH 的 `mcp-manager` 连接头；普通子进程即便开启也会被 DSH 过滤掉名称含 `TOKEN/SECRET/KEY/PASSWORD` 的环境变量。
3. 详见 [03 · 交付与进化 MCP 工具集](03-delivery-mcp-tools.md) 的服务端验签规则。

---

## 五、只读 `dsh/ops.patch.yml` 生产基线配置

在 Linux 和 macOS 上，Bot 与 Worker 共用非特权 UID。Runner 初始化时检查 `BOT_DATA_ROOT` 配置路径和真实路径的各级目录，遇 `.git` 文件或目录即拒绝启动。数据根须位于 Git 仓库外，每单目录、工作目录和会话目录权限均为 `0700`。

[生产补丁](../../dsh/ops.patch.yml) 将 `agent-instructions` 的 `projectRootMarkers` 和本地覆盖候选设为空列表，工作区指令仅取 `cwd/AGENTS.md`，链接到发布版 `dsh/AGENTS.md`。`maxBytes` 为 65536。关闭 `tool-fs` 和 `tool-fs-search`，防止模型读取共享 SQLite 和其他 Issue 会话。真实 SDK 测试核验工作区指令及模型可用的只读技能、原生子代理、`todo_write` 与 delivery MCP 工具。

- **流水线诊断**随失败、取消或等待手动操作的流水线事件进入同单会话。每次最多五个作业，失败或取消的作业附最多 4,000 字符的脱敏日志尾部。每个作业流式保留末尾 32 KiB。读取超过 4 MiB 或滚动窗口无法保留日志尾部所需的脱敏上下文时，返回 `[trace truncated]`。日志不可读时保留作业元数据。
- **Skill 与规则热生效**：DSH 的 `skill-filesystem` 在每次 `agent/pre-step` 自动校验只读 `skills/` 目录摘要并在调用 `skill(name)` 时实时读取最新正文；团队合入新的 Skill 或 SOP 发布后，新旧 Issue 均可直接读取最新契约，无需重启服务。
