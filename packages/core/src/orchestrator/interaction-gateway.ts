import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { ApprovalCardSpec, DetentInteractionExtension, EventNotification, InteractionAction, InteractionPayload,
  InteractionResolution, InteractionSpec, InteractionTicket, TurnProfile } from '../extensions.js';
import type { GitLabClient } from '../gitlab/client.js';
import { describePlan, escapeTableCell, renderInteraction, renderNote, type NoteStreamer } from '../gitlab/note-streamer.js';
import { configuredSecrets, logError, redactGitUrl, workspacePathFilter } from '../gitlab/redact.js';
import type { ApprovalRequestRow, ApprovalType, IssueSessionRow, MrWorkflowRunRow, ParsedUserIntent } from '../types.js';
import type { SessionChannel } from './channel.js';
import { notifyHook } from './lifecycle.js';
import type { MrAutoMerge } from './mr-auto-merge.js';

type Channel = Pick<SessionChannel, 'createNote'> & Partial<Pick<SessionChannel, 'updateNote' | 'getNote'>>;
type MrTicket = Extract<InteractionTicket, { headSha: string }>;
type NotificationClient = Pick<GitLabClient, 'createMergeRequestNote' | 'createIssueNote' | 'createCommitComment' | 'createIssue'>;

function ticketFor(row: ApprovalRequestRow): InteractionTicket {
  const key = { sessionId: row.sessionId, approvalId: row.id };
  return row.approvalType === 'TOOL_USE' ? { ...key, kind: 'tool_use', toolName: row.toolName, isProd: !!row.isProd }
    : { ...key, kind: row.approvalType === 'PLAN' ? 'plan' : 'ask_user' };
}

function mrTicket(run: MrWorkflowRunRow, projectPath: string, kind: MrTicket['kind']): MrTicket {
  return { projectId: run.targetProjectId, projectPath, mrIid: run.mrIid, headSha: run.headSha, isProd: !!run.isProd,
    ...(kind === 'mr_approval' ? { kind, ocrBlocked: run.ocrStatus === 'BLOCKED' } : { kind }) };
}

function refKey(ticket: InteractionTicket) {
  return 'approvalId' in ticket ? ticket.approvalId : [ticket.projectId, ticket.mrIid, ticket.headSha].join('/');
}

function actions(ticket: InteractionTicket): NonNullable<InteractionSpec['actions']> {
  switch (ticket.kind) {
    case 'mr_merge': return [{ action: 'merge', confirmText: ticket.isProd ? '显式授权生产 MR 代理合并' : '批准并合并' }];
    case 'ask_user': return [{ action: 'answer', input: 'required' }];
    default: return [{ action: 'approve' }, { action: 'reject', input: 'required' },
      ...(ticket.kind === 'mr_approval' && ticket.ocrBlocked ? [{ action: 'waive_ocr', input: 'required' } as const] : [])];
  }
}

export class InteractionGateway {
  private readonly secrets: string[];
  private readonly accepted = new Map<string, () => void>();
  private readonly continuations = new Set<Promise<unknown>>();
  constructor(private config: AppConfig, private repo: DetentRepository, private bridge?: DetentInteractionExtension,
    private inbound?: { gitlab: Pick<GitLabClient, 'findHumanUser' | 'isBotUser'>;
      sessionVote: (s: IssueSessionRow, intent: ParsedUserIntent, row: ApprovalRequestRow) => Promise<boolean>;
      mrVote: MrAutoMerge['vote'] }) {
    this.secrets = configuredSecrets(config);
  }

  async drain() {
    await Promise.allSettled([...this.continuations]);
  }

  private emit(event: InteractionPayload) {
    const bridge = this.bridge;
    if (bridge) return notifyHook(() => bridge.onEvent({ ...event, occurredAt: new Date().toISOString() }), this.secrets);
  }

  private cleanSpec(spec: InteractionSpec, workspaceRoot?: string): InteractionSpec {
    const filter = workspacePathFilter(workspaceRoot);
    return JSON.parse(JSON.stringify(spec, (_key, v) => typeof v === 'string' ? filter(redactGitUrl(v, this.secrets)) : v));
  }

