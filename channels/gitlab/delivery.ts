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
async function checkLocation(c: ActionProposal, s: Settings, location?: ApprovalLocation) {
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
  const target: Topic = { kind, iid: z.int().positive().parse(Number(location.topic.iid)) };
  const issue = kind === 'issue' ? await s.client.getIssue(projectId, target.iid) : undefined;
  const item = issue ?? await s.client.getMergeRequest(projectId, target.iid);
  const audience = await s.client.resolveWriteAudience(projectId, target);
  if (item.iid !== target.iid || item.project_id !== undefined && item.project_id !== projectId ||
      (restricted(c) || c.owner.audience === 'restricted') && issue?.confidential !== true ||
      !audience.verified || !matchesAudience(c, audience.level)) throw Error('WRONG_AUDIENCE');
  return { projectId, topic: target, internal: false };
}

type Destination = Awaited<ReturnType<typeof checkLocation>>;
function matchesRoom(c: ActionProposal, thread: ApprovalThread, room: Partition, dest: Destination) {
  return room.channel === 'gitlab' && Number(room.projectId) === dest.projectId &&
    (room.threadScope === 'timeline' || room.threadScope === 'discussion/' + thread.id) &&
    room.topic === dest.topic.kind + '/' + dest.topic.iid && room.permissionDomain === c.owner.permissionDomain &&
    matchesAudience(c, room.audience) && room.internal === dest.internal;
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

function readDecision(c: ActionProposal, s: Settings, dest: Destination, thread: ApprovalThread,
  discussion: Awaited<ReturnType<GitLabClient['getDiscussion']>>, note: Note | undefined, id: number, speaker: number) {
  const { projectId, topic, internal } = dest;
  const card = discussion.notes.find(n => n.id === thread.root);
  if (discussion.id !== thread.id || discussion.individual_note !== false || !card || !signedRoot(card, c, s) ||
      !note || note.id !== id || id <= card.id || note.author.id !== speaker || note.system !== false ||
      internalNote(note) !== internal || note.noteable_iid !== undefined && note.noteable_iid !== topic.iid ||
      note.noteable_type !== undefined && note.noteable_type !== (topic.kind === 'issue' ? 'Issue' : 'MergeRequest') ||
      note.project_id !== undefined && note.project_id !== projectId) return;
  const decision = parseApprovalReply(note.body);
  if (decision?.kind === 'approve' && decision.reason !== undefined && decision.reason !== c.id) return;
  return decision;
}

// Selection is only a hint. Re-read the card and human response for each vote.
async function verifyDecision(s: Settings, c: ActionProposal, thread: ApprovalThread, raw: string,
  action: Decision, reason?: string, room?: Partition) {
  const { id, speaker, proposalId } = source.parse(JSON.parse(raw));
  if (proposalId !== undefined && proposalId !== c.id) throw Error('UNVERIFIED_DECISION');
  const dest = await checkLocation(c, s, thread.approvalLocation);
  if (room && !matchesRoom(c, thread, room, dest)) throw Error('WRONG_THREAD');
  const { projectId, topic, internal } = dest;
  if (speaker === s.botId || !await s.client.humanMember(projectId, speaker, s.minApproverAccessLevel)) throw Error('NOT_HUMAN');
  const discussion = await s.client.getDiscussion(projectId, topic, thread.id);
  const reply = discussion.notes.find(n => n.id === id);
  const note = reply ?? await s.client.getNote(projectId, topic, id);
  const decision = readDecision(c, s, dest, thread, discussion, note, id, speaker);
  if (!decision || decision.kind !== action || action === 'reject' && decision.reason !== reason ||
      !reply && (note.type || room && room.threadScope !== 'timeline')) throw Error('UNVERIFIED_DECISION');
  const audience = await s.client.resolveWriteAudience(projectId, topic, { internal,
    discussionId: reply ? thread.id : undefined, sourceNoteId: id, speakerId: speaker });
  if (!audience.verified || !matchesAudience(c, audience.level)) throw Error('WRONG_AUDIENCE');
  return { ...dest, speaker: 'gitlab:' + speaker };
}

export function gitlabAuthority(s: Settings): Authority {
  return async (c, thread, raw) => (await verifyDecision(s, c, thread, raw, 'approve')).speaker;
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
  const seals = s.sealBackend && new Seals(undefined, signingKey, { backend: s.sealBackend });
  const pathFor = (c: ActionProposal) => join(s.receiptDir, refs(c, signingKey).turnRef);
  const locked = <T>(key: string, run: (lease?: SealLockLease) => Promise<T>) =>
    s.sealBackend?.withLock ? s.sealBackend.withLock(key, run) : run();
  async function claim(key: string, data: unknown, path: string, body = '') {
    try {
      if (seals) await seals.putAsync(key, data);
      else writeFileSync(path, body, { flag: 'wx', mode: 0o600, flush: true });
      return true;
    } catch (err) {
      const { code, errno } = err as NodeJS.ErrnoException;
      if (code === 'EEXIST' || code === 'ER_DUP_ENTRY' || errno === 1062) return false;
      throw err;
    }
  }
  async function boundThread(id: string): Promise<ApprovalThread> {
    const thread = await gateway.thread(id);
    if (!thread) throw Error('WRONG_THREAD');
    return thread;
  }
  type Progress = { approvedCount: number; requiredCount: number };
  const card = (c: ActionProposal, registered: boolean, receipt?: ExecutionReceipt, progress?: Progress, time?: string) =>
    signedReply(receipt && receipt.status !== 'waiting'
      ? renderReceiptCard(c, receipt, cardKey) : renderApprovalCard(c, registered, cardKey, progress), {
      v: 2, ...refs(c, signingKey), phase: receipt && receipt.status !== 'waiting' ? 'sealed' : 'running',
      time: time ?? new Date().toISOString(),
      status: receipt && receipt.status !== 'waiting'
        ? receipt.status === 'confirmed' ? 'done' : 'blocked' : registered ? 'waiting_approval' : 'working',
    }, signingKey);

  async function resolveSourceNoteId(c: ActionProposal) {
    const key = c.id + '.source', path = pathFor(c) + '.source';
    const value = seals ? await seals.hasAsync(key) && (await seals.getAsync<{ noteId: number }>(key)).noteId
      : existsSync(path) && readFileSync(path, 'utf8');
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }

  async function verifyCardAudience(c: ActionProposal, thread: ApprovalThread) {
    const { projectId, topic, internal } = await checkLocation(c, s, thread.approvalLocation);
    const sourceNoteId = c.owner.internal ? await resolveSourceNoteId(c) : undefined;
    if (internal && !sourceNoteId) throw Error('AUDIENCE_CHANGED');
    const audience = await client.resolveWriteAudience(projectId, topic, { internal, discussionId: thread.id,
      ...(internal && sourceNoteId ? { sourceNoteId, internalCardOrigin: {
        speakerId: Number(c.owner.speakerId),
        discussionId: c.owner.threadScope.startsWith('discussion/') ? c.owner.threadScope.slice('discussion/'.length) : undefined,
      } } : {}) });
    if (!audience.verified || !matchesAudience(c, audience.level)) throw Error('AUDIENCE_CHANGED');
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
    const verify = async () => {
      const current = await boundThread(c.id);
      if (current.id !== id || current.root !== root) throw Error('WRONG_THREAD');
      await verifyCardAudience(c, current);
    };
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
    const path = pathFor(c);
    if (sourceNoteId && Number.isSafeInteger(sourceNoteId) && sourceNoteId > 0)
      await claim(id + '.source', { noteId: sourceNoteId }, path + '.source', String(sourceNoteId));
    const existingThread = await gateway.bound(id) ? await boundThread(id) : undefined;
    let location = existingThread ? existingThread.approvalLocation : origin ? undefined : fallbackLocation;
    if (existingThread && !origin && !location) throw Error('MISSING_APPROVAL_LOCATION');
    if ((restricted(c) || !origin) && !location) {
      await check();
      const description = origin ? '关联来源 #' + origin.iid : '请在下方讨论串核对变更并决定是否批准。';
      const key = id + '.route', route = path + '.route';
      const iid = await locked(key + '.lock', async lease => {
        if (!await claim(key, { state: 'pending' }, route)) {
          if (!seals) return z.int().positive().parse(Number(readFileSync(route, 'utf8')));
          const saved = await seals.getAsync<{ state: string; iid?: number }>(key);
          if (saved.state === 'ready') return z.int().positive().parse(saved.iid);
          if (saved.state !== 'not_sent' || !s.sealBackend?.withLock) throw Error('UNCONFIRMED');
          await seals.putReplaceAsync(key, { state: 'pending' });
        }
        try {
          lease?.assertHeld();
          const issue = await client.createIssue(s.projectId, { title: '受限审批 · ' + id, description, confidential: true });
          if (!issue.confidential || issue.project_id !== undefined && issue.project_id !== s.projectId) throw Error('WRONG_TOPIC');
          const iid = z.int().positive().parse(issue.iid);
          if (seals) await seals.putReplaceAsync(key, { state: 'ready', iid });
          else writeFileSync(route, String(iid), { mode: 0o600, flush: true });
          return iid;
        } catch (error) {
          if (error instanceof NotSent) {
            if (seals) await seals.putReplaceAsync(key, { state: 'not_sent' });
            else unlinkSync(route);
          }
          throw error;
        }
      });
      location = { projectId: s.projectId, topic: { kind: 'issue', iid } };
    }
    const { projectId, topic, internal } = await checkLocation(c, s, location);
    if (batchDiscussionId && (location || restricted(c))) throw Error('WRONG_THREAD');
    const claimId = refs(c, signingKey).turnRef + '.attempt';
    const ensureDiscussion = async () => {
      const current = await gateway.bound(id) ? await boundThread(id) : undefined;
      await check();
      if (current) return client.getDiscussion(projectId, topic, current.id);
      if (!await claim(claimId, { projectId, topic, internal }, path)) {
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
          if (seals) await seals.retireAsync(claimId);
          else unlinkSync(path);
        }
        else if (batchDiscussionId) {
          await check();
          return client.getDiscussion(projectId, topic, batchDiscussionId);
        }
        throw error;
      }
    };
    await locked(claimId + '.lock', async () => {
      const thread = await ensureDiscussion();
      if (!thread || thread.individual_note !== false || batchDiscussionId && thread.id !== batchDiscussionId)
        throw Error('UNCONFIRMED');
      const note = thread.notes.find(n => signedRoot(n, c, s));
      if (!note) throw Error('UNCONFIRMED');
      if (!await gateway.bound(id)) await gateway.bind(id, owner, thread.id, note.id, location);
      const binding = await boundThread(id);
      if (binding.id !== thread.id || binding.root !== note.id) throw Error('WRONG_THREAD');
    });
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
      await verifyCardAudience(shared[0], await boundThread(shared[0].id));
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
      const { projectId, topic, internal } = await checkLocation(shared[0], s);
      await notice(shared[0], { projectId, topic, internal }, discussionId, shared.map(c => c.id), check);
    }
    return statuses;
  }

  async function notice(c: ActionProposal, dest: Destination, discussionId: string, ids: string[], check: Present,
    heldNoteId?: number, lease?: SealLockLease) {
    const { projectId, topic, internal } = dest;
    const { conversationRef } = refs(c, signingKey);
    const turnRef = digest([conversationRef, discussionId, ...(heldNoteId ? [c.id, 'held', heldNoteId] : [ids])]);
    await check();
    const discussion = await client.getDiscussion(projectId, topic, discussionId);
    if (discussion.id !== discussionId || discussion.individual_note !== false ||
        discussion.notes.some(n => internalNote(n) !== internal)) throw Error('WRONG_THREAD');
    if (discussion.notes.some(n => n.author.id === s.botId && verifyReply(n.body, signingKey)?.turnRef === turnRef)) return;
    const body = heldNoteId ? '`' + c.id + '` 当前处于保护止血冻结（`PROTECTION_HELD`），本次审批未签发授权、未执行发送。'
      : '可在本讨论串直接回复「同意」或「拒绝：原因」统一处理以上待审批事项。';
    const parts = signedReply(body, { v: 2, conversationRef, turnRef, phase: 'sealed',
      status: heldNoteId ? 'blocked' : 'done', time: new Date().toISOString() }, signingKey);
    await check();
    lease?.assertHeld();
    await client.replyDiscussion(projectId, topic, discussionId, parts, internal);
  }

  const isRejected = (c: ActionProposal) => seals ? seals.hasAsync(c.id + '.rejected') : existsSync(pathFor(c) + '.rejected');

  async function selectProposals(candidateIds: readonly string[], room: Partition, noteId: number, sourceNote?: Note) {
    const selected: string[] = [];
    const speaker = Number(room.speakerId);
    if (room.channel !== 'gitlab' || speaker === s.botId) return selected;
    const timeline = room.threadScope === 'timeline';
    const discussions = new Map<string, Awaited<ReturnType<GitLabClient['getDiscussion']>>>();
    for (const id of new Set(candidateIds)) {
      let c: ActionProposal;
      try { c = await gateway.proposal(id); } catch { continue; }
      const thread = await gateway.thread(id);
      if (!thread?.root || c.id !== id || noteId <= thread.root ||
          !isEligibleApprover(c, 'gitlab:' + room.speakerId) || !(Date.parse(c.expiresAt) > Date.now())) continue;
      const receipt = await gateway.receipt(id);
      if (receipt && receipt.status !== 'waiting' || await gateway.voted(id) || await isRejected(c)) continue;
      let dest: Destination;
      try { dest = await checkLocation(c, s, thread.approvalLocation); } catch { continue; }
      if (!matchesRoom(c, thread, room, dest)) continue;
      const { projectId, topic } = dest;
      const discussion = discussions.get(thread.id) ?? await client.getDiscussion(projectId, topic, thread.id);
      discussions.set(thread.id, discussion);
      let note = discussion.notes.find(n => n.id === noteId);
      if (!note && timeline) {
        sourceNote ??= await client.getNote(projectId, topic, noteId).catch(() => undefined);
        if (!sourceNote?.type) note = sourceNote;
      }
      if (readDecision(c, s, dest, thread, discussion, note, noteId, speaker)) selected.push(id);
    }
    return timeline && selected.length !== 1 ? [] : selected;
  }

  type Present = () => Promise<void>;
  async function verified(id: string, action: Decision, room: Partition, noteId: number, reason?: string) {
    const c = await gateway.proposal(id), thread = await boundThread(id);
    if (c.id !== id) throw Error('WRONG_THREAD');
    const raw = JSON.stringify({ id: noteId, speaker: Number(room.speakerId) });
    const dest = await verifyDecision(s, c, thread, raw, action, reason, room);
    if (!isEligibleApprover(c, dest.speaker)) throw Error('INELIGIBLE');
    return { c, thread, raw, dest };
  }

  async function reply(id: string, action: Decision, room: Partition, noteId: number, check: Present,
    reason?: string, deferSettlement = false, isBatch = false, presentations?: Present[]) {
    return locked(id + '.decision', async (lease): Promise<SettlementItem | undefined> => {
      await check();
      const { c, thread, raw, dest } = await verified(id, action, room, noteId, reason);
      const { speaker, projectId, topic, internal } = dest;
      const present = async (fn: Present) => { if (presentations) presentations.push(fn); else await fn(); };
      const previous = await gateway.receipt(id);
      if (action === 'reject') {
        const alreadyVoted = await gateway.voted(id);
        if (previous && previous.status !== 'waiting' || alreadyVoted) throw Error('ALREADY_AUTHORIZED');
        if (await isRejected(c)) { await update(c, check, 'rejected'); return; }
        lease?.assertHeld();
        if (reason !== undefined) await gateway.rejectVote(id, speaker, reason);
        else await gateway.rejectVote(id, speaker);
        if (!deferSettlement) await s.onCardRejected?.(c, speaker, reason);
        const record = { speaker, noteId, reason, alreadyVoted, at: new Date().toISOString() };
        await claim(id + '.rejected', record, pathFor(c) + '.rejected', JSON.stringify(record));
        await present(async () => {
          await update(c, check, 'rejected');
          await check();
          await verifyCardAudience(c, thread);
          await client.replyDiscussion(projectId, topic, thread.id, rejection(c), internal);
        });
        return { proposal: c, rejection: { rejectedBy: speaker, ...(reason ? { reason } : {}), rejectedAt: record.at } };
      }
      let receipt: ExecutionReceipt;
      if (previous && previous.status !== 'waiting') {
        receipt = previous;
      } else {
        if (await isRejected(c)) throw Error('ALREADY_REJECTED');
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
            await notice(c, dest, thread.id, [], check, noteId, lease).catch(() => console.warn('HELD_NOTICE_UNCONFIRMED', id));
            throw error;
          }
        }
      }
      if (!deferSettlement) await s.onCardSettled(c, receipt);
      await present(() => update(c, check, receipt));
      if (receipt.status === 'waiting' || isBatch && previous && previous.status === receipt.status &&
          previous.appliedCount === receipt.appliedCount && previous.outputDigest === receipt.outputDigest) return;
      return { proposal: c, receipt };
    });
  }

  async function batchReply(proposalIds: readonly string[], action: Decision, room: Partition, noteId: number,
    check: () => Promise<void>, reason?: string) {
    if (proposalIds.length < 2 || proposalIds.length > 16 || new Set(proposalIds).size !== proposalIds.length)
      throw Error('UNVERIFIED_DECISION');
    await check();
    for (const id of proposalIds) await verified(id, action, room, noteId, reason);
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
      const thread = await gateway.thread(c.id);
      if (thread?.root) await update(c, () => verifyCardAudience(c, thread), receipt);
    },
  };
}
