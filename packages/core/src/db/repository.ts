import { createHash, randomUUID } from 'node:crypto';
import { logError } from '../gitlab/redact.js';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import type {
  ApprovalMode,
  ApprovalRequestRow,
  ApprovalStatus,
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
} from '../types.js';

export type State = Partial<Pick<IssueSessionRow, 'status' | 'permissionMode' | 'approvalMode' | 'activeNoteId' | 'agentSessionId' | 'autoFixAttempts' | 'lastFailedPipelineId' | 'recoveryAttempts'>>;
export type Message = Omit<SessionMessageRow, 'sessionId' | 'id' | 'createdAt'>;
export type NewRow<T> = Omit<T, 'id' | 'createdAt' | 'updatedAt'>;
export type Worktree = NewRow<SessionWorktreeRow>;
type MergeMetadata = Pick<SessionMergeRequestRow, 'mergeCommitSha' | 'mergedBy' | 'mergedAt'>;
export type MR = Omit<NewRow<SessionMergeRequestRow>, keyof MergeMetadata> & Partial<MergeMetadata>;
export type Decision = Exclude<ApprovalStatus, 'PENDING'>;

export function recordMergedMr(repo: DetentRepository, mr: SessionMergeRequestRow, sha: string | null, username: string, _others?: SessionMergeRequestRow[]) {
  // Older callers supply a snapshot of sibling MRs. Check references under the worktree lock.
  return repo.markMergeRequestMerged(mr.id, sha, username, mr.worktreeId);
}

export type InboxInput = Pick<SessionInboxRow, 'sessionId' | 'eventId' | 'sourceKind' | 'content'> &
  Partial<Pick<SessionInboxRow, 'senderUsername' | 'senderId' | 'discussionId'>>;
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
export function settleWatchMatches(rows: SessionWatchRow[], matches: WatchMatchResolution[]) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const outcomes: WatchResolutionOutcome[] = [];
  const inbox: InboxInput[] = [];
  const canceled: string[] = [];
  const resolved: SessionWatchRow[] = [];
  const now = new Date();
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
    inbox.push({ sessionId, sourceKind: 'system', eventId: aggregate ? 'watch-group:' + groupId : `watch:${watchId}:${eventKey}`,
      content: (aggregate ? group.filter(row => row.status === 'RESOLVED') : [watch])
        .map(row => row.reason + ' — ' + row.resultSummary).join('\n') });
    outcomes.push({ action: 'wake', sessionId, watch });
  }
  return { outcomes, inbox, canceled, resolved };
}

export function watchTimeoutInbox(watch: SessionWatchRow): InboxInput {
  return { sessionId: watch.sessionId, eventId: 'watch-timeout:' + watch.id, sourceKind: 'system',
    content: `监听已超时 (${watch.watchKind} ${watch.targetProjectId}/${watch.resourceIid ?? watch.refName})：${watch.reason}。请决定继续等待、取消或向用户汇报。` };
}

export type MrRunInput = Pick<MrWorkflowRunRow, 'targetProjectId' | 'mrIid' | 'headSha'> &
  Partial<Pick<MrWorkflowRunRow, 'autoMergeOverride'>>;
export type MrRunPatch = Partial<Omit<NewRow<MrWorkflowRunRow>, 'targetProjectId' | 'mrIid' | 'headSha'>>;

