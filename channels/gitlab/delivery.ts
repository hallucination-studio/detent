import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { assemble, internalNote, NotSent, parseApprovalReply, signedReply, verifyReply,
  type Classification, type GitLabClient, type Note, type Topic } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { PROPOSAL_ID_RE, visible, type ApprovalSourceVerifier, type ApprovalLocation, type Authority, type ActionProposal,
  type ExecutionReceipt, type GatewayService, type Partition, type ApprovalThread } from '../../executor/contracts.ts';
import { commitOnce, type SettlementItem } from '../engine.ts';
import { digest, Seals, type SealBackend, type SealLockLease } from '../../executor/seal.ts';
import type { ArtifactStore } from '../../executor/artifact-store.ts';
export const restrictedProgress = '另有仅限授权成员可见的进展未在此展开。';

interface Settings {
  minApproverAccessLevel?: number;
  autoResolveDiscussions?: boolean;
  onCardSettled?: (proposal: ActionProposal, receipt: ExecutionReceipt, meta?: { sourceNoteId?: number }) => Promise<void>;
  onCardRejected?: (proposal: ActionProposal, rejectedBy: string, reason: string | undefined,
    meta?: { sourceNoteId?: number }) => Promise<void>;
  onBatchSettled?: (items: readonly SettlementItem[], meta?: { sourceNoteId?: number }) => Promise<void>;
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
const source = z.strictObject({ id: z.int().positive(), speaker: z.int().positive(),
  proposalId: z.string().regex(PROPOSAL_ID_RE).optional() });
type Decision = 'approve' | 'reject';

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

const isEligibleApprover = (c: ActionProposal, speaker: string) =>
  c.eligibleApprovers.length === 0 || c.eligibleApprovers.includes(speaker);

// Re-read GitLab on every use. A webhook only identifies the source to inspect.
export function gitlabAuthority(settings: Settings): Authority {
  return verifyDecision(settings, 'approve');
}

function verifyDecision(settings: Settings, expectedKind: Decision, reason?: string): Authority {
  return async (c, thread, raw) => {
    const { client, botId } = settings;
    const { id, speaker, proposalId } = source.parse(JSON.parse(raw));
    if (proposalId !== undefined && proposalId !== c.id) throw Error('UNVERIFIED_DECISION');
    const { projectId, topic, internal } = await checkLocation(c, settings, thread.approvalLocation);
    if (speaker === botId || !await client.humanMember(projectId, speaker, settings.minApproverAccessLevel)) throw Error('NOT_HUMAN');
    const audience = await client.resolveWriteAudience(projectId, topic, { internal,
      discussionId: thread.id, sourceNoteId: id, speakerId: speaker });
    if (!audience.verified || !matchesAudience(c, audience.level)) throw Error('WRONG_AUDIENCE');
    const discussion = await client.getDiscussion(projectId, topic, thread.id);
    const note = discussion.notes.find(n => n.id === id) ?? await client.getNote(projectId, topic, id);
    const decision = note && parseApprovalReply(note.body);
    const cardNote = discussion.notes.find(n => n.id === thread.root);
    const meta = cardNote && signedRoot(cardNote, c, settings);
    const expectedNoteableType = topic.kind === 'issue' ? 'Issue' : 'MergeRequest';
    const sameNoteable = !!note && (note.noteable_iid === undefined || note.noteable_iid === topic.iid) &&
      (note.noteable_type === undefined || note.noteable_type === expectedNoteableType) &&
      (note.project_id === undefined || note.project_id === projectId);
    if (discussion.id !== thread.id || discussion.individual_note !== false || !cardNote || !meta ||
        !note || note.id !== id || note.author.id !== speaker || note.system !== false || !sameNoteable ||
        internalNote(note) !== internal || id <= cardNote.id ||
        !decision || decision.kind !== expectedKind ||
        (expectedKind === 'approve' ? decision.reason !== undefined && decision.reason !== c.id : decision.reason !== reason)) throw Error('UNVERIFIED_DECISION');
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

  const rejection = (c: ActionProposal) => signedReply('已记录人工拒绝 `' + c.id + '`（未授权发送，不会执行）。', {
    v: 2, ...refs(c, signingKey), phase: 'sealed', status: 'blocked', time: new Date().toISOString(),
  }, signingKey);

  async function update(c: ActionProposal, check: () => Promise<void>, result?: ExecutionReceipt | 'rejected', progress?: Progress) {
    const { root, id, approvalLocation } = await boundThread(c.id);
    const { projectId, topic, internal } = await checkLocation(c, s, approvalLocation);
    const discussion = await client.getDiscussion(projectId, topic, id);
    const n = discussion.notes.find(item => item.id === root);
    const meta = n && signedRoot(n, c, s);
    if (!n || !meta || discussion.id !== id || discussion.individual_note !== false ||
        discussion.notes.some(item => internalNote(item) !== internal)) throw Error('CARD_CHANGED');
    if (!result && meta.status !== (progress ? 'waiting_approval' : 'working')) return;
    if (meta.status === 'done') return;
    const parts = result === 'rejected' ? rejection(c) : card(c, true, result, progress,
      progress ? meta.time : undefined);
    if (meta.status === verifyReply(assemble(parts), signingKey)?.status &&
        n.body.split('\n\n<!-- detent:reply ')[0] === assemble(parts.slice(0, -1))) return;
    await check();
    const verify = await makeCheck(c);
    if (!verify) throw Error('WRONG_THREAD');
    await verify();
    await client.updateNote(projectId, topic, root, parts, internal, id);
    if (result !== 'rejected' && result?.status === 'confirmed' && s.autoResolveDiscussions) {
      const latest = await client.getDiscussion(projectId, topic, id);
      if (latest.notes.some(item => item.author.id === s.botId && verifyReply(item.body, signingKey)?.phase === 'running')) return;
      await verify();
      await client.resolveDiscussion(projectId, topic, id);
    }
  }

  async function preview(id: string, owner: Partition, check: () => Promise<void>, notifyOrigin = true, sourceNoteId?: number,
    fallbackLocation?: ApprovalLocation, batchDiscussionId?: string):
    Promise<'waiting_approval' | 'restricted' | 'done' | 'blocked'> {
    const c = await gateway.proposal(id);
    if (digest(owner) !== digest(c.owner)) throw Error('OWNER_CHANGED');
    const origin = parent(c, s);
    await rememberSourceNoteId(c, sourceNoteId);
    const path = join(s.receiptDir, refs(c, signingKey).turnRef);
    const existingThread = await gateway.bound(id) ? await boundThread(id) : undefined;
    let location = existingThread ? existingThread.approvalLocation : origin ? undefined : fallbackLocation;
    if (existingThread && !origin && !location) throw Error('MISSING_APPROVAL_LOCATION');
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
    if (batchDiscussionId && (location || restricted(c))) throw Error('WRONG_THREAD');
    const claimId = refs(c, signingKey).turnRef + '.attempt';
    const ensureDiscussion = async () => {
      const current = await gateway.bound(id) ? await boundThread(id) : undefined;
      if (current) {
        await check();
        return client.getDiscussion(projectId, topic, current.id);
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
        if (batchDiscussionId) return client.getDiscussion(projectId, topic, batchDiscussionId);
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
        const parts = card(c, false);
        if (batchDiscussionId) {
          await check();
          const note = await client.replyDiscussion(projectId, topic, batchDiscussionId, parts, internal);
          return { id: batchDiscussionId, individual_note: false, notes: [note] };
        }
        return await client.createDiscussion(projectId, topic, parts, internal);
      } catch (error) {
        if (error instanceof NotSent) {
          if (controlSeals) await controlSeals.retireAsync(claimId);
          else unlinkSync(path);
        }
        else if (batchDiscussionId) {
          await check();
          return client.getDiscussion(projectId, topic, batchDiscussionId);
        }
        throw error;
      }
    };
    const bindDiscussion = async () => {
      const thread = await ensureDiscussion();
      if (!thread || thread.individual_note !== false || batchDiscussionId && thread.id !== batchDiscussionId)
        throw Error('UNCONFIRMED');
      const note = thread.notes.find(n => signedRoot(n, c, s));
      if (!note) throw Error('UNCONFIRMED');
      if (!await gateway.bound(id)) await gateway.bind(id, owner, thread.id, note.id, location);
      const binding = await boundThread(id);
      if (binding.id !== thread.id || binding.root !== note.id) throw Error('WRONG_THREAD');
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

  async function previewBatch(items: readonly { proposalId: string }[], owner: Partition,
    check: () => Promise<void>, sourceNoteId?: number) {
    if (items.length === 1) return [await preview(items[0].proposalId, owner, check, true, sourceNoteId)];
    const statuses: Awaited<ReturnType<typeof preview>>[] = [];
    const shared: ActionProposal[] = [];
    let discussionId: string | undefined;
    const checkShared = async () => {
      await check();
      const verify = await makeCheck(shared[0]);
      if (!verify) throw Error('WRONG_THREAD');
      await verify();
    };
    for (const { proposalId } of items) {
      const c = await gateway.proposal(proposalId);
      const joinBatch = !restricted(c) && !!parent(c, s);
      const target = joinBatch ? discussionId : undefined;
      statuses.push(await preview(proposalId, owner, target ? checkShared : check, false, sourceNoteId, undefined, target));
      if (joinBatch) {
        discussionId ??= (await boundThread(proposalId)).id;
        shared.push(c);
      }
    }
    if (discussionId && shared.length > 1) {
      const { projectId, topic, internal } = destination(shared[0], s);
      const ids = shared.map(c => c.id);
      const { conversationRef } = refs(shared[0], signingKey);
      const turnRef = digest([conversationRef, discussionId, ids]);
      await checkShared();
      const discussion = await client.getDiscussion(projectId, topic, discussionId);
      if (discussion.id !== discussionId || discussion.individual_note !== false) throw Error('WRONG_THREAD');
      if (!discussion.notes.some(n => n.author.id === s.botId && verifyReply(n.body, signingKey)?.turnRef === turnRef)) {
        const footer = signedReply('可在本讨论串直接回复「同意」或「拒绝：原因」统一处理以上待审批事项。', {
          v: 2, conversationRef, turnRef, phase: 'sealed', status: 'done', time: new Date().toISOString(),
        }, signingKey);
        await checkShared();
        await client.replyDiscussion(projectId, topic, discussionId, footer, internal);
      }
    }
    return statuses;
  }

  const isRejected = async (c: ActionProposal) => {
    const rejectedSealId = c.id + '.rejected';
    const rejectedPath = join(s.receiptDir, refs(c, s.signingKey).turnRef + '.rejected');
    return controlSeals ? controlSeals.hasAsync(rejectedSealId) : existsSync(rejectedPath);
  };

  async function selectProposals(candidateIds: readonly string[], room: Partition, noteId: number,
    sourceNote?: Note): Promise<string[]> {
    if (room.channel !== 'gitlab') return [];
    const [kind, rawIid] = room.topic.split('/');
    if (kind !== 'issue' && kind !== 'mr') return [];
    const roomTopic: Topic = { kind, iid: z.int().positive().parse(Number(rawIid)) };
    const noteDiscussionId = room.threadScope.startsWith('discussion/')
      ? room.threadScope.slice('discussion/'.length) : undefined;
    const sameDiscussion: string[] = [];
    const sameRoom: string[] = [];
    let fetchedNote = sourceNote;
    for (const id of new Set(candidateIds)) {
      let c: ActionProposal;
      try { c = await gateway.proposal(id); } catch { continue; }
      const thread = await gateway.thread(id);
      if (!thread?.root || c.id !== id || noteId <= thread.root ||
          !isEligibleApprover(c, 'gitlab:' + room.speakerId) || !(Date.parse(c.expiresAt) > Date.now())) continue;
      const receipt = await gateway.receipt(id);
      if (receipt && receipt.status !== 'waiting') continue;
      if (await gateway.voted(id)) continue;
      if (await isRejected(c)) continue;
      let dest: ReturnType<typeof destination>;
      try { dest = await checkLocation(c, s, thread.approvalLocation); } catch { continue; }
      const { projectId, topic, internal } = dest;
      if (Number(room.projectId) !== projectId || room.topic !== topic.kind + '/' + topic.iid ||
          room.permissionDomain !== c.owner.permissionDomain || !matchesAudience(c, room.audience) ||
          room.internal !== internal) continue;
      const discussion = await client.getDiscussion(projectId, topic, thread.id);
      if (discussion.id !== thread.id || discussion.individual_note !== false) continue;
      const cardNote = discussion.notes.find(n => n.id === thread.root);
      if (!cardNote || !signedRoot(cardNote, c, s)) continue;
      const note = discussion.notes.find(n => n.id === noteId) ??
        (fetchedNote ??= await client.getNote(projectId, roomTopic, noteId).catch(() => undefined));
      if (!note || note.id !== noteId || note.author.id !== Number(room.speakerId) || note.system !== false ||
          internalNote(note) !== internal) continue;
      const decision = parseApprovalReply(note.body);
      if (!decision || decision.kind === 'approve' && decision.reason && decision.reason !== id) continue;
      if (noteDiscussionId && thread.id === noteDiscussionId) sameDiscussion.push(id);
      else if (room.threadScope === 'timeline') sameRoom.push(id);
    }
    return sameDiscussion.length ? sameDiscussion : sameRoom.length === 1 ? sameRoom : [];
  }

  async function decisionContext(id: string, room: Partition, noteId: number) {
    const c = await gateway.proposal(id);
    const thread = await boundThread(id);
    const { projectId, topic, internal } = await checkLocation(c, s, thread.approvalLocation);
    if (c.id !== id || room.channel !== 'gitlab' || Number(room.projectId) !== projectId ||
        room.threadScope !== 'timeline' && room.threadScope !== 'discussion/' + thread.id ||
        topic.kind + '/' + topic.iid !== room.topic ||
        room.permissionDomain !== c.owner.permissionDomain || !matchesAudience(c, room.audience) ||
        room.internal !== internal) throw Error('WRONG_THREAD');
    const raw = JSON.stringify({ id: noteId, speaker: Number(room.speakerId) });
    return { c, thread, projectId, topic, internal, raw };
  }

  type Present = () => Promise<void>;
  async function reply(id: string, action: Decision, room: Partition, noteId: number, check: () => Promise<void>,
    reason?: string, deferSettlement = false, isBatch = false, presentations?: Present[]) {
    const decide = (lease?: SealLockLease) =>
      applyDecision(id, action, room, noteId, check, reason, deferSettlement, isBatch, presentations, lease);
    return s.sealBackend?.withLock ? s.sealBackend.withLock(id + '.decision', decide) : decide();
  }

  async function applyDecision(id: string, action: Decision, room: Partition, noteId: number, check: () => Promise<void>,
    reason: string | undefined, deferSettlement: boolean, isBatch: boolean, presentations?: Present[],
    lease?: SealLockLease): Promise<SettlementItem | undefined> {
    const { c, thread, projectId, topic, internal, raw } = await decisionContext(id, room, noteId);
    await check();
    const rejectedSealId = c.id + '.rejected';
    const rejectedPath = join(s.receiptDir, refs(c, s.signingKey).turnRef + '.rejected');
    const previous = await gateway.receipt(id);
    if (action === 'reject') {
      const duplicate = await isRejected(c);
      const speaker = await verifyDecision(s, 'reject', reason)(c, thread, raw, duplicate ? 'redelivery' : undefined);
      if (!isEligibleApprover(c, speaker)) throw Error('INELIGIBLE');
      const alreadyVoted = await gateway.voted(id);
      if (previous && previous.status !== 'waiting' || alreadyVoted) throw Error('ALREADY_AUTHORIZED');
      if (duplicate) { await update(c, check, 'rejected'); return; }
      lease?.assertHeld();
      if (reason !== undefined) await gateway.rejectVote(id, speaker, reason);
      else await gateway.rejectVote(id, speaker);
      if (!deferSettlement) await s.onCardRejected?.(c, speaker, reason);
      const record = { speaker, noteId, reason, alreadyVoted, at: new Date().toISOString() };
      if (controlSeals) {
        if (!await controlSeals.hasAsync(rejectedSealId)) {
          await controlSeals.putAsync(rejectedSealId, record).catch(err => {
            if (!isDuplicateError(err)) throw err;
          });
        }
      } else if (!existsSync(rejectedPath)) {
        writeFileSync(rejectedPath, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
      }
      const present = async () => {
        await update(c, check, 'rejected');
        await check();
        await client.replyDiscussion(projectId, topic, thread.id, rejection(c), internal);
      };
      if (presentations) presentations.push(present);
      else await present();
      return { proposal: c, rejection: { rejectedBy: speaker, ...(reason ? { reason } : {}), rejectedAt: record.at } };
    }
    let receipt: ExecutionReceipt;
    if (previous && previous.status !== 'waiting') {
      const approver = await gitlabAuthority(s)(c, thread, raw, 'redelivery');
      if (!isEligibleApprover(c, approver)) throw Error('INELIGIBLE');
      receipt = previous;
    } else {
      if (await isRejected(c)) throw Error('ALREADY_REJECTED');
      const approver = await gitlabAuthority(s)(c, thread, raw);
      if (!isEligibleApprover(c, approver)) throw Error('INELIGIBLE');
      if (await gateway.voted(id)) {
        receipt = await gateway.reconcile(c.effectId);
      } else {
        lease?.assertHeld();
        try {
          const vote = await gateway.authorizeVote(id, raw);
          if (!vote.ready) { await update(c, check, undefined, vote); return; }
          await check();
          if (await isRejected(c)) throw Error('ALREADY_REJECTED');
          lease?.assertHeld();
          receipt = await commitOnce(gateway, c, vote.grantId);
        } catch (error) {
          if (!(error instanceof Error) || !['PROTECTION_HELD', 'STALE_PROTECTION_EPOCH'].includes(error.message)) throw error;
          // A lost notice response must never requeue the refused vote.
          try {
            const { conversationRef } = refs(c, signingKey);
            const turnRef = digest([conversationRef, thread.id, c.id, 'held', noteId]);
            await check();
            const discussion = await client.getDiscussion(projectId, topic, thread.id);
            if (discussion.id !== thread.id || discussion.individual_note !== false) throw Error('WRONG_THREAD');
            if (!discussion.notes.some(n => n.author.id === s.botId && verifyReply(n.body, signingKey)?.turnRef === turnRef)) {
              const notice = signedReply('`' + c.id + '` 当前处于保护止血冻结（`PROTECTION_HELD`），本次审批未签发授权、未执行发送。', {
                v: 2, conversationRef, turnRef, phase: 'sealed', status: 'blocked', time: new Date().toISOString(),
              }, signingKey);
              await check();
              lease?.assertHeld();
              await client.replyDiscussion(projectId, topic, thread.id, notice, internal);
            }
          } catch { console.warn('HELD_NOTICE_UNCONFIRMED', id); }
          throw error;
        }
      }
    }
    if (!deferSettlement) await s.onCardSettled(c, receipt);
    if (presentations) presentations.push(() => update(c, check, receipt));
    else await update(c, check, receipt);
    if (receipt.status === 'waiting' || isBatch && previous && previous.status === receipt.status &&
        previous.appliedCount === receipt.appliedCount && previous.outputDigest === receipt.outputDigest) return;
    return { proposal: c, receipt };
  }

  async function batchReply(proposalIds: readonly string[], action: Decision, room: Partition, noteId: number,
    check: () => Promise<void>, reason?: string) {
    if (proposalIds.length < 2 || proposalIds.length > 16 || new Set(proposalIds).size !== proposalIds.length)
      throw Error('UNVERIFIED_DECISION');
    await check();
    for (const id of proposalIds) {
      const { c, thread, raw } = await decisionContext(id, room, noteId);
      const speaker = await verifyDecision(s, action, reason)(c, thread, raw, 'redelivery');
      if (!isEligibleApprover(c, speaker)) throw Error('INELIGIBLE');
    }
    const settled: SettlementItem[] = [];
    const presentations: Present[] = [];
    try {
      for (const id of proposalIds) {
        const item = await reply(id, action, room, noteId, check, reason, true, true, presentations);
        if (item) settled.push(item);
      }
    } finally {
      if (settled.length) {
        const sameCase = new Set(settled.map(({ proposal: { owner: o } }) =>
          digest([o.channel, o.permissionDomain, o.projectId, o.topic, o.threadScope, o.audience, o.internal]))).size === 1;
        if (s.onBatchSettled && sameCase) await s.onBatchSettled(settled);
        else for (const { proposal, receipt, rejection } of settled) {
          if (receipt) await s.onCardSettled(proposal, receipt);
          else if (rejection) await s.onCardRejected?.(proposal, rejection.rejectedBy, rejection.reason);
        }
      }
      let presentError: unknown;
      for (const present of presentations) {
        try { await present(); }
        catch (err) { presentError ??= err; }
      }
      if (presentError !== undefined) throw presentError;
    }
  }

  return {
    preview,
    previewBatch,
    selectProposals,
    reply,
    batchReply,
    resolveSourceNoteId,
    async onReconcileUpdate(c: ActionProposal, receipt: ExecutionReceipt) {
      const check = await makeCheck(c);
      if (check) await update(c, check, receipt);
    },
  };
}