  async openInteraction(s: IssueSessionRow, type: ApprovalType, tool: string, input: Record<string, unknown>, channel: Channel,
    describe: (approverHint?: string) => ApprovalCardSpec | Promise<ApprovalCardSpec>, options: {
      workspaceRoot?: string; isProd?: boolean; remoteToolName?: string; profile?: TurnProfile; stream?: { noteId: number; streamer: NoteStreamer };
    } = {}) {
    const target = await options.profile?.resolveApproverHint?.({ projectId: s.hubProjectId, approvalType: type, toolName: tool, toolInput: input });
    const hint = typeof target === 'string' ? target : target?.hint;
    const isProd = options.isProd || (typeof target === 'object' && target.isProd);
    const row = await this.repo.createApprovalRequest(s.id, type, tool, input, isProd, options.remoteToolName);
    const ticket = ticketFor(row);
    try {
      await this.reportExpired(row.replacedIds, channel);
      const description = await describe(hint);
      const spec = this.cleanSpec({ ...description, approverHint: hint ?? description.approverHint,
        recipientRefs: typeof target === 'object' ? target.refs : description.recipientRefs, actions: actions(ticket) }, options.workspaceRoot);
      const body = renderInteraction(spec, ticket.kind, row.id);
      const noteId = options.stream ? options.stream.noteId : (await channel.createNote(body)).id;
      row.gitlabNoteId = noteId;
      if (options.stream) await options.stream.streamer.flush(body);
      await this.repo.updateApprovalNoteId(row.id, noteId);
      await this.emit({ type: 'interaction.opened', ticket, refKey: row.id, spec });
      return row;
    } catch (error) {
      await this.decide(row, { status: 'expired', source: 'Detent', actorUsername: 'detent', comment: '审批卡片发布失败' }, channel);
      throw error;
    }
  }

  openPlan(s: IssueSessionRow, plan: string, channel: SessionChannel, noteId: number, streamer: NoteStreamer, workspaceRoot: string, profile?: TurnProfile) {
    return this.openInteraction(s, 'PLAN', 'Plan', {}, channel, () => describePlan(plan), { stream: { noteId, streamer }, workspaceRoot, profile });
  }

  async openMr(run: MrWorkflowRunRow, projectPath: string, spec: ApprovalCardSpec, channel: SessionChannel) {
    const approval = mrTicket(run, projectPath, 'mr_approval');
    const card = this.cleanSpec({ ...spec, actions: actions(approval) });
    const key = refKey(approval);
    const body = renderInteraction(card, approval.kind, key);
    if (run.summaryNoteId) await channel.updateNote(run.summaryNoteId, body);
    else {
      const note = await channel.createNote(body);
      await this.repo.updateMrWorkflowRun(run.id, { summaryNoteId: note.id });
    }
    await this.emit({ type: 'interaction.opened', ticket: approval, refKey: key, spec: card, projectPath });
    const merge = mrTicket(run, projectPath, 'mr_merge');
    await this.emit({ type: 'interaction.opened', ticket: merge, refKey: key, spec: { ...card, actions: actions(merge) }, projectPath });
  }

  async decide(row: ApprovalRequestRow, resolution: InteractionResolution & { status: 'approved' | 'answered' | 'rejected' | 'expired'; actorUsername: string }, channel: Channel) {
    const status = resolution.status === 'expired' ? 'EXPIRED' : resolution.status === 'rejected' ? 'REJECTED' : 'APPROVED';
    const comment = resolution.comment && renderNote(resolution.comment, this.secrets);
    if (!await this.repo.resolveApprovalRequest(row.id, status, resolution.actorUsername, comment)) return false;
    await this.resolveInteraction(ticketFor(row), resolution, channel, row.gitlabNoteId);
    this.accepted.get(row.id)?.();
    return true;
  }

  async expire(s: IssueSessionRow, channel: Channel, reason: string) {
    await this.reportExpired(await this.repo.expirePendingApprovals(s.id, reason), channel);
  }

  private async reportExpired(ids: string[], channel: Channel) {
    await Promise.all(ids.map(async id => {
      const row = await this.repo.getApproval(id);
      if (row) await this.resolveInteraction(ticketFor(row), { status: 'expired', source: 'Detent',
        comment: row.decisionComment ?? undefined }, channel, row.gitlabNoteId);
    }));
  }

  private async resolveInteraction(ticket: InteractionTicket, resolution: InteractionResolution, channel: Channel, noteId: number | null, sibling?: InteractionTicket) {
    const status = { approved: '✅ **已批准**', rejected: '❌ **已拒绝**', answered: '💬 **已回答**', merged: '✅ **已合并**',
      waived: '⚠️ **已豁免 OCR**', expired: '⏹️ **已失效**', superseded: '⏹️ **已被新提交替代**' }[resolution.status];
    const safe = (v: string) => renderNote(v, this.secrets);
    resolution = { ...resolution, source: safe(resolution.source), comment: resolution.comment && safe(resolution.comment),
      actorUsername: resolution.actorUsername && safe(resolution.actorUsername) };
    const user = resolution.actorUsername ? ' · 由 @' + escapeTableCell(resolution.actorUsername) : '';
    const verb = resolution.status === 'rejected' ? ' 拒绝' : resolution.status === 'approved' ? ' 确认' : '';
    const comment = resolution.comment && escapeTableCell(resolution.comment);
    const detail = comment && (resolution.status === 'expired' ? ' · ' + comment : '（' + comment + '）');
    const audit = status + user + verb + (detail || '') + ' · 通过 ' + escapeTableCell(resolution.source);
    try {
      if (noteId && channel.updateNote) {
        const old = await channel.getNote?.(noteId);
        await channel.updateNote(noteId, safe([old?.body, '> ' + audit].filter(Boolean).join('\n\n')));
      } else if ('headSha' in ticket) await channel.createNote(safe(audit + ' @ ' + ticket.headSha));
    } catch (error) {
      logError('interaction-note', error, this.secrets);
    }
    if (resolution.status === 'waived') return;
    await Promise.all((sibling ? [ticket, sibling] : [ticket]).map(card =>
      this.emit({ type: 'interaction.resolved', ticket: card, refKey: refKey(card), resolution })));
  }

