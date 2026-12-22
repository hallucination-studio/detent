import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { assemble, internalNote, NotSent, parseShortCodeReply, signedReply, verifyReply,
  type Classification, type GitLabClient, type Note, type Topic } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { visible } from '../../executor/connectors/types.ts';
import type { ApprovalSourceVerifier, ApprovalLocation, Authority, PreparedChange, Result } from '../../executor/change.ts';
import type { ExecutorService } from '../../executor/service.ts';
import type { DeliveryOutbox, ReconcileQueue } from '../../executor/relay/control-plane.ts';
import { digest, Seals, type SealBackend } from '../../executor/seal.ts';
import type { ArtifactStore } from '../../executor/artifact-store.ts';
import type { Partition } from '../colleague.ts';
import type { SettledCardResult } from '../engine.ts';
import { decide, reconcile } from '../executor.ts';

export const restrictedProgress = '另有仅限授权成员可见的进展未在此展开。';
export type { SettledCardResult };

interface Settings {
  minApproverAccessLevel?: number;
  outbox?: DeliveryOutbox;
  reconcileQueue?: ReconcileQueue;
  autoReconcileDelaysMs?: readonly number[];
  autoResolveDiscussions?: boolean;
  onCardSettled?: (change: PreparedChange, result: SettledCardResult, meta?: { sourceNoteId?: number }) => Promise<void> | void;
  allowedProjectIds?: (projectId: number) => boolean;
  sealBackend?: SealBackend;
  artifactStore?: ArtifactStore;
  artifactDomain?: string;
  client: GitLabClient; projectId: number; botId: number; signingKey: string; permissionDomain: string;
}

function refs(c: PreparedChange, key: string) {
  const ref = (kind: string, data: unknown) => createHmac('sha256', key).update(kind + '\n' + digest(data)).digest('hex');
  return { conversationRef: ref('delivery', c.owner), turnRef: ref('card', c) };
}
const source = z.strictObject({ id: z.int().positive(), speaker: z.int().positive() });

function parent(c: PreparedChange, settings: Settings): Topic | undefined {
  if (c.owner.permissionDomain !== settings.permissionDomain) throw Error('WRONG_TOPIC');
  if (c.owner.channel === 'schedule' || c.owner.channel === 'webhook') return undefined;
  const [kind, iid, extra] = c.owner.topic.split('/');
  if (c.owner.channel !== 'gitlab' || Number(c.owner.projectId) !== settings.projectId &&
      !settings.allowedProjectIds?.(Number(c.owner.projectId)) ||
      extra !== undefined || kind !== 'issue' && kind !== 'mr' || !/^[1-9]\d*$/.test(iid)) throw Error('WRONG_TOPIC');
  return { kind, iid: z.int().positive().parse(Number(iid)) };
}

const restricted = (c: PreparedChange) => !!c.level && !visible(c.level, c.owner.audience);
function matchesAudience(c: PreparedChange, level: Classification) {
  return c.owner.channel !== 'gitlab' || restricted(c)
    ? visible(c.level ?? c.owner.audience, level) : level === c.owner.audience;
}
function destination(c: PreparedChange, s: Settings, location?: ApprovalLocation) {
  const topic = parent(c, s);
  if (!location) {
    if (!topic || restricted(c)) throw Error('MISSING_APPROVAL_LOCATION');
    return { projectId: Number(c.owner.projectId), topic, internal: c.owner.internal };
  }
  const projectId = z.int().positive().parse(Number(location.projectId));
  const kind = location.topic.kind;
  if (topic) {
    if (!restricted(c) || projectId !== s.projectId || kind !== 'issue') throw Error('WRONG_TOPIC');
  } else if (projectId !== s.projectId && !s.allowedProjectIds?.(projectId)) throw Error('WRONG_TOPIC');
  if (kind !== 'issue' && kind !== 'mr') throw Error('WRONG_TOPIC');
  const approvalTopic: Topic = { kind, iid: z.int().positive().parse(Number(location.topic.iid)) };
  return { projectId, topic: approvalTopic, internal: false };
}

async function checkLocation(c: PreparedChange, s: Settings, location?: ApprovalLocation) {
  const dest = destination(c, s, location);
  if (location) {
    const issue = dest.topic.kind === 'issue' ? await s.client.getIssue(dest.projectId, dest.topic.iid) : undefined;
    const item = issue ?? await s.client.getMergeRequest(dest.projectId, dest.topic.iid);
    const a = await s.client.resolveWriteAudience(dest.projectId, dest.topic);
    if (item.iid !== dest.topic.iid || item.project_id !== undefined && item.project_id !== dest.projectId ||
        (restricted(c) || c.owner.audience === 'restricted') && issue?.confidential !== true ||
        !a.verified || !matchesAudience(c, a.level))
      throw Error('WRONG_AUDIENCE');
  }
  return dest;
}

