import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { ApprovalCardSpec, DetentInteractionExtension, EventNotification, InteractionAction, InteractionPayload,
  InteractionResolution, InteractionSpec, InteractionTicket, TurnProfile } from '../extensions.js';
import type { GitLabClient } from '../gitlab/client.js';
import { describePlan, escapeTableCell, renderInteraction, renderNote, type NoteStreamer } from '../gitlab/note-streamer.js';
import { configuredSecrets, logError, redactGitUrl, workspacePathFilter } from '../gitlab/redact.js';
import type { ApprovalRequestRow, ApprovalType, IssueSessionRow, ParsedUserIntent } from '../types.js';
import type { SessionChannel } from './channel.js';
import { notifyHook } from './lifecycle.js';
import { findHubUserByGitLabUsername, isValidUserRef, loadHubUsers } from '../workflows/hub-users.js';

type Channel = Pick<SessionChannel, 'createNote'> & Partial<Pick<SessionChannel, 'updateNote' | 'getNote'>>;
type NotificationClient = Pick<GitLabClient, 'createMergeRequestNote' | 'createIssueNote' | 'createCommitComment' | 'createIssue'>;

function ticketFor(row: ApprovalRequestRow): InteractionTicket {
  const key = { sessionId: row.sessionId, approvalId: row.id };
  return row.approvalType === 'TOOL_USE' ? { ...key, kind: 'tool_use', toolName: row.toolName, isProd: !!row.isProd }
    : { ...key, kind: row.approvalType === 'PLAN' ? 'plan' : 'ask_user' };
}

export class InteractionGateway {
  private readonly secrets: string[];
  private readonly openingNotifications = new Map<string, Promise<void>>();
  private readonly continuations = new Set<Promise<unknown>>();
  constructor(private config: AppConfig, private repo: DetentRepository, private bridge?: DetentInteractionExtension,
    private inbound?: { gitlab: Partial<Pick<GitLabClient, 'getRepositoryFile' | 'getProject'>> } |
    { gitlab: Pick<GitLabClient, 'findHumanUser' | 'isBotUser'> & Partial<Pick<GitLabClient, 'getRepositoryFile' | 'getProject'>>;
      sessionVote: (s: IssueSessionRow, intent: ParsedUserIntent, row: ApprovalRequestRow) => Promise<boolean> }) {
    this.secrets = configuredSecrets(config);
  }

