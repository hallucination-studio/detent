import { randomUUID } from 'node:crypto';
import {
  validateSequence,
  type InboxInput,
  type ReopenNote,
  type MrRunInput,
  type MrRunPatch,
  newWatchRows,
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
  ApprovalType,
  IssueSessionRow,
  MrWorkflowRunRow,
  SessionKind,
  SessionInboxRow,
  SessionMergeRequestRow,
  SessionMessageRow,
  SessionWatchRow,
  WatchKind,
  SessionWorktreeRow,
} from '../src/types.js';

export class InMemoryDetentRepository implements DetentRepository {
  private workflowRuns: MrWorkflowRunRow[] = [];
  async upsertMrWorkflowRun(input: MrRunInput) {
    const { targetProjectId, mrIid, headSha, autoMergeOverride } = input;
    const runs = this.workflowRuns.filter(r => r.targetProjectId === targetProjectId && r.mrIid === mrIid);
    const now = new Date();
    for (const run of runs) {
      if (run.headSha !== headSha && !['SUPERSEDED', 'MERGED', 'FAILED'].includes(run.status))
        Object.assign(run, { status: 'SUPERSEDED', updatedAt: now });
    }
    let row = runs.find(r => r.headSha === headSha);
    if (!row) {
      row = { id: randomUUID(), targetProjectId, mrIid, headSha, status: 'PENDING', autoMergeOverride: autoMergeOverride ?? null,
        ocrStatus: 'PENDING', ocrSummary: null, ocrBlockingCount: 0, ocrWaivedBy: null, stepsStatus: 'PENDING',
        stepsSummary: null, summaryNoteId: null, blockingDiscussionIds: [], approvedBy: null, mergedSha: null,
        createdAt: now, updatedAt: now };
      this.workflowRuns.push(row);
    } else {
      if (row.status === 'SUPERSEDED') Object.assign(row, { status: 'PENDING', approvedBy: null, ocrWaivedBy: null, updatedAt: now });
      if (autoMergeOverride !== undefined) Object.assign(row, { autoMergeOverride, updatedAt: now });
    }
    return structuredClone(row);
  }
  async getMrWorkflowRunBySha(project: number, iid: number, sha: string) {
    return structuredClone(this.workflowRuns.find(r => r.targetProjectId === project && r.mrIid === iid && r.headSha === sha) ?? null);
  }
  async getLatestMrWorkflowRun(project: number, iid: number) {
    const rows = this.workflowRuns.filter(r => r.targetProjectId === project && r.mrIid === iid).reverse();
    return structuredClone(rows.sort((a, b) => Number(a.status === 'SUPERSEDED') - Number(b.status === 'SUPERSEDED') ||
      b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null);
  }
  async updateMrWorkflowRun(id: string, patch: MrRunPatch) {
    const row = this.workflowRuns.find(r => r.id === id);
    if (row && !['SUPERSEDED', 'MERGED'].includes(row.status)) Object.assign(row, structuredClone(patch), { updatedAt: new Date() });
  }
  private stops = new Map<string, string>();
  async requestStop(id: string, owner: string) {
    const session = this.sessions.get(id);
    if (session?.lockedByPod === owner && Number(session.lockExpiresAt) > Date.now()) this.stops.set(id, owner);
  }
  async stopRequested(id: string, owner: string) {
    return this.stops.get(id) === owner;
  }
  async getLatestApproval(id: string) {
    return structuredClone([...this.approvals.values()].reverse().find((a) => a.sessionId === id) ?? null);
  }
  private sessions = new Map<string, IssueSessionRow>();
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
    const counts = new Map<string, number>();
    for (const w of this.watches) if (w.status === 'PENDING') counts.set(w.sessionId, (counts.get(w.sessionId) ?? 0) + 1);
    const rows = newWatchRows(structuredClone(inputs), counts);
    this.watches.push(...rows);
    return structuredClone(rows);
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
  getOrCreateSession(project: number, iid: number, title: string) {
    return this.createSession('issue', project, iid, title);
  }
  getOrCreateMrSession(project: number, iid: number, title: string) {
    return this.createSession('mr', project, iid, title);
  }
  private async createSession(sessionKind: SessionKind, project: number, iid: number, title: string) {
    const existing = [...this.sessions.values()].find(
      (s) => s.sessionKind === sessionKind && s.hubProjectId === project && s.hubIssueIid === iid,
    );
    if (existing) return structuredClone(existing);
    const now = new Date();
    const s: IssueSessionRow = {
      id: randomUUID(),
      hubProjectId: project,
      hubIssueIid: iid,
      issueTitle: title,
      sessionKind, recoveryAttempts: 0, lastFailedPipelineId: null, autoFixAttempts: 0,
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
  getSessionByIssue(project: number, iid: number) {
    return this.byResource('issue', project, iid);
  }
  getSessionByMr(project: number, iid: number) {
    return this.byResource('mr', project, iid);
  }
  private async byResource(sessionKind: SessionKind, project: number, iid: number) {
    return structuredClone(
      [...this.sessions.values()].find((s) => s.sessionKind === sessionKind && s.hubProjectId === project && s.hubIssueIid === iid) ?? null,
    );
  }
  async updateSessionState(id: string, state: State) {
    Object.assign(this.sessions.get(id)!, state, { updatedAt: new Date() });
    if (state.status === 'DONE') {
      for (const row of this.inbox) if (row.sessionId === id && row.status === 'PENDING') row.status = 'EXPIRED';
    }
  }
  async acquireSessionLease(id: string, pod: string, ttl: number, expiredAt?: Date) {
    const s = this.sessions.get(id)!;
    if (expiredAt && (Number(s.lockExpiresAt) !== Number(expiredAt) || !['PLANNING', 'CODING'].includes(s.status))) return false;
    if (s.lockedByPod && s.lockedByPod !== pod && Number(s.lockExpiresAt) > Date.now()) return false;
    if (s.lockedByPod !== pod) this.stops.delete(id);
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
  async releaseSessionLease(id: string, pod: string) {
    const s = this.sessions.get(id)!;
    if (s.lockedByPod === pod) Object.assign(s, { lockedByPod: null, lockExpiresAt: null });
  }
  async appendIncrementalMessages(id: string, messages: Message[]) {
    const s = this.sessions.get(id)!;
    s.lastMessageSeq = validateSequence(s.lastMessageSeq, messages);
    const rows = this.messages.get(id)!;
    for (const m of messages) if (!rows.some((r) => r.seq === m.seq)) rows.push({ ...m, sessionId: id });
    rows.sort((a, b) => a.seq - b.seq);
  }
  async getSessionMessages(id: string, afterSeq = 0) {
    return structuredClone(this.messages.get(id)!.filter((m) => m.seq > afterSeq));
  }
  async resetTranscript(id: string) {
    this.messages.set(id, []);
    for (const row of this.inbox) if (row.sessionId === id && row.status === 'PENDING') row.status = 'EXPIRED';
    Object.assign(this.sessions.get(id)!, {
      lastMessageSeq: 0,
      agentSessionId: null, resetAt: new Date(),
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
  async updateWorktreeCheckpoint(id: string, sha: string, patch: string | null) {
    Object.assign(this.trees.get(id)!, { lastCommitSha: sha, uncommittedDiff: patch, updatedAt: new Date() });
  }
  async archiveWorktree(id: string) {
    this.trees.get(id)!.status = 'ARCHIVED';
  }
  async upsertMergeRequest(row: MR) {
    const previous = [...this.mrs.values()].find(
      (m) => m.sessionId === row.sessionId && m.targetProjectId === row.targetProjectId && m.mrIid === row.mrIid,
    );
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
  async getMrSessionByApprovalNote(project: number, note: number) {
    const card = [...this.approvals.values()].find(a => a.gitlabNoteId === note && a.status === 'PENDING');
    const s = card && this.sessions.get(card.sessionId);
    return s?.sessionKind === 'mr' && s.hubProjectId === project ? structuredClone(s) : null;
  }
  async claimPipelineFailure(id: string, pipeline: number, max: number, content: string) {
    const s = this.sessions.get(id)!;
    if (s.status === 'DONE' || (s.lastFailedPipelineId ?? 0) >= pipeline) return 'skip' as const;
    s.lastFailedPipelineId = pipeline;
    if (s.autoFixAttempts >= max) return 'escalate' as const;
    s.autoFixAttempts++;
    await this.enqueueSessionInbox({ sessionId: id, eventId: 'pipeline/' + pipeline, sourceKind: 'pipeline', content });
    return 'run' as const;
  }
  async markMergeRequestClosed(id: string) {
    const mr = this.mrs.get(id);
    if (mr?.mrState !== 'opened') return false;
    Object.assign(mr, { mrState: 'closed', updatedAt: new Date() });
    return true;
  }
  async enqueueSessionInbox(input: InboxInput) {
    const session = this.sessions.get(input.sessionId);
    if (!session || session.status === 'DONE') return false;
    return this.insertInbox(input);
  }
  async reopenIssueSession(id: string, note?: ReopenNote) {
    const session = this.sessions.get(id);
    if (session?.sessionKind !== 'issue') return false;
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
    for (const row of pending) Object.assign(row, { status: 'CONSUMED', consumedAt: new Date() });
    return snapshot;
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
    return structuredClone([...this.sessions.values()].filter(s => !['WAITING_PLAN','DONE'].includes(s.status) &&
      (s.status !== 'WAITING_TOOL' || (s.sessionKind === 'issue' && [...this.approvals.values()].some(a =>
        a.sessionId === s.id && a.status === 'PENDING' && a.approvalType === 'ASK_USER'))) &&
      (!s.lockedByPod || Number(s.lockExpiresAt) <= Date.now()) && this.inbox.some(i => i.sessionId === s.id && i.status === 'PENDING' &&
        (s.status !== 'WAITING_TOOL' || i.sourceKind === 'note')))
      .sort((a,b) => Number(a.updatedAt) - Number(b.updatedAt)).slice(0, limit));
  }
  async markMergeRequestMerged(id: string, mergeCommitSha: string | null, mergedBy: string, worktreeId?: string | null, idleSessionId?: string, proxyMerge = false) {
    const mr = this.mrs.get(id);
    if (!mr || (mr.mrState === 'merged' && !(proxyMerge && mr.mergeCommitSha === mergeCommitSha && mr.mergedBy !== mergedBy))) return false;
    const now = new Date();
    Object.assign(mr, { mrState: 'merged', mergeCommitSha, mergedBy, mergedAt: mr.mergedAt ?? now, updatedAt: now });
    const session = idleSessionId ? await this.getSession(idleSessionId) : null;
    const leased = session?.lockedByPod && Number(session.lockExpiresAt) > Date.now();
    if (worktreeId && !leased && ![...this.mrs.values()].some(row => row.worktreeId === worktreeId && row.mrState === 'opened'))
      await this.archiveWorktree(worktreeId);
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
    const row = await this.createApprovalRequest(id, 'TOOL_USE', tool, input, false, undefined, 'detent:' + mode);
    return row.id;
  }
  async createApprovalRequest(id: string, type: ApprovalType, tool: string, input: Record<string, unknown>, isProd = false, remoteToolName?: string, autoApprover?: string) {
    const a: ApprovalRequestRow = {
      id: randomUUID(),
      sessionId: id,
      approvalType: type, isProd, remoteToolName,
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
  async resolveApprovalRequest(id: string, status: Decision, user: string, comment = '') {
    const a = this.approvals.get(id);
    if (a?.status !== 'PENDING') return false;
    Object.assign(a, { status, decidedBy: user, decisionComment: comment, decidedAt: new Date() });
    return true;
  }
}
