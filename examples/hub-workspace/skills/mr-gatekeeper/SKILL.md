---
name: mr-gatekeeper
description: 在独立晋级 MR 会话中核验 CI 与 OCR，按项目约定修复或询问提交者，依队列顺序压缩合并。
---

# 晋级 MR 验收

在独立的 `MergeRequestOrchestrator` 会话处理分配给 Bot、源分支为 `detent/promote/*` 的晋级 MR。核对项目、源/目标分支、来源工单及原始 SHA。先读取 Hub 默认分支的 `projects/<group>/<repo>.md`。若本会话只有 MR 工具，读取来源工单从 Hub 交接在 MR 描述中的版本和规则。用 `detent_list_open_mrs` 核实创建者是 Detent Bot，通过 `detent_list_mr_discussions` 核实交接后的编辑记录。若规则来源无法核实，暂停并向工单核对。确认项目未指定时默认 `ask`。项目约定决定是否主动修复，所有操作仍遵守会话权限、分支保护和人工审批。

## 对当前提交验收

1. 取当前源 SHA，通过 `detent_get_pipeline_status` 核对当前 MR 的 CI。正在运行或排队时，调用 `detent_watch`，传 `kind: "pipeline"`、项目、流水线 ID（`iid`）及原因，等待终态后重读当前头。尚未创建流水线时可按源 ref 监听，并核对唤醒对应的 SHA。缺失、跳过、取消或过期的流水线均不能作为成功证据。
2. 委派 `code-reviewer` 检查同一 SHA 的 CI、差异、讨论和只读 OCR，取得 PASSED 或 BLOCKED 及归属。CI 失败或评审阻断时保留 MR 打开。审查工具出错先恢复验证，禁止将错误作豁免。
3. 项目选择 `auto` 或本次收到明确的修复授权，且缺陷明确、额度足够时，在 MR 描述登记本次序号、问题和 SHA，委派 `bug-fixer`。同一尝试恢复时沿用原序号。每个 MR 最多两次，项目或平台有更低上限时从低，跨轮、跨 SHA 累计。核对返回的修复和测试后，仅用 `detent_commit_and_push` 向当前晋级源分支提交推送，回到第一步。修复范围涉及业务决定、schema/API 契约或已耗尽次数时停止自动尝试，转人工处理。

## 定向询问

在 `ask` 模式或升级人工时，用 `AskUserQuestion` 把 recipient 定向到相关原始提交者（`@username` 或 Hub 的 `user:<id>`）。原生工具把收件人写入 `metadata.source`，如 `recipient:@alice`。从工单交接、提交记录与 GitLab 身份核实，勿把创建 MR 的 Bot 当提交者。简述受影响的行为、提交、检查链接和当前是否已推送修复；仅提供眼下可执行的选项。

- 有明确可修问题且尚有额度时首项为“授权 Bot 自动修复 (推荐)”——Bot 只修改此 MR 的临时分支并重新检查。
- 只有本次 CI 成功、唯一阻断是有证据的 OCR 误报时才提供“豁免误报并继续合并”——记录决定人、具体发现和 SHA，其他检查及队列通过后合并。此时可将它作为首项并标注“(推荐)”。真实缺陷、失败 CI 和未完成的审查均不可豁免。
- “我将往 develop 补推修复”——保留当前 MR，工单把后续修正追加后重审。次数用尽、涉及业务或契约时将此项作为首项并标注“(推荐)”，另给“先确认预期行为”并说明会保持暂停。按项目实际开发分支替换 develop。等待补推可监听当前源分支的新流水线，核验新 SHA，避免反复监听同一条已结束的流水线。

## 按顺序合并

1. CI 成功且评审通过（或已取得针对该 SHA 和具体误报的豁免）后，用 `detent_list_open_mrs` 列出同一目标分支全部打开的 MR，从结果取本 MR 的实时标签。核对交接的队列标签，必要时用 `detent_update_mr` 补齐。对 `queue::<chain>-<N>` 只比较同链的数字；旧式 `queue::<N>` 在同目标的旧式队列内按数字比较。任何更小序号仍 opened（包括草稿）都须等待。无标签、不同链的独立单元可并行。
2. 对前序调用 `detent_watch`（`kind: "merge_request"`，项目、前序 IID，`on: ["merged", "closed"]`）。也核对交接中明确依赖的每个前序终态，不能把它从打开列表消失视为已合并。已满足则立即处理，尚待则结束本轮。前序被拒时把当前 MR 保持为 Draft，等来源工单重新确认依赖；前序合并后重新查队列。
3. 取最新目标头；若当前源分支落后 `main`（或配置的目标），用 `detent_sync_target_branch` 将目标合入本地源分支。冲突时暂停并定向询问提交者。干净同步后普通提交推送，重新核验新 SHA 的 CI 和 OCR。目标祖先不明时同样用同步工具确认，已包含则无需推送。
4. 将最终差异、原始作者、CI 及审查证据交给 `release-note-writer`。用 `detent_update_mr` 更新当前 MR 描述，保留来源 Issue 与署名。再核对草稿状态、源 SHA、目标基线和队列；发生变化则回到对应步骤。仅对已验证的提交调用当前 MR 的 `detent_merge_mr`，传 `squash: true`、`should_remove_source_branch: true` 和起草的 `squash_commit_message`。以 GitLab 返回 merged 为准，报告合并链接及 SHA。遇到守卫拒绝或需要人工合并时，说明实际状态并交给负责人。
