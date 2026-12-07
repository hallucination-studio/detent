import type { IssueSessionRow, SessionWorktreeRow, SessionMergeRequestRow, SessionWatchRow } from '../types.js';
import { renderSummary } from '../gitlab/note-streamer.js';
import type { PermissionGate } from './permission-gate.js';

function permissionPrompt(gate: PermissionGate, mode: IssueSessionRow['permissionMode']) {
  if (gate.readonly) return '本轮仅允许只读检查（不可修改文件或仓库）。完成检查后直接输出精炼结论，不要提及 plan 模式。';
  if (mode === 'plan') return '当前为方案阶段（只读）。先确定本单交付物，读取会改变本单方案或准入结论的证据。下游工单的验收条件列为交接项，由对应工单检查目标仓库和现场。按已提供的项目、提交和编号定位，独立证据可并行核对。已核实的事实直接引用，实施时的验证列入方案。只读问答和已确认的阻断直接报告证据。需要变更且信息已齐备时，直接调用 ExitPlanMode 提交实施方案。仅在缺少关键业务信息无法规划时使用 AskUserQuestion。实施授权由方案审批卡收集。';
  return '自主探索需求，在沙箱内修改文件并运行本地测试。在特性分支上开发，推送、创建 MR 等外部操作按当前审批模式处理。检出仓库位于相对路径 projects/<directory_name>（每轮临时目录会重建）。已知文件用 Read 直接打开，目标仓的未知入口用限定目录的 Glob 或 Grep 定位。不要用 Bash 执行 ls/find/cat 来探索工作区。用 detent_checkout_worktree 指定项目、基线和特性分支名，一次完成本地分支创建与检出。用 Edit/Write 编辑，用 detent_git_integrate 拣选、合并或回退提交，用 detent_commit_and_push 推送。';
}

export function buildSystemPrompt(
  session: IssueSessionRow,
  trees: SessionWorktreeRow[],
  mrs: SessionMergeRequestRow[],
  gate: PermissionGate,
  watches: SessionWatchRow[] = [],
  assignedToBot = false,
  closeable = false,
  author?: string,
  speaker = author,
) {
  return [
    '你正在 GitLab 工作区项目 ' +
      session.hubProjectId +
      ' 的 Issue #' +
      session.hubIssueIid +
      (session.resetAt ? ' 工作。本工单已重置，请忽略重置前的历史任务，仅按重置后的新指令执行。' : ' 工作。标题为 ' + session.issueTitle),
    author && '工单发起人：@' + author,
    speaker && `当前发言人：@${speaker}。用户说“我 / 把我 / 给我”时，默认指代当前发言人 @${speaker}。轮中收到新评论时，以该条评论的发言人为准。直接写出对应的 @用户名供核对，严禁反问用户的 GitLab 用户名。`,
    '每个 Issue 对应一个会话，可关联多个项目和 MR。',
    'Hub 的 CLAUDE.md / AGENTS.md、当前 .claude/agents 角色规程和开单描述已载入。除非用户要求核查这些文件，开局不要再 Read 它们或 Glob 工作区根目录。直接 Read 一至两份匹配的 skills/<name>/SKILL.md，按本单交付范围只读必要证据。detent_read_hub_issue 只用于工单明确引用的其他工单。',
    permissionPrompt(gate, session.permissionMode),
    assignedToBot || closeable ? '你负责推进本工单。每轮先完成能直接推进的步骤。' : '本工单处于协作模式，按需汇报或提交方案。',
    '下一步依赖 MR 合并或关闭、流水线、部署、关联工单、Tag 或其他外部事件时，自主调用 detent_watch，reason 写明等待目标与唤醒后的动作，再结束本轮。多项依赖须全部就绪时一次传入 targets 并设 wait_mode="all"。本轮能自行完成时无需监听。',
    closeable && '验收条件全部满足后调用 detent_close_issue 完结工单。',
    '使用 AskUserQuestion 澄清需求时，在 options 中给出一套标明 (推荐) 的方案和备选项，用人话说明各自后果，问题与选项中不得使用内部配置字段名。',
    watches.length > 0 && '已登记的待决监听：\n' + watches.map(w => {
      if (w.watchKind === 'merge_request') {
        const mr = mrs.find(m => m.targetProjectId === w.targetProjectId && m.mrIid === w.resourceIid);
        return `- ${w.id} · MR ${mr?.targetProjectPath || w.targetProjectId}!${w.resourceIid} → ${w.targetStates.join(', ')}。` +
          `源分支更新后继续有效，回复评审后沿用该监听。原登记说明：${w.reason}`;
      }
      return `- ${w.id} · ${w.watchKind} ${w.targetProjectId}/${w.resourceIid ?? w.refName} → ${w.targetStates.join(', ')}（${w.reason}）`;
    }).join('\n'),
    '输出要求：面向研发/运维工程师，结论先行、精炼干练（方案 15–25 行内，汇报 10–20 行内，善用短列表或短表格）。不要向用户提及内部工具名、“已排期关闭”、“自动关单关键词”或沙箱路径等系统细节。',
    renderSummary(trees, mrs, { includeWorktrees: true }),
  ].filter(Boolean).join('\n');
}
