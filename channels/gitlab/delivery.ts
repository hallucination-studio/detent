import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { assemble, internalNote, NotSent, parseShortCodeReply, signedReply, verifyReply,
  type GitLabClient, type Note, type Topic } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { visible } from '../../executor/connectors/types.ts';
import type { ApprovalSourceVerifier, ApprovalLocation, Authority, PreparedChange, Result } from '../../executor/change.ts';
import type { ExecutorService } from '../../executor/service.ts';
import type { DeliveryOutbox, ReconcileQueue } from '../../executor/relay/control-plane.ts';
import { digest } from '../../executor/seal.ts';
import type { Partition } from '../colleague.ts';
import { trackBranch, type RelayOptions } from './relay.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import { decide, reconcile } from '../executor.ts';

export const restrictedProgress = '另有仅限授权成员可见的进展未在此展开。';
export type SettledCardResult = Result | { execution: 'rejected'; delivery: 'blocked' };

interface Settings {
  relay?: RelayStore;
  outbox?: DeliveryOutbox;
  reconcileQueue?: ReconcileQueue;
  autoReconcileDelaysMs?: readonly number[];
  autoResolveDiscussions?: boolean;
  onCardSettled?: (change: PreparedChange, result: SettledCardResult, meta?: { sourceNoteId?: number }) => Promise<void> | void;
  currentProjects?: RelayOptions['currentProjects'];
  allowedProjectIds?: (projectId: number) => boolean;
  client: GitLabClient; projectId: number; botId: number; signingKey: string; permissionDomain: string;
}

function refs(c: PreparedChange, key: string) {
  const ref = (kind: string, data: unknown) => createHmac('sha256', key).update(kind + '\n' + digest(data)).digest('hex');
  return { conversationRef: ref('delivery', c.owner), turnRef: ref('card', c) };
}
const source = z.strictObject({ id: z.int().positive(), speaker: z.int().positive() });

function parent(c: PreparedChange, settings: Settings): Topic {
  const [kind, iid] = c.owner.topic.split('/');
  if (c.owner.channel !== 'gitlab' || Number(c.owner.projectId) !== settings.projectId &&
      !settings.allowedProjectIds?.(Number(c.owner.projectId)) ||
      c.owner.permissionDomain !== settings.permissionDomain || kind !== 'issue' && kind !== 'mr') throw Error('WRONG_TOPIC');
  return { kind, iid: Number(iid) };
}

const restricted = (c: PreparedChange) => !!c.level && !visible(c.level, c.owner.audience);
function destination(c: PreparedChange, s: Settings, location?: ApprovalLocation) {
  const topic = parent(c, s);
  if (!location) {
    if (restricted(c)) throw Error('MISSING_APPROVAL_LOCATION');
    return { projectId: Number(c.owner.projectId), topic, internal: c.owner.internal };
  }
  if (!restricted(c) || Number(location.projectId) !== s.projectId || location.topic.kind !== 'issue') throw Error('WRONG_TOPIC');
  const approvalTopic: Topic = { kind: location.topic.kind, iid: z.int().positive().parse(Number(location.topic.iid)) };
  return { projectId: s.projectId, topic: approvalTopic, internal: false };
}

async function checkLocation(c: PreparedChange, s: Settings, location?: ApprovalLocation) {
  const dest = destination(c, s, location);
  if (location) {
    const issue = await s.client.getIssue(dest.projectId, dest.topic.iid);
    const a = await s.client.resolveWriteAudience(dest.projectId, dest.topic);
    if (issue.iid !== dest.topic.iid || !issue.confidential || !a.verified || !visible(c.level!, a.level))
      throw Error('WRONG_AUDIENCE');
  }
  return dest;
}

function signedRoot(n: Note, c: PreparedChange, s: Settings) {
  if (n?.author.id !== s.botId || n.system !== false || internalNote(n) !== (restricted(c) ? false : c.owner.internal)) return;
  const meta = verifyReply(n.body, s.signingKey);
  const { conversationRef, turnRef } = refs(c, s.signingKey);
  if (meta?.conversationRef === conversationRef && meta.turnRef === turnRef) return meta;
}

