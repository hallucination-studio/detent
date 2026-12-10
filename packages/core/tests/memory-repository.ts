import { isDeepStrictEqual } from 'node:util';
import { normalizeLocks, type ExecutionRecord, type ConflictLockSpec } from '../src/seams/execution.js';
import type { ExecutionLedger, ExecutionReservation } from '../src/db/execution-ledger.js';
import { randomUUID } from 'node:crypto';
import {
  validateSequence, LeaseLostError,
  type InboxInput,
  type ReopenNote,
  planSessionWatchRegistration,
  settleWatchMatches,
  watchTimeoutInbox,
  type NewSessionWatch,
  type WatchMatchResolution,
  type WatchResolutionOutcome,
  type Decision,
  type Message,
  type MR,
  type NewRow,
  type DetentRepository,
  type State,
  type Worktree,
} from '../src/db/repository.js';
import type {
  ApprovalRequestRow,
  NormalizedGitLabEvent,
  ApprovalType,
  IssueSessionRow,
  SessionInboxRow,
  SessionMergeRequestRow,
  SessionMessageRow,
  SessionWatchRow,
  WatchKind,
  SessionWorktreeRow,
} from '../src/types.js';

export class InMemoryDetentRepository implements DetentRepository {
  private events = new Map<string, { event: NormalizedGitLabEvent; key: string; owner?: string; done?: boolean }>();
  async receiveWebhook(event: NormalizedGitLabEvent, key: string) {
    if (!this.events.has(event.eventId)) this.events.set(event.eventId, { event, key });
  }
  async listDueWebhookKeys() {
    return [...new Set([...this.events.values()].filter(e => !e.done && !e.owner).map(e => e.key))];
  }
  async claimWebhooks(key: string, owner: string) {
    const events = [...this.events.values()].filter(e => e.key === key && !e.done);
    if (events.some(e => e.owner)) return [];
    for (const event of events) event.owner = owner;
    return events.map(e => e.event);
  }
  async renewWebhooks(owner: string) { return [...this.events.values()].some(e => e.owner === owner); }
  async finishWebhooks(owner: string, ok: boolean) {
    for (const event of this.events.values()) if (event.owner === owner) Object.assign(event, { done: ok, owner: undefined });
  }
  readonly executionLedger = new MemoryExecutionLedger(input => {
    const session = this.sessions.get(input.sessionId);
    const approval = this.approvals.get(input.approvalId);
    if (!session || session.lockedByPod !== input.dispatchOwner || Number(session.lockExpiresAt) <= Date.now() ||
        session.handedBack || session.status === 'DONE') throw Error('Execution session lease lost');
    if (approval?.sessionId !== session.id || approval.toolName !== input.toolName || approval.status !== 'APPROVED' ||
        approval.approvalType !== 'TOOL_USE' || !isDeepStrictEqual(approval.toolInput,input.payload))
      throw Error('Invalid target write permit');
    return Number(session.lockExpiresAt);
  });