  async drain() {
    await Promise.allSettled([...this.continuations, ...this.openingNotifications.values()]);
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
      workspaceRoot?: string; notifyInBackground?: boolean; isProd?: boolean; remoteToolName?: string; remoteServerUrl?: string; profile?: TurnProfile; stream?: { noteId: number; streamer: NoteStreamer };
    } = {}) {
    const target = await options.profile?.resolveApproverHint?.({ projectId: s.hubProjectId, approvalType: type, toolName: tool, toolInput: input });
    const hint = typeof target === 'string' ? target : target?.hint;
    const isProd = options.isProd || (typeof target === 'object' && target.isProd);
    // Resolve network-backed card details before entering the cold waiting state.
    // Even a preparation failure receives an expired audit record below.
    const prepareCard = async () => {
      const description = await describe(hint);
      const profileRefs = typeof target === 'object' ? target.refs : undefined;
      let refs = type === 'ASK_USER' ? description.recipientRefs ?? profileRefs : profileRefs ?? description.recipientRefs;
      if (refs?.some(ref => !isValidUserRef(ref)) && this.inbound) {
        const users = await loadHubUsers(this.inbound.gitlab, this.config.gitlabHubProjectId, this.config.gitlabHubDefaultBranch)
          .catch(error => { logError('interaction-recipients', error, this.secrets); return undefined; });
        refs = [...new Set(refs.flatMap(ref => {
          if (isValidUserRef(ref)) return [ref];
          const user = users && findHubUserByGitLabUsername(users.directory, ref);
          return user ? ['user:' + user.id] : [];
        }))];
      }
      return this.cleanSpec({
        ...description,
        approverHint: hint ?? description.approverHint,
        recipientRefs: refs,
        actions: type === 'ASK_USER' ? [{ action: 'answer', input: 'required' }]
          : [{ action: 'approve' }, { action: 'reject', input: 'required' }],
      }, options.workspaceRoot);
    };
    const [prepared] = await Promise.allSettled([prepareCard()]);
    const row = await this.repo.createApprovalRequest(s.id, type, tool, input, isProd, options.remoteToolName, options.remoteServerUrl, s.lockedByPod);
    const ticket = ticketFor(row);
    try {
      await this.reportExpired(row.replacedIds, channel);
      if (prepared.status === 'rejected') throw prepared.reason;
      const spec = prepared.value;
      const body = renderInteraction(spec, ticket.kind, row.id);
      const noteId = options.stream ? options.stream.noteId : (await channel.createNote(body)).id;
      row.gitlabNoteId = noteId;
      if (options.stream) await options.stream.streamer.flush(body);
      await this.repo.updateApprovalNoteId(row.id, noteId, s.lockedByPod);
      if (this.bridge) {
        const notify = async () => {
          const ref = input.target_project_id ?? input.project ?? input.project_id ?? s.hubProjectId;
          let projectPath: string | undefined;
          const gitlab = this.inbound?.gitlab;
          if (gitlab?.getProject) {
            for (const project of new Set([ref, s.hubProjectId])) {
              if (typeof project !== 'number' && typeof project !== 'string') continue;
              try { projectPath = (await gitlab.getProject(project))?.path_with_namespace; }
              catch (error) { logError('notification-project', error, this.secrets); }
              if (projectPath) break;
            }
          }
          await this.emit({ type: 'interaction.opened', ticket, refKey: row.id, spec, projectPath });
        };
        const task = notify().catch(error => { logError('interaction-notify', error, this.secrets); });
        if (options.notifyInBackground) {
          this.openingNotifications.set(row.id, task);
          void task.finally(() => this.openingNotifications.delete(row.id));
        } else await task;
      }
      return row;
    } catch (error) {
      await this.decide(row, { status: 'expired', source: 'Detent', actorUsername: 'detent', comment: '审批卡片发布失败' }, channel, { sessionId: s.id, owner: s.lockedByPod });
      throw error;
    }
  }

  openPlan(s: IssueSessionRow, plan: string, channel: SessionChannel, noteId: number, streamer: NoteStreamer, workspaceRoot: string, profile?: TurnProfile) {
    return this.openInteraction(s, 'PLAN', 'Plan', {}, channel, () => describePlan(plan), {
      stream: { noteId, streamer }, workspaceRoot, profile, notifyInBackground: true,
    });
  }

  async decide(row: ApprovalRequestRow, resolution: InteractionResolution & { actorUsername: string }, channel: Channel,
    vote?: { sessionId: string; owner: string | null; userId?: number }, onCommitted?: () => void) {
    const status = resolution.status === 'expired' ? 'EXPIRED' : resolution.status === 'rejected' ? 'REJECTED' : 'APPROVED';
    const comment = resolution.comment && renderNote(resolution.comment, this.secrets);
    if (!await this.repo.resolveApprovalRequest(row.id, status, resolution.actorUsername, comment, vote)) return false;
    onCommitted?.();
    await this.resolveInteraction(ticketFor(row), resolution, channel, row.gitlabNoteId);
    return true;
  }

  async expire(s: IssueSessionRow, channel: Channel, reason: string) {
    await this.reportExpired(await this.repo.expirePendingApprovals(s.id, reason, s.lockedByPod), channel);
  }

  private async reportExpired(ids: string[], channel: Channel) {
    await Promise.all(ids.map(async id => {
      const row = await this.repo.getApproval(id);
      if (row) await this.resolveInteraction(ticketFor(row), { status: 'expired', source: 'Detent',
        comment: row.decisionComment ?? undefined }, channel, row.gitlabNoteId);
    }));
  }

  private async resolveInteraction(ticket: InteractionTicket, resolution: InteractionResolution, channel: Channel, noteId: number | null) {
    const status = { approved: '✅ **已批准**', rejected: '❌ **已拒绝**', answered: '💬 **已回答**', expired: '⏹️ **已失效**' }[resolution.status];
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
      }
    } catch (error) {
      logError('interaction-note', error, this.secrets);
    }
    await this.openingNotifications.get(ticket.approvalId);
    await this.emit({ type: 'interaction.resolved', ticket, refKey: ticket.approvalId, resolution });
  }

  async publishNotification<T>(notification: Pick<EventNotification, 'eventId' | 'category' | 'projectPath' | 'spec'>,
    publish: (body: string) => Promise<T>) {
    const spec = this.cleanSpec(notification.spec);
    const body = renderNote([spec.title, spec.summary, spec.body, spec.url?.href].filter(Boolean).join('\n'), this.secrets);
    const result = await publish(body);
    await this.emit({ type: 'notification.published', eventId: notification.eventId, category: notification.category,
      projectPath: notification.projectPath, spec });
    return result;
  }

  async notify(gitlab: NotificationClient, notification: EventNotification, ...signals: [signal?: AbortSignal]) {
    const { target, projectId, issueIid, mrIid, sha, hubIssueLabel, spec } = notification;
    await this.publishNotification(notification, async body => {
      if (target === 'resource' && projectId && mrIid) await gitlab.createMergeRequestNote(projectId, mrIid, body, ...signals);
      else if (target === 'resource' && projectId && issueIid) await gitlab.createIssueNote(projectId, issueIid, body, ...signals);
      else if (target !== 'hub_issue' && projectId && sha) await gitlab.createCommitComment(projectId, sha, body, ...signals);
      else if (projectId === this.config.gitlabHubProjectId && issueIid) await gitlab.createIssueNote(projectId, issueIid, body, ...signals);
      else await gitlab.createIssue(this.config.gitlabHubProjectId, { title: spec.title.slice(0, 255), description: body, labels: hubIssueLabel ? [hubIssueLabel] : [] }, ...signals);
    });
  }

  async dispatchInteraction(action: InteractionAction) {
    const denied = (message: string) => ({ ok: false, message });
    try {
      if (!this.inbound || !('sessionVote' in this.inbound)) return denied('入站交互未启用');
      const { gitlab, sessionVote } = this.inbound;
      const actor = await gitlab.findHumanUser(action.actorUsername);
      if (!actor || actor.bot || gitlab.isBotUser(actor.id, actor.username)) return denied('无法核验 GitLab 人类用户');
      const { kind, refKey: key } = action.ticket;
      if (['reject', 'answer'].includes(action.action) && !action.comment?.trim()) return denied('请填写原因或回答');
      const row = await this.repo.getApproval(key);
      if (!row || row.status !== 'PENDING' || ticketFor(row).kind !== kind ||
          !(kind === 'ask_user' ? action.action === 'answer' : ['approve', 'reject'].includes(action.action))) return denied('审批单已失效或操作不匹配');
      const session = await this.repo.getSession(row.sessionId);
      if (!session) return denied('会话不存在');
      const intent: ParsedUserIntent = { type: action.action === 'reject' ? 'REJECT' : 'APPROVE', username: actor.username, userId: actor.id,
        comment: action.comment, source: action.source };
      const committed = new Promise<boolean>(resolve => {
        intent.onCommitted = () => resolve(true);
      });
      const task = sessionVote(session, intent, row).catch(error => {
        logError('interaction-continuation', error, this.secrets);
        return false;
      });
      this.continuations.add(task);
      void task.finally(() => this.continuations.delete(task));
      const ok = await Promise.race([committed, task]);
      return ok ? { ok: true, message: '已处理' } : denied('无审批权限或审批单已失效');
    } catch (error) {
      return denied(logError('interaction-dispatch', error, this.secrets));
    }
  }
}