// Re-read GitLab on every use. A webhook only identifies the source to inspect.
export function gitlabAuthority(settings: Settings): Authority {
  return async (c, thread, raw, mode) => {
    const { client, botId } = settings;
    const { id, speaker } = source.parse(JSON.parse(raw));
    const { projectId, topic, internal } = await checkLocation(c, settings, thread.approvalLocation);
    if (speaker === botId || !await client.humanMember(projectId, speaker)) throw Error('NOT_HUMAN');
    const audience = await client.resolveWriteAudience(projectId, topic, { internal,
      discussionId: thread.id, sourceNoteId: id, speakerId: speaker });
    if (!audience.verified || (restricted(c) ? !visible(c.level!, audience.level) : audience.level !== c.owner.audience)) throw Error('WRONG_AUDIENCE');
    const discussion = await client.getDiscussion(projectId, topic, thread.id);
    const note = discussion.notes.find(n => n.id === id);
    const root = discussion.notes[0];
    const meta = signedRoot(root, c, settings);
    // Redelivery verifies a recorded vote even after the preview has become a receipt.
    const receipt = mode === 'redelivery' && (meta?.status === 'deploying' ||
      meta?.phase === 'sealed' && (meta.status === 'blocked' || meta.status === 'done'));
    if (discussion.id !== thread.id || discussion.individual_note !== false || root.id !== thread.root ||
        !meta || !(receipt || meta.status === 'waiting_approval' || c.condition && meta.status === 'deploying') ||
        !note || note.author.id !== speaker || note.system !== false ||
        internalNote(note) !== internal || note.created_at !== note.updated_at || id <= root.id ||
        !(Date.parse(note.created_at ?? '') >= (receipt ? thread.boundAt : Math.max(thread.boundAt, Date.parse(meta.time)))) ||
        parseShortCodeReply(note.body) !== c.id) throw Error('UNVERIFIED_DECISION');
    return 'gitlab:' + speaker;
  };
}

export function gitlabApprovalVerifier(settings: Settings): ApprovalSourceVerifier {
  const verify = gitlabAuthority(settings);
  return { async verify({ change, thread, source, mode, challengeDigest }) {
    return { challengeDigest, approved: true, approverId: await verify(change, thread, source, mode) };
  } };
}

