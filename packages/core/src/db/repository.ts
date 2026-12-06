import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import type {
  ApprovalMode,
  ApprovalRequestRow,
  ApprovalStatus,
  ApprovalType,
  IssueSessionRow,
  NormalizedGitLabEvent,
  SessionInboxRow,
  SessionMergeRequestRow,
  SessionMessageRow,
  SessionWatchRow,
  WatchKind,
  SessionWorktreeRow,
} from '../types.js';

export class LeaseLostError extends Error {
  constructor() { super('Session lease expired or changed owner'); }
}
const fence = 'id=? AND locked_by_pod=? AND lock_expires_at>NOW(3)';
function requireLease(result: ResultSetHeader) {
  if (!result.affectedRows) throw new LeaseLostError();
}

function continuationIds(value: unknown): readonly number[] {
  let ids = value;
  if (typeof value === 'string') {
    try { ids = JSON.parse(value); }
    catch { return []; } // A decoded JSON string is also a possible legacy column value.
  }
  // A legacy null element marked an unbound input in this batch.
  if (!Array.isArray(ids) || ids.includes(null)) return [];
  return ids.filter(id => Number.isSafeInteger(id) && id > 0);
}

export type State = Partial<Pick<IssueSessionRow, 'status' | 'permissionMode' | 'approvalMode' | 'activeNoteId' | 'agentSessionId' | 'recoveryAttempts' | 'continuationSpeakerIds' | 'handedBack'>>;
export type Message = Omit<SessionMessageRow, 'sessionId' | 'id' | 'createdAt'>;
export type NewRow<T> = Omit<T, 'id' | 'createdAt' | 'updatedAt'>;
export type Worktree = NewRow<SessionWorktreeRow>;
type MergeMetadata = Pick<SessionMergeRequestRow, 'mergeCommitSha' | 'mergedBy' | 'mergedAt'>;
export type MR = Omit<NewRow<SessionMergeRequestRow>, keyof MergeMetadata> & Partial<MergeMetadata>;
export type Decision = Exclude<ApprovalStatus, 'PENDING'>;
type CreateIssue = (previousIid?: number) => Promise<{ iid: number; title: string }>;

export function recordMergedMr(repo: DetentRepository, mr: SessionMergeRequestRow, sha: string | null, username: string, _others?: SessionMergeRequestRow[]) {
  // Older callers supply a snapshot of sibling MRs. Check references under the worktree lock.
  return repo.markMergeRequestMerged(mr.id, sha, username, mr.worktreeId);
}

export type InboxInput = Pick<SessionInboxRow, 'sessionId' | 'eventId' | 'sourceKind' | 'content'> &
  Partial<Pick<SessionInboxRow, 'senderUsername' | 'senderId' | 'discussionId' | 'continuesTurn'>>;
export type ReopenNote = { eventId: string; senderId: number; senderUsername: string; content: string };
// A watch UUID plus a GitLab delivery ID can exceed the 64-character deduplication key.
const inboxKey = (id: string) => id.length > 64 ? createHash('sha256').update(id).digest('hex') : id;
export type NewSessionWatch = Omit<SessionWatchRow, 'id' | 'status' | 'resultSummary' | 'createdAt' | 'resolvedAt'>;
export interface WatchMatchResolution {
  watchId: string;
  eventKey: string;
  resultSummary: string;
}
export type WatchResolutionOutcome =
  | { action: 'progress'; remainingCount: number; watch: SessionWatchRow }
  | { action: 'wake'; sessionId: string; watch: SessionWatchRow };

type CancelFilter = { watchId?: string; groupId?: string; all?: boolean };

const mrActionStates = new Map([['merge', 'merged'], ['close', 'closed'], ['approval', 'approved']]);
export const mrActionState = (state: string) => mrActionStates.get(state) ?? state;
export function watchedStates(w: Pick<NewSessionWatch, 'watchKind' | 'targetStates'>) {
  return w.watchKind === 'merge_request' ? w.targetStates.map(mrActionState) : w.targetStates;
}

// A single outstanding subscription has one wake-up even when a later turn restates the reason.
export function existingSingleWatch(input: NewSessionWatch, pending: SessionWatchRow[]) {
  if (input.groupId !== null) return;
  const states = new Set(watchedStates(input));
  return pending.find(w => w.groupId === null && w.status === 'PENDING' && w.sessionId === input.sessionId &&
    w.watchKind === input.watchKind && w.targetProjectId === input.targetProjectId && w.resourceIid === input.resourceIid &&
    w.refName === input.refName && new Set(watchedStates(w)).size === states.size && watchedStates(w).every(state => states.has(state)));
}

export function newWatchRows(inputs: NewSessionWatch[], pending: Map<string, number>): SessionWatchRow[] {
  const createdAt = new Date();
  return inputs.map(input => {
    const count = (pending.get(input.sessionId) ?? 0) + 1;
    if (count > 20) throw Error('A session can have at most 20 pending watches');
    pending.set(input.sessionId, count);
    return { ...input, id: randomUUID(), status: 'PENDING', createdAt, resolvedAt: null, resultSummary: null };
  });
}

// Apply matches to a locked snapshot. A sibling canceled by an earlier match cannot win again.
export function settleWatchMatches(rows: SessionWatchRow[], matches: WatchMatchResolution[], now = new Date()) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const outcomes: WatchResolutionOutcome[] = [];
  const inbox: InboxInput[] = [];
  const canceled: string[] = [];
  const resolved: SessionWatchRow[] = [];
  for (const { watchId, eventKey, resultSummary } of matches) {
    const watch = byId.get(watchId);
    if (watch?.status !== 'PENDING' || (watch.expiresAt && watch.expiresAt <= now)) continue;
    watch.status = 'RESOLVED';
    watch.resultSummary = resultSummary;
    watch.resolvedAt = now;
    resolved.push(watch);
    const { groupId, sessionId } = watch;
    const group = groupId ? rows.filter(row => row.groupId === groupId && row.sessionId === sessionId) : [watch];
    const pending = group.filter(row => row.status === 'PENDING');
    if (watch.waitMode === 'all' && pending.length) {
      outcomes.push({ action: 'progress', watch, remainingCount: pending.length });
      continue;
    }
    if (watch.waitMode === 'all' && group.some(row => row.status !== 'RESOLVED')) continue;
    for (const peer of pending) {
      peer.status = 'CANCELED';
      peer.resolvedAt = now;
      canceled.push(peer.id);
    }
    const aggregate = groupId && watch.waitMode === 'all';
    inbox.push({ sessionId, sourceKind: 'system', continuesTurn: true, eventId: aggregate ? 'watch-group:' + groupId : `watch:${watchId}:${eventKey}`,
      content: (aggregate ? group.filter(row => row.status === 'RESOLVED') : [watch])
        .map(row => row.reason + ' — ' + row.resultSummary).join('\n') });
    outcomes.push({ action: 'wake', sessionId, watch });
  }
  return { outcomes, inbox, canceled, resolved };
}

export function watchTimeoutInbox(watch: SessionWatchRow): InboxInput {
  return { sessionId: watch.sessionId, eventId: 'watch-timeout:' + watch.id, sourceKind: 'system', continuesTurn: true,
    content: `监听已超时 (${watch.watchKind} ${watch.targetProjectId}/${watch.resourceIid ?? watch.refName})：${watch.reason}。请决定继续等待、取消或向用户汇报。` };
}

