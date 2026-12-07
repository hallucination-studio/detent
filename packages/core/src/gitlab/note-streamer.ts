import type { SubagentUpdate, TodoItem } from '../agent/runner.js';
import { shellApprovalReason } from '../agent/shell-permissions.js';
import type { ApprovalCardSpec, InteractionSpec, InteractionTicket } from '../extensions.js';
import type { SessionStatus, ApprovalRequestRow, SessionWorktreeRow, SessionMergeRequestRow } from '../types.js';
import { logError, redactGitUrl, workspacePathFilter } from './redact.js';

export function neutralizeQuickActions(text: string) {
  return text.replace(/\r\n?/g, '\n').replace(/^([^\S\n]*)\/(?=[A-Za-z_])/gm, '$1\\/');
}

export function renderNote(text: string, secret?: string | readonly string[]) {
  return neutralizeQuickActions(workspacePathFilter()(redactGitUrl(text, secret)));
}

function backtickFence(text: string, minimum: number) {
  let length = minimum;
  for (const [run] of text.matchAll(/`+/g)) length = Math.max(length, run.length + 1);
  return '`'.repeat(length);
}

function inlineCode(text: string) {
  const literal = text.replace(/[\r\n]+/g, ' ');
  const fence = backtickFence(literal, 1);
  return fence.length === 1 ? fence + literal + fence : fence + ' ' + literal + ' ' + fence;
}

export function escapeTableCell(text: string, format: 'text' | 'code' = 'text') {
  const value = text.replace(/[\r\n]+/g, ' ');
  if (format === 'text') return value.replace(/[\\|`\[\]<>]/g, '\\$&');
  const literal = value.replace(/(\\*)\|/g, '$1$1\\|');
  return inlineCode(literal);
}

function codeFence(text: string, lang = '') {
  const fence = backtickFence(text, 3);
  return [fence + lang, neutralizeQuickActions(text), fence].join('\n');
}

export const waitingToolGuidance = '> ⏸️ 当前正在等待上方审批卡确认：点 👍 放行执行；如需按新意见调整方案，请对审批卡点 👎（或回复 `/reject`），我会按你的要求重新规划。';
export function formatUserError(error: unknown, secrets?: readonly string[]) {
  const detail = workspacePathFilter()(redactGitUrl(error instanceof Error ? error.message : String(error), secrets)).replace(/^Error:\s*/, '').trim();
  if (detail.includes('error_max_turns'))
    return '本次处理步骤较多，已达到单轮步数上限并自动保存当前进度。直接回复“继续”即可从断点接着执行。';
  if (detail.includes('Agent ended without a result'))
    return '模型本轮未返回有效结果，已保存当前进度，请回复“继续”重试。';
  const hint = '可直接补充说明重试，或发送 `/reset` 重置会话。';
  if (detail.length > 180 || /\n\s*at\s/.test(detail))
    return renderNote('⚠️ 本轮执行失败。' + hint + '\n\n<details><summary>技术详情</summary>\n\n' +
      codeFence(detail.slice(0, 2000)) + '\n\n</details>');
  return renderNote('⚠️ 本轮执行失败：' + (detail || '未知错误') + '\n\n' + hint);
}

export function renderStatus(status: SessionStatus, pending?: ApprovalRequestRow | null, hasPendingWatches = false) {
  const badges: Record<SessionStatus, string> = {
    PLANNING: '🔄 **规划中** · 正在分析需求并拟定方案',
    WAITING_PLAN: '⏸️ **等待方案确认** · 请在方案卡点 👍 批准，或直接回复修改意见',
    CODING: '⚙️ **执行中** · 正在按已批准方案实施',
    WAITING_TOOL: pending?.approvalType === 'ASK_USER' ? '💬 **等待你的确认** · 请直接回复确认内容'
      : '⏸️ **等待操作审批** · 请在上方审批卡点 👍 放行或 👎 拒绝',
    IDLE: hasPendingWatches ? '⏳ **等待外部条件** · 正在监听关联资源，条件达成后自动继续' : '💤 **待命** · 直接回复即可继续',
    DONE: '✅ **已完成**',
    FAILED: '⚠️ **执行失败** · 可补充说明重试，或发 `/reset` 重置',
  };
  return badges[status];
}

export function renderSummary(trees: SessionWorktreeRow[], mrs: SessionMergeRequestRow[], { includeWorktrees = false } = {}) {
  const visibleTrees = includeWorktrees ? trees : [];
  return renderNote([
    visibleTrees.length && '### 工作分支',
    ...visibleTrees.map(
      (t) =>
        '- ' + t.targetProjectPath + ' · ' + t.branchName + ' @ ' + (t.lastCommitSha?.slice(0, 8) ?? '—'),
    ),
    mrs.length && '### 合并请求',
    ...mrs.map((m) => {
      const pipeline = m.latestPipelineId ? `#${m.latestPipelineId} ${m.latestPipelineStatus}` : '—';
      const state = m.mrState === 'merged' && m.mergeCommitSha ? 'merged @ ' + m.mergeCommitSha.slice(0, 8) : m.mrState;
      return `- [${m.targetProjectPath}!${m.mrIid} ${m.mrTitle}](${m.mrWebUrl}) · ${state} · 流水线 ${pipeline}`;
    }),
  ].filter(Boolean).join('\n'));
}