  private stops = new Map<string, string>();
  async requestStop(id: string, owner: string, reason: 'abort' | 'plan' = 'abort') {
    const session = this.sessions.get(id);
    if (session?.lockedByPod === owner && Number(session.lockExpiresAt) > Date.now()) {
      this.stops.set(id, owner);
      session.planStopOwner = reason === 'plan' ? owner : null;
    }
  }
  async stopRequested(id: string, owner: string) {
    return this.stops.get(id) === owner;
  }
  async getLatestApproval(id: string) {
    return structuredClone([...this.approvals.values()].reverse().find((a) => a.sessionId === id) ?? null);
  }
  private sessions = new Map<string, IssueSessionRow>();
  private creatingIssues = new Map<string, Promise<IssueSessionRow>>();
  private messages = new Map<string, SessionMessageRow[]>();
  private trees = new Map<string, SessionWorktreeRow>();
  private mrs = new Map<string, SessionMergeRequestRow>();
  private approvals = new Map<string, ApprovalRequestRow>();
  private inbox: SessionInboxRow[] = [];
  private watches: SessionWatchRow[] = [];
  async createSessionWatches(inputs: NewSessionWatch[]) {
    for (const input of inputs) {
      const s = this.sessions.get(input.sessionId);
      if (!s || s.status === 'DONE') throw Error('Cannot register watches on a closed session');
    }
    const now = new Date();
    const { reused, canceledIds, inserts } = planSessionWatchRegistration(inputs, this.watches, now);
    if (reused) return { rows: [structuredClone(reused)], supersededCount: 0 };
    for (const w of this.watches) {
      if (canceledIds.includes(w.id)) Object.assign(w, { status: 'CANCELED', resolvedAt: now });
    }
    const rows = inserts.map(w => ({ ...w, id: randomUUID() }));
    this.watches.push(...structuredClone(rows));
    return { rows, supersededCount: canceledIds.length };
  }
  async listSessionWatches(sessionId: string, onlyPending = false) {
    return structuredClone(this.watches.filter(w => w.sessionId === sessionId && (!onlyPending || w.status === 'PENDING')));
  }
  async listProjectPendingWatches(projectId: number, kind?: WatchKind) {
    return structuredClone(this.watches.filter(w => w.targetProjectId === projectId && w.status === 'PENDING' && (!kind || w.watchKind === kind)));
  }
  async resolveSessionWatches(matches: WatchMatchResolution[]): Promise<WatchResolutionOutcome[]> {
    const { outcomes, inbox } = settleWatchMatches(this.watches, matches);
    await Promise.all(inbox.map(input => this.enqueueSessionInbox(input)));
    return structuredClone(outcomes);
  }
  async cancelSessionWatches(sessionId: string, { watchId, groupId, all }: { watchId?: string; groupId?: string; all?: boolean }) {
    if (!watchId && !groupId && !all) throw Error('Specify a watch ID, group ID or all');
    const picked = this.watches.find(w => w.id === watchId && w.sessionId === sessionId && w.status === 'PENDING');
    const allGroup = picked?.waitMode === 'all' && picked.groupId;
    const rows = this.watches.filter(w => w.sessionId === sessionId && w.status === 'PENDING' &&
      (!watchId || w.id === watchId || (allGroup && allGroup === w.groupId)) && (!groupId || w.groupId === groupId));
    for (const row of rows) Object.assign(row, { status: 'CANCELED', resolvedAt: new Date() });
    return rows.length;
  }
  async expireSessionWatches(sessionId: string) {
    for (const w of this.watches) if (w.sessionId === sessionId && w.status === 'PENDING')
      Object.assign(w, { status: 'EXPIRED', resolvedAt: new Date() });
  }
  async listDueWatches(limit = 20) {
    return structuredClone(this.watches.filter(w => w.status === 'PENDING' && w.nextCheckAt && +w.nextCheckAt <= Date.now() &&
      (!w.expiresAt || +w.expiresAt > Date.now())).sort((a,b) => Number(a.nextCheckAt) - Number(b.nextCheckAt)).slice(0, limit));
  }
  async advanceWatchCheck(id: string, nextCheckAt: Date) {
    const row = this.watches.find(w => w.id === id && w.status === 'PENDING');
    if (row) row.nextCheckAt = nextCheckAt;
  }
  async expireOverdueWatches(limit = 20) {
    const rows = this.watches.filter(w => w.status === 'PENDING' && w.expiresAt && +w.expiresAt <= Date.now())
      .sort((a,b) => Number(a.expiresAt) - Number(b.expiresAt)).slice(0, limit);
    for (const w of rows) Object.assign(w, { status: 'EXPIRED', resolvedAt: new Date() });
    await Promise.all(rows.map(w => this.enqueueSessionInbox(watchTimeoutInbox(w))));
    return structuredClone(rows);
  }
  getOrCreateSession(project: number, iid: number, title: string, sourceKey?: string) {
    return this.createSession(project, iid, title, sourceKey);
  }
  async listSourceIssues(project: number) {
    return structuredClone([...this.sessions.values()].filter(s => s.sourceKey?.startsWith(`project/${project}/`) && s.status !== 'DONE'));
  }
  async bindSourceKey(id: string, owner: string, source: string) {
    const row = this.sessions.get(id)!;
    if (row.lockedByPod !== owner || row.sourceKey && row.sourceKey !== source) throw Error('Source binding changed');
    row.sourceKey = source;
  }
  async findActiveIssueBySourceKey(sourceKey: string) {
    const rows = [...this.sessions.values()].filter(s => s.sourceKey === sourceKey && s.status !== 'DONE');
    return structuredClone(rows.sort((a,b) => +b.createdAt - +a.createdAt || b.hubIssueIid - a.hubIssueIid)[0] ?? null);
  }
  async getOrCreateActiveIssue(project: number, sourceKey: string, create: (previousIid?: number) => Promise<{ iid: number; title: string }>, eventId?: string) {
    const seen = eventId && this.inbox.find(i => i.eventId === eventId && this.sessions.get(i.sessionId)?.sourceKey === sourceKey);
    if (seen) return structuredClone(this.sessions.get(seen.sessionId)!);
    const existing = await this.findActiveIssueBySourceKey(sourceKey);
    if (existing) return existing;
    const pending = this.creatingIssues.get(sourceKey);
    if (pending) return pending;
    const previous = [...this.sessions.values()].filter(s => s.sourceKey === sourceKey).sort((a,b) => b.hubIssueIid - a.hubIssueIid)[0];
    const issue = create(previous?.hubIssueIid).then(row => this.getOrCreateSession(project, row.iid, row.title, sourceKey))
      .finally(() => this.creatingIssues.delete(sourceKey));
    this.creatingIssues.set(sourceKey, issue);
    return issue;
  }
  private async createSession(project: number, iid: number, title: string, sourceKey?: string) {
    const existing = [...this.sessions.values()].find(
      (s) => s.hubProjectId === project && s.hubIssueIid === iid,
    );
    if (existing) {
      existing.sourceKey ??= sourceKey ?? null;
      return structuredClone(existing);
    }
    const now = new Date();
    const s: IssueSessionRow = {
      id: randomUUID(),
      hubProjectId: project,
      hubIssueIid: iid,
      issueTitle: title,
      sourceKey: sourceKey ?? null,
      continuationSpeakerId: null,
      recoveryAttempts: 0,
      status: 'CODING',
      permissionMode: 'default',
      approvalMode: 'auto',
      agentSessionId: null,
      lastMessageSeq: 0,
      activeNoteId: null,
      lockedByPod: null,
      lockExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(s.id, s);
    this.messages.set(s.id, []);
    return structuredClone(s);
  }
  async getSession(id: string) {
    return structuredClone(this.sessions.get(id) ?? null);
  }
  async getSessionByIssue(project: number, iid: number) {
    return structuredClone(
      [...this.sessions.values()].find((s) => s.hubProjectId === project && s.hubIssueIid === iid) ?? null,
    );
  }
  async updateSessionState(id: string, state: State) {
    Object.assign(this.sessions.get(id)!, structuredClone(state), { updatedAt: new Date() });
    if (state.status === 'DONE') {
      for (const row of this.inbox) if (row.sessionId === id && row.status === 'PENDING') row.status = 'EXPIRED';
    }
  }
  async acquireSessionLease(id: string, pod: string, ttl: number, expiredAt?: Date) {
    const s = this.sessions.get(id)!;
    if (expiredAt && (Number(s.lockExpiresAt) !== Number(expiredAt) || !['PLANNING', 'CODING'].includes(s.status))) return false;
    if (s.lockedByPod && s.lockedByPod !== pod && Number(s.lockExpiresAt) > Date.now()) return false;
    if (s.lockedByPod !== pod) this.stops.delete(id);
    for (const item of this.inbox) if (item.sessionId === id && item.status === 'CLAIMED' && item.claimedBy !== pod)
      Object.assign(item, { status: 'PENDING', claimedBy: null });
    s.lockedByPod = pod;
    s.lockExpiresAt = new Date(Date.now() + ttl * 1000);
    return true;
  }
  async renewSessionLease(id: string, pod: string, ttl: number) {
    const s = this.sessions.get(id)!;
    if (s.lockedByPod !== pod || Number(s.lockExpiresAt) <= Date.now()) return false;
    return this.acquireSessionLease(id, pod, ttl);
  }
  async releaseIfInboxEmpty(id: string, owner: string, sourceKind?: string) {
    if (this.sessions.get(id)?.lockedByPod !== owner || this.inbox.some(i => i.sessionId === id && i.status === 'PENDING' && (!sourceKind || i.sourceKind === sourceKind))) return false;
    await this.releaseSessionLease(id, owner);
    return true;
  }
  private deferredArchives = new Set<string>();
  async releaseSessionLease(id: string, pod: string) {
    const s = this.sessions.get(id)!;
    if (s.lockedByPod !== pod) return;
    for (const tree of this.trees.values()) {
      if (tree.sessionId !== id || !this.deferredArchives.delete(tree.id)) continue;
      if (![...this.mrs.values()].some(m => m.worktreeId === tree.id && m.mrState === 'opened')) tree.status = 'ARCHIVED';
    }
    Object.assign(s, { lockedByPod: null, lockExpiresAt: null });
  }
  private requireOwner(id: string, owner: string | null) {
    const s = this.sessions.get(id);
    if (!s || !owner || s.lockedByPod !== owner || Number(s.lockExpiresAt) <= Date.now()) throw new LeaseLostError();
    return s;
  }
  async appendIncrementalMessages(id: string, messages: Message[], owner: string | null, claimedIds?: number[]) {
    const s = this.requireOwner(id, owner);
    s.lastMessageSeq = validateSequence(s.lastMessageSeq, messages);
    const rows = this.messages.get(id)!;
    for (const m of messages) if (!rows.some((r) => r.seq === m.seq)) rows.push({ ...m, sessionId: id });
    rows.sort((a, b) => a.seq - b.seq);
    if (owner) await this.consumeClaimedInbox(id, owner, claimedIds ?? []);
  }
  async getSessionMessages(id: string, afterSeq = 0) {
    return structuredClone(this.messages.get(id)!.filter((m) => m.seq > afterSeq));
  }
  async resetTranscript(id: string) {
    this.messages.set(id, []);
    for (const row of this.approvals.values()) if (row.sessionId === id) {
      if (row.dispatchState === 'UNCONFIRMED') row.dispatchState = 'UNCERTAIN_RESET';
      else if (row.dispatchState === 'IN_FLIGHT') row.dispatchState = 'UNCONFIRMED';
      else if (row.dispatchState === 'QUEUED') Object.assign(row, { status: 'EXPIRED', dispatchState: null });
    }
    for (const row of this.inbox) if (row.sessionId === id && ['PENDING','CLAIMED'].includes(row.status))
      Object.assign(row, { status: 'EXPIRED', claimedBy: null });
    Object.assign(this.sessions.get(id)!, {
      lastMessageSeq: 0,
      agentSessionId: null, continuationSpeakerId: null, resetAt: new Date(),
      permissionMode: 'default',
      status: 'CODING',
      updatedAt: new Date(),
    });
  }
  private save<T extends { id: string; createdAt: Date; updatedAt: Date }>(
    map: Map<string, T>,
    row: NewRow<T>,
    previous: T | undefined,
  ) {
    const saved = {
      ...row,
      id: previous?.id ?? randomUUID(),
      createdAt: previous?.createdAt ?? new Date(),
      updatedAt: new Date(),
    } as T;
    map.set(saved.id, saved);
    return structuredClone(saved);
  }
  async findWorktree(id: string, project: number, branch: string) {
    return structuredClone(
      [...this.trees.values()].find(
        (t) => t.sessionId === id && t.targetProjectId === project && t.branchName === branch,
      ) ?? null,
    );
  }
  async upsertWorktree(row: Worktree) {
    return this.save(
      this.trees,
      row,
      [...this.trees.values()].find(
        (t) => t.sessionId === row.sessionId && t.targetProjectId === row.targetProjectId && t.branchName === row.branchName,
      ),
    );
  }
  async listActiveWorktrees(id: string) {
    return structuredClone(
      [...this.trees.values()].filter((t) => t.sessionId === id && t.status === 'ACTIVE'),
    );
  }
  async updateWorktreeCheckpoint(id: string, sha: string, patch: string | null, _owner?: string | null) {
    Object.assign(this.trees.get(id)!, { lastCommitSha: sha, uncommittedDiff: patch, updatedAt: new Date() });
  }
  async archiveWorktree(id: string) {
    this.deferredArchives.delete(id);
    this.trees.get(id)!.status = 'ARCHIVED';
  }
  async upsertMergeRequest(row: MR, owner?: string | null) {
    const previous = [...this.mrs.values()].find(
      (m) => m.sessionId === row.sessionId && m.targetProjectId === row.targetProjectId && m.mrIid === row.mrIid,
    );
    if (owner !== undefined) this.requireOwner(row.sessionId, owner);
    else if (previous) return structuredClone(previous);
    const {
      mergeCommitSha = previous?.mergeCommitSha ?? null,
      mergedBy = previous?.mergedBy ?? null,
      mergedAt = previous?.mergedAt ?? null,
    } = row;
    return this.save(this.mrs, { ...row, mergeCommitSha, mergedBy, mergedAt }, previous);
  }
  async listSessionMergeRequests(id: string) {
    return structuredClone([...this.mrs.values()].filter((m) => m.sessionId === id));
  }
  async findMergeRequest(targetProjectId: number, mrIid: number) {
    return structuredClone([...this.mrs.values()].filter((m) => m.targetProjectId === targetProjectId && m.mrIid === mrIid));
  }
  async markMergeRequestClosed(id: string) {
    const mr = this.mrs.get(id);
    if (mr?.mrState !== 'opened') return false;
    Object.assign(mr, { mrState: 'closed', updatedAt: new Date() });
    return true;
  }
  async routeUserNote(input: InboxInput, noteId: number) {
    const card = await this.getLatestPendingApproval(input.sessionId);
    if (card?.approvalType === 'ASK_USER' && ((card.gitlabNoteId === null || card.gitlabNoteId === undefined) || card.gitlabNoteId < noteId)) return card;
    await this.enqueueSessionInbox(input);
    return null;
  }
  async enqueueSessionInbox(input: InboxInput) {
    const session = this.sessions.get(input.sessionId);
    if (!session || session.status === 'DONE') return false;
    return this.insertInbox(input);
  }
  async reopenIssueSession(id: string, note?: ReopenNote) {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (note && !this.insertInbox({ ...note, sessionId: id, sourceKind: 'note' })) return false;
    if (session.status === 'DONE') {
      Object.assign(session, { status: 'IDLE', permissionMode: 'default', recoveryAttempts: 0, updatedAt: new Date() });
    } else if (!note) return false;
    return true;
  }
  private insertInbox(input: InboxInput) {
    if (this.inbox.some(row => row.sessionId === input.sessionId && row.eventId === input.eventId)) return false;
    this.inbox.push({ ...input, senderUsername: input.senderUsername ?? null, discussionId: input.discussionId ?? null,
      id: this.inbox.length + 1, status: 'PENDING', createdAt: new Date(), consumedAt: null });
    return true;
  }
  async drainSessionInbox(sessionId: string, owner?: string, sourceKind?: string, firstOnly?: boolean) {
    const session = this.sessions.get(sessionId);
    if (owner && (session?.lockedByPod !== owner || Number(session.lockExpiresAt) <= Date.now())) return [];
    const pending = this.inbox.filter(row => row.sessionId === sessionId && row.status === 'PENDING' && (!sourceKind || row.sourceKind === sourceKind));
    if (firstOnly) pending.splice(1);
    const snapshot = structuredClone(pending);
    for (const row of pending) Object.assign(row, owner ? { status: 'CLAIMED', claimedBy: owner } : { status: 'CONSUMED', consumedAt: new Date() });
    return snapshot;
  }
  async consumeClaimedInbox(id: string, owner: string, ids?: number[]) {
    this.requireOwner(id, owner);
    for (const item of this.inbox) if (item.sessionId === id && item.claimedBy === owner && item.status === 'CLAIMED' && (!ids || ids.includes(item.id)))
      Object.assign(item, { status: 'CONSUMED', claimedBy: null, consumedAt: new Date() });
  }
  async expireInbox(id: string, owner: string) {
    this.requireOwner(id, owner);
    for (const approval of this.approvals.values()) {
      if (approval.sessionId !== id) continue;
      if (approval.dispatchState === 'QUEUED') Object.assign(approval, { status: 'EXPIRED', dispatchState: null });
      if (approval.dispatchState === 'IN_FLIGHT') approval.dispatchState = 'UNCONFIRMED';
    }
    for (const item of this.inbox) if (item.sessionId === id && ['PENDING','CLAIMED'].includes(item.status))
      Object.assign(item, { status: 'EXPIRED', claimedBy: null });
  }
  async failRecovery(sessionId: string) {
    for (const i of this.inbox) if (i.sessionId === sessionId && i.status === 'PENDING') i.status = 'EXPIRED';
    await this.updateSessionState(sessionId, { status: 'FAILED' });
  }
  async listExpiredActiveSessions(limit = 50) {
    return structuredClone([...this.sessions.values()].filter(s => ['PLANNING','CODING'].includes(s.status) &&
      s.lockExpiresAt && Number(s.lockExpiresAt) <= Date.now()).sort((a,b) => Number(a.lockExpiresAt) - Number(b.lockExpiresAt)).slice(0, limit));
  }
  async listSessionsWithPendingInbox(limit = 50) {
    return structuredClone([...this.sessions.values()].filter(s => s.status !== 'DONE' &&
      ![...this.approvals.values()].some(a => a.sessionId === s.id && a.dispatchState === 'UNCONFIRMED') &&
      (!s.lockedByPod || Number(s.lockExpiresAt) <= Date.now()) &&
      ([...this.approvals.values()].some(a => a.sessionId === s.id && (['QUEUED','IN_FLIGHT'].includes(a.dispatchState ?? '') ||
        (['WAITING_PLAN','WAITING_TOOL'].includes(s.status) && a.status === 'PENDING' && !a.gitlabNoteId))) ||
       (!s.lockedByPod || !['PLANNING','CODING'].includes(s.status)) && !['WAITING_PLAN','WAITING_TOOL'].includes(s.status) && this.inbox.some(i => i.sessionId === s.id && ['PENDING','CLAIMED'].includes(i.status))))

      .sort((a,b) => Number(a.updatedAt) - Number(b.updatedAt)).slice(0, limit));
  }
  async markMergeRequestMerged(id: string, mergeCommitSha: string | null, mergedBy: string, worktreeId?: string | null, idleSessionId?: string) {
    const mr = this.mrs.get(id);
    if (!mr || mr.mrState === 'merged') return false;
    const now = new Date();
    Object.assign(mr, { mrState: 'merged', mergeCommitSha, mergedBy, mergedAt: mr.mergedAt ?? now, updatedAt: now });
    const session = idleSessionId ? await this.getSession(idleSessionId) : null;
    const leased = session?.lockedByPod && Number(session.lockExpiresAt) > Date.now();
    if (worktreeId && ![...this.mrs.values()].some(row => row.worktreeId === worktreeId && row.mrState === 'opened')) {
      if (leased) this.deferredArchives.add(worktreeId);
      else await this.archiveWorktree(worktreeId);
    }
    return true;
  }
  async findMergeRequestByBranch(project: number, branch: string) {
    return structuredClone(
      [...this.mrs.values()].filter((m) => m.targetProjectId === project && m.sourceBranch === branch),
    );
  }
  async updateMergeRequestPipeline(id: string, pipeline: number, status: string) {
    const m = this.mrs.get(id)!;
    if (
      m.latestPipelineId !== null &&
      (pipeline < m.latestPipelineId ||
        (pipeline === m.latestPipelineId && status === m.latestPipelineStatus))
    )
      return false;
    Object.assign(m, { latestPipelineId: pipeline, latestPipelineStatus: status });
    return true;
  }
  expirePendingApprovals(id: string, reason: string) {
    return Promise.resolve(this.expirePending(id, reason));
  }
  private expirePending(id: string, reason: string) {
    const pending = [...this.approvals.values()].filter(a => a.sessionId === id && a.status === 'PENDING');
    for (const a of pending) Object.assign(a, { status: 'EXPIRED', decidedBy: 'detent', decisionComment: reason, decidedAt: new Date() });
    return pending.map(a => a.id);
  }
  async recordAutoApproval(id: string, tool: string, input: Record<string, unknown>, mode: string) {
    const row = await this.createApprovalRequest(id, 'TOOL_USE', tool, input, false, undefined, undefined, undefined, 'detent:' + mode);
    this.approvals.get(row.id)!.dispatchState = 'IN_FLIGHT';
    return row.id;
  }
  async createApprovalRequest(id: string, type: ApprovalType, tool: string, input: Record<string, unknown>, isProd = false, remoteToolName?: string, remoteServerUrl?: string, _owner?: string | null, autoApprover?: string) {
    const a: ApprovalRequestRow = {
      id: randomUUID(),
      sessionId: id,
      approvalType: type, isProd, remoteToolName, remoteServerUrl,
      toolName: tool,
      toolInput: structuredClone(input),
      gitlabNoteId: null,
      status: autoApprover ? 'APPROVED' : 'PENDING',
      decidedBy: autoApprover ?? null,
      decisionComment: null,
      createdAt: new Date(),
      decidedAt: autoApprover ? new Date() : null,
    };
    const replacedIds = autoApprover ? [] : this.expirePending(id, '已被新审批替代');
    if (!autoApprover) this.sessions.get(id)!.status = type === 'PLAN' ? 'WAITING_PLAN' : 'WAITING_TOOL';
    this.approvals.set(a.id, a);
    return { ...structuredClone(a), replacedIds };
  }
  async updateApprovalNoteId(id: string, note: number) {
    this.approvals.get(id)!.gitlabNoteId = note;
  }
  async getLatestPendingApproval(id: string) {
    return structuredClone(
      [...this.approvals.values()].reverse().find((a) => a.sessionId === id && a.status === 'PENDING') ??
        null,
    );
  }
  async getApprovalByNoteId(id: string, note: number) {
    return structuredClone(
      [...this.approvals.values()].find((a) => a.sessionId === id && a.gitlabNoteId === note) ?? null,
    );
  }
  async getApproval(id: string) {
    return structuredClone(this.approvals.get(id) ?? null);
  }
  async getDispatch(id: string) {
    const cards = [...this.approvals.values()].filter(row => row.sessionId === id);
    return structuredClone(cards.find(row => row.dispatchState === 'UNCONFIRMED') ??
      cards.find(row => row.dispatchState === 'QUEUED' || row.dispatchState === 'IN_FLIGHT') ?? null);
  }
  async hasInboxEvent(session: string, eventId: string) {
    return this.inbox.some(row => row.sessionId === session && row.eventId === eventId);
  }
  async stagePlanningInput(input: InboxInput, owner: string, decision?: ApprovalRequestRow) {
    this.requireOwner(input.sessionId, owner);
    if (await this.hasInboxEvent(input.sessionId, input.eventId)) return false;
    if (decision) await this.transitionDispatch(decision, owner, 'QUEUED', 'COMPLETED');
    if (!await this.enqueueSessionInbox(input)) return false;
    const approved = decision?.status === 'APPROVED';
    await this.updateSessionState(input.sessionId, { permissionMode: approved ? 'default' : 'plan', status: approved ? 'CODING' : 'PLANNING' });
    return true;
  }
  async transitionDispatch(card: ApprovalRequestRow, owner: string | null, from: 'QUEUED' | 'IN_FLIGHT', to: 'IN_FLIGHT' | 'COMPLETED' | 'UNCONFIRMED') {
    this.requireOwner(card.sessionId, owner);
    const row = this.approvals.get(card.id);
    if (!row || row.dispatchState !== from) throw Error('Dispatch already claimed');
    row.dispatchState = to;
  }
  async decideFixtureApproval(card: ApprovalRequestRow, status: Decision, user: string, comment = '') {
    const owner = randomUUID();
    if (!await this.acquireSessionLease(card.sessionId, owner, 60)) throw new LeaseLostError();
    try { return await this.resolveApprovalRequest(card.id, status, user, comment, { sessionId: card.sessionId, owner }); }
    finally { await this.releaseSessionLease(card.sessionId, owner); }
  }
  async resolveApprovalRequest(id: string, status: Decision, user: string, comment = '', vote?: { sessionId: string; owner: string | null; userId?: number }) {
    if (!vote) throw new LeaseLostError();
    const session = this.requireOwner(vote.sessionId, vote.owner);
    const a = this.approvals.get(id);
    if (a?.status !== 'PENDING' || a.sessionId !== session.id) return false;
    a.dispatchState = status !== 'EXPIRED' && vote.userId ? 'QUEUED' : null;
    a.decidedById = vote.userId;
    session.status = status === 'EXPIRED' ? 'IDLE' : 'CODING';
    Object.assign(a, { status, decidedBy: user, decisionComment: comment, decidedAt: new Date() });
    return true;
  }
}

class MemoryExecutionLedger implements ExecutionLedger {
  private rows = new Map<string,ExecutionRecord>();
  private locks = new Map<string,ConflictLockSpec[]>();
  constructor(private checkPermit: (input: ExecutionReservation) => number) {}
  async reserveExecution(input: ExecutionReservation) {
    const expiry = this.checkPermit(input);
    const locks = normalizeLocks(input.locks);
    for (const row of this.rows.values()) {
      if (row.sessionId === input.sessionId && row.status === 'UNCONFIRMED') throw Error('Unconfirmed execution in session');
      if (row.approvalId === input.approvalId || (row.hubScope === input.hubScope && row.channel === input.channel &&
        row.idempotencyKey === input.idempotencyKey)) throw Error('Duplicate execution');
    }
    for (const held of this.locks.values()) {
      if (held.some(a => locks.some(b => a.key === b.key && (a.mode === 'X' || b.mode === 'X')))) throw Error('Execution lock conflict');
    }
    const now = new Date();
    const row: ExecutionRecord = { ...structuredClone(input), id:randomUUID(), status:'INTENT', externalRef:'', externalUrl:'',
      dispatchLeaseUntil:new Date(Math.min(expiry,+now+input.leaseMs)),reconcileDeadlineAt:null,settledReason:null,
      outputSummary:null,callbackPending:false,logRetriesLeft:0,nextPollAt:now,createdAt:now,updatedAt:now,finishedAt:null };
    this.rows.set(row.id,row);
    this.locks.set(row.id,locks);
    return structuredClone(row);
  }
  private current(snapshot: ExecutionRecord) {
    const row = this.rows.get(snapshot.id);
    return row?.sessionId === snapshot.sessionId && row.status === snapshot.status &&
      Number(row.reconcileDeadlineAt) === Number(snapshot.reconcileDeadlineAt) ? row : undefined;
  }
  async markAccepted(snapshot: ExecutionRecord, ref: string, url: string, timeoutMs: number) {
    const row = this.current(snapshot);
    if (!row || !ref || (row.externalRef && row.externalRef !== ref) || !['INTENT','UNCONFIRMED'].includes(row.status)) return false;
    Object.assign(row,{ status:'ACCEPTED',externalRef:ref,externalUrl:url,reconcileDeadlineAt:new Date(Date.now()+timeoutMs),updatedAt:new Date() });
    return true;
  }
  async markUnconfirmed(snapshot: ExecutionRecord, reason: string) {
    const row = this.current(snapshot);
    if (!row || !['INTENT','ACCEPTED'].includes(row.status)) return false;
    Object.assign(row,{status:'UNCONFIRMED',outputSummary:reason,updatedAt:new Date()});
    return true;
  }
  async settleExecution(snapshot: ExecutionRecord, status: 'ABANDONED'|'SUCCEEDED'|'FAILED', summary: string,
    options: { externalRef?:string; callbackPending?:boolean; logRetries?:number } = {}) {
    const row = this.current(snapshot);
    if (!['SUCCEEDED','FAILED','ABANDONED'].includes(status) || (row?.externalRef && options.externalRef && row.externalRef !== options.externalRef)) return false;
    if (!row || !['INTENT','UNCONFIRMED','ACCEPTED'].includes(row.status) || (status==='ABANDONED' && row.status!=='UNCONFIRMED')) return false;
    Object.assign(row,{ status,outputSummary:summary,externalRef:options.externalRef ?? row.externalRef,finishedAt:new Date(),
      settledReason:status==='ABANDONED'?summary:null,callbackPending:!!options.callbackPending,logRetriesLeft:options.logRetries ?? 0 });
    this.locks.delete(row.id);
    return true;
  }
  async abandonExecutionByHuman(session: string,id: string,reason: string) {
    const row = this.rows.get(id);
    return !!reason.trim() && !!row && row.sessionId===session && this.settleExecution(row,'ABANDONED',reason);
  }
  async getExecution(id:string) { return structuredClone(this.rows.get(id) ?? null); }
  private matching(match: (row: ExecutionRecord) => boolean) { return structuredClone([...this.rows.values()].filter(match)); }
  async listSessionExecutions(id:string) { return this.matching(row => row.sessionId===id); }
  async listOrphanIntents(graceMs:number, channel?:string) {
    return this.matching(row => (!channel || row.channel===channel) && row.status==='INTENT' && Number(row.dispatchLeaseUntil)+graceMs<=Date.now());
  }
  async listOverdueAccepted(channel?:string) {
    return this.matching(row => (!channel || row.channel===channel) && row.status==='ACCEPTED' && Number(row.reconcileDeadlineAt)<=Date.now());
  }
  async listUnconfirmed(channel?:string) { return this.matching(row => (!channel || row.channel===channel) && row.status==='UNCONFIRMED'); }
  async hasUnconfirmedExecution(id:string) { return this.matching(row=>row.sessionId===id && row.status==='UNCONFIRMED').length>0; }
  async hasPendingExecution(id:string) { return this.matching(row=>row.sessionId===id && ['INTENT','ACCEPTED','UNCONFIRMED'].includes(row.status)).length>0; }
  async claimPollBatch(channel:string) {
    const due = this.matching(row=>row.channel===channel && (row.status==='ACCEPTED' || row.callbackPending || row.logRetriesLeft>0) && +row.nextPollAt<=Date.now())
      .sort((a,b)=>+a.nextPollAt - +b.nextPollAt || a.id.localeCompare(b.id)).slice(0,50);
    for (const row of due) this.rows.get(row.id)!.nextPollAt=new Date(Date.now()+2000);
    return due;
  }
  async claimLogAttempt(id:string, remaining:number) {
    const row = this.rows.get(id);
    if (!row || remaining<=0 || row.logRetriesLeft!==remaining) return false;
    row.logRetriesLeft--;
    return true;
  }
  async storeJobLog(id:string, output:string) { Object.assign(this.rows.get(id)!,{outputSummary:output,logRetriesLeft:0}); }
  async acknowledgeCallback(id:string) { this.rows.get(id)!.callbackPending=false; }
}