export interface DetentRepository {
  receiveWebhook(event: NormalizedGitLabEvent, key: string, delayMs: number): Promise<void>;
  listDueWebhookKeys(): Promise<string[]>;
  claimWebhooks(key: string, owner: string): Promise<NormalizedGitLabEvent[]>;
  renewWebhooks(owner: string): Promise<boolean>;
  finishWebhooks(owner: string, ok: boolean): Promise<void>;
  createSessionWatches(inputs: NewSessionWatch[]): Promise<SessionWatchRow[]>;
  listSessionWatches(sessionId: string, onlyPending?: boolean): Promise<SessionWatchRow[]>;
  listProjectPendingWatches(projectId: number, kind?: WatchKind): Promise<SessionWatchRow[]>;
  resolveSessionWatches(matches: WatchMatchResolution[]): Promise<WatchResolutionOutcome[]>;
  cancelSessionWatches(sessionId: string, filter: CancelFilter): Promise<number>;
  expireSessionWatches(sessionId: string): Promise<void>;
  listDueWatches(limit?: number): Promise<SessionWatchRow[]>;
  advanceWatchCheck(id: string, nextCheckAt: Date): Promise<void>;
  expireOverdueWatches(limit?: number): Promise<SessionWatchRow[]>;
  markMergeRequestClosed(id: string): Promise<boolean>;
  routeUserNote(input: InboxInput, noteId: number): Promise<ApprovalRequestRow | null>;
  enqueueSessionInbox(input: InboxInput): Promise<boolean>;
  reopenIssueSession(id: string, note?: ReopenNote): Promise<boolean>;