function signedRoot(n: Note, c: PreparedChange, s: Settings) {
  const internal = c.owner.channel === 'gitlab' && !restricted(c) && c.owner.internal;
  if (n?.author.id !== s.botId || n.system !== false || internalNote(n) !== internal) return;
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
    if (speaker === botId || !await client.humanMember(projectId, speaker, settings.minApproverAccessLevel)) throw Error('NOT_HUMAN');
    const audience = await client.resolveWriteAudience(projectId, topic, { internal,
      discussionId: thread.id, sourceNoteId: id, speakerId: speaker });
    if (!audience.verified || !matchesAudience(c, audience.level)) throw Error('WRONG_AUDIENCE');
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

export function parseMinApproverAccessLevel(raw?: string) {
  const minimum = raw?.trim();
  if (!minimum) return undefined;
  if (!/^(?:[34]\d|50)$/.test(minimum)) throw Error('INVALID_MIN_ACCESS_LEVEL');
  return Number(minimum);
}

export function gitlabApprovalVerifier(settings: Settings): ApprovalSourceVerifier {
  // A standalone executor must opt in using its own trusted configuration.
  const verify = gitlabAuthority({ ...settings,
    minApproverAccessLevel: settings.minApproverAccessLevel ?? parseMinApproverAccessLevel(process.env.GITLAB_MIN_ACCESS_LEVEL) });
  return { async verify({ change, thread, source, mode, challengeDigest }) {
    return { challengeDigest, approved: true, approverId: await verify(change, thread, source, mode) };
  } };
}

export function deliveries(s: Settings & { receiptDir: string; cardKey: string }, executor: ExecutorService) {
  const { client, cardKey, signingKey } = s;
  const delays = s.autoReconcileDelaysMs ?? [2000, 3000, 5000, 5000, 8000, 8000, 10000, 10000, 15000, 15000];
  const scheduled = new Set<string>();
  const sourceNoteIds = new Map<string, number>();
  const controlSeals = s.sealBackend ? new Seals(undefined, signingKey, {
    backend: s.sealBackend, artifactStore: s.artifactStore, artifactDomain: s.artifactDomain,
  }) : undefined;
  let stopped = false;
  const pendingResult = (r: Result) => r.execution === 'unknown' || r.execution === 'partial';
  type Progress = { approvedCount: number; requiredCount: number };
  const isDuplicateError = (err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    const errno = (err as { errno?: number })?.errno;
    return code === 'EEXIST' || code === 'ER_DUP_ENTRY' || errno === 1062;
  };
  const card = (c: PreparedChange, registered: boolean, result?: Result, issuedAt?: string, progress?: Progress,
    asyncRunning = false) => signedReply(
    result ? renderReceiptCard(c, result, cardKey, { asyncRunning }) : renderApprovalCard(c, registered, cardKey, progress), {
      v: 1, ...refs(c, signingKey), phase: result && !issuedAt ? 'sealed' : 'running', time: issuedAt ?? new Date().toISOString(),
      status: issuedAt && result ? 'deploying' : result?.delivery ?? (registered ? 'waiting_approval' : 'working'),
    }, signingKey);

  async function rememberSourceNoteId(c: PreparedChange, noteId?: number) {
    if (noteId === undefined || !Number.isSafeInteger(noteId) || noteId <= 0) return;
    sourceNoteIds.set(c.id, noteId);
    if (controlSeals) {
      if (!await controlSeals.hasAsync(c.id + '.source')) {
        await controlSeals.putAsync(c.id + '.source', { noteId }).catch(err => {
          if (!isDuplicateError(err)) throw err;
        });
      }
      return;
    }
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
    if (controlSeals && await controlSeals.hasAsync(c.id + '.source')) {
      const saved = await controlSeals.getAsync<{ noteId?: unknown }>(c.id + '.source');
      const parsed = Number(saved?.noteId);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        sourceNoteIds.set(c.id, parsed);
        return parsed;
      }
    }
    const path = join(s.receiptDir, refs(c, signingKey).turnRef + '.source');
    if (!controlSeals && existsSync(path)) {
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
      if (!origin) return undefined;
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

  async function makeCheck(c: PreparedChange) {
    const thread = await executor.thread(c.id);
    // Policy grants bind a synthetic thread. There is no GitLab card to edit.
    if (!parent(c, s) && !thread.approvalLocation && thread.root === 0 && thread.id.startsWith('policy:')) return;
    const { projectId, topic, internal } = await checkLocation(c, s, thread.approvalLocation);
    return async () => {
      const sourceNoteId = c.owner.internal ? await resolveSourceNoteId(c) : undefined;
      if (internal && !sourceNoteId) throw Error('AUDIENCE_CHANGED');
      const audience = await client.resolveWriteAudience(projectId, topic, { internal, discussionId: thread.id,
        ...(internal && sourceNoteId ? { sourceNoteId, internalCardOrigin: {
          speakerId: Number(c.owner.speakerId),
          discussionId: c.owner.threadScope.startsWith('discussion/') ? c.owner.threadScope.slice('discussion/'.length) : undefined,
        } } : {}) });
      if (!audience.verified || !matchesAudience(c, audience.level)) {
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
    if (latest.execution === 'confirmed' && s.autoResolveDiscussions && latest.delivery === 'done') {
      await check();
      await checkLocation(c, s, thread.approvalLocation);
      await client.resolveDiscussion(projectId, topic, thread.id, true).catch(err =>
        console.warn('DISCUSSION_RESOLVE_FAILED', thread.id, err instanceof Error ? err.message : 'UNKNOWN'));
    }
    await notifySettled(c, latest, sourceNoteId);
  }

  async function preview(id: string, owner: Partition, check: () => Promise<void>, notifyOrigin = true, sourceNoteId?: number,
    fallbackLocation?: ApprovalLocation) {
    const c = await executor.change(id);
    if (digest(owner) !== digest(c.owner)) throw Error('OWNER_CHANGED');
    const origin = parent(c, s);
    await rememberSourceNoteId(c, sourceNoteId);
    const path = join(s.receiptDir, refs(c, signingKey).turnRef);
    const bound = await executor.bound(id);
    let location = bound ? (await executor.thread(id)).approvalLocation : origin ? undefined : fallbackLocation;
    if (bound && !origin && !location) throw Error('MISSING_APPROVAL_LOCATION');
    if ((restricted(c) || !origin) && !location) {
      await check();
      const description = origin ? '关联来源 #' + origin.iid : '请在下方讨论串核对变更并决定是否批准。';
      if (controlSeals) {
        const routeSealId = c.id + '.route';
        const ensureRoute = async () => {
          let routeState = await controlSeals.hasAsync(routeSealId)
            ? await controlSeals.getAsync<{ state?: string; iid?: number }>(routeSealId)
            : undefined;
          if (routeState?.state === 'ready' && routeState.iid) return routeState;
          let claimed = false;
          if (!routeState) {
            try {
              await controlSeals.putAsync(routeSealId, { state: 'pending' });
              claimed = true;
            } catch (err) {
              if (!isDuplicateError(err)) throw err;
              routeState = await controlSeals.getAsync<{ state?: string; iid?: number }>(routeSealId);
              if (routeState?.state === 'ready' && routeState.iid) return routeState;
              if (routeState?.state !== 'not_sent') throw Error('UNCONFIRMED');
            }
          }
          if (!claimed && routeState?.state === 'not_sent') {
            await controlSeals.putReplaceAsync(routeSealId, { state: 'pending' });
            claimed = true;
          }
          if (!claimed) throw Error('UNCONFIRMED');
          try {
            const issue = await client.createIssue(s.projectId, { title: '受限审批 · ' + c.id,
              description, confidential: true });
            if (!issue.confidential || issue.project_id !== undefined && issue.project_id !== s.projectId) throw Error('WRONG_TOPIC');
            const iid = z.int().positive().parse(issue.iid);
            const ready = { state: 'ready', iid };
            await controlSeals.putReplaceAsync(routeSealId, ready);
            return ready;
          } catch (error) {
            if (error instanceof NotSent) await controlSeals.putReplaceAsync(routeSealId, { state: 'not_sent' });
            throw error;
          }
        };
        const routeState = s.sealBackend?.withLock
          ? await s.sealBackend.withLock(routeSealId + '.lock', ensureRoute)
          : await ensureRoute();
        location = { projectId: s.projectId, topic: { kind: 'issue',
          iid: z.int().positive().parse(routeState?.iid) } };
      } else {
        const route = path + '.route';
        if (!existsSync(route)) {
          writeFileSync(route, '', { flag: 'wx', mode: 0o600, flush: true });
          try {
            const issue = await client.createIssue(s.projectId, { title: '受限审批 · ' + c.id,
              description, confidential: true });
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
    }
    const { projectId, topic, internal } = await checkLocation(c, s, location);
    const claimId = refs(c, signingKey).turnRef + '.attempt';
    const ensureDiscussion = async () => {
      if (await executor.bound(id)) {
        await check();
        return client.getDiscussion(projectId, topic, (await executor.thread(id)).id);
      }
      await check();
      let claimed = false;
      try {
        if (controlSeals) await controlSeals.putAsync(claimId, { projectId, topic, internal });
        else writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
        claimed = true;
      } catch (err) {
        if (!isDuplicateError(err)) throw err;
      }
      if (!claimed) {
        // A lost response may hide a successful POST. Only recover a signed root.
        for (let page = 1; page <= 100; page++) {
          await check();
          const batch = await client.listDiscussions(projectId, topic, page);
          const found = batch.find(d => signedRoot(d.notes[0], c, s));
          if (found || batch.length < 100) return found;
        }
        return;
      }
      try {
        await checkLocation(c, s, location);
        return await client.createDiscussion(projectId, topic, card(c, false), internal);
      } catch (error) {
        if (error instanceof NotSent) {
          if (controlSeals) await controlSeals.retireAsync(claimId);
          else unlinkSync(path);
        }
        throw error;
      }
    };
    const bindDiscussion = async () => {
      const thread = await ensureDiscussion();
      if (!thread || thread.individual_note !== false || !signedRoot(thread.notes[0], c, s)) throw Error('UNCONFIRMED');
      if (!await executor.bound(id)) await executor.bind(id, owner, thread.id, thread.notes[0].id, location);
      if ((await executor.thread(id)).id !== thread.id) throw Error('WRONG_THREAD');
    };
    if (s.sealBackend?.withLock) await s.sealBackend.withLock(claimId + '.lock', bindDiscussion);
    else await bindDiscussion();
    const status = await executor.status(id);
    const pending = status.execution === 'waiting' && !await executor.voted(id);
    await update(c, check, pending ? undefined : status, undefined, scheduled.has(id));
    if (!origin && (restricted(c) || !fallbackLocation)) return 'restricted';
    if (location && origin) {
      const noticeSealId = c.id + '.notice';
      const alreadyNoticed = controlSeals
        ? await controlSeals.hasAsync(noticeSealId)
        : existsSync(path + '.notice');
      if (notifyOrigin && !alreadyNoticed) {
        await check();
        if (controlSeals) {
          await controlSeals.putAsync(noticeSealId, { at: new Date().toISOString() }).catch(err => {
            if (!isDuplicateError(err)) throw err;
          });
        } else {
          writeFileSync(path + '.notice', '', { flag: 'wx', mode: 0o600, flush: true });
        }
        if (s.outbox) {
          await s.outbox.enqueue({
            dedupKey: 'restricted-notice:' + refs(c, signingKey).turnRef,
            permissionDomain: owner.permissionDomain,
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
    if (room.channel !== 'gitlab' || Number(room.projectId) !== projectId || room.threadScope !== 'discussion/' + thread.id ||
        topic.kind + '/' + topic.iid !== room.topic || room.permissionDomain !== c.owner.permissionDomain ||
        !matchesAudience(c, room.audience) ||
        room.internal !== internal) throw Error('WRONG_THREAD');
    await check();
    const raw = JSON.stringify({ id: noteId, speaker: Number(room.speakerId) });
    const rejectedSealId = c.id + '.rejected';
    const rejectedPath = join(s.receiptDir, refs(c, s.signingKey).turnRef + '.rejected');
    const isRejected = async () => controlSeals ? controlSeals.hasAsync(rejectedSealId) : existsSync(rejectedPath);
    if (action === 'reject') {
      const speaker = Number(room.speakerId);
      if (speaker === s.botId || !await client.humanMember(projectId, speaker, s.minApproverAccessLevel)) throw Error('NOT_HUMAN');
      const alreadyVoted = await executor.voted(id);
      const record = { speaker, noteId, alreadyVoted, at: new Date().toISOString() };
      if (controlSeals) {
        if (!await controlSeals.hasAsync(rejectedSealId)) {
          await controlSeals.putAsync(rejectedSealId, record).catch(err => {
            if (!isDuplicateError(err)) throw err;
          });
        }
      } else if (!existsSync(rejectedPath)) {
        writeFileSync(rejectedPath, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
      }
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
    if (approve && await isRejected()) throw Error('ALREADY_REJECTED');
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
      permissionDomain: c.owner.permissionDomain,
      channel: c.owner.channel,
      mode: 'lookup',
      expiresAt: c.expiresAt,
      nextAttemptAt: new Date(Math.min(expires, Date.now() + delays[0])).toISOString(),
    });
  }

  async function close() {
    stopped = true;
    scheduled.clear();
  }
  return {
    preview,
    reply,
    resolveSourceNoteId,
    onReconcileCleanup: (id: string) => { scheduled.delete(id); },
    onReconcileUpdate: async (c: PreparedChange, last: Result, asyncRunning: boolean) => {
      const check = await makeCheck(c);
      if (check) await update(c, check, last, undefined, asyncRunning);
    },
    onReconcileSettled: async (c: PreparedChange, latest: Result) => {
      const check = await makeCheck(c);
      if (!check) return notifySettled(c, latest);
      await settle(c, latest, check);
    },
    close,
  };
}