export function describePlan(plan: string): ApprovalCardSpec {
  return { icon: '📋', title: '实施方案审批', facts: [['审批范围', '本工单实施方案']],
    body: plan + '\n\n可直接回复修改意见，调整方案后再批准。' };
}

/** Fact values can include links and inline code. Producers escape untrusted cells. */
export function renderInteraction(spec: InteractionSpec, kind: InteractionTicket['kind'], refKey: string) {
  const { icon, title, badge, facts, summary, body, details, approverHint = '项目成员', options, url } = spec;
  const guidance = kind === 'ask_user' ? '> 💬 此前的补充会随下一轮一并处理。请在此卡后直接回复“按推荐方案”或选项编号即可继续（或回复 /abort 取消）。'
    : '> 请' + approverHint + '点 👍 或回复 `/approve` 放行 · 👎 或 `/reject <原因>` 拒绝';
  return renderNote([
    '### ' + (icon ? icon + ' ' : '') + title + (badge ? ' [' + escapeTableCell(badge) + ']' : ''),
    summary,
    facts?.length && ['| 项目 | 内容 |', '| :--- | :--- |', ...facts.map(([k,v]) => '| ' + escapeTableCell(k) + ' | ' + v + ' |')].join('\n'),
    body, options?.map(o => o.index + '. **' + o.label + '**' +
      (o.recommended && !/[（(](?:推荐|recommended)[）)]/i.test(o.label) ? '（推荐）' : '') +
      (o.description ? ' — ' + o.description : '')).join('\n'),
    url && '[' + url.label + '](<' + url.href + '>)', guidance,
    details && '<details><summary>' + details.summary + '</summary>\n\n' + details.content + '\n\n</details>',
    kind !== 'ask_user' && '<sub>审批单 ' + inlineCode(refKey) + '</sub>',
  ].filter(Boolean).join('\n\n'));
}

export interface PermissionPromptHint {
  title?: string;
  displayName?: string;
  description?: string;
  decisionReason?: string;
}

export function approvalParameters(input: Record<string, unknown>) {
  return { summary: '调用参数', content: codeFence(JSON.stringify(input, null, 2), 'json') };
}

interface ToolCardOptions {
  approverHint?: string;
  description?: string;
  scope?: string;
  capability?: string;
  promptHint?: PermissionPromptHint;
}

