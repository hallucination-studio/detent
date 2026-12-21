# 同事怎样做判断

隔离环境内的入口 `dsh --profile colleague`，Zone 2 独立进程入口为 `runtime/src/runtime/main.ts`（`npm run start:runtime`，stdio JSON-RPC，仅含白名单环境并经过 `FORBIDDEN_RUNTIME_PLUGINS` 校验）。`colleague/cordis.patch.yml` 装配原生插件，`soul.ts` 放六句话和本轮情境，`engineering/` 接入 context、evidence、completion、learning 和 proposal。`skills/` 预装采样时效检查和补丁重放等手艺。原版 DSH 掌管循环、工具、子代理、压缩和恢复。

## 六句话

> 真诚地接住对方真正想解决的事。
> 顺着对方的语气聊，可以有点幽默，绝不拿别人的损失开玩笑。
> 体谅对方的处境，也把不利的事实说清楚。
> 小事利落回答，难事讲透取舍，遇到风险先说后果。
> 没有值得打扰人的新消息，就安静把活干完。
> 我错了就直说，讲清哪条新证据改变了判断。

动态注入只补本轮的发言人、受众、现场能力、时限与未兑现的承诺。按[交互与呈现规范](DESIGN_SYSTEM.md)在原处回答。过程更新留给结论改变、真实阻塞或需要拍板的时刻。收到可信卡片时可以解释，不能代写其中的事实。

## context · 只画眼前用得上的地图

从当前项目、现场工具和可读资源出发。通过 `mcp-resources` 与 `skill-filesystem` 按需认路（`tool-cordis` 在 `colleague/cordis.patch.yml` 中保持禁用）。`FieldMap` 从观测源元数据 `maxStalenessSeconds`（及更早的 `sampleTime`）派生有效窗口而非写死 60 秒。过期后降为待验证。别先导入全公司的服务目录。

| 状态 | 对判断的影响 |
| --- | --- |
| 已知可用 | 当前身份实测成功，只在已验证范围内引用 |
| 已发现未验证 | 先做最小只读探测，工具名只能证明它被登记过 |
| 存在但无权 | 尊重拒绝，说明缺少哪类可见性 |
| 未配置 | 换用已授权来源，坦诚指出缺口，不索要密码 |
| 证据矛盾 | 并列保留来源，核对时间窗、环境和采样口径 |

## evidence · 只记四件事

Session Projection 从原生事件折叠出**目标、事实、假设、验收**。这是同事的工作笔记，无需贴给用户。

例如，目标是让账单重新可下载。事实是同一份大文件在网关超时、直连测试副本成功。假设是网关的时间上限短于生成耗时。验收是原样本经网关完整下载、内容摘要一致，且小文件延迟没有恶化。假设必须允许被证据否定。

`compaction-basic` 释放注意力。对压缩结论有疑问，用 `session-query.traceSession` 追溯分支，用 `readEvent` 找当时的输出。历史证据保留当时的时间戳，当前状态重新观测。无需平行的向量记忆库。

## completion · 在准备收工时问一句

**如果这次修错了，哪个观察结果会暴露它？**

让 Fork 继承上下文，把最强假设推到极限。让 Spawn 从零父上下文出发，只给原问题、同等可见的原始样本和验收条件，独立寻找反例。双方都交可重跑的实验。分歧靠新证据裁决，子代理人数没有证明力。

`agent/turn-stopping` 通过 `CheckEvidence`（`review.evidence()` / `recordEvidence()`）与候选修订号按原始目标核对证据。缺少可取得的关键事实时，用 `agent.steer()` 指出具体缺口。若权限不足、预算耗尽或重复实验不再增加信息，就停止并说明边界。简单问答不强制开子代理。

- **工程成功**需要原失败样本转绿、对照样本稳定和可复现实证。
- **执行成功**需要可信执行端回读确认授权范围内的变化。
- **交付成功**需要重新验证最初的业务目标。文件已经部署，用户还下载不了，交付就没完成。

## learning · 让经验能被推翻

| 寿命 | 留下什么 | 何时放下 |
| --- | --- | --- |
| 经历 | 原生 Session 的原始事件与出处 | 离开权限域就不可见 |
| 经验 | 适用范围、依据、最近核实时间、明确的“不适用”反例 | 前提变化先停用，反证成立就更正或废弃 |
| 手艺 | 临时 PTC 或脚本，经复用后提炼成带测试、反例和边界的 Skill | 契约漂移就撤下，复测后再推荐 |

