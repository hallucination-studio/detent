import type { LiveMr, MergeRequestDiscussion, MergeRequestNote } from '../gitlab/client.js';
import type { IssueSessionRow, SessionWorktreeRow, SessionMergeRequestRow, SessionWatchRow } from '../types.js';
import { renderSummary } from '../gitlab/note-streamer.js';

function permissionPrompt(readonly: boolean, mode: IssueSessionRow['permissionMode']) {
  if (readonly) return '本轮仅允许只读检查（不可修改文件或仓库）。完成检查后直接输出精炼结论，不要提及 plan 模式。';
  if (mode === 'plan') return '当前为方案阶段（只读）。只读问答直接报告证据；需要变更时按原生方案模式整理精炼方案，再调用 ExitPlanMode 提交审批；严禁用 AskUserQuestion 询问“是否批准方案”。仅在缺少关键业务信息无法规划时才使用 AskUserQuestion。';
  return '自主探索需求，在沙箱内修改文件并运行本地测试。在特性分支上开发，推送、创建 MR 等外部操作按当前审批模式处理。检出仓库位于相对路径 projects/<directory_name>（每轮临时目录会重建）。直接用 Read 读取 AGENTS.md 和匹配的 skills/<name>/SKILL.md；未知文件用 Glob 定位、Grep 检索。不要用 Bash 执行 ls/find/cat 来探索工作区。用 Edit/Write 编辑，用 detent_git_integrate 拣选、合并或回退提交，用 detent_commit_and_push 推送。';
}

export function buildSystemPrompt(
  session: IssueSessionRow,
  trees: SessionWorktreeRow[],
  mrs: SessionMergeRequestRow[],
  readonly: boolean,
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
    permissionPrompt(readonly, session.permissionMode),
    assignedToBot || closeable ? '你负责推进本工单。每轮先完成能直接推进的步骤。' : '本工单处于协作模式，按需汇报或提交方案。',
    '下一步依赖 MR 合并或关闭、流水线、部署、关联工单、Tag 或其他外部事件时，自主调用 detent_watch，reason 写明等待目标与唤醒后的动作，再结束本轮。多项依赖须全部就绪时一次传入 targets 并设 wait_mode="all"。本轮能自行完成时无需监听。',
    closeable && '验收条件全部满足后调用 detent_close_issue 完结工单。',
    '仅在需要人工决策或遇到无法自行解决的阻塞时使用内置 AskUserQuestion 向用户提问。需要选择时在 options 中给出一套标明 (推荐) 的方案和备选项，用人话说明各自后果，问题与选项中不得使用内部配置字段名。',
    watches.length > 0 && '已登记的待决监听：\n' + watches.map(w =>
      `- ${w.id} · ${w.watchKind} ${w.targetProjectId}/${w.resourceIid ?? w.refName} → ${w.targetStates.join(', ')}（${w.reason}）`).join('\n'),
    '输出要求：面向研发/运维工程师，结论先行、精炼干练（方案 15–25 行内，汇报 10–20 行内，善用短列表或短表格）。不要向用户提及内部工具名、“已排期关闭”、“自动关单关键词”或沙箱路径等系统细节。',
    renderSummary(trees, mrs, { includeWorktrees: true }),
  ].filter(Boolean).join('\n');
}

export function buildMrSystemPrompt(mr: LiveMr, tree: SessionWorktreeRow, readonly: boolean,
  plan: boolean, pipeline: LiveMr['head_pipeline'], failedJobs: string[], discussions: MergeRequestDiscussion[],
  targetProjectPath = tree.targetProjectPath) {
  return [
    `GitLab MR ${targetProjectPath} (#${mr.target_project_id})!${mr.iid} · ${mr.title}`, mr.description,
    `${mr.source_branch} → ${mr.target_branch} · 源 SHA：${mr.sha} · 草稿：${mr.draft ? '是' : '否'} · 合并冲突：${mr.has_conflicts == null ? '未知' : mr.has_conflicts ? '是' : '否'} · ${mr.detailed_merge_status ?? ''}`,
    `GitLab 工具的目标项目参数为 project: ${mr.target_project_id}。优先用 Read、Glob、Grep 查看 projects/${tree.directoryName}。`,
    '评审或修改前读取工作区 AGENTS.md 和相关 Skill。',
    pipeline ? `流水线 #${pipeline.id} ${pipeline.status}，失败任务：${failedJobs.join('、') || '无'}` : '当前没有流水线。',
    ...discussions.flatMap(thread => thread.notes.filter(n => n.resolvable && !n.resolved && !n.system)
      .map(n => `待处理评审：${inlinePosition(n)}${n.body}`)),
    readonly && '此 Fork 只读，请在 MR 讨论串给出修改建议。',
    plan && !readonly && permissionPrompt(false, 'plan'),
    '接单后主动检查 CI、评审意见与冲突。有人请求修改时，定位原因、修复并测试，只向 MR 源分支推送。',
    '普通讨论简要回答。回复说明结论、依据和待办，隐去内部工具名、沙箱路径与凭证。',
  ].filter(Boolean).join('\n');
}

export function inlinePosition(note: Pick<MergeRequestNote, 'type' | 'position'>) {
  const p = note.position;
  if (note.type !== 'DiffNote' || !p) return '';
  return `${p.new_path ?? p.old_path}:${p.new_line ?? p.old_line ?? '?'} `;
}