export function describeTool(
  a: Pick<ApprovalRequestRow, 'toolInput' | 'approvalType' | 'toolName'>,
  { approverHint, description, scope, capability, promptHint }: ToolCardOptions = {},
): ApprovalCardSpec {
  if (a.approvalType === 'ASK_USER') {
    const raw = a.toolInput.recipient;
    const refs = (Array.isArray(raw) ? raw : [raw]).flatMap(r => typeof r === 'string' && r.trim() ? [r.trim()] : []);
    const mentions = refs.filter(r => /^@?[\p{L}\p{N}_.-]+$/u.test(r)).map(r => '@' + r.replace(/^@/, ''));
    const questions = Array.isArray(a.toolInput.questions) ? a.toolInput.questions.filter(q => typeof q?.question === 'string') : [];
    const options = (q: { options?: unknown }) => Array.isArray(q.options) ? q.options.flatMap((o, i) =>
      typeof o?.label === 'string' ? [{ index: i + 1, label: o.label as string, description: typeof o.description === 'string' ? o.description : undefined,
        recommended: o.recommended === true || /[（(](?:推荐|recommended)[）)]/i.test(o.label) }] : []) : [];
    const questionBody = questions.length === 1 ? questions[0].question : questions.map((q, i) => ['问题 ' + (i + 1) + '：' + q.question,
      ...options(q).map(o => o.index + '. **' + o.label + '**' + (o.description ? ' — ' + o.description : ''))].join('\n')).join('\n\n');
    return { icon: '💬', title: '需要你的确认', body: [[...new Set(mentions)].join(' '), questionBody].filter(Boolean).join('\n\n'),
      recipientRefs: refs.length ? refs : undefined, options: questions.length === 1 ? options(questions[0]) : undefined };
  }
  const input = a.toolInput;
  const command = a.toolName === 'Bash' && typeof input.command === 'string' ? input.command : undefined;
  const risk = command && shellApprovalReason(command);
  const target = input.environment ?? input.target ?? input.project ?? input.file_path ?? input.path;
  const builtins: Record<string, string> = { Read: '读取文件', Write: '写入文件', Edit: '编辑文件', MultiEdit: '批量编辑文件',
    Glob: '查找文件', Grep: '搜索文件内容', Agent: '委派子任务', Skill: '运行工作区技能', TodoWrite: '更新任务清单' };
  const hintLabels = { title: '请求', displayName: '操作名称', description: '操作说明', decisionReason: '审批原因' } as const;
  const hintFacts = (Object.keys(hintLabels) as (keyof PermissionPromptHint)[]).flatMap(key => {
    const value = promptHint?.[key]?.trim();
    return value ? [[hintLabels[key], escapeTableCell(value)] as const] : [];
  });
  let title = '工具执行审批';
  if (command) title = '执行终端命令';
  else if (capability) title = '外部 MCP 工具执行审批';
  return { icon: '🛡️', title, badge: risk ? '高危命令' : undefined, approverHint,
    facts: [...(capability ? [['能力包', escapeTableCell(capability)] as const] : []),
      ['批准后执行', escapeTableCell(command ? '在当前沙箱执行命令' : description || builtins[a.toolName] || a.toolName)],
      ['影响范围', escapeTableCell(scope ?? (typeof target === 'string' && !/^\d+$/.test(target) ? target : '当前工作区'))],
      ...(risk ? [['安全原因', escapeTableCell(risk)] as const] : []), ...hintFacts],
    // A quoted code block preserves absolute commands and prevents GitLab quick actions.
    body: command && [backtickFence(command, 3) + 'sh', ...command.split('\n'), backtickFence(command, 3)]
      .map(line => '> ' + line).join('\n'), details: approvalParameters(input) };
}
export interface ToolStep {
  parentId?: string;
  id: string;
  name: string;
  input: string;
  result: string;
}

function renderBoard(todos: Map<string | undefined, readonly TodoItem[]>, agents: Map<string, SubagentUpdate>, clean: (text: string) => string) {
  const sections: string[] = [];
  if (todos.size) {
    const icons = { completed: '✅', in_progress: '🔄', pending: '⬜' };
    const roles = new Map(Array.from(agents.values(), agent => [agent.toolUseId, agent.role]));
    const rows = Array.from(todos, ([parentId, items]) => {
      const owner = parentId ? escapeTableCell(clean(roles.get(parentId) ?? parentId)) + ' · ' : '';
      return items.map(todo => '- ' + icons[todo.status] + ' ' + owner + escapeTableCell(clean(todo.content)));
    });
    sections.push(['### 📋 任务进度（Todo）', ...rows.flat()].join('\n'));
  }
  if (agents.size) {
    const icons = { completed: '✅', running: '🔄', failed: '❌', stopped: '❌' };
    const rows = Array.from(agents.values(), agent => {
      const latest = [agent.summary, agent.lastToolName].filter(Boolean).join(' · ');
      return `| ${icons[agent.status]} ${escapeTableCell(clean(agent.role))} | ${escapeTableCell(clean(agent.description))} | ${agent.steps} 步 · ${Math.floor(agent.elapsedMs / 1000)}s | ${escapeTableCell(clean(latest)) || '—'} |`;
    });
    sections.push(['### 🤖 子智能体协作（Subagents）', '| 角色 | 任务 | 进度 | 最近动态 |', '| --- | --- | --- | --- |', ...rows].join('\n'));
  }
  return sections.length ? ['## 实时协作看板', ...sections].join('\n\n') : '';
}