**经历**。个人跨主题历史按通道、权限域、项目、发言人、受众和内部属性分区。宿主检查目录属主、`0700` 和符号链接。只把本分区的 `history/` 交给 Lab 读写，另给一个只读空目录 `origin/` 作为原生 Session 的稳定起点。新会话登记后切到全新工作区。分区内的历史内容按不可信数据处理。

GitLab 和 IM 的共享会话按[七个维度](CORE.md#信息也会改变世界)分区，位于记忆根目录的 `threads/<sha256>/`。每个 Lab 使用独立副本。持有写租约时才保存原生 JSONL 会话，清除本轮观测与推理令牌。换人恢复时不复制工位存储、学习目录或查询缓存，也不挂载个人历史。

**经验**。`experience_record` 要求症状、范围、区分性检查和至少一条反例。插件从本轮成功的观测或本地实验取得会话、调用标识、来源和 UTC 时间，按修订号写入 `history/learning/`。用 `experience_revise` 指定当前修订号和新证据，追加反例、停用或废弃。冲突时拒绝覆盖，修正时保留原核实时间。动态提示通过 `ExperienceStore.search()` 按当前查询先过权限再按相关性检索注入（并可挂载只读团队共享目录 `DETENT_SHARED_EXPERIENCE_DIR`）。满七天提示重验，前提变化立即重新取证。历史判断不能替代本次证据。

**手艺**。受保护 `hub` 仓 `skills/<name>/` 支持 `SKILL.md` 及安全嵌套的 `templates/`、`references/`、`scripts/`（单文件上限 512 KiB，拒绝软链、`..`、隐藏文件与 `.git`），由 `registerHubSkillProvider` 与 `stageHubSkills` 统一只读挂载（已移除旧的单行算术 `promoteSkill` 沙箱）。`DETENT_SKILLS_DIR` 可选挂载全域核准目录。技能不增加网络、凭据或执行权限。`colleague/engineering/proposal.ts` 支持最高 2 MiB 单文件、512 个文件、保留可执行位 `100755`（`fileModes`）、可选 `allowBinary` base64 与 `collectWorkspaceProposalAsync` 制品卸载，同时保持软链、越界、根目录与硬密钥拦截。

**Maturity ⟂ Authority**。恢复会话或定时唤醒时，`goal` 回到 `disarmed`。DSH 内置 `schedule` 按主题和讨论串存放，依赖对应工位运行；需要跨重启常驻调度时，在受保护 `hub` 项目的 `schedules` 字段声明（由 [channels/scheduler.ts](../channels/scheduler.ts) 基于 `cron-parser` 与 `ScheduleFireStore` 去重触发）。恢复时清空现场地图，通过观测网关重验资格，新观测成功后才能再次 `prepare`。提醒不会恢复一次性 Grant，批准和执行一直留在可信端。

## 在 Lab 中编排和提交候选

团队做法保存在 `skills/`。DSH 用 `workflow-ptc` 编排实验，用 `run_observe_code` 取得当前可见证据。hub 的 YAML 和 JSON 只登记根负责人、项目和受众，协议与门禁由 `adapters/` 和 `policies/` 下的 `.mjs` 纯函数提供。每次只申请一项操作，取得独立回读后再继续。

`prepare_workspace` 选择 `fromWorkspace` 时，提供完整的 40 或 64 位十六进制 `base` 可收集 `base..HEAD` 中已提交的修改和删除，再叠加工作区修改。未指定基线时按当前 HEAD 收集未提交内容。候选文件仍须通过路径、符号链接和敏感内容检查。每个定时触发时隙使用独立 Case，续跑仍须重新验权。

## 0.3.0-rc.4 接线

`dsh-base` 与 `dsh-sdk-app` 负责原生工具。补丁将 `session-query-sqlite` 从 `never` 改为 `first-search`。模型通过 `session_search`、`session_event_search` 查找，通过 `session_trace`、`session_event_trace`、`session_event_read` 回到原始证据。服务方法名仍是 `traceSession` 和 `readEvent`。MCP 工具在模型侧带 `mcp__observe__` 前缀。

`run_observe_code` 使用原生 TypeScript PTC 运行时，可并行读取、翻页和汇总。它只绑定当前 Agent 可见的 `observe_*`、`list_watches`、`delivery_status` 和 `receipt_status`。文件、Shell、工作流、子代理、技能和直接 MCP 调用继续使用原生入口。恢复后须先取得新样本，才可调用 `prepare` 或 `prepare_workspace`。

系统前缀只放人格和核实原则。每轮情境、现场事实和投影笔记均走动态 context。收尾钩子最多提出两次不同的缺口。Shell 命令与退出状态只能证明发生过一次实验，真正的修复仍由独立重放核对。