  async resolveMr(row: MrWorkflowRunRow, projectPath: string, resolution: InteractionResolution, channel: SessionChannel) {
    const approval = mrTicket(row, projectPath, 'mr_approval');
    const both = ['merged', 'expired', 'superseded', 'rejected'].includes(resolution.status);
    await this.resolveInteraction(approval, resolution, channel, row.summaryNoteId, both ? mrTicket(row, projectPath, 'mr_merge') : undefined);
  }

  async notify(gitlab: NotificationClient, notification: EventNotification) {
    const { target, projectId, issueIid, mrIid, sha, hubIssueLabel, projectPath } = notification;
    const spec = this.cleanSpec(notification.spec);
    const body = renderNote([spec.title, spec.summary, spec.body, spec.url?.href].filter(Boolean).join('\n'), this.secrets);
    if (target === 'resource' && projectId && mrIid) await gitlab.createMergeRequestNote(projectId, mrIid, body);
    else if (target === 'resource' && projectId && issueIid) await gitlab.createIssueNote(projectId, issueIid, body);
    else if (target !== 'hub_issue' && projectId && sha) await gitlab.createCommitComment(projectId, sha, body);
    else if (projectId === this.config.gitlabHubProjectId && issueIid) await gitlab.createIssueNote(projectId, issueIid, body);
    else await gitlab.createIssue(this.config.gitlabHubProjectId, { title: spec.title.slice(0, 255), description: body, labels: hubIssueLabel ? [hubIssueLabel] : [] });
    await this.emit({ type: 'notification.published', eventId: notification.eventId, category: notification.category,
      projectPath, spec });
  }

  async dispatchInteraction(action: InteractionAction) {
    const denied = (message: string) => ({ ok: false, message });
    try {
      if (!this.inbound) return denied('入站交互未启用');
      const { gitlab, sessionVote, mrVote } = this.inbound;
      const actor = await gitlab.findHumanUser(action.actorUsername);
      if (!actor || actor.bot || gitlab.isBotUser(actor.id, actor.username)) return denied('无法核验 GitLab 人类用户');
      const { kind, refKey: key } = action.ticket;
      if (['reject', 'answer', 'waive_ocr'].includes(action.action) && !action.comment?.trim()) return denied('请填写原因或回答');
      if (kind === 'mr_approval' || kind === 'mr_merge') {
        const match = /^([1-9]\d*)\/([1-9]\d*)\/([a-f0-9]{1,64})$/i.exec(key);
        if (!match || !(kind === 'mr_merge' ? action.action === 'merge' : ['approve', 'reject', 'waive_ocr'].includes(action.action))) return denied('无效的 MR 操作');
        return await mrVote(Number(match[1]), Number(match[2]), match[3], actor, action);
      }
      const row = await this.repo.getApproval(key);
      if (!row || row.status !== 'PENDING' || ticketFor(row).kind !== kind ||
          !(kind === 'ask_user' ? action.action === 'answer' : ['approve', 'reject'].includes(action.action))) return denied('审批单已失效或操作不匹配');
      const session = await this.repo.getSession(row.sessionId);
      if (!session) return denied('会话不存在');
      const intent: ParsedUserIntent = { type: action.action === 'reject' ? 'REJECT' : 'APPROVE', username: actor.username, userId: actor.id,
        comment: action.comment, source: action.source };
      const committed = new Promise<boolean>(resolve => {
        this.accepted.set(key, () => resolve(true));
      });
      const task = sessionVote(session, intent, row).catch(error => {
        logError('interaction-continuation', error, this.secrets);
        return false;
      });
      this.continuations.add(task);
      void task.finally(() => this.continuations.delete(task));
      const ok = await Promise.race([committed, task]).finally(() => this.accepted.delete(key));
      return ok ? { ok: true, message: '已处理' } : denied('无审批权限或审批单已失效');
    } catch (error) {
      return denied(logError('interaction-dispatch', error, this.secrets));
    }
  }
}
