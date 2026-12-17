import { createHmac } from 'node:crypto';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { assemble, internalNote, NotSent, parseShortCodeReply, signedReply, verifyReply,
  type GitLabClient, type Note, type Topic } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import type { Authority, PreparedChange, Result } from '../../executor/change.ts';
import type { ExecutorService } from '../../executor/service.ts';
import { digest } from '../../executor/seal.ts';
import type { Partition } from '../colleague.ts';
import { decide, reconcile } from '../executor.ts';

interface Settings {
  client: GitLabClient; projectId: number; botId: number; signingKey: string; permissionDomain: string;
}
function refs(c: PreparedChange, key: string) {
  const ref = (kind: string, data: unknown) => createHmac('sha256', key).update(kind + '\n' + digest(data)).digest('hex');
  return { conversationRef: ref('delivery', c.owner), turnRef: ref('card', c) };
}
const source = z.strictObject({ id: z.int().positive(), speaker: z.int().positive() });

function parent(c: PreparedChange, settings: Settings): Topic {
  const [kind, iid] = c.owner.topic.split('/');
  if (c.owner.channel !== 'gitlab' || c.owner.projectId !== settings.projectId ||
      c.owner.permissionDomain !== settings.permissionDomain || kind !== 'issue' && kind !== 'mr') throw Error('WRONG_TOPIC');
  return { kind, iid: Number(iid) };
}

function signedRoot(n: Note, c: PreparedChange, s: Settings) {
  if (n?.author.id !== s.botId || n.system !== false || internalNote(n) !== c.owner.internal) return;
  const meta = verifyReply(n.body, s.signingKey);
  const { conversationRef, turnRef } = refs(c, s.signingKey);
  if (meta?.conversationRef === conversationRef && meta.turnRef === turnRef) return meta;
}

// Re-read GitLab on every use. A webhook only identifies the source to inspect.
export function gitlabAuthority(settings: Settings): Authority {
  return async (c, thread, raw, mode) => {
    const { client, projectId, botId } = settings;
    const { id, speaker } = source.parse(JSON.parse(raw));
    const topic = parent(c, settings);
    if (speaker === botId || !await client.humanMember(projectId, speaker)) throw Error('NOT_HUMAN');
    const audience = await client.resolveWriteAudience(projectId, topic, { internal: c.owner.internal,
      discussionId: thread.id, sourceNoteId: id, speakerId: speaker });
    if (!audience.verified || audience.level !== c.owner.audience) throw Error('WRONG_AUDIENCE');
    const discussion = await client.getDiscussion(projectId, topic, thread.id);
    const note = discussion.notes.find(n => n.id === id);
    const root = discussion.notes[0];
    const meta = signedRoot(root, c, settings);
    // A sealed receipt replaces the original preview and carries a later timestamp.
    const receipt = mode === 'redelivery' && meta?.phase === 'sealed' &&
      (meta.status === 'blocked' || meta.status === 'done');
    if (discussion.id !== thread.id || discussion.individual_note !== false || root.id !== thread.root ||
        !meta || !(receipt || meta.status === 'waiting_approval' || c.condition && meta.status === 'deploying') ||
        !note || note.author.id !== speaker || note.system !== false ||
        internalNote(note) !== c.owner.internal || note.created_at !== note.updated_at || id <= root.id ||
        !(Date.parse(note.created_at ?? '') >= (receipt ? thread.boundAt : Math.max(thread.boundAt, Date.parse(meta.time)))) ||
        parseShortCodeReply(note.body) !== c.id) throw Error('UNVERIFIED_DECISION');
    return 'gitlab:' + speaker;
  };
}

export function deliveries(s: Settings & { receiptDir: string; cardKey: string }, executor: ExecutorService) {
  const { client, projectId, cardKey, signingKey } = s;
  const card = (c: PreparedChange, registered: boolean, result?: Result, issuedAt?: string) => signedReply(
    result ? renderReceiptCard(c, result, cardKey) : renderApprovalCard(c, registered, cardKey), {
      v: 1, ...refs(c, signingKey), phase: result && !issuedAt ? 'sealed' : 'running', time: issuedAt ?? new Date().toISOString(),
      status: issuedAt ? 'deploying' : result?.delivery ?? (registered ? 'waiting_approval' : 'working'),
    }, signingKey);

  async function update(c: PreparedChange, check: () => Promise<void>, result?: Result) {
    const topic = parent(c, s);
    const { root, id } = await executor.thread(c.id);
    const discussion = await client.getDiscussion(projectId, topic, id);
    const n = discussion.notes[0];
    const meta = signedRoot(n, c, s);
    if (!meta || discussion.id !== id || n.id !== root || discussion.individual_note !== false ||
        discussion.notes.some(item => internalNote(item) !== c.owner.internal)) throw Error('CARD_CHANGED');
    if (!result && meta.status !== 'working') return;
    const waiting = result?.execution === 'waiting';
    if (waiting && meta.status !== 'waiting_approval') return;
    if (result && meta.status === 'done') return;
    const parts = card(c, true, result, waiting ? meta.time : undefined);
    if (n.body.split('\n\n<!-- detent:reply ')[0] === assemble(parts.slice(0, -1))) return;
    await check();
    await client.updateNote(projectId, topic, root, parts, c.owner.internal, id);
  }

  async function preview(id: string, owner: Partition, check: () => Promise<void>) {
    const c = await executor.change(id);
    if (digest(owner) !== digest(c.owner)) throw Error('OWNER_CHANGED');
    const topic = parent(c, s);
    const path = join(s.receiptDir, refs(c, signingKey).turnRef);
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
      try { thread = await client.createDiscussion(projectId, topic, parts, owner.internal); }
      catch (error) {
        if (error instanceof NotSent) unlinkSync(path);
        throw error;
      }
    }
    if (!thread || thread.individual_note !== false || !signedRoot(thread.notes[0], c, s)) throw Error('UNCONFIRMED');
    if (!await executor.bound(id)) await executor.bind(id, owner, thread.id, thread.notes[0].id);
    if ((await executor.thread(id)).id !== thread.id) throw Error('WRONG_THREAD');
    const status = await executor.status(id);
    const pending = status.execution === 'waiting' && !await executor.voted(id);
    await update(c, check, pending ? undefined : status);
    return pending ? 'waiting_approval' : status.delivery;
  }

  async function reply(id: string, approve: boolean, room: Partition, noteId: number, check: () => Promise<void>) {
    const c = await executor.change(id);
    const thread = await executor.thread(id);
    if (room.threadScope !== 'discussion/' + thread.id || c.owner.topic !== room.topic ||
        c.owner.audience !== room.audience || room.internal !== c.owner.internal) throw Error('WRONG_THREAD');
    parent(c, s);
    await check();
    const raw = JSON.stringify({ id: noteId, speaker: Number(room.speakerId) });
    if (approve && await executor.voted(id)) {
      const result = await executor.recordedStatus(id, raw);
      // A concurrent delivery may still be between recording the vote and settling.
      if (result.execution !== 'unknown') await update(c, check, result);
      return;
    }
    if (!approve && !await executor.voted(id)) throw Error('NO_DECISION');
    const result = approve ? await decide(executor, id, raw, waiting => update(c, check, waiting))
      : await reconcile(executor, id);
    await update(c, check, result);
  }
  return { preview, reply };
}
