import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { assemble, internalNote, NotSent, parseShortCodeReply, rejectReply, lookupReply, signedReply, verifyReply,
  type Classification, type GitLabClient, type Note, type Topic } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { visible, type ApprovalSourceVerifier, type ApprovalLocation, type Authority, type ActionProposal,
  type ExecutionReceipt, type GatewayService, type Partition, type ApprovalThread } from '../../executor/contracts.ts';
import { commitOnce } from '../engine.ts';
import { digest, Seals, type SealBackend, type SealLockLease } from '../../executor/seal.ts';
import type { ArtifactStore } from '../../executor/artifact-store.ts';
export const restrictedProgress = '另有仅限授权成员可见的进展未在此展开。';

interface Settings {
  minApproverAccessLevel?: number;
  autoResolveDiscussions?: boolean;
  onCardSettled?: (proposal: ActionProposal, receipt: ExecutionReceipt, meta?: { sourceNoteId?: number }) => Promise<void>;
  allowedProjectIds?: (projectId: number) => boolean;
  sealBackend?: SealBackend;
  artifactStore?: ArtifactStore;
  artifactDomain?: string;
  client: GitLabClient; projectId: number; botId: number; signingKey: string; permissionDomain: string;
}

function refs(c: ActionProposal, key: string) {
  const ref = (kind: string, data: unknown) => createHmac('sha256', key).update(kind + '\n' + digest(data)).digest('hex');
  return { conversationRef: ref('delivery', c.owner), turnRef: ref('card', c) };
}
const source = z.strictObject({ id: z.int().positive(), speaker: z.int().positive() });

function parent(c: ActionProposal, settings: Settings): Topic | undefined {
  if (c.owner.permissionDomain !== settings.permissionDomain) throw Error('WRONG_TOPIC');
  if (c.owner.channel === 'schedule' || c.owner.channel === 'webhook') return undefined;
  const [kind, iid, extra] = c.owner.topic.split('/');
  if (c.owner.channel !== 'gitlab' || Number(c.owner.projectId) !== settings.projectId &&
      !settings.allowedProjectIds?.(Number(c.owner.projectId)) ||
      extra !== undefined || kind !== 'issue' && kind !== 'mr' || !/^[1-9]\d*$/.test(iid)) throw Error('WRONG_TOPIC');
  return { kind, iid: z.int().positive().parse(Number(iid)) };
}