export function deliveries(s: Settings & { receiptDir: string; cardKey: string }, executor: ExecutorService) {
  const { client, cardKey, signingKey } = s;
  const delays = s.autoReconcileDelaysMs ?? [2000, 3000, 5000, 5000, 8000, 8000, 10000, 10000, 15000, 15000];
  const workerId = 'delivery-' + randomUUID();
  const scheduled = new Set<string>();
  const sourceNoteIds = new Map<string, number>();
  let stopped = false;
  const pendingResult = (r: Result) => r.execution === 'unknown' || r.execution === 'partial';
  type Progress = { approvedCount: number; requiredCount: number };
  const card = (c: PreparedChange, registered: boolean, result?: Result, issuedAt?: string, progress?: Progress,
    asyncRunning = false) => signedReply(
    result ? renderReceiptCard(c, result, cardKey, { asyncRunning }) : renderApprovalCard(c, registered, cardKey, progress), {
      v: 1, ...refs(c, signingKey), phase: result && !issuedAt ? 'sealed' : 'running', time: issuedAt ?? new Date().toISOString(),
      status: issuedAt && result ? 'deploying' : result?.delivery ?? (registered ? 'waiting_approval' : 'working'),
    }, signingKey);

  function rememberSourceNoteId(c: PreparedChange, noteId?: number) {
    if (noteId === undefined || !Number.isSafeInteger(noteId) || noteId <= 0) return;
    sourceNoteIds.set(c.id, noteId);
    const path = join(s.receiptDir, refs(c, signingKey).turnRef + '.source');
    if (!existsSync(path)) {
      try { writeFileSync(path, String(noteId), { flag: 'wx', mode: 0o600, flush: true }); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }

  async function resolveSourceNoteId(c: PreparedChange): Promise<number | undefined> {
    const cached = sourceNoteIds.get(c.id);
    if (cached) return cached;
    const path = join(s.receiptDir, refs(c, signingKey).turnRef + '.source');
    if (existsSync(path)) {
      const parsed = Number(readFileSync(path, 'utf8').trim());
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        sourceNoteIds.set(c.id, parsed);
        return parsed;
      }
    }
    if (!c.owner.internal) return undefined;
    // Replica-safe recovery: scan the origin topic/discussion for the latest internal note authored by the case speaker.
    try {
      const origin = parent(c, s);
      const speakerId = Number(c.owner.speakerId);
      const discussionId = c.owner.threadScope.startsWith('discussion/') ? c.owner.threadScope.slice('discussion/'.length) : undefined;
      const notes = discussionId
        ? (await client.getDiscussion(Number(c.owner.projectId), origin, discussionId)).notes
        : await client.listNotes(Number(c.owner.projectId), origin, 1);
      const matched = notes.filter(n => !n.system && n.author.id === speakerId && internalNote(n) === true)
        .sort((a, b) => b.id - a.id)[0];
      if (matched) {
        sourceNoteIds.set(c.id, matched.id);
        return matched.id;
      }
    } catch (err) {
      console.warn('SOURCE_NOTE_LOOKUP_FAILED', c.id, err instanceof Error ? err.message : 'UNKNOWN');
    }
    return undefined;
  }

  async function makeCheck(c: PreparedChange): Promise<() => Promise<void>> {
    const thread = await executor.thread(c.id);
    const { projectId, topic, internal } = await checkLocation(c, s, thread.approvalLocation);
    return async () => {
      const audience = await client.resolveWriteAudience(projectId, topic, { internal, discussionId: thread.id });
      if (!audience.verified || (restricted(c) ? !visible(c.level!, audience.level) : audience.level !== c.owner.audience)) {
        throw Error('AUDIENCE_CHANGED');
      }
    };
  }

  async function update(c: PreparedChange, check: () => Promise<void>, result?: Result, progress?: Progress, asyncRunning = false) {
    const { root, id, approvalLocation } = await executor.thread(c.id);
    const { projectId, topic, internal } = await checkLocation(c, s, approvalLocation);
    const discussion = await client.getDiscussion(projectId, topic, id);
    const n = discussion.notes[0];
    const meta = signedRoot(n, c, s);
    if (!meta || discussion.id !== id || n.id !== root || discussion.individual_note !== false ||
        discussion.notes.some(item => internalNote(item) !== internal)) throw Error('CARD_CHANGED');
    if (!result && meta.status !== (progress ? 'waiting_approval' : 'working')) return;
    const waiting = result?.execution === 'waiting';
    if (waiting && meta.status !== 'waiting_approval') return;
    if (result && meta.status === 'done') return;
    const running = asyncRunning && !!result && pendingResult(result);
    const parts = card(c, true, result, waiting || progress || running ? meta.time : undefined, progress, running);
    // A partial receipt can keep its prose when switching from automatic to manual checks.
    if (meta.phase === (result && !waiting && !running ? 'sealed' : 'running') &&
        n.body.split('\n\n<!-- detent:reply ')[0] === assemble(parts.slice(0, -1))) return;
    await check();
    await checkLocation(c, s, approvalLocation);
    await client.updateNote(projectId, topic, root, parts, internal, id);
  }

  async function notifySettled(c: PreparedChange, latest: SettledCardResult, knownSourceNoteId?: number) {
    if (!['confirmed', 'failed', 'stale', 'unknown', 'partial', 'rejected'].includes(latest.execution)) return;
    const sourceNoteId = knownSourceNoteId ?? await resolveSourceNoteId(c);
    await Promise.resolve().then(() => s.onCardSettled?.(c, latest, { sourceNoteId })).catch(err =>
      console.warn('CARD_SETTLED_CALLBACK_FAILED', c.id, err instanceof Error ? err.message : 'UNKNOWN'));
  }

  async function settle(c: PreparedChange, latest: Result, check: () => Promise<void>, knownSourceNoteId?: number) {
    const thread = await executor.thread(c.id);
    const { projectId, topic } = await checkLocation(c, s, thread.approvalLocation);
    const sourceNoteId = knownSourceNoteId ?? await resolveSourceNoteId(c);
    await update(c, check, latest);
    if (latest.execution === 'confirmed') {
      await trackBranch(s.relay, executor, c, sourceNoteId, s.currentProjects);
      if (s.autoResolveDiscussions && latest.delivery === 'done') {
        await check();
        await checkLocation(c, s, thread.approvalLocation);
        await client.resolveDiscussion(projectId, topic, thread.id, true).catch(err =>
          console.warn('DISCUSSION_RESOLVE_FAILED', thread.id, err instanceof Error ? err.message : 'UNKNOWN'));
      }
    }
    await notifySettled(c, latest, sourceNoteId);
  }

  async function preview(id: string, owner: Partition, check: () => Promise<void>, notifyOrigin = true, sourceNoteId?: number) {
    const c = await executor.change(id);
    if (digest(owner) !== digest(c.owner)) throw Error('OWNER_CHANGED');
    rememberSourceNoteId(c, sourceNoteId);
    const origin = parent(c, s);
    const path = join(s.receiptDir, refs(c, signingKey).turnRef);
    let location = await executor.bound(id) ? (await executor.thread(id)).approvalLocation : undefined;
    if (restricted(c) && !location) {
      await check();
      const route = path + '.route';
      if (!existsSync(route)) {
        writeFileSync(route, '', { flag: 'wx', mode: 0o600, flush: true });
        try {
          const issue = await client.createIssue(s.projectId, { title: '受限审批 · ' + c.id,
            description: '关联来源 #' + origin.iid, confidential: true });
          if (!issue.confidential || issue.project_id !== undefined && issue.project_id !== s.projectId) throw Error('WRONG_TOPIC');
          const iid = z.int().positive().parse(issue.iid);
          writeFileSync(route, String(iid), { mode: 0o600, flush: true });
        } catch (error) {
          if (error instanceof NotSent) unlinkSync(route);
          throw error;
        }
      }
      location = { projectId: s.projectId, topic: { kind: 'issue',
        iid: z.int().positive().parse(Number(readFileSync(route, 'utf8'))) } };
    }
    const { projectId, topic, internal } = await checkLocation(c, s, location);
    let thread;
    if (await executor.bound(id)) {
      await check();
      thread = await client.getDiscussion(projectId, topic, (await executor.thread(id)).id);
    } else if (existsSync(path)) {
      for (let page = 1; page <= 100; page++) {
        await check();
        const batch = await client.listDiscussions(projectId, topic, page);
        thread = batch.find(d => signedRoot(d.notes[0], c, s));
        if (thread || batch.length < 100) break;
      }
    } else {
      const parts = card(c, false);
      await check();
      writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
      try {
        await checkLocation(c, s, location);
        thread = await client.createDiscussion(projectId, topic, parts, internal);
      }
      catch (error) {
        if (error instanceof NotSent) unlinkSync(path);
        throw error;
      }
    }
    if (!thread || thread.individual_note !== false || !signedRoot(thread.notes[0], c, s)) throw Error('UNCONFIRMED');
    if (!await executor.bound(id)) await executor.bind(id, owner, thread.id, thread.notes[0].id, location);
    if ((await executor.thread(id)).id !== thread.id) throw Error('WRONG_THREAD');
    const status = await executor.status(id);
    const pending = status.execution === 'waiting' && !await executor.voted(id);
    await update(c, check, pending ? undefined : status, undefined, scheduled.has(id));
    if (location) {
      if (notifyOrigin && !existsSync(path + '.notice')) {
        await check();
        writeFileSync(path + '.notice', '', { flag: 'wx', mode: 0o600, flush: true });
        if (s.outbox) {
          await s.outbox.enqueue({
            dedupKey: 'restricted-notice:' + refs(c, signingKey).turnRef,
            channel: 'gitlab',
            destination: `project/${owner.projectId}/${owner.topic}`,
            kind: 'notice',
            payload: { projectId: Number(owner.projectId), topic: origin, internal: owner.internal, body: restrictedProgress },
          });
        } else {
          await client.createNote(Number(owner.projectId), origin, restrictedProgress, owner.internal);
        }
      }
      return 'restricted';
    }
    return pending ? 'waiting_approval' : status.delivery;
  }

  async function reply(id: string, decision: 'approve' | 'reject' | 'inspect' | boolean, room: Partition, noteId: number, check: () => Promise<void>) {
    const action = typeof decision === 'boolean' ? (decision ? 'approve' : 'inspect') : decision;
    const c = await executor.change(id);
    const thread = await executor.thread(id);
    const { projectId, topic, internal } = await checkLocation(c, s, thread.approvalLocation);
    if (Number(room.projectId) !== projectId || room.threadScope !== 'discussion/' + thread.id ||
        topic.kind + '/' + topic.iid !== room.topic || room.permissionDomain !== c.owner.permissionDomain ||
        (restricted(c) ? !visible(c.level!, room.audience) : c.owner.audience !== room.audience) ||
        room.internal !== internal) throw Error('WRONG_THREAD');
    await check();
    const raw = JSON.stringify({ id: noteId, speaker: Number(room.speakerId) });
    const rejectedPath = join(s.receiptDir, refs(c, s.signingKey).turnRef + '.rejected');
    if (action === 'reject') {
      const speaker = Number(room.speakerId);
      if (speaker === s.botId || !await client.humanMember(projectId, speaker)) throw Error('NOT_HUMAN');
      const alreadyVoted = await executor.voted(id);
      if (!existsSync(rejectedPath)) writeFileSync(rejectedPath, JSON.stringify({ speaker, noteId, alreadyVoted, at: new Date().toISOString() }), { flag: 'wx', mode: 0o600, flush: true });
      scheduled.delete(id);
      if (alreadyVoted) {
        const latest = await executor.status(id);
        await update(c, check, latest, undefined, false);
        return;
      }
      await check();
      await client.replyDiscussion(projectId, topic, thread.id,
        signedReply('已记录人工拒绝 `' + c.id + '`（未授权发送，不会执行）。', {
          v: 1, ...refs(c, s.signingKey), phase: 'sealed', status: 'blocked', time: new Date().toISOString(),
        }, s.signingKey), internal);
      await notifySettled(c, { execution: 'rejected', delivery: 'blocked' });
      return;
    }
    const approve = action === 'approve';
    if (approve && existsSync(rejectedPath)) throw Error('ALREADY_REJECTED');
    if (approve && await executor.voted(id)) {
      const result = await executor.recordedStatus(id, raw);
      // A concurrent delivery may still be between recording the vote and settling.
      if (result.execution !== 'unknown') await update(c, check, result, undefined, scheduled.has(id));
      return;
    }
    if (!approve && !await executor.voted(id)) throw Error('NO_DECISION');
    const vote = approve && await executor.authorizeVote(id, raw);
    if (vote && !vote.ready) return update(c, check, undefined, vote);
    const result = vote ? await decide(executor, id, raw, waiting => update(c, check, waiting), vote.grantId)
      : await reconcile(executor, id, { readOnly: true });
    const expires = Date.parse(c.expiresAt);
    if (stopped || !pendingResult(result) || !s.reconcileQueue || !delays.length || !(expires > Date.now())) {
      scheduled.delete(id);
      return settle(c, result, check);
    }
    await update(c, check, result, undefined, true);
    if (stopped || scheduled.has(id)) return;
    scheduled.add(id);
    await s.reconcileQueue.enqueue({
      effectId: c.effectId,
      changeId: c.id,
      mode: c.steps?.length ? 'auto' : 'lookup',
      expiresAt: c.expiresAt,
      nextAttemptAt: new Date(Math.min(expires, Date.now() + delays[0])).toISOString(),
    });
  }

  async function drainReconciles(): Promise<number> {
    if (!s.reconcileQueue || stopped) return 0;
    if (typeof s.reconcileQueue.expireOverdue === 'function') {
      await s.reconcileQueue.expireOverdue().catch(e =>
        console.warn('RECONCILE_EXPIRE_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
    }
    let processed = 0;
    for (;;) {
      if (stopped) break;
      const job = await s.reconcileQueue.claimNext(workerId, 30_000);
      if (!job) break;
      processed++;
      try {
        const c = await executor.change(job.changeId);
        const expires = Date.parse(job.expiresAt);
        if (expires <= Date.now()) {
          const last = await executor.status(job.changeId);
          scheduled.delete(c.id);
          const check = await makeCheck(c);
          await update(c, check, last, undefined, false);
          await s.reconcileQueue.settle(job.jobId, workerId, last.execution, 'EXPIRED');
          await notifySettled(c, last);
          continue;
        }
        const latest = await reconcile(executor, job.changeId, { readOnly: job.mode === 'lookup' && !c.steps?.length });
        if (!pendingResult(latest)) {
          scheduled.delete(c.id);
          const check = await makeCheck(c);
          await settle(c, latest, check);
          await s.reconcileQueue.settle(job.jobId, workerId, latest.execution, 'SETTLED');
          continue;
        }
        const nextDelay = delays[job.attempts];
        if (nextDelay === undefined || Date.now() + 100 >= expires) {
          scheduled.delete(c.id);
          const check = await makeCheck(c);
          await update(c, check, latest, undefined, false);
          await s.reconcileQueue.settle(job.jobId, workerId, latest.execution, 'EXPIRED');
          await notifySettled(c, latest);
          continue;
        }
        await s.reconcileQueue.reschedule(job.jobId, workerId, Math.min(nextDelay, expires - Date.now()), latest.execution);
      } catch (err) {
        console.warn('RECONCILE_JOB_FAILED', job.jobId, err instanceof Error ? err.message : 'UNKNOWN');
        const fallback = delays[Math.min(Math.max(0, job.attempts - 1), delays.length - 1)] ?? 5000;
        await s.reconcileQueue.reschedule(job.jobId, workerId, fallback, 'error').catch(e =>
          console.warn('RECONCILE_RESCHEDULE_FAILED', job.jobId, e instanceof Error ? e.message : 'UNKNOWN'));
      }
    }
    return processed;
  }

  async function close() {
    stopped = true;
    scheduled.clear();
  }
  return { preview, reply, drainReconciles, close };
}