  drainSessionInbox(sessionId: string, owner: string, sourceKind?: string, firstOnly?: boolean): Promise<SessionInboxRow[]>;
  consumeClaimedInbox(sessionId: string, owner: string): Promise<void>;
  expireInbox(sessionId: string, owner: string): Promise<void>;
  failRecovery(sessionId: string, owner: string | null): Promise<void>;
  listExpiredActiveSessions(limit?: number): Promise<IssueSessionRow[]>;
  listSessionsWithPendingInbox(limit?: number): Promise<IssueSessionRow[]>;
  requestStop(id: string, owner: string, reason?: 'abort' | 'plan'): Promise<void>;
  stopRequested(id: string, owner: string): Promise<boolean>;
  getLatestApproval(id: string): Promise<ApprovalRequestRow | null>;
  getOrCreateSession(project: number, iid: number, title: string, sourceKey?: string): Promise<IssueSessionRow>;
  listSourceIssues(project: number): Promise<IssueSessionRow[]>;
  bindSourceKey(id: string, owner: string, source: string): Promise<void>;
  findActiveIssueBySourceKey(sourceKey: string): Promise<IssueSessionRow | null>;
  getOrCreateActiveIssue(project: number, sourceKey: string, create: CreateIssue, eventId?: string): Promise<IssueSessionRow>;
  getSession(id: string): Promise<IssueSessionRow | null>;
  getSessionByIssue(project: number, iid: number): Promise<IssueSessionRow | null>;
  updateSessionState(id: string, state: State, owner: string | null): Promise<void>;
  acquireSessionLease(id: string, pod: string, ttl: number, expiredAt?: Date): Promise<boolean>;
  renewSessionLease(id: string, pod: string, ttl: number): Promise<boolean>;
  releaseSessionLease(id: string, pod: string): Promise<void>;
  releaseIfInboxEmpty(id: string, owner: string, sourceKind?: string): Promise<boolean>;
  appendIncrementalMessages(id: string, messages: Message[], owner: string | null, claimedIds?: number[]): Promise<void>;
  getSessionMessages(id: string, afterSeq?: number): Promise<SessionMessageRow[]>;
  resetTranscript(id: string, owner: string | null): Promise<void>;
  findWorktree(id: string, project: number, branch: string): Promise<SessionWorktreeRow | null>;
  upsertWorktree(row: Worktree, owner: string | null): Promise<SessionWorktreeRow>;
  listActiveWorktrees(id: string): Promise<SessionWorktreeRow[]>;
  updateWorktreeCheckpoint(id: string, sha: string, patch: string | null, owner: string | null,
    chunks?: AsyncIterable<{ part: 'bundle' | 'patch'; content: Buffer }>): Promise<void>;
  getWorktreeChunk(id: string, part: 'bundle' | 'patch', seq: number): Promise<Buffer | undefined>;
  archiveWorktree(id: string, owner: string | null): Promise<void>;
  upsertMergeRequest(row: MR, owner?: string | null): Promise<SessionMergeRequestRow>;
  listSessionMergeRequests(id: string): Promise<SessionMergeRequestRow[]>;
  findMergeRequest(targetProjectId: number, mrIid: number): Promise<SessionMergeRequestRow[]>;
  markMergeRequestMerged(id: string, mergeCommitSha: string | null, mergedBy: string, worktreeId?: string | null, idleSessionId?: string): Promise<boolean>;
  findMergeRequestByBranch(project: number, branch: string): Promise<SessionMergeRequestRow[]>;
  updateMergeRequestPipeline(id: string, pipeline: number, status: string): Promise<boolean>;
  recordAutoApproval(id: string, tool: string, input: Record<string, unknown>, mode: ApprovalMode, owner: string | null, remoteServerUrl?: string): Promise<string>;
  createApprovalRequest(
    id: string,
    type: ApprovalType,
    tool: string,
    input: Record<string, unknown>,
    isProd?: boolean,
    remoteToolName?: string,
    remoteServerUrl?: string,
    owner?: string | null,
  ): Promise<ApprovalRequestRow & { replacedIds: string[] }>;
  expirePendingApprovals(id: string, reason: string, owner: string | null): Promise<string[]>;
  updateApprovalNoteId(id: string, note: number, owner: string | null): Promise<void>;
  getLatestPendingApproval(id: string): Promise<ApprovalRequestRow | null>;
  getApprovalByNoteId(id: string, note: number): Promise<ApprovalRequestRow | null>;
  getApproval(id: string): Promise<ApprovalRequestRow | null>;
  hasInboxEvent(session: string, eventId: string): Promise<boolean>;
  stagePlanningInput(input: InboxInput, owner: string, decision?: ApprovalRequestRow): Promise<boolean>;
  getDispatch(sessionId: string): Promise<ApprovalRequestRow | null>;
  transitionDispatch(card: ApprovalRequestRow, owner: string | null, from: 'QUEUED' | 'IN_FLIGHT',
    to: 'IN_FLIGHT' | 'COMPLETED' | 'UNCONFIRMED'): Promise<void>;
  resolveApprovalRequest(
    id: string,
    status: Decision,
    user: string,
    comment?: string,
    vote?: { sessionId: string; owner: string | null; userId?: number },
  ): Promise<boolean>;
}

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const columns = (obj: object) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => [snake(k), v]));
export class MySqlDetentRepository implements DetentRepository {
  constructor(private pool: Pool, private defaultApprovalMode: ApprovalMode = 'auto') {}
  async receiveWebhook(event: NormalizedGitLabEvent, key: string, delayMs: number) {
    await this.pool.query(`INSERT INTO webhook_events(event_id,queue_key,payload,next_attempt_at)
      VALUES(?,?,?,TIMESTAMPADD(MICROSECOND,?,NOW(3))) ON DUPLICATE KEY UPDATE event_id=webhook_events.event_id`,
      [event.eventId, key, JSON.stringify(event), delayMs * 1000]);
  }
  async listDueWebhookKeys() {
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT h.queue_key FROM webhook_events h
      WHERE ((h.status='PENDING' AND h.next_attempt_at<=NOW(3)) OR (h.status='PROCESSING' AND h.lease_until<=NOW(3)))
        AND NOT EXISTS(SELECT 1 FROM webhook_events earlier WHERE earlier.queue_key=h.queue_key
          AND earlier.arrival<h.arrival AND earlier.status IN ('PENDING','PROCESSING'))
      ORDER BY (h.queue_key LIKE 'control/%') DESC,h.arrival LIMIT 100`);
    return rows.map(row => String(row.queue_key));
  }
  claimWebhooks(key: string, owner: string) {
    return this.transaction(async cx => {
      const [rows] = await cx.query<RowDataPacket[]>(`SELECT event_id,payload,status,attempts,
        CASE WHEN status='PROCESSING' THEN lease_until<=NOW(3) ELSE next_attempt_at<=NOW(3) END AS due
        FROM webhook_events WHERE queue_key=? AND status IN ('PENDING','PROCESSING')
        ORDER BY arrival LIMIT 32 FOR UPDATE`, [key]);
      if (!rows[0]?.due) return [];
      // Claim the arrivals collected during the first event's debounce window together.
      const end = rows.findIndex(row => !row.due && (row.status !== 'PENDING' || row.attempts > 0));
      const batch = end < 0 ? rows : rows.slice(0, end);
      if (!batch.length) return [];
      await cx.query(`UPDATE webhook_events SET status='PROCESSING',lease_owner=?,lease_until=TIMESTAMPADD(SECOND,60,NOW(3)),
        attempts=attempts+1 WHERE event_id IN (?)`, [owner,batch.map(row => row.event_id)]);
      return batch.map(row => typeof row.payload === 'string' ? JSON.parse(row.payload) as NormalizedGitLabEvent : row.payload as NormalizedGitLabEvent);
    });
  }
  renewWebhooks(owner: string) {
    return this.change("UPDATE webhook_events SET lease_until=TIMESTAMPADD(SECOND,60,NOW(3)) WHERE lease_owner=? AND lease_until>NOW(3)", [owner]);
  }
  async finishWebhooks(owner: string, ok: boolean) {
    await this.change(`UPDATE webhook_events SET status=IF(?, 'DONE', IF(attempts>=8,'FAILED','PENDING')),
      next_attempt_at=TIMESTAMPADD(SECOND,LEAST(300,POW(2,attempts)),NOW(3)),lease_until=NULL,lease_owner=NULL
      WHERE lease_owner=? AND lease_until>NOW(3)`, [ok, owner]);
  }
  async requestStop(id: string, owner: string, reason: 'abort' | 'plan' = 'abort') {
    await this.change('UPDATE issue_sessions SET stop_requested=TRUE,plan_stop_owner=? WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3)', [
      reason === 'plan' ? owner : null,
      id,
      owner,
    ]);
  }
  async stopRequested(id: string, owner: string) {
    return !!(
      await this.rows('issue_sessions', 'id=? AND locked_by_pod=? AND stop_requested=TRUE', [id, owner])
    ).length;
  }
  getLatestApproval(id: string) {
    return this.approval('session_id=? ORDER BY created_at DESC LIMIT 1', [id]);
  }
  private async rows<T>(table: string, where: string, args: unknown[], cx: Pool | PoolConnection = this.pool): Promise<T[]> {
    const [rows] = await cx.query<RowDataPacket[]>(
      'SELECT * FROM ' + table + ' WHERE ' + where,
      args,
    );
    return rows.map(
      (row) =>
        Object.fromEntries(
          Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
            k === 'continuation_speaker_ids' ? continuationIds(v) : v]),
        ) as T,
    );
  }
  private async change(sql: string, args: unknown[]) {
    const [result] = await this.pool.query<ResultSetHeader>(sql, args);
    return result.affectedRows > 0;
  }
  private async createSession(project: number, iid: number, title: string, sourceKey?: string, cx: Pool | PoolConnection = this.pool) {
    await cx.query(
      `INSERT INTO issue_sessions(id,hub_project_id,hub_issue_iid,issue_title,status,permission_mode,approval_mode,source_key)
       VALUES(?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE source_key=COALESCE(source_key,?)`,
      [randomUUID(), project, iid, title, 'CODING', 'default', this.defaultApprovalMode, sourceKey ?? null, sourceKey ?? null],
    );
    return (await this.byResource(project, iid, cx))!;
  }
  private async byResource(project: number, iid: number, cx: Pool | PoolConnection = this.pool): Promise<IssueSessionRow | null> {
    return (await this.rows<IssueSessionRow>('issue_sessions', 'hub_project_id=? AND hub_issue_iid=?', [project, iid], cx))[0] ?? null;
  }
  getOrCreateSession(project: number, iid: number, title: string, sourceKey?: string) {
    return this.createSession(project, iid, title, sourceKey);
  }
  listSourceIssues(project: number) {
    return this.rows<IssueSessionRow>('issue_sessions', "source_key LIKE ? AND status<>'DONE' ORDER BY updated_at DESC LIMIT 100", [`project/${project}/%`]);
  }
  async bindSourceKey(id: string, owner: string, source: string) {
    requireLease((await this.pool.query<ResultSetHeader>('UPDATE issue_sessions SET source_key=? WHERE ' + fence +
      ' AND (source_key IS NULL OR source_key=?)', [source,id,owner,source]))[0]);
  }
  async findActiveIssueBySourceKey(sourceKey: string, cx: Pool | PoolConnection = this.pool) {
    return (await this.rows<IssueSessionRow>('issue_sessions',
      "source_key=? AND status <> 'DONE' ORDER BY created_at DESC, hub_issue_iid DESC LIMIT 1", [sourceKey], cx))[0] ?? null;
  }
  async getOrCreateActiveIssue(project: number, sourceKey: string, create: CreateIssue, eventId?: string) {
    const seen = async (cx: Pool | PoolConnection) => eventId && (await this.rows<IssueSessionRow>('issue_sessions',
      'source_key=? AND EXISTS (SELECT 1 FROM session_inbox WHERE session_id=issue_sessions.id AND event_id=?) LIMIT 1', [sourceKey, inboxKey(eventId)], cx))[0];
    const active = await seen(this.pool) || await this.findActiveIssueBySourceKey(sourceKey);
    if (active) return active;
    // First deliveries can reach different pods. Serialize creation without holding a transaction across GitLab.
    const key = createHash('sha256').update('detent/issue/' + sourceKey).digest('hex');
    const cx = await this.pool.getConnection();
    try {
      const [rows] = await cx.query<RowDataPacket[]>('SELECT GET_LOCK(?, 30) AS acquired', [key]);
      if (!rows[0].acquired) throw Error('Timed out waiting to create Hub Issue');
      try {
        const existing = await seen(cx) || await this.findActiveIssueBySourceKey(sourceKey, cx);
        if (existing) return existing;
        const previous = eventId && (await this.rows<IssueSessionRow>('issue_sessions',
          'source_key=? ORDER BY hub_issue_iid DESC LIMIT 1', [sourceKey], cx))[0];
        const issue = await create(previous ? previous.hubIssueIid : undefined);
        return await this.createSession(project, issue.iid, issue.title, sourceKey, cx);
      } finally {
        await cx.query('SELECT RELEASE_LOCK(?)', [key]);
      }
    } finally {
      cx.release();
    }
  }
  getSessionByIssue(project: number, iid: number) {
    return this.byResource(project, iid);
  }
  markMergeRequestClosed(id: string) {
    return this.change("UPDATE session_merge_requests SET mr_state='closed' WHERE id=? AND mr_state='opened'", [id]);
  }
  private async watches(where: string, args: unknown[], cx: Pool | PoolConnection = this.pool) {
    const rows = await this.rows<SessionWatchRow>('session_watches', where, args, cx);
    for (const row of rows) if (typeof row.targetStates === 'string') row.targetStates = JSON.parse(row.targetStates);
    return rows;
  }
  private async lockWatchSessions(cx: PoolConnection, sessionIds: string[]) {
    // Serialize the quota check, group settlement and inbox writes in the same lock order.
    const [sessions] = await cx.query<RowDataPacket[]>('SELECT id,status FROM issue_sessions WHERE id IN (?) ORDER BY id FOR UPDATE', [[...new Set(sessionIds)]]);
    return new Set<string>(sessions.filter(s => s.status !== 'DONE').map(s => s.id));
  }
  private async insertWatchInbox(cx: PoolConnection, inbox: InboxInput[], activeSessions: Set<string>) {
    const values = inbox.filter(i => activeSessions.has(i.sessionId)).map(i => [i.sessionId, inboxKey(i.eventId), i.sourceKind, i.continuesTurn ?? false, i.content]);
    if (values.length) await cx.query('INSERT IGNORE INTO session_inbox(session_id,event_id,source_kind,continues_turn,content) VALUES ?', [values]);
  }
  async createSessionWatches(inputs: NewSessionWatch[]) {
    if (!inputs.length) return [];
    const ids = inputs.map(input => input.sessionId);
    return this.transaction(async cx => {
      const active = await this.lockWatchSessions(cx, ids);
      if (ids.some(id => !active.has(id))) throw Error('Cannot register watches on a closed session');
      if (inputs.length === 1 && inputs[0].groupId === null) {
        const pending = await this.watches("session_id=? AND status='PENDING' AND group_id IS NULL", [ids[0]], cx);
        const existing = existingSingleWatch(inputs[0], pending);
        if (existing) return [existing];
      }
      const [counts] = await cx.query<RowDataPacket[]>(`SELECT session_id, COUNT(*) AS n FROM session_watches
        WHERE session_id IN (?) AND status='PENDING' GROUP BY session_id`, [ids]);
      const rows = newWatchRows(inputs, new Map(counts.map(row => [row.session_id, Number(row.n)])));
      await cx.query(`INSERT INTO session_watches
        (id,session_id,group_id,wait_mode,watch_kind,target_project_id,resource_iid,ref_name,target_states,reason,next_check_at,expires_at,created_at)
        VALUES ?`, [rows.map(w => [w.id, w.sessionId, w.groupId, w.waitMode, w.watchKind, w.targetProjectId, w.resourceIid,
          w.refName, JSON.stringify(w.targetStates), w.reason, w.nextCheckAt, w.expiresAt, w.createdAt])]);
      return rows;
    });
  }
  listSessionWatches(sessionId: string, onlyPending = false) {
    return this.watches('session_id=?' + (onlyPending ? " AND status='PENDING'" : '') + ' ORDER BY created_at,id', [sessionId]);
  }
  listProjectPendingWatches(projectId: number, kind?: WatchKind) {
    return this.watches("target_project_id=? AND status='PENDING'" + (kind ? ' AND watch_kind=?' : ''), kind ? [projectId, kind] : [projectId]);
  }
  async resolveSessionWatches(matches: WatchMatchResolution[]) {
    if (!matches.length) return [];
    const ids = matches.map(m => m.watchId);
    const [targets] = await this.pool.query<RowDataPacket[]>(
      "SELECT session_id,group_id FROM session_watches WHERE id IN (?) AND status='PENDING'", [ids]);
    if (!targets.length) return [];
    return this.transaction(async cx => {
      const active = await this.lockWatchSessions(cx, targets.map(w => w.session_id));
      const groups = targets.map(w => w.group_id).filter(Boolean);
      const rows = await this.watches('(id IN (?)' + (groups.length ? ' OR group_id IN (?)' : '') +
        ') ORDER BY created_at,id FOR UPDATE', groups.length ? [ids, groups] : [ids], cx);
      const [clock] = await cx.query<RowDataPacket[]>('SELECT NOW(3) AS current_time_utc');
      const { outcomes, inbox, canceled, resolved } = settleWatchMatches(rows, matches, clock[0].current_time_utc);
      if (resolved.length) {
        const cases = resolved.map(() => 'WHEN ? THEN ?').join(' ');
        await cx.query(`UPDATE session_watches SET status='RESOLVED',resolved_at=?,result_summary=CASE id ${cases} END
          WHERE id IN (?)`, [resolved[0].resolvedAt, ...resolved.flatMap(w => [w.id, w.resultSummary]), resolved.map(w => w.id)]);
      }
      if (canceled.length) await cx.query("UPDATE session_watches SET status='CANCELED',resolved_at=NOW(3) WHERE id IN (?)", [canceled]);
      await this.insertWatchInbox(cx, inbox, active);
      return outcomes;
    });
  }
  async cancelSessionWatches(sessionId: string, { watchId, groupId, all }: CancelFilter) {
    if (!watchId && !groupId && !all) throw Error('Specify a watch ID, group ID or all');
    const join = watchId ? ` JOIN session_watches picked ON picked.id=? AND picked.session_id=w.session_id
      AND picked.status='PENDING' AND (picked.id=w.id OR (picked.wait_mode='all' AND picked.group_id=w.group_id))` : '';
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE session_watches w${join} SET w.status='CANCELED',w.resolved_at=NOW(3) WHERE w.session_id=? AND w.status='PENDING'` +
      (groupId ? ' AND w.group_id=?' : ''), [...(watchId ? [watchId] : []), sessionId, ...(groupId ? [groupId] : [])]);
    return result.affectedRows;
  }
  async expireSessionWatches(sessionId: string) {
    await this.change("UPDATE session_watches SET status='EXPIRED',resolved_at=NOW(3) WHERE session_id=? AND status='PENDING'", [sessionId]);
  }
  listDueWatches(limit = 20) {
    return this.watches("status='PENDING' AND next_check_at<=NOW(3) AND (expires_at IS NULL OR expires_at>NOW(3)) ORDER BY next_check_at,id LIMIT ?", [limit]);
  }
  async advanceWatchCheck(id: string, nextCheckAt: Date) {
    await this.change("UPDATE session_watches SET next_check_at=? WHERE id=? AND status='PENDING'", [nextCheckAt, id]);
  }
  async expireOverdueWatches(limit = 20) {
    const overdue = "status='PENDING' AND expires_at<=NOW(3)";
    const [due] = await this.pool.query<RowDataPacket[]>(`SELECT id,session_id FROM session_watches WHERE ${overdue} ORDER BY expires_at,id LIMIT ?`, [limit]);
    if (!due.length) return [];
    return this.transaction(async cx => {
      const active = await this.lockWatchSessions(cx, due.map(w => w.session_id));
      const rows = await this.watches('id IN (?) AND ' + overdue + ' FOR UPDATE', [due.map(w => w.id)], cx);
      if (!rows.length) return [];
      const resolvedAt = new Date();
      await cx.query("UPDATE session_watches SET status='EXPIRED',resolved_at=? WHERE id IN (?)", [resolvedAt, rows.map(w => w.id)]);
      for (const row of rows) {
        row.status = 'EXPIRED';
        row.resolvedAt = resolvedAt;
      }
      await this.insertWatchInbox(cx, rows.map(watchTimeoutInbox), active);
      return rows;
    });
  }
  // Classify a GitLab comment against the same locked session row used to publish questions.
  routeUserNote(input: InboxInput, noteId: number) {
    return this.transaction(async cx => {
      const [sessions] = await cx.query<RowDataPacket[]>('SELECT status FROM issue_sessions WHERE id=? FOR UPDATE', [input.sessionId]);
      if (sessions[0]?.status === 'WAITING_TOOL') {
        const card = await this.approval("session_id=? AND approval_type='ASK_USER' AND status='PENDING' LIMIT 1", [input.sessionId], cx);
        if (card && ((card.gitlabNoteId === null || card.gitlabNoteId === undefined) || card.gitlabNoteId < noteId)) return card;
      }
      await this.enqueueSessionInbox(input, cx);
      return null;
    });
  }
  async enqueueSessionInbox(input: InboxInput, cx: Pool | PoolConnection = this.pool) {
    const [result] = await cx.query<ResultSetHeader>(
      `INSERT IGNORE INTO session_inbox (session_id, event_id, source_kind, continues_turn, sender_username, sender_id, discussion_id, content)
       SELECT id, ?, ?, ?, ?, ?, ?, ? FROM issue_sessions WHERE id=? AND status <> 'DONE' FOR SHARE`,
      [inboxKey(input.eventId), input.sourceKind, input.continuesTurn ?? false, input.senderUsername ?? null, input.senderId ?? null, input.discussionId ?? null, input.content, input.sessionId]);
    return result.affectedRows > 0;
  }
  reopenIssueSession(id: string, note?: ReopenNote) {
    const reopen = "UPDATE issue_sessions SET status='IDLE', permission_mode='default', recovery_attempts=0 WHERE id=? AND status='DONE'";
    if (!note) return this.change(reopen, [id]);
    return this.transaction(async cx => {
      // Another webhook may have reopened the Issue since the live check. Keep its current state and still accept the note.
      const [sessions] = await cx.query<RowDataPacket[]>("SELECT id FROM issue_sessions WHERE id=? FOR UPDATE", [id]);
      if (!sessions.length) return false;
      const [insert] = await cx.query<ResultSetHeader>('INSERT IGNORE INTO session_inbox SET ?', [
        columns({ ...note, eventId: inboxKey(note.eventId), sessionId: id, sourceKind: 'note' }),
      ]);
      if (!insert.affectedRows) return false;
      await cx.query(reopen, [id]);
      return true;
    });
  }
  drainSessionInbox(sessionId: string, owner: string, sourceKind?: string, firstOnly?: boolean) {
    return this.transaction(async cx => {
      await this.lockLease(cx, sessionId, owner);
      const items = await this.rows<SessionInboxRow>('session_inbox',
        "session_id=? AND status='PENDING'" + (sourceKind ? ' AND source_kind=?' : '') + ' ORDER BY id ASC' + (firstOnly ? ' LIMIT 1' : '') + ' FOR UPDATE',
        [sessionId, ...(sourceKind ? [sourceKind] : [])], cx);
      if (items.length) await cx.query("UPDATE session_inbox SET status='CLAIMED', claimed_by=? WHERE id IN (?)",
        [owner, items.map(item => item.id)]);
      return items;
    });
  }
  private async lockLease(cx: PoolConnection, id: string, owner: string | null) {
    const [rows] = await cx.query<RowDataPacket[]>('SELECT last_message_seq FROM issue_sessions WHERE ' + fence + ' FOR UPDATE', [id, owner]);
    if (!rows.length) throw new LeaseLostError();
    return Number(rows[0].last_message_seq);
  }
  private async consumeClaims(cx: PoolConnection, id: string, owner: string | null) {
    await cx.query("UPDATE session_inbox SET status='CONSUMED',consumed_at=NOW(3),claimed_by=NULL WHERE session_id=? AND status='CLAIMED' AND claimed_by=?", [id, owner]);
  }
  consumeClaimedInbox(id: string, owner: string) {
    return this.transaction(async cx => {
      await this.lockLease(cx, id, owner);
      await this.consumeClaims(cx, id, owner);
    });
  }
  expireInbox(id: string, owner: string) {
    return this.transaction(async cx => {
      await this.lockLease(cx, id, owner);
      await cx.query("UPDATE session_inbox SET status='EXPIRED',claimed_by=NULL WHERE session_id=? AND status IN ('PENDING','CLAIMED')", [id]);
      await cx.query(`UPDATE approval_requests SET status=IF(dispatch_state='QUEUED','EXPIRED',status),
        dispatch_state=IF(dispatch_state='QUEUED',NULL,'UNCONFIRMED') WHERE session_id=? AND dispatch_state IN ('QUEUED','IN_FLIGHT')`, [id]);
    });
  }
  failRecovery(sessionId: string, owner: string | null) {
    return this.transaction(async cx => {
      await this.lockLease(cx, sessionId, owner);
      await cx.query("UPDATE issue_sessions SET status='FAILED' WHERE id=?", [sessionId]);
      await cx.query("UPDATE session_inbox SET status='EXPIRED',claimed_by=NULL WHERE session_id=? AND status IN ('PENDING','CLAIMED')", [sessionId]);
    });
  }
  listExpiredActiveSessions(limit = 50) {
    return this.rows<IssueSessionRow>('issue_sessions',
      "status IN ('PLANNING','CODING') AND lock_expires_at IS NOT NULL AND lock_expires_at <= NOW(3) ORDER BY lock_expires_at LIMIT ?", [limit]);
  }
  listSessionsWithPendingInbox(limit = 50) {
    return this.rows<IssueSessionRow>('issue_sessions s',
      `(locked_by_pod IS NULL OR lock_expires_at <= NOW(3)) AND status <> 'DONE'
       AND NOT EXISTS (SELECT 1 FROM approval_requests a WHERE a.session_id=s.id AND a.dispatch_state='UNCONFIRMED')
       AND (EXISTS (SELECT 1 FROM approval_requests a WHERE a.session_id=s.id AND a.dispatch_state IN ('QUEUED','IN_FLIGHT'))
         OR (s.status IN ('WAITING_PLAN','WAITING_TOOL') AND EXISTS (SELECT 1 FROM approval_requests a
             WHERE a.session_id=s.id AND a.status='PENDING' AND a.gitlab_note_id IS NULL))
         OR (s.status NOT IN ('WAITING_PLAN','WAITING_TOOL') AND (s.locked_by_pod IS NULL OR s.status NOT IN ('PLANNING','CODING')) AND EXISTS (SELECT 1 FROM session_inbox i
           WHERE i.session_id=s.id AND i.status IN ('PENDING','CLAIMED')))) ORDER BY updated_at LIMIT ?`, [limit]);
  }
  async getSession(id: string) {
    return (await this.rows<IssueSessionRow>('issue_sessions', 'id=? AND hub_issue_iid IS NOT NULL', [id]))[0] ?? null;
  }
  async updateSessionState(id: string, state: State, owner: string | null) {
    const sql = 'UPDATE issue_sessions SET ? WHERE ' + fence;
    const fields = columns(state);
    if (state.continuationSpeakerIds) fields.continuation_speaker_ids = JSON.stringify(state.continuationSpeakerIds);
    const args = [fields, id, owner];
    if (state.status !== 'DONE') {
      requireLease((await this.pool.query<ResultSetHeader>(sql, args))[0]);
      return;
    }
    await this.transaction(async cx => {
      requireLease((await cx.query<ResultSetHeader>(sql, args))[0]);
      await cx.query("UPDATE session_inbox SET status='EXPIRED',claimed_by=NULL WHERE session_id=? AND status IN ('PENDING','CLAIMED')", [id]);
    });
  }
  acquireSessionLease(id: string, pod: string, ttl: number, expiredAt?: Date) {
    return this.transaction(async cx => {
      const [result] = await cx.query<ResultSetHeader>(
        'UPDATE issue_sessions SET stop_requested=IF(locked_by_pod<=>?,stop_requested,FALSE),locked_by_pod=?,lock_expires_at=TIMESTAMPADD(SECOND,?,NOW(3)) WHERE id=? AND (locked_by_pod IS NULL OR locked_by_pod=? OR lock_expires_at<=NOW(3))' +
          (expiredAt ? " AND lock_expires_at=? AND status IN ('PLANNING','CODING')" : ''),
        [pod, pod, ttl, id, pod, ...(expiredAt ? [expiredAt] : [])]);
      if (!result.affectedRows) return false;
      await cx.query("UPDATE session_inbox SET status='PENDING',claimed_by=NULL WHERE session_id=? AND status='CLAIMED' AND claimed_by<>?", [id, pod]);
      return true;
    });
  }
  renewSessionLease(id: string, pod: string, ttl: number) {
    return this.change(
      'UPDATE issue_sessions SET lock_expires_at=TIMESTAMPADD(SECOND,?,NOW(3)) WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3)',
      [ttl, id, pod],
    );
  }
  private releaseLease(id: string, owner: string, onlyIfEmpty: boolean, sourceKind?: string) {
    return this.transaction(async cx => {
      const empty = " AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id=? AND status='PENDING'" +
        (sourceKind ? ' AND source_kind=?' : '') + ')';
      const [released] = await cx.query<ResultSetHeader>('UPDATE issue_sessions SET locked_by_pod=NULL,lock_expires_at=NULL' +
        ' WHERE id=? AND locked_by_pod=?' + (onlyIfEmpty ? empty : ''),
        [id, owner, ...(onlyIfEmpty ? [id] : []), ...(sourceKind ? [sourceKind] : [])]);
      if (!released.affectedRows) return false;
      await cx.query(`UPDATE session_worktrees w SET status=IF(EXISTS(
        SELECT 1 FROM session_merge_requests m WHERE m.worktree_id=w.id AND m.mr_state='opened'),status,'ARCHIVED'),
        archive_after_lease=FALSE WHERE session_id=? AND archive_after_lease=TRUE`, [id]);
      return true;
    });
  }
  releaseIfInboxEmpty(id: string, owner: string, sourceKind?: string) {
    return this.releaseLease(id, owner, true, sourceKind);
  }
  async releaseSessionLease(id: string, owner: string) {
    await this.releaseLease(id, owner, false);
  }
  async appendIncrementalMessages(id: string, messages: Message[], owner: string | null, claimedIds?: number[]) {
    if (!messages.length) return;
    await this.transaction(async (cx) => {
      const cursor = await this.lockLease(cx, id, owner);
      const next = validateSequence(cursor, messages);
      await cx.query(
        'INSERT IGNORE INTO session_messages(session_id,seq,message_uuid,message_type,raw_json_line) VALUES ?',
        [messages.map((m) => [id, m.seq, m.messageUuid, m.messageType, m.rawJsonLine])],
      );
      requireLease((await cx.query<ResultSetHeader>('UPDATE issue_sessions SET last_message_seq=? WHERE ' + fence, [next, id, owner]))[0]);
      if (claimedIds?.length) await cx.query("UPDATE session_inbox SET status='CONSUMED',claimed_by=NULL,consumed_at=NOW(3) WHERE session_id=? AND claimed_by=? AND status='CLAIMED' AND id IN (?)", [id, owner, claimedIds]);
    });
  }
  private async transaction<T>(write: (cx: PoolConnection) => Promise<T>) {
    const cx = await this.pool.getConnection();
    try {
      await cx.beginTransaction();
      const value = await write(cx);
      await cx.commit();
      return value;
    } catch (error) {
      await cx.rollback();
      throw error;
    } finally {
      cx.release();
    }
  }
  getSessionMessages(id: string, afterSeq = 0) {
    return this.rows<SessionMessageRow>('session_messages', 'session_id=? AND seq>? ORDER BY seq', [
      id,
      afterSeq,
    ]);
  }
  async resetTranscript(id: string, owner: string | null) {
    await this.transaction(async (cx) => {
      await this.lockLease(cx, id, owner);
      await cx.query(
        "UPDATE issue_sessions SET reset_at=NOW(3),continuation_speaker_ids=JSON_ARRAY(),last_message_seq=0,agent_session_id=NULL,permission_mode='default',status='CODING' WHERE id=?",
        [id],
      );
      await cx.query("UPDATE session_inbox SET status='EXPIRED',claimed_by=NULL WHERE session_id=? AND status IN ('PENDING','CLAIMED')", [id]);
      await cx.query("UPDATE approval_requests SET dispatch_state='UNCERTAIN_RESET' WHERE session_id=? AND dispatch_state='UNCONFIRMED'", [id]);
      await cx.query(`UPDATE approval_requests SET status=IF(dispatch_state='QUEUED','EXPIRED',status),
        dispatch_state=IF(dispatch_state='QUEUED',NULL,'UNCONFIRMED') WHERE session_id=? AND dispatch_state IN ('QUEUED','IN_FLIGHT')`, [id]);
      await cx.query('DELETE FROM session_messages WHERE session_id=?', [id]);
    });
  }
  private async upsert<T>(table: string, row: Worktree | MR, key: string, args: unknown[], cx: Pool | PoolConnection = this.pool) {
    const data = columns(row);
    await cx.query('INSERT INTO ' + table + ' SET ? ON DUPLICATE KEY UPDATE ?', [
      { id: randomUUID(), ...data },
      data,
    ]);
    return (await this.rows<T>(table, key, args, cx))[0];
  }
  async findWorktree(id: string, project: number, branch: string) {
    return (
      (
        await this.rows<SessionWorktreeRow>(
          'session_worktrees',
          'session_id=? AND target_project_id=? AND branch_name=?',
          [id, project, branch],
        )
      )[0] ?? null
    );
  }
  upsertWorktree(row: Worktree, owner: string | null) {
    return this.transaction(async cx => {
      await this.lockLease(cx, row.sessionId, owner);
      return this.upsert<SessionWorktreeRow>('session_worktrees', row, 'session_id=? AND target_project_id=? AND branch_name=?',
        [row.sessionId, row.targetProjectId, row.branchName], cx);
    });
  }
  listActiveWorktrees(id: string) {
    return this.rows<SessionWorktreeRow>('session_worktrees', "session_id=? AND status='ACTIVE'", [id]);
  }
  async getWorktreeChunk(id: string, part: 'bundle' | 'patch', seq: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT content FROM session_worktree_chunks WHERE worktree_id=? AND part=? AND seq=?', [id,part,seq]);
    return rows[0]?.content as Buffer | undefined;
  }
  async updateWorktreeCheckpoint(id: string, sha: string, patch: string | null, owner: string | null,
    chunks?: AsyncIterable<{ part: 'bundle' | 'patch'; content: Buffer }>) {
    await this.transaction(async cx => {
      await cx.execute('SELECT id FROM session_worktrees WHERE id=? FOR UPDATE', [id]);
      await cx.execute('DELETE FROM session_worktree_chunks WHERE worktree_id=?', [id]);
      if (chunks) {
        const seq = { bundle: 0, patch: 0 };
        for await (const { part, content } of chunks)
          await cx.execute('INSERT INTO session_worktree_chunks (worktree_id,part,seq,content) VALUES (?,?,?,?)', [id,part,seq[part]++,content]);
      }
      const [result] = await cx.query<ResultSetHeader>(`UPDATE session_worktrees w JOIN issue_sessions s ON s.id=w.session_id
        SET w.last_commit_sha=?,w.uncommitted_diff=? WHERE w.id=? AND s.locked_by_pod=? AND s.lock_expires_at>NOW(3)`, [sha, patch, id, owner]);
      requireLease(result);
    });
  }
  async archiveWorktree(id: string, owner: string | null) {
    const [result] = await this.pool.query<ResultSetHeader>(`UPDATE session_worktrees w JOIN issue_sessions s ON s.id=w.session_id
      SET w.status='ARCHIVED',w.archive_after_lease=FALSE WHERE w.id=? AND s.locked_by_pod=? AND s.lock_expires_at>NOW(3)`, [id, owner]);
    requireLease(result);
  }
  async upsertMergeRequest(row: MR, owner?: string | null) {
    const key = 'session_id=? AND target_project_id=? AND mr_iid=?';
    const args = [row.sessionId, row.targetProjectId, row.mrIid];
    if (owner === undefined) {
      // Ingress may link an external MR before a turn exists. Never replace progress already recorded by its owner.
      await this.pool.query('INSERT INTO session_merge_requests SET ? ON DUPLICATE KEY UPDATE id=session_merge_requests.id', [{ id: randomUUID(), ...columns(row) }]);
      return (await this.rows<SessionMergeRequestRow>('session_merge_requests', key, args))[0];
    }
    return this.transaction(async cx => {
      await this.lockLease(cx, row.sessionId, owner);
      return this.upsert<SessionMergeRequestRow>('session_merge_requests', row, key, args, cx);
    });
  }
  listSessionMergeRequests(id: string) {
    return this.rows<SessionMergeRequestRow>('session_merge_requests', 'session_id=?', [id]);
  }
  findMergeRequest(targetProjectId: number, mrIid: number) {
    return this.rows<SessionMergeRequestRow>('session_merge_requests', 'target_project_id=? AND mr_iid=?', [
      targetProjectId, mrIid,
    ]);
  }
  markMergeRequestMerged(id: string, mergeCommitSha: string | null, mergedBy: string, worktreeId?: string | null, idleSessionId?: string) {
    const merge = `UPDATE session_merge_requests SET mr_state='merged', merge_commit_sha=?, merged_by=?,
      merged_at=COALESCE(merged_at,NOW(3)) WHERE id=? AND mr_state<>'merged'`;
    const args = [mergeCommitSha, mergedBy, id];
    if (!worktreeId) return this.change(merge, args);
    return this.transaction(async cx => {
      // An in-flight turn must checkpoint before an external merge archives its tree.
      const leased = idleSessionId && (await cx.query<RowDataPacket[]>(
        'SELECT locked_by_pod IS NOT NULL AND lock_expires_at>NOW(3) AS busy FROM issue_sessions WHERE id=? FOR UPDATE',
        [idleSessionId]))[0][0]?.busy;
      await cx.query('SELECT id FROM session_worktrees WHERE id=? FOR UPDATE', [worktreeId]);
      const [updated] = await cx.query<ResultSetHeader>(merge, args);
      if (updated.affectedRows) await cx.query(`UPDATE session_worktrees SET status=IF(?,status,'ARCHIVED'),archive_after_lease=?
        WHERE id=? AND NOT EXISTS (SELECT 1 FROM session_merge_requests WHERE worktree_id=? AND mr_state='opened')`,
        [!!leased, !!leased, worktreeId, worktreeId]);
      return updated.affectedRows > 0;
    });
  }
  findMergeRequestByBranch(project: number, branch: string) {
    return this.rows<SessionMergeRequestRow>(
      'session_merge_requests',
      'target_project_id=? AND source_branch=?',
      [project, branch],
    );
  }
  updateMergeRequestPipeline(id: string, pipeline: number, status: string) {
    return this.change(
      'UPDATE session_merge_requests SET latest_pipeline_id=?, latest_pipeline_status=? WHERE id=? AND (latest_pipeline_id IS NULL OR latest_pipeline_id<? OR (latest_pipeline_id=? AND latest_pipeline_status<>?))',
      [pipeline, status, id, pipeline, pipeline, status],
    );
  }
  private async expirePending(cx: PoolConnection, id: string, reason: string) {
    // Serialize even the first card (when there are no approval rows to lock yet).
    await cx.query('SELECT id FROM issue_sessions WHERE id=? FOR UPDATE', [id]);
    const [rows] = await cx.query<RowDataPacket[]>(
      "SELECT id FROM approval_requests WHERE session_id=? AND status='PENDING' FOR UPDATE", [id]);
    const ids = rows.map(row => String(row.id));
    if (ids.length) await cx.query(
      "UPDATE approval_requests SET status='EXPIRED', decided_by='detent', decision_comment=?, decided_at=NOW(3) WHERE id IN (?)", [reason, ids]);
    return ids;
  }
  expirePendingApprovals(id: string, reason: string, owner: string | null) {
    return this.transaction(async cx => {
      await this.lockLease(cx, id, owner);
      return this.expirePending(cx, id, reason);
    });
  }
  async recordAutoApproval(id: string, tool: string, input: Record<string, unknown>, mode: ApprovalMode, owner: string | null, remoteServerUrl?: string) {
    const approvalId = randomUUID();
    await this.transaction(async cx => {
      await this.lockLease(cx, id, owner);
      await cx.query(`INSERT INTO approval_requests(id,session_id,approval_type,tool_name,tool_input,status,decided_by,decided_at,dispatch_state,remote_server_url)
        VALUES(?,?,'TOOL_USE',?,?,'APPROVED',?,NOW(3),'IN_FLIGHT',?)`,
        [approvalId, id, tool, JSON.stringify(input), 'detent:' + mode, remoteServerUrl ?? null]);
    });
    return approvalId;
  }
  async createApprovalRequest(id: string, type: ApprovalType, tool: string, input: Record<string, unknown>, isProd = false, remoteToolName?: string, remoteServerUrl?: string, owner?: string | null) {
    const approvalId = randomUUID();
    const replacedIds = await this.transaction(async cx => {
      await this.lockLease(cx, id, owner ?? null);
      const ids = await this.expirePending(cx, id, '已被新审批替代');
      await cx.query('INSERT INTO approval_requests(id,session_id,approval_type,tool_name,tool_input,is_prod,remote_tool_name,remote_server_url) VALUES(?,?,?,?,?,?,?,?)',
        [approvalId, id, type, tool, JSON.stringify(input), isProd, remoteToolName ?? null, remoteServerUrl ?? null]);
      requireLease((await cx.query<ResultSetHeader>('UPDATE issue_sessions SET status=? WHERE ' + fence,
        [type === 'PLAN' ? 'WAITING_PLAN' : 'WAITING_TOOL', id, owner ?? null]))[0]);
      return ids;
    });
    return { ...(await this.getApproval(approvalId))!, replacedIds };
  }
  async updateApprovalNoteId(id: string, note: number, owner: string | null) {
    requireLease((await this.pool.query<ResultSetHeader>(`UPDATE approval_requests a JOIN issue_sessions s ON s.id=a.session_id
      SET a.gitlab_note_id=? WHERE a.id=? AND s.locked_by_pod=? AND s.lock_expires_at>NOW(3)`, [note,id,owner]))[0]);
  }
  private async approval(where: string, args: unknown[], cx: Pool | PoolConnection = this.pool): Promise<ApprovalRequestRow | null> {
    type StoredApproval = Omit<ApprovalRequestRow, 'toolInput'> & {
      toolInput: ApprovalRequestRow['toolInput'] | string;
    };
    const [row] = await this.rows<StoredApproval>('approval_requests', where, args, cx);
    if (!row) return null;
    const toolInput = typeof row.toolInput === 'string' ? JSON.parse(row.toolInput) : row.toolInput;
    return { ...row, toolInput };
  }
  getLatestPendingApproval(id: string) {
    return this.approval("session_id=? AND status='PENDING' ORDER BY created_at DESC LIMIT 1", [id]);
  }
  getApprovalByNoteId(id: string, note: number) {
    return this.approval('session_id=? AND gitlab_note_id=?', [id, note]);
  }
  getApproval(id: string) {
    return this.approval('id=?', [id]);
  }
  getDispatch(id: string) {
    return this.approval("session_id=? AND dispatch_state IN ('UNCONFIRMED','QUEUED','IN_FLIGHT') ORDER BY (dispatch_state='UNCONFIRMED') DESC,decided_at,id LIMIT 1", [id]);
  }
  async hasInboxEvent(session: string, eventId: string) {
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT 1 FROM session_inbox WHERE session_id=? AND event_id=?', [session, inboxKey(eventId)]);
    return rows.length > 0;
  }
  stagePlanningInput(input: InboxInput, owner: string, decision?: ApprovalRequestRow) {
    return this.transaction(async cx => {
      await this.lockLease(cx, input.sessionId, owner);
      if (!await this.enqueueSessionInbox(input, cx)) return false;
      const approved = decision?.status === 'APPROVED';
      if (decision) requireLease((await cx.query<ResultSetHeader>(`UPDATE approval_requests SET dispatch_state='COMPLETED'
        WHERE id=? AND session_id=? AND approval_type='PLAN' AND status=? AND dispatch_state='QUEUED'`,
      [decision.id, input.sessionId, decision.status]))[0]);
      requireLease((await cx.query<ResultSetHeader>('UPDATE issue_sessions SET permission_mode=?, status=? WHERE ' + fence,
        [approved ? 'default' : 'plan', approved ? 'CODING' : 'PLANNING', input.sessionId, owner]))[0]);
      return true;
    });
  }
  async transitionDispatch(card: ApprovalRequestRow, owner: string | null, from: 'QUEUED' | 'IN_FLIGHT', to: 'IN_FLIGHT' | 'COMPLETED' | 'UNCONFIRMED') {
    const [result] = await this.pool.query<ResultSetHeader>(`UPDATE approval_requests a JOIN issue_sessions s ON s.id=a.session_id
      SET a.dispatch_state=? WHERE a.id=? AND a.session_id=? AND a.dispatch_state=? AND s.locked_by_pod=? AND s.lock_expires_at>NOW(3)`,
      [to, card.id, card.sessionId, from, owner]);
    requireLease(result);
  }
  resolveApprovalRequest(id: string, status: Decision, user: string, comment = '',
    vote?: { sessionId: string; owner: string | null; userId?: number }) {
    return this.transaction(async cx => {
      if (!vote) throw new LeaseLostError();
      await this.lockLease(cx, vote.sessionId, vote.owner);
      const queued = status !== 'EXPIRED' && !!vote.userId;
      const [result] = await cx.query<ResultSetHeader>(`UPDATE approval_requests SET status=?,decided_by=?,decided_by_id=?,decision_comment=?,
        decided_at=NOW(3),dispatch_state=? WHERE id=? AND session_id=? AND status='PENDING'`,
        [status, user, vote.userId ?? null, comment, queued ? 'QUEUED' : null, id, vote.sessionId]);
      if (!result.affectedRows) return false;
      requireLease((await cx.query<ResultSetHeader>('UPDATE issue_sessions SET status=? WHERE ' + fence,
        [status === 'EXPIRED' ? 'IDLE' : 'CODING', vote.sessionId, vote.owner]))[0]);
      return true;
    });
  }
}

export function validateSequence(cursor: number, messages: Message[]) {
  for (const m of messages) {
    // INSERT IGNORE must only suppress duplicates. Reject data MySQL would truncate.
    if (
      Buffer.byteLength(m.rawJsonLine) > 0xffffff ||
      /[\r\n]/.test(m.rawJsonLine) ||
      m.messageType.length > 64 ||
      (m.messageUuid?.length ?? 0) > 64
    )
      throw Error('Invalid transcript line');
  }
  for (const seq of messages.map((m) => m.seq).sort((a, b) => a - b)) {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > cursor + 1) throw Error('Invalid transcript sequence');
    cursor = Math.max(cursor, seq);
  }
  return cursor;
}