const restricted = (c: ActionProposal) => !visible(c.level, c.owner.audience);
function matchesAudience(c: ActionProposal, level: Classification) {
  return c.owner.channel !== 'gitlab' || restricted(c)
    ? visible(c.level, level) && visible(c.owner.audience, level) : level === c.owner.audience;
}
function destination(c: ActionProposal, s: Settings, location?: ApprovalLocation) {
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

async function checkLocation(c: ActionProposal, s: Settings, location?: ApprovalLocation) {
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

function signedRoot(n: Note, c: ActionProposal, s: Settings) {
  const internal = c.owner.channel === 'gitlab' && !restricted(c) && c.owner.internal;
  if (n?.author.id !== s.botId || n.system !== false || internalNote(n) !== internal) return;
  const meta = verifyReply(n.body, s.signingKey);
  const { conversationRef, turnRef } = refs(c, s.signingKey);
  if (meta?.conversationRef === conversationRef && meta.turnRef === turnRef) return meta;
}

// Re-read GitLab on every use. A webhook only identifies the source to inspect.
export function gitlabAuthority(settings: Settings): Authority {
  return verifyDecision(settings, parseShortCodeReply);
}

function verifyDecision(settings: Settings, parse: typeof parseShortCodeReply): Authority {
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
    const receipt = (mode === 'redelivery' || parse === lookupReply) && (meta?.status === 'deploying' ||
      meta?.phase === 'sealed' && (meta.status === 'blocked' || meta.status === 'done'));
    if (discussion.id !== thread.id || discussion.individual_note !== false || root.id !== thread.root ||
        !meta || !(receipt || meta.status === 'waiting_approval') ||
        !note || note.author.id !== speaker || note.system !== false ||
        internalNote(note) !== internal || note.created_at !== note.updated_at || id <= root.id ||
        !(Date.parse(note.created_at ?? '') >= (receipt ? thread.boundAt : Math.max(thread.boundAt, Date.parse(meta.time)))) ||
        parse(note.body) !== c.id) throw Error('UNVERIFIED_DECISION');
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
  return { async verify({ proposal, thread, source, mode, challengeDigest }) {
    return { challengeDigest, approved: true, approverId: await verify(proposal, thread, source, mode) };
  } };
}

export function deliveries(s: Settings & { receiptDir: string; cardKey: string;
  onCardSettled: NonNullable<Settings['onCardSettled']> }, gateway: GatewayService) {
  const { client, cardKey, signingKey } = s;
  const sourceNoteIds = new Map<string, number>();
  const controlSeals = s.sealBackend ? new Seals(undefined, signingKey, {
    backend: s.sealBackend, artifactStore: s.artifactStore, artifactDomain: s.artifactDomain,
  }) : undefined;
  async function boundThread(id: string): Promise<ApprovalThread> {
    const thread = await gateway.thread(id);
    if (!thread) throw Error('WRONG_THREAD');
    return thread;
  }
  type Progress = { approvedCount: number; requiredCount: number };
  const isDuplicateError = (err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    const errno = (err as { errno?: number })?.errno;
    return code === 'EEXIST' || code === 'ER_DUP_ENTRY' || errno === 1062;
  };
  const card = (c: ActionProposal, registered: boolean, receipt?: ExecutionReceipt, progress?: Progress, time?: string) =>
    signedReply(receipt && receipt.status !== 'waiting'
      ? renderReceiptCard(c, receipt, cardKey) : renderApprovalCard(c, registered, cardKey, progress), {
      v: 2, ...refs(c, signingKey), phase: receipt && receipt.status !== 'waiting' ? 'sealed' : 'running',
      time: time ?? new Date().toISOString(),
      status: receipt && receipt.status !== 'waiting'
        ? receipt.status === 'confirmed' ? 'done' : 'blocked' : registered ? 'waiting_approval' : 'working',
    }, signingKey);

  async function rememberSourceNoteId(c: ActionProposal, noteId?: number) {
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

  async function resolveSourceNoteId(c: ActionProposal): Promise<number | undefined> {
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
    return undefined;
  }

  async function makeCheck(c: ActionProposal) {
    const thread = await gateway.thread(c.id);
    if (!thread || !thread.root) return;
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

  async function update(c: ActionProposal, check: () => Promise<void>, result?: ExecutionReceipt, progress?: Progress) {
    const { root, id, approvalLocation } = await boundThread(c.id);
    const { projectId, topic, internal } = await checkLocation(c, s, approvalLocation);
    const discussion = await client.getDiscussion(projectId, topic, id);
    const n = discussion.notes[0];
    const meta = signedRoot(n, c, s);
    if (!meta || discussion.id !== id || n.id !== root || discussion.individual_note !== false ||
        discussion.notes.some(item => internalNote(item) !== internal)) throw Error('CARD_CHANGED');
    if (!result && meta.status !== (progress ? 'waiting_approval' : 'working')) return;
    if (meta.status === 'done') return;
    const parts = card(c, true, result, progress, progress ? meta.time : undefined);
    if (meta.status === verifyReply(assemble(parts), signingKey)?.status &&
        n.body.split('\n\n<!-- detent:reply ')[0] === assemble(parts.slice(0, -1))) return;
    await check();
    const verify = await makeCheck(c);
    if (!verify) throw Error('WRONG_THREAD');
    await verify();
    await client.updateNote(projectId, topic, root, parts, internal, id);
    if (result?.status === 'confirmed' && s.autoResolveDiscussions) {
      await verify();
      await client.resolveDiscussion(projectId, topic, id);
    }
  }

  async function preview(id: string, owner: Partition, check: () => Promise<void>, notifyOrigin = true, sourceNoteId?: number,
    fallbackLocation?: ApprovalLocation) {
    const c = await gateway.proposal(id);
    if (digest(owner) !== digest(c.owner)) throw Error('OWNER_CHANGED');
    const origin = parent(c, s);
    await rememberSourceNoteId(c, sourceNoteId);
    const path = join(s.receiptDir, refs(c, signingKey).turnRef);
    const bound = await gateway.bound(id);
    let location = bound ? (await boundThread(id)).approvalLocation : origin ? undefined : fallbackLocation;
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
      if (await gateway.bound(id)) {
        await check();
        return client.getDiscussion(projectId, topic, (await boundThread(id)).id);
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
      if (!await gateway.bound(id)) await gateway.bind(id, owner, thread.id, thread.notes[0].id, location);
      if ((await boundThread(id)).id !== thread.id) throw Error('WRONG_THREAD');
    };
    if (s.sealBackend?.withLock) await s.sealBackend.withLock(claimId + '.lock', bindDiscussion);
    else await bindDiscussion();
    const receipt = await gateway.receipt(id);
    const settled = receipt?.status === 'waiting' ? undefined : receipt;
    if (settled) await s.onCardSettled(c, settled, { sourceNoteId });
    await update(c, check, settled);
    if (location && origin) {
      if (notifyOrigin) {
        await check();
        await client.createNote(Number(owner.projectId), origin, restrictedProgress, owner.internal);
      }
      return 'restricted';
    }
    return !receipt || receipt.status === 'waiting' ? 'waiting_approval'
      : receipt.status === 'confirmed' ? 'done' : 'blocked';
  }

  async function reply(id: string, action: 'approve' | 'reject' | 'inspect', room: Partition, noteId: number, check: () => Promise<void>) {
    const decide = (lease?: SealLockLease) => applyDecision(id, action, room, noteId, check, lease);
    return s.sealBackend?.withLock ? s.sealBackend.withLock(id + '.decision', decide) : decide();
  }

  async function applyDecision(id: string, action: 'approve' | 'reject' | 'inspect', room: Partition,
    noteId: number, check: () => Promise<void>, lease?: SealLockLease) {
    const c = await gateway.proposal(id);
    const thread = await boundThread(id);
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
    const previous = await gateway.receipt(id);
    if (action === 'reject') {
      const speaker = await verifyDecision(s, rejectReply)(c, thread, raw);
      if (!c.eligibleApprovers.includes(speaker)) throw Error('INELIGIBLE');
      const alreadyVoted = await gateway.voted(id);
      if (previous && previous.status !== 'waiting' || alreadyVoted) throw Error('ALREADY_AUTHORIZED');
      if (await isRejected()) return;
      lease?.assertHeld();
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
      await check();
      await client.replyDiscussion(projectId, topic, thread.id,
        signedReply('已记录人工拒绝 `' + c.id + '`（未授权发送，不会执行）。', {
          v: 2, ...refs(c, s.signingKey), phase: 'sealed', status: 'blocked', time: new Date().toISOString(),
        }, s.signingKey), internal);
      return;
    }
    let receipt: ExecutionReceipt;
    if (action === 'inspect') {
      await verifyDecision(s, lookupReply)(c, thread, raw);
      if (previous && previous.status !== 'waiting' && previous.status !== 'unknown' && previous.status !== 'partial') {
        receipt = previous;
      } else {
        if (!previous && !await gateway.voted(id)) throw Error('NO_DECISION');
        receipt = await gateway.reconcile(c.effectId);
      }
    } else if (previous && previous.status !== 'waiting') {
      const approver = await gitlabAuthority(s)(c, thread, raw, 'redelivery');
      if (!c.eligibleApprovers.includes(approver)) throw Error('INELIGIBLE');
      receipt = previous;
    } else {
      if (await isRejected()) throw Error('ALREADY_REJECTED');
      const approver = await gitlabAuthority(s)(c, thread, raw);
      if (!c.eligibleApprovers.includes(approver)) throw Error('INELIGIBLE');
      if (await gateway.voted(id)) {
        receipt = await gateway.reconcile(c.effectId);
      } else {
        lease?.assertHeld();
        const vote = await gateway.authorizeVote(id, raw);
        if (!vote.ready) return update(c, check, undefined, vote);
        await check();
        if (await isRejected()) throw Error('ALREADY_REJECTED');
        lease?.assertHeld();
        receipt = await commitOnce(gateway, c, vote.grantId);
      }
    }
    await s.onCardSettled(c, receipt);
    await update(c, check, receipt);
  }

  return {
    preview,
    reply,
    resolveSourceNoteId,
    async onReconcileUpdate(c: ActionProposal, receipt: ExecutionReceipt) {
      const check = await makeCheck(c);
      if (check) await update(c, check, receipt);
    },
  };
}