export interface DetentRepository {
  upsertMrWorkflowRun(input: MrRunInput): Promise<MrWorkflowRunRow>;
  getLatestMrWorkflowRun(project: number, iid: number): Promise<MrWorkflowRunRow | null>;
  getMrWorkflowRunBySha(project: number, iid: number, sha: string): Promise<MrWorkflowRunRow | null>;
  updateMrWorkflowRun(id: string, patch: MrRunPatch): Promise<void>;
  createSessionWatches(inputs: NewSessionWatch[]): Promise<SessionWatchRow[]>;
  listSessionWatches(sessionId: string, onlyPending?: boolean): Promise<SessionWatchRow[]>;
  listProjectPendingWatches(projectId: number, kind?: WatchKind): Promise<SessionWatchRow[]>;
  resolveSessionWatches(matches: WatchMatchResolution[]): Promise<WatchResolutionOutcome[]>;
  cancelSessionWatches(sessionId: string, filter: CancelFilter): Promise<number>;
  expireSessionWatches(sessionId: string): Promise<void>;
  listDueWatches(limit?: number): Promise<SessionWatchRow[]>;
  advanceWatchCheck(id: string, nextCheckAt: Date): Promise<void>;
  expireOverdueWatches(limit?: number): Promise<SessionWatchRow[]>;
  getOrCreateMrSession(project: number, iid: number, title: string): Promise<IssueSessionRow>;
  getSessionByMr(project: number, iid: number): Promise<IssueSessionRow | null>;
  getMrSessionByApprovalNote(project: number, note: number): Promise<IssueSessionRow | null>;
  claimPipelineFailure(id: string, pipeline: number, max: number, content: string): Promise<'skip' | 'escalate' | 'run'>;
  markMergeRequestClosed(id: string): Promise<boolean>;
  enqueueSessionInbox(input: InboxInput): Promise<boolean>;
  reopenIssueSession(id: string, note?: ReopenNote): Promise<boolean>;