function renderTrace(steps: Map<string, ToolStep>, agents: Map<string, SubagentUpdate>, clean: (text: string) => string) {
  if (!steps.size) return '';
  const lines = ['<details><summary>🔍 工具调用轨迹（' + steps.size + ' 步）</summary>', ''];
  const groups = new Map<string, string[]>();
  let index = 0;
  for (const { parentId, name, input, result } of steps.values()) {
    index++;
    if (steps.size > 60 && index > 30 && index <= steps.size - 30) {
      if (index === 31) lines.push('', `…（中间省略 ${steps.size - 60} 步）…`, '');
      continue;
    }
    const list = parentId ? groups.get(parentId) ?? [] : lines;
    if (parentId) groups.set(parentId, list);
    const indent = ' '.repeat(String(index).length + 2);
    list.push(`${index}. **${inlineCode(name)}** ${inlineCode(input)}  `, `${indent}↳ ${inlineCode(result)}`);
  }
  const labels = new Map(Array.from(agents.values(), agent => [agent.toolUseId, agent.role + ' · ' + agent.description]));
  for (const [id, group] of groups) {
    const label = clean(labels.get(id) ?? id).replace(/[\r\n]+/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    lines.push('', '<details><summary>🤖 ' + label + '</summary>', '', ...group, '', '</details>');
  }
  return [...lines, '', '</details>'].join('\n');
}

export class NoteStreamer {
  private steps = new Map<string, ToolStep>();
  private todos = new Map<string | undefined, readonly TodoItem[]>();
  private agents = new Map<string, SubagentUpdate>();
  updateTodos(todos: readonly TodoItem[], parentId?: string) {
    if (todos.length) this.todos.set(parentId, todos);
    else this.todos.delete(parentId);
    this.schedule();
  }
  updateSubagent(agent: SubagentUpdate) {
    this.agents.set(agent.id, agent);
    this.schedule();
  }
  private timer?: NodeJS.Timeout;
  private finished = false;
  private pending = Promise.resolve('');
  private revision = 0;
  private written = -1;
  private heading = '⏳ 正在处理…';
  constructor(
    private throttle: number,
    private update: (body: string, signal?: AbortSignal) => Promise<void>,
    private summary: () => Promise<string>,
    private secrets?: readonly string[],
  ) {}
  private relativePaths = workspacePathFilter();
  scopeWorkspace(root: string) { this.relativePaths = workspacePathFilter(root); }
  private draft = '';
  appendText(delta: string) {
    this.draft += delta;
    this.schedule();
  }
  push(step: ToolStep) {
    this.steps.set(step.id, step);
    this.schedule();
  }
  private schedule() {
    if (this.finished) return;
    this.revision++;
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.write().catch(error => logError('note-stream', error, this.secrets));
      }, this.throttle);
  }
  private write(signal?: AbortSignal) {
    this.pending = this.pending
      .catch(() => '')
      .then(async previous => {
        if (this.written === this.revision) return previous;
        const revision = this.revision;
        const clean = (text: string) => this.relativePaths(redactGitUrl(text, this.secrets));
        const body = [renderBoard(this.todos, this.agents, clean), this.heading, this.draft, renderTrace(this.steps, this.agents, clean), await this.summary()].filter(Boolean).join('\n\n');
        const visible = renderNote(this.relativePaths(body), this.secrets);
        signal?.throwIfAborted();
        if (signal) await this.update(visible, signal);
        else await this.update(visible);
        this.written = revision;
        return visible;
      });
    return this.pending;
  }
  async flush(heading?: string, { keepDraft = false, signal }: { keepDraft?: boolean; signal?: AbortSignal } = {}) {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (heading !== undefined) {
      this.heading = heading;
      if (!keepDraft) this.draft = '';
      this.revision++;
    }
    return this.write(signal);
  }
  async finishInterrupted(heading: string) {
    this.finished = true;
    const signal = AbortSignal.timeout(2500);
    await Promise.race([this.flush(heading, { signal }), new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
  }
  finish(heading?: string, options?: { keepDraft?: boolean }) {
    this.finished = true;
    return this.flush(heading, options);
  }
}
