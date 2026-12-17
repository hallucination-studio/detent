import { createHmac } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { equal, jsonBody, listen } from '../../executor/server.ts';
import { GitLabClient, internalNote, NotSent, signedReply, verifyReply, type Note, type Topic } from '../../gitlab/src/index.ts';
import { partition, type Colleague, type Partition } from '../colleague.ts';
import { parseShortCodeReply, lookupReply } from '../../gitlab/src/approvals.ts';
import { deliveries } from './delivery.ts';

import { hook, WebhookInbox } from './inbox.ts';

const id = z.int().positive();

interface Options {
  client: GitLabClient; brain: Colleague; projectId: number; botId: number; permissionDomain: string;
  secret: string; signingKey: string; receiptDir: string; port?: number; host?: string; ackTimeoutMs?: number; cardKey?: string;
}

export function webhook(options: Options) {
  const { client, brain, projectId, botId, signingKey, permissionDomain, receiptDir } = options;
  if (!options.secret || signingKey.length < 32 || options.secret === signingKey || !permissionDomain)
    throw Error('INVALID_WEBHOOK_SETTINGS');
  id.parse(projectId);
  id.parse(botId);
  mkdirSync(receiptDir, { mode: 0o700, recursive: true });
  const ref = (purpose: string, raw: string) => createHmac('sha256', signingKey).update(purpose + '\n' + raw).digest('hex');
  const pending = new Map<string, Promise<void>>();
  const delivery = brain.executor && deliveries({ ...options, cardKey: z.string().min(32).parse(options.cardKey) }, brain.executor);

  async function deliver(event: z.infer<typeof hook>) {
    const { object_attributes: attrs, object_kind: kind, user } = event;
    const note = kind === 'note';
    if (attrs.system || user.id === botId || (note ? attrs.action && attrs.action !== 'create' : attrs.action !== 'open')) return;
    if (event.project.id !== projectId || note && !['Issue', 'MergeRequest'].includes(attrs.noteable_type ?? ''))
      throw Error('WRONG_TARGET');
    const issue = note ? attrs.noteable_type === 'Issue' : kind === 'issue';
    const topic: Topic = { kind: issue ? 'issue' : 'mr',
      iid: id.parse(note ? (issue ? event.issue : event.merge_request)?.iid : attrs.iid) };
    const sourceNoteId = note ? attrs.id : undefined;
    let discussionId = note ? attrs.discussion_id : undefined;
    const internal = note && (attrs.internal === true || attrs.confidential === true);
    if (note && attrs.type === 'DiscussionNote' && !discussionId) throw Error('MISSING_THREAD');
    async function access() {
      if (!await client.checkSpeakerAccess(projectId, user.id, internal ? 30 : 20)) throw Error('INELIGIBLE');
      const target = await client.resolveWriteAudience(projectId, topic, { internal, sourceNoteId, speakerId: user.id, discussionId });
      if (!target.verified) throw Error('UNVERIFIED');
      return target.level;
    }
    const audience = await access();
    const verify = async () => await access() === audience;
    const check = async () => { if (!await verify()) throw Error('AUDIENCE_CHANGED'); };
    let input: string;
    if (note) {
      const original = await client.getNote(projectId, topic, attrs.id);
      if (original.id !== attrs.id || original.author.id !== user.id || original.system !== false ||
          internalNote(original) !== internal || original.type === 'DiscussionNote' && !discussionId) throw Error('NOTE_CHANGED');
      input = original.body;
      if (discussionId) {
        await check();
        const discussion = await client.getDiscussion(projectId, topic, discussionId);
        if (discussion.id !== discussionId || !discussion.notes.some(n => n.id === attrs.id)) throw Error('THREAD_CHANGED');
        if (discussion.individual_note === true) discussionId = undefined;
      }
    } else {
      const item = issue ? await client.getIssue(projectId, topic.iid) : await client.getMergeRequest(projectId, topic.iid);
      if (item.author?.id !== user.id || item.iid !== topic.iid || !item.title) throw Error('WRONG_AUTHOR');
      input = [item.title, item.description].filter(Boolean).join('\n\n');
    }
    const room: Partition = { channel: 'gitlab', permissionDomain, projectId, topic: topic.kind + '/' + topic.iid,
      speakerId: String(user.id), audience, internal, threadScope: discussionId ? 'discussion/' + discussionId : 'timeline' };
    const conversationRef = ref('conversation', partition(room));
    const turnRef = ref('turn', JSON.stringify([conversationRef, kind, attrs.id]));
    if (delivery && note && discussionId) {
      const approval = parseShortCodeReply(input);
      const code = approval ?? lookupReply(input);
      if (code) return delivery.reply(code, !!approval, room, attrs.id, check);
    }

    async function discover() {
      for (let page = 1; ; page++) {
        if (page > 100) throw Error('DISCOVERY_LIMIT');
        await check();
        const notes = discussionId ? (await client.getDiscussion(projectId, topic, discussionId)).notes
          : await client.listNotes(projectId, topic, page);
        for (const candidate of notes) {
          if (candidate.author.id !== botId || candidate.system !== false) continue;
          const meta = verifyReply(candidate.body, signingKey);
          if (meta?.turnRef !== turnRef || meta.conversationRef !== conversationRef) continue;
          if (internalNote(candidate) !== internal) throw Error('VISIBILITY_CHANGED');
          return { candidate, phase: meta.phase };
        }
        if (discussionId || notes.length < 100) break;
      }
    }
    async function publish() {
      const prior = await discover();
      if (prior?.phase === 'sealed') return;
      let running = prior?.candidate;
      const reply = (body: string, phase: 'running' | 'sealed', status: 'working' | 'done' | 'blocked' | 'waiting_approval') =>
        signedReply(body, { v: 1, conversationRef, turnRef, phase, status, time: new Date().toISOString() },
          signingKey, [options.secret]);
      async function send(parts: ReturnType<typeof reply>) {
        if (running) {
          await check();
          const current = await client.getNote(projectId, topic, running.id);
          if (current.author.id !== botId || current.id !== running.id || current.body !== running.body ||
              internalNote(current) !== internal || verifyReply(current.body, signingKey)?.phase !== 'running')
            throw Error('REPLY_CHANGED');
          await check();
          return client.updateNote(projectId, topic, current.id, parts, internal, discussionId);
        }
        await check();
        // An exclusive opaque receipt survives a lost POST response. Only a signed remote note can resolve it.
        const path = join(receiptDir, turnRef);
        writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
        try {
          return await (discussionId ? client.replyDiscussion(projectId, topic, discussionId, parts, internal)
            : client.createNote(projectId, topic, parts, internal));
        } catch (error) {
          if (error instanceof NotSent) unlinkSync(path);
          throw error;
        }
      }
      let progress: Promise<void> | undefined;
      const started = Date.now();
      const timer = setTimeout(() => {
        if (running) return;
        const seconds = Math.floor((Date.now() - started) / 1000);
        progress = Promise.resolve().then(() => send(reply('还在核对 · ' + seconds + ' 秒', 'running', 'working')))
          .then(n => { running = n; }, () => console.error('PROGRESS_UNCONFIRMED'));
      }, 2000);
      let output: string;
      let status: 'done' | 'blocked' | 'waiting_approval' = 'done';
      const changes = new Set<string>();
      try {
        output = await brain.ask(room, input, verify, id => changes.add(id));
      } catch {
        output = '这轮没能取得完整答案，结论仍未知。';
        status = 'blocked';
      } finally { clearTimeout(timer); }
      await progress;
      if (delivery) for (const id of changes) {
        const current = await delivery.preview(id, room, check);
        if (status === 'done' || current === 'blocked') status = current;
      }
      if (progress && !running) {
        const remote = await discover();
        if (remote?.phase === 'sealed') return;
        running = remote?.candidate;
      }
      let final;
      try { final = reply(changes.size ? '**AI 研判**\n\n' + output : output, 'sealed', status); }
      catch { final = reply('这轮回答未通过出站检查。', 'sealed', 'blocked'); }
      await send(final);
    }
    const previous = pending.get(conversationRef) ?? Promise.resolve();
    const task = previous.then(publish, publish);
    pending.set(conversationRef, task);
    try { await task; } finally { if (pending.get(conversationRef) === task) pending.delete(conversationRef); }
  }

  return async (raw: unknown) => {
    const parsed = hook.safeParse(raw);
    if (!parsed.success) return 400;
    try { await deliver(parsed.data); return 204; }
    catch { return 409; }
  };
}

export async function createGitLabWebhookServer(options: Options) {
  const ack = z.int().min(0).max(9000).optional().parse(options.ackTimeoutMs);
  const inbox = new WebhookInbox(options.receiptDir, webhook(options));
  const server = await listen(async (req, res) => {
    if (req.url !== '/webhook' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    if (!equal(options.secret, String(req.headers['x-gitlab-token'] ?? ''))) { res.writeHead(403).end(); return; }
    let event;
    try { event = await jsonBody(req); }
    catch { res.writeHead(400).end(); return; }
    res.writeHead((await inbox.submit(event, ack)).status).end();
  }, options.port, options.host);
  try { inbox.recover(); }
  catch (error) { server.close(); await inbox.close(); throw error; }
  return { ...server, async close() { server.close(); await inbox.close(); } };
}