  drainSessionInbox(sessionId: string, owner?: string, sourceKind?: string, firstOnly?: boolean): Promise<SessionInboxRow[]>;
  failRecovery(sessionId: string): Promise<void>;
  listExpiredActiveSessions(limit?: number): Promise<IssueSessionRow[]>;
  listSessionsWithPendingInbox(limit?: number): Promise<IssueSessionRow[]>;
  requestStop(id: string, owner: string): Promise<void>;
  stopRequested(id: string, owner: string): Promise<boolean>;
  getLatestApproval(id: string): Promise<ApprovalRequestRow | null>;
  getOrCreateSession(project: number, iid: number, title: string): Promise<IssueSessionRow>;
  getSession(id: string): Promise<IssueSessionRow | null>;
  getSessionByIssue(project: number, iid: number): Promise<IssueSessionRow | null>;
  updateSessionState(id: string, state: State): Promise<void>;
  acquireSessionLease(id: string, pod: string, ttl: number, expiredAt?: Date): Promise<boolean>;
  renewSessionLease(id: string, pod: string, ttl: number): Promise<boolean>;
  releaseSessionLease(id: string, pod: string): Promise<void>;
  releaseIfInboxEmpty(id: string, owner: string, sourceKind?: string): Promise<boolean>;
  appendIncrementalMessages(id: string, messages: Message[]): Promise<void>;
  getSessionMessages(id: string, afterSeq?: number): Promise<SessionMessageRow[]>;
  resetTranscript(id: string): Promise<void>;
  findWorktree(id: string, project: number, branch: string): Promise<SessionWorktreeRow | null>;
  upsertWorktree(row: Worktree): Promise<SessionWorktreeRow>;
  listActiveWorktrees(id: string): Promise<SessionWorktreeRow[]>;
  updateWorktreeCheckpoint(id: string, sha: string, patch: string | null): Promise<void>;
  archiveWorktree(id: string): Promise<void>;
  upsertMergeRequest(row: MR): Promise<SessionMergeRequestRow>;
  listSessionMergeRequests(id: string): Promise<SessionMergeRequestRow[]>;
  findMergeRequest(targetProjectId: number, mrIid: number): Promise<SessionMergeRequestRow[]>;
  markMergeRequestMerged(id: string, mergeCommitSha: string | null, mergedBy: string, worktreeId?: string | null, idleSessionId?: string, proxyMerge?: boolean): Promise<boolean>;
  findMergeRequestByBranch(project: number, branch: string): Promise<SessionMergeRequestRow[]>;
  updateMergeRequestPipeline(id: string, pipeline: number, status: string): Promise<boolean>;
  recordAutoApproval(id: string, tool: string, input: Record<string, unknown>, mode: ApprovalMode): Promise<string>;
  createApprovalRequest(
    id: string,
    type: ApprovalType,
    tool: string,
    input: Record<string, unknown>,
    isProd?: boolean,
    remoteToolName?: string,
  ): Promise<ApprovalRequestRow & { replacedIds: string[] }>;
  expirePendingApprovals(id: string, reason: string): Promise<string[]>;
  updateApprovalNoteId(id: string, note: number): Promise<void>;
  getLatestPendingApproval(id: string): Promise<ApprovalRequestRow | null>;
  getApprovalByNoteId(id: string, note: number): Promise<ApprovalRequestRow | null>;
  getApproval(id: string): Promise<ApprovalRequestRow | null>;
  resolveApprovalRequest(
    id: string,
    status: Decision,
    user: string,
    comment?: string,
  ): Promise<boolean>;
}

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const columns = (obj: object) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => [snake(k), v]));
export class MySqlDetentRepository implements DetentRepository {
  constructor(private pool: Pool, private defaultApprovalMode: ApprovalMode = 'auto') {}
  private async workflowRun(where: string, args: unknown[], cx: Pool | PoolConnection = this.pool) {
    const [row] = await this.rows<MrWorkflowRunRow>('mr_workflow_runs', where, args, cx);
    if (!row) return null;
    if (typeof row.blockingDiscussionIds === 'string') row.blockingDiscussionIds = JSON.parse(row.blockingDiscussionIds);
    return row;
  }
  getLatestMrWorkflowRun(project: number, iid: number) {
    return this.workflowRun("target_project_id=? AND mr_iid=? ORDER BY (status='SUPERSEDED'), updated_at DESC, created_at DESC LIMIT 1",
      [project, iid]);
  }
  getMrWorkflowRunBySha(project: number, iid: number, sha: string) {
    return this.workflowRun('target_project_id=? AND mr_iid=? AND head_sha=?', [project, iid, sha]);
  }
  async upsertMrWorkflowRun({ targetProjectId, mrIid, headSha, autoMergeOverride }: MrRunInput) {
    // Concurrent first inserts can deadlock on the same empty InnoDB index range.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.transaction(async cx => {
          const key = [targetProjectId, mrIid, headSha];
          await cx.query(`UPDATE mr_workflow_runs SET status='SUPERSEDED' WHERE target_project_id=? AND mr_iid=?
            AND head_sha<>? AND status IN ('PENDING','RUNNING','BLOCKED','READY')`, key);
          await cx.query(`INSERT INTO mr_workflow_runs(id,target_project_id,mr_iid,head_sha,auto_merge_override,blocking_discussion_ids)
            VALUES(?,?,?,?,?,JSON_ARRAY()) ON DUPLICATE KEY UPDATE
            approved_by=IF(status='SUPERSEDED',NULL,approved_by), ocr_waived_by=IF(status='SUPERSEDED',NULL,ocr_waived_by),
            status=IF(status='SUPERSEDED','PENDING',status)` + (autoMergeOverride === undefined ? '' : ', auto_merge_override=?'),
            [randomUUID(), ...key, autoMergeOverride ?? null, ...(autoMergeOverride === undefined ? [] : [autoMergeOverride])]);
          return (await this.workflowRun('target_project_id=? AND mr_iid=? AND head_sha=?', key, cx))!;
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ER_LOCK_DEADLOCK' || attempt >= 3) throw error;
        logError('mr-workflow-upsert', error);
      }
    }
  }
  async updateMrWorkflowRun(id: string, patch: MrRunPatch) {
    const data = columns({ ...patch, blockingDiscussionIds: JSON.stringify(patch.blockingDiscussionIds) });
    if (Object.keys(data).length)
      await this.change("UPDATE mr_workflow_runs SET ? WHERE id=? AND status NOT IN ('SUPERSEDED','MERGED')", [data, id]);
  }
  async requestStop(id: string, owner: string) {
    await this.change('UPDATE issue_sessions SET stop_requested=TRUE WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3)', [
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
          Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), v]),
        ) as T,
    );
  }
  private async change(sql: string, args: unknown[]) {
    const [result] = await this.pool.query<ResultSetHeader>(sql, args);
    return result.affectedRows > 0;
  }
  private async createSession(kind: SessionKind, project: number, iid: number, title: string) {
    await this.change(
      'INSERT INTO issue_sessions(id,session_kind,hub_project_id,hub_issue_iid,issue_title,status,permission_mode,approval_mode) VALUES(?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id',
      [randomUUID(), kind, project, iid, title, 'CODING', 'default', this.defaultApprovalMode],
    );
    return (await this.byResource(kind, project, iid))!;
  }
  private async byResource(kind: SessionKind, project: number, iid: number): Promise<IssueSessionRow | null> {
    return (await this.rows<IssueSessionRow>('issue_sessions', 'session_kind=? AND hub_project_id=? AND hub_issue_iid=?', [kind, project, iid]))[0] ?? null;
  }
  getOrCreateSession(project: number, iid: number, title: string) {
    return this.createSession('issue', project, iid, title);
  }
  getOrCreateMrSession(project: number, iid: number, title: string) {
    return this.createSession('mr', project, iid, title);
  }
  getSessionByIssue(project: number, iid: number) {
    return this.byResource('issue', project, iid);
  }
  getSessionByMr(project: number, iid: number) {
    return this.byResource('mr', project, iid);
  }
  async getMrSessionByApprovalNote(project: number, note: number) {
    return (await this.rows<IssueSessionRow>('issue_sessions',
      "session_kind='mr' AND hub_project_id=? AND id IN (SELECT session_id FROM approval_requests WHERE gitlab_note_id=? AND status='PENDING')",
      [project, note]))[0] ?? null;
  }
  claimPipelineFailure(id: string, pipeline: number, max: number, content: string) {
    return this.transaction(async cx => {
      // Serialize the budget decision and the durable wakeup across webhook workers.
      const [s] = await this.rows<IssueSessionRow>('issue_sessions', 'id=? FOR UPDATE', [id], cx);
      if (s.status === 'DONE' || (s.lastFailedPipelineId ?? 0) >= pipeline) return 'skip' as const;
      const run = s.autoFixAttempts < max;
      await cx.query('UPDATE issue_sessions SET auto_fix_attempts=auto_fix_attempts+?, last_failed_pipeline_id=? WHERE id=?',
        [run ? 1 : 0, pipeline, id]);
      if (!run) return 'escalate' as const;
      await cx.query('INSERT INTO session_inbox SET ?', [columns({
        sessionId: id, eventId: 'pipeline/' + pipeline, sourceKind: 'pipeline', content,
      })]);
      return 'run' as const;
    });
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
    const values = inbox.filter(i => activeSessions.has(i.sessionId)).map(i => [i.sessionId, inboxKey(i.eventId), i.sourceKind, i.content]);
    if (values.length) await cx.query('INSERT IGNORE INTO session_inbox(session_id,event_id,source_kind,content) VALUES ?', [values]);
  }
  async createSessionWatches(inputs: NewSessionWatch[]) {
    if (!inputs.length) return [];
    const ids = inputs.map(input => input.sessionId);
    return this.transaction(async cx => {
      const active = await this.lockWatchSessions(cx, ids);
      if (ids.some(id => !active.has(id))) throw Error('Cannot register watches on a closed session');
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
      const { outcomes, inbox, canceled, resolved } = settleWatchMatches(rows, matches);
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
  async enqueueSessionInbox(input: InboxInput) {
    const [result] = await this.pool.query<ResultSetHeader>(
      `INSERT IGNORE INTO session_inbox (session_id, event_id, source_kind, sender_username, sender_id, discussion_id, content)
       SELECT id, ?, ?, ?, ?, ?, ? FROM issue_sessions WHERE id=? AND status <> 'DONE' FOR SHARE`,
      [inboxKey(input.eventId), input.sourceKind, input.senderUsername ?? null, input.senderId ?? null, input.discussionId ?? null, input.content, input.sessionId]);
    return result.affectedRows > 0;
  }
  reopenIssueSession(id: string, note?: ReopenNote) {
    const reopen = "UPDATE issue_sessions SET status='IDLE', permission_mode='default', recovery_attempts=0 WHERE id=? AND session_kind='issue' AND status='DONE'";
    if (!note) return this.change(reopen, [id]);
    return this.transaction(async cx => {
      // Another webhook may have reopened the Issue since the live check. Keep its current state and still accept the note.
      const [sessions] = await cx.query<RowDataPacket[]>("SELECT id FROM issue_sessions WHERE id=? AND session_kind='issue' FOR UPDATE", [id]);
      if (!sessions.length) return false;
      const [insert] = await cx.query<ResultSetHeader>('INSERT IGNORE INTO session_inbox SET ?', [
        columns({ ...note, eventId: inboxKey(note.eventId), sessionId: id, sourceKind: 'note' }),
      ]);
      if (!insert.affectedRows) return false;
      await cx.query(reopen, [id]);
      return true;
    });
  }
  drainSessionInbox(sessionId: string, owner?: string, sourceKind?: string, firstOnly?: boolean) {
    return this.transaction(async cx => {
      const ownerCheck = owner ? ' AND EXISTS (SELECT 1 FROM issue_sessions WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3))' : '';
      const items = await this.rows<SessionInboxRow>('session_inbox',
        "session_id=? AND status='PENDING'" + (sourceKind ? ' AND source_kind=?' : '') + ownerCheck + ' ORDER BY id ASC' + (firstOnly ? ' LIMIT 1' : '') + ' FOR UPDATE',
        [sessionId, ...(sourceKind ? [sourceKind] : []), ...(owner ? [sessionId, owner] : [])], cx);
      if (items.length) await cx.query("UPDATE session_inbox SET status='CONSUMED', consumed_at=NOW(3) WHERE id IN (?)",
        [items.map(item => item.id)]);
      return items;
    });
  }
  failRecovery(sessionId: string) {
    return this.transaction(async cx => {
      await cx.query("UPDATE issue_sessions SET status='FAILED' WHERE id=?", [sessionId]);
      await cx.query("UPDATE session_inbox SET status='EXPIRED' WHERE session_id=? AND status='PENDING'", [sessionId]);
    });
  }
  listExpiredActiveSessions(limit = 50) {
    return this.rows<IssueSessionRow>('issue_sessions',
      "status IN ('PLANNING','CODING') AND lock_expires_at IS NOT NULL AND lock_expires_at <= NOW(3) ORDER BY lock_expires_at LIMIT ?", [limit]);
  }
  listSessionsWithPendingInbox(limit = 50) {
    return this.rows<IssueSessionRow>('issue_sessions s',
      `(locked_by_pod IS NULL OR lock_expires_at <= NOW(3)) AND status NOT IN ('WAITING_PLAN','DONE')
       AND (status <> 'WAITING_TOOL' OR (session_kind='issue' AND EXISTS (SELECT 1 FROM approval_requests a
         WHERE a.session_id=s.id AND a.status='PENDING' AND a.approval_type='ASK_USER')))
       AND EXISTS (SELECT 1 FROM session_inbox i WHERE i.session_id=s.id AND i.status='PENDING'
         AND (s.status <> 'WAITING_TOOL' OR i.source_kind='note')) ORDER BY updated_at LIMIT ?`, [limit]);
  }
  async getSession(id: string) {
    return (await this.rows<IssueSessionRow>('issue_sessions', 'id=?', [id]))[0] ?? null;
  }
  async updateSessionState(id: string, state: State) {
    if (state.status === 'DONE') {
      // An event committed just before closure can still be waiting for the session lease.
      await this.transaction(async cx => {
        await cx.query('UPDATE issue_sessions SET ? WHERE id=?', [columns(state), id]);
        await cx.query("UPDATE session_inbox SET status='EXPIRED' WHERE session_id=? AND status='PENDING'", [id]);
      });
      return;
    }
    await this.change('UPDATE issue_sessions SET ? WHERE id=?', [columns(state), id]);
  }
  acquireSessionLease(id: string, pod: string, ttl: number, expiredAt?: Date) {
    return this.change(
      'UPDATE issue_sessions SET stop_requested=IF(locked_by_pod<=>?,stop_requested,FALSE),locked_by_pod=?,lock_expires_at=TIMESTAMPADD(SECOND,?,NOW(3)) WHERE id=? AND (locked_by_pod IS NULL OR locked_by_pod=? OR lock_expires_at<=NOW(3))' +
        (expiredAt ? " AND lock_expires_at=? AND status IN ('PLANNING','CODING')" : ''),
      [pod, pod, ttl, id, pod, ...(expiredAt ? [expiredAt] : [])],
    );
  }
  renewSessionLease(id: string, pod: string, ttl: number) {
    return this.change(
      'UPDATE issue_sessions SET lock_expires_at=TIMESTAMPADD(SECOND,?,NOW(3)) WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3)',
      [ttl, id, pod],
    );
  }
  releaseIfInboxEmpty(id: string, owner: string, sourceKind?: string) {
    return this.change(`UPDATE issue_sessions SET locked_by_pod=NULL, lock_expires_at=NULL
      WHERE id=? AND locked_by_pod=? AND NOT EXISTS
      (SELECT 1 FROM session_inbox WHERE session_id=? AND status='PENDING'${sourceKind ? ' AND source_kind=?' : ''})`, [id, owner, id, ...(sourceKind ? [sourceKind] : [])]);
  }
  async releaseSessionLease(id: string, pod: string) {
    await this.change(
      'UPDATE issue_sessions SET locked_by_pod=NULL,lock_expires_at=NULL WHERE id=? AND locked_by_pod=?',
      [id, pod],
    );
  }
  async appendIncrementalMessages(id: string, messages: Message[]) {
    if (!messages.length) return;
    await this.transaction(async (cx) => {
      const [sessions] = await cx.query<RowDataPacket[]>(
        'SELECT last_message_seq FROM issue_sessions WHERE id=? FOR UPDATE',
        [id],
      );
      const cursor = sessions[0]?.last_message_seq;
      if (typeof cursor !== 'number') throw Error('Unknown session');
      const next = validateSequence(cursor, messages);
      await cx.query(
        'INSERT IGNORE INTO session_messages(session_id,seq,message_uuid,message_type,raw_json_line) VALUES ?',
        [messages.map((m) => [id, m.seq, m.messageUuid, m.messageType, m.rawJsonLine])],
      );
      await cx.query('UPDATE issue_sessions SET last_message_seq=? WHERE id=?', [next, id]);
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
  async resetTranscript(id: string) {
    await this.transaction(async (cx) => {
      await cx.query(
        "UPDATE issue_sessions SET reset_at=NOW(3),last_message_seq=0,agent_session_id=NULL,permission_mode='default',status='CODING' WHERE id=?",
        [id],
      );
      await cx.query("UPDATE session_inbox SET status='EXPIRED' WHERE session_id=? AND status='PENDING'", [id]);
      await cx.query('DELETE FROM session_messages WHERE session_id=?', [id]);
    });
  }
  private async upsert<T>(table: string, row: Worktree | MR, key: string, args: unknown[]) {
    const data = columns(row);
    await this.change('INSERT INTO ' + table + ' SET ? ON DUPLICATE KEY UPDATE ?', [
      { id: randomUUID(), ...data },
      data,
    ]);
    return (await this.rows<T>(table, key, args))[0];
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
  upsertWorktree(row: Worktree) {
    return this.upsert<SessionWorktreeRow>(
      'session_worktrees',
      row,
      'session_id=? AND target_project_id=? AND branch_name=?',
      [row.sessionId, row.targetProjectId, row.branchName],
    );
  }
  listActiveWorktrees(id: string) {
    return this.rows<SessionWorktreeRow>('session_worktrees', "session_id=? AND status='ACTIVE'", [id]);
  }
  async updateWorktreeCheckpoint(id: string, sha: string, patch: string | null) {
    await this.change('UPDATE session_worktrees SET last_commit_sha=?, uncommitted_diff=? WHERE id=?', [
      sha,
      patch,
      id,
    ]);
  }
  async archiveWorktree(id: string) {
    await this.change("UPDATE session_worktrees SET status='ARCHIVED' WHERE id=?", [id]);
  }
  upsertMergeRequest(row: MR) {
    return this.upsert<SessionMergeRequestRow>(
      'session_merge_requests',
      row,
      'session_id=? AND target_project_id=? AND mr_iid=?',
      [row.sessionId, row.targetProjectId, row.mrIid],
    );
  }
  listSessionMergeRequests(id: string) {
    return this.rows<SessionMergeRequestRow>('session_merge_requests', 'session_id=?', [id]);
  }
  findMergeRequest(targetProjectId: number, mrIid: number) {
    return this.rows<SessionMergeRequestRow>('session_merge_requests', 'target_project_id=? AND mr_iid=?', [
      targetProjectId, mrIid,
    ]);
  }
  markMergeRequestMerged(id: string, mergeCommitSha: string | null, mergedBy: string, worktreeId?: string | null, idleSessionId?: string, proxyMerge = false) {
    const merge = "UPDATE session_merge_requests SET mr_state='merged', merge_commit_sha=?, merged_by=?, merged_at=COALESCE(merged_at,NOW(3)) WHERE id=? AND (mr_state<>'merged'" +
      (proxyMerge ? ' OR (merge_commit_sha=? AND merged_by<>?)' : '') + ')';
    // A merge webhook can record the service account before the SHA-bound proxy call returns.
    const args = [mergeCommitSha, mergedBy, id, ...(proxyMerge ? [mergeCommitSha, mergedBy] : [])];
    if (!worktreeId) return this.change(merge, args);
    return this.transaction(async cx => {
      // The owning turn checkpoints active trees under its lease. Leave its tree active until closure.
      const leased = idleSessionId && (await cx.query<RowDataPacket[]>(
        'SELECT locked_by_pod IS NOT NULL AND lock_expires_at>NOW(3) AS busy FROM issue_sessions WHERE id=? FOR UPDATE',
        [idleSessionId]))[0][0]?.busy;
      await cx.query('SELECT id FROM session_worktrees WHERE id=? FOR UPDATE', [worktreeId]);
      const [updated] = await cx.query<ResultSetHeader>(merge, args);
      if (updated.affectedRows && !leased) await cx.query(`UPDATE session_worktrees SET status='ARCHIVED' WHERE id=?
        AND NOT EXISTS (SELECT 1 FROM session_merge_requests WHERE worktree_id=? AND mr_state='opened')`, [worktreeId, worktreeId]);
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
  expirePendingApprovals(id: string, reason: string) {
    return this.transaction(cx => this.expirePending(cx, id, reason));
  }
  async recordAutoApproval(id: string, tool: string, input: Record<string, unknown>, mode: ApprovalMode) {
    const approvalId = randomUUID();
    await this.change(
      "INSERT INTO approval_requests(id,session_id,approval_type,tool_name,tool_input,status,decided_by,decided_at) VALUES(?,?,'TOOL_USE',?,?,'APPROVED',?,NOW(3))",
      [approvalId, id, tool, JSON.stringify(input), 'detent:' + mode]);
    return approvalId;
  }
  async createApprovalRequest(id: string, type: ApprovalType, tool: string, input: Record<string, unknown>, isProd = false, remoteToolName?: string) {
    const approvalId = randomUUID();
    const replacedIds = await this.transaction(async cx => {
      const ids = await this.expirePending(cx, id, '已被新审批替代');
      await cx.query('INSERT INTO approval_requests(id,session_id,approval_type,tool_name,tool_input,is_prod,remote_tool_name) VALUES(?,?,?,?,?,?,?)',
        [approvalId, id, type, tool, JSON.stringify(input), isProd, remoteToolName ?? null]);
      return ids;
    });
    return { ...(await this.getApproval(approvalId))!, replacedIds };
  }
  async updateApprovalNoteId(id: string, note: number) {
    await this.change('UPDATE approval_requests SET gitlab_note_id=? WHERE id=?', [note, id]);
  }
  private async approval(where: string, args: unknown[]): Promise<ApprovalRequestRow | null> {
    type StoredApproval = Omit<ApprovalRequestRow, 'toolInput'> & {
      toolInput: ApprovalRequestRow['toolInput'] | string;
    };
    const [row] = await this.rows<StoredApproval>('approval_requests', where, args);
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
  resolveApprovalRequest(id: string, status: Decision, user: string, comment = '') {
    return this.change(
      "UPDATE approval_requests SET status=?, decided_by=?, decision_comment=?, decided_at=NOW(3) WHERE id=? AND status='PENDING'",
      [status, user, comment, id],
    );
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
