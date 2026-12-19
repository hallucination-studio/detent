import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { equal, jsonBody, listen } from '../../executor/server.ts';
import { visible } from '../../executor/connectors/types.ts';
import type { PreparedChange, Result } from '../../executor/change.ts';
import { GitLabClient, internalNote, NotSent, signedReply, verifyReply, type Note, type Topic } from '../../gitlab/src/index.ts';
import { partition, type Colleague, type Partition } from '../colleague.ts';
import { parseShortCodeReply, rejectReply, lookupReply } from '../../gitlab/src/approvals.ts';
import { deliveries, restrictedProgress } from './delivery.ts';

import { relayEvents, trackBranch, type RelayOptions } from './relay.ts';
import { hook, WebhookInbox, type PipelineEvent } from './inbox.ts';

const id = z.int().positive();
const formatElapsed = (sec: number) => sec < 60 ? sec + ' 秒' : Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';

interface Options extends RelayOptions {
  autoReconcileDelaysMs?: readonly number[];
  autoResolveDiscussions?: boolean;
  autoContinueOnSettle?: boolean;
  botUsername?: string;
  requireMention?: boolean;
  onCardSettled?: (change: PreparedChange, result: Result) => Promise<void> | void;
  allowedProjectIds?: (projectId: number) => boolean;
  additionalProjectIds?: readonly number[];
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
  const allowed = (pid: number) => pid === projectId || !!options.additionalProjectIds?.includes(pid) ||
    options.allowedProjectIds?.(pid) === true;
  const delivery = brain.executor && deliveries({ ...options, allowedProjectIds: allowed, onCardSettled,
    cardKey: z.string().min(32).parse(options.cardKey) }, brain.executor);
  const events = relayEvents(options, allowed, respond);

  async function onCardSettled(c: PreparedChange, result: Result) {
    await options.onCardSettled?.(c, result);
    const { owner } = c;
    if (!options.relay || options.autoContinueOnSettle === false || result.execution !== 'confirmed' || result.delivery !== 'done' ||
        owner.threadScope !== 'timeline' || !owner.topic.startsWith('issue/') || c.level && !visible(c.level, owner.audience)) return;
    const project = Number(owner.projectId), speakerId = Number(owner.speakerId);
    const topic: Topic = { kind: 'issue', iid: id.parse(Number(owner.topic.split('/')[1])) };
    const verifyOrigin = async () => {
      if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, owner.internal ? 30 : 20)) return false;
      const a = await client.resolveWriteAudience(project, topic, { internal: owner.internal, speakerId });
      return a.verified && a.level === owner.audience;
    };
    if (!await verifyOrigin()) return;
    const record = await options.relay.ensureCase({ originChannel: owner.channel, originProjectId: String(project),
      originTopic: owner.topic, threadScope: owner.threadScope, permissionDomain: owner.permissionDomain, speakerId: owner.speakerId,
      audience: owner.audience, internal: owner.internal, sessionId: 'session-' + randomUUID().replaceAll('-', ''),
      budget: { maxRepairCommits: 4 } });
    if (record.watches.length || record.status === 'BLOCKED') return;
    const conversationRef = ref('conversation', partition(owner));
    // Reserve one of four opaque receipts before enqueueing, including across restarts.
    const token = ref('settled', c.id);
    for (let i = 0; i < 4; i++) {
      const path = join(receiptDir, ref('continuation', conversationRef + '/' + i));
      try { writeFileSync(path, token, { flag: 'wx', mode: 0o600, flush: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (readFileSync(path, 'utf8') === token) return;
        continue;
      }
      return respond(owner, '变更 ' + c.id + '（' + c.operation + '）已审批并确认执行完成（已生效 ' +
        (result.receipt?.appliedCount ?? c.units) + '/' + c.units + '）。若当前任务还有后续步骤请继续推进，若已全部闭环请做最终复查总结。',
        'settled-' + c.id, verifyOrigin);
    }
  }

  async function deliver(event: z.infer<typeof hook>) {
    const projectId = event.project.id;
    if (!allowed(projectId)) throw Error('WRONG_TARGET');
    if (event.object_kind === 'pipeline') return events.pipeline(event);
    if (event.object_kind === 'push') {
      if (event.after !== '0'.repeat(40)) await options.onPushEvent?.(event);
      return;
    }
    const { object_attributes: attrs, object_kind: kind, user } = event;
    const note = kind === 'note';
    if (attrs.system || user.id === botId || (note ? attrs.action && attrs.action !== 'create' : attrs.action !== 'open')) return;
    if (note && !['Issue', 'MergeRequest'].includes(attrs.noteable_type ?? ''))
      throw Error('WRONG_TARGET');
    const issue = note ? attrs.noteable_type === 'Issue' : kind === 'issue';
    const topic: Topic = { kind: issue ? 'issue' : 'mr',
      iid: id.parse(note ? (issue ? event.issue : event.merge_request)?.iid : attrs.iid) };
    const sourceNoteId = note ? attrs.id : undefined;
    let discussionId = note ? attrs.discussion_id : undefined;
    const internal = note && (attrs.internal === true || attrs.confidential === true);
    if (note && attrs.type === 'DiscussionNote' && !discussionId) throw Error('MISSING_THREAD');
    async function access() {
      if (!allowed(projectId) || !await client.checkSpeakerAccess(projectId, user.id, internal ? 30 : 20)) throw Error('INELIGIBLE');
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
      if (!issue && /(?:^|\n)detent-effect: [a-f0-9]{64}\ndetent-request: [a-f0-9]{64}(?:\ndetent-fence: \d+)?\s*$/.test(item.description ?? '')) return;
      input = [item.title, item.description].filter(Boolean).join('\n\n');
    }
    const room: Partition = { channel: 'gitlab', permissionDomain, projectId, topic: topic.kind + '/' + topic.iid,
      speakerId: String(user.id), audience, internal, threadScope: discussionId ? 'discussion/' + discussionId : 'timeline' };
    if (delivery && note && discussionId) {
      const approval = parseShortCodeReply(input);
      const rejection = rejectReply(input);
      const lookup = lookupReply(input);
      const code = approval ?? rejection ?? lookup;
      if (code) return delivery.reply(code, approval ? 'approve' : rejection ? 'reject' : 'inspect', room, attrs.id, check);
    }
    if (options.requireMention && options.botUsername && note) {
      const escaped = options.botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const noteText = input;
      const mentioned = new RegExp('(?:^|[^\\w@])@' + escaped + '(?![\\w-])', 'i').test(noteText);
      if (!mentioned) return;
    }

    return respond(room, input, kind + '/' + attrs.id, verify, sourceNoteId);
  }

  async function respond(room: Partition, input: string, key: string, verify: () => Promise<boolean>, sourceNoteId?: number,
    halt = false, repair?: PipelineEvent) {
    const projectId = Number(room.projectId);
    const [kind, iid] = room.topic.split('/');
    const topic: Topic = { kind: z.enum(['issue', 'mr']).parse(kind), iid: id.parse(Number(iid)) };
    const { internal, threadScope } = room;
    const discussionId = threadScope === 'timeline' ? undefined : threadScope.split('/')[1];
    const check = async () => { if (!await verify()) throw Error('AUDIENCE_CHANGED'); };
    const conversationRef = ref('conversation', partition(room));
    const turnRef = ref('turn', JSON.stringify([conversationRef, ...(
      key.includes('/') ? [key.split('/')[0], Number(key.split('/')[1])] : ['wake', key])]));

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
      const privateNotice = join(receiptDir, turnRef + '.notice');
      if (existsSync(privateNotice)) return;
      const prior = await discover();
      if (prior?.phase === 'sealed') return;
      let running = prior?.candidate;
      const reply = (body: string, phase: 'running' | 'sealed', status: 'working' | 'done' | 'blocked' | 'waiting_approval') =>
        signedReply(body, { v: 1, conversationRef, turnRef, phase, status, time: new Date().toISOString() },
          signingKey, [options.secret], [client.baseUrl], { allowLocalRefs: true });
      async function send(parts: ReturnType<typeof reply> | string) {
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
      let settled = false;
      let timer = setTimeout(heartbeat, 2000);
      function heartbeat() {
        progress = (progress ?? Promise.resolve()).then(async () => {
          if (settled) return;
          const elapsed = formatElapsed(Math.floor((Date.now() - started) / 1000));
          running = await send(reply('还在核对 · ' + elapsed, 'running', 'working'));
        }).catch(() => console.error('PROGRESS_UNCONFIRMED')).then(() => {
          if (!settled && running) timer = setTimeout(heartbeat, Date.now() - started < 60_000 ? 15_000 : 60_000);
        });
      }
      let output: string;
      let status: 'done' | 'blocked' | 'waiting_approval' = 'done';
      const changes = new Set<string>();
      try {
        if (halt) { output = input; status = 'blocked'; }
        else output = await brain.ask(room, input, verify, id => changes.add(id), sourceNoteId);
      } catch {
        output = '这轮没能取得完整答案，结论仍未知。';
        status = 'blocked';
      } finally { settled = true; clearTimeout(timer); }
      await progress;
      let hidden = false;
      let repaired = false;
      if (delivery && brain.executor) for (const id of changes) {
        const executor = brain.executor;
        const c = await executor.change(id);
        const { policy } = (await executor.available(room)).find(r => r.policy.operation === c.operation) ?? {};
        const a = policy?.action;
        const payload = c.payload as Record<string, unknown>;
        const state = (payload.payload ?? payload.candidate ?? payload) as Record<string, unknown>;
        const candidateMrIid = (payload.candidate as Record<string, unknown> | undefined)?.mrIid;
        const append = a?.kind === 'adapter' && a.adapterId === 'gitlab.append-commit';
        const repairable = repair && !repaired && append &&
          repair.project.id === Number(a.resourceSlots.projectId) && state.sourceSha === repair.object_attributes.sha &&
          state.sourceBranch === repair.object_attributes.ref &&
          (!repair.merge_request || state.mrIid === repair.merge_request.iid) &&
          (candidateMrIid === undefined || candidateMrIid === state.mrIid);
        if (policy?.delegatedAutoApprove && (repairable || a?.kind === 'adapter' && !append) && !await executor.voted(id)) {
          await check();
          const grantId = await Promise.resolve(executor.authorizeByPolicy(id, policy.operation)).catch(() => undefined);
          if (grantId) {
            const result = await executor.commit(id, grantId);
            if (repairable) {
              repaired = true;
              if (result.execution === 'confirmed') await trackBranch(options.relay, executor, c, sourceNoteId, options.currentProjects);
            }
            const confirmed = result.execution === 'confirmed';
            if (!confirmed) status = 'blocked';
            const note = confirmed ? '执行端已确认策略授权的变更，业务结果仍需复查。' :
              '策略授权的变更尚未确认完成，请先查证执行结果。';
            output = output.trim() ? output.trim() + '\n\n---\n' + note : note;
            continue;
          }
        }
        const current = await delivery.preview(id, room, check, false);
        if (current === 'restricted') { hidden = true; continue; }
        if (status === 'done' || current === 'blocked') status = current;
      }
      if (progress && !running) {
        const remote = await discover();
        if (remote?.phase === 'sealed') return;
        running = remote?.candidate;
      }
      if (hidden) {
        await send(restrictedProgress);
        writeFileSync(privateNotice, '', { flag: 'wx', mode: 0o600, flush: true });
        return;
      }
      let final;
      try { final = reply(changes.size && !output.trimStart().startsWith('**AI 研判**') ? '**AI 研判**\n\n' + output : output, 'sealed', status); }
      catch { final = reply('这轮回答未通过出站检查。', 'sealed', 'blocked'); }
      await send(final);
    }
    const previous = pending.get(conversationRef) ?? Promise.resolve();
    const task = previous.then(publish, publish);
    pending.set(conversationRef, task);
    try { await task; } finally { if (pending.get(conversationRef) === task) pending.delete(conversationRef); }
  }

  return Object.assign(async (raw: unknown) => {
    const parsed = hook.safeParse(raw);
    if (!parsed.success) return 400;
    try { await deliver(parsed.data); return 204; }
    catch { return 409; }
  }, { poll: events.poll, async close() { await delivery?.close(); } });
}

export async function createGitLabWebhookServer(options: Options) {
  const ack = z.int().min(0).max(9000).optional().parse(options.ackTimeoutMs);
  const handler = webhook(options);
  const inbox = new WebhookInbox(options.receiptDir, handler);
  const server = await listen(async (req, res) => {
    if (req.url === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (!['/webhook', '/webhooks/gitlab'].includes(req.url ?? '') || req.method !== 'POST') { res.writeHead(404).end(); return; }
    if (!equal(options.secret, String(req.headers['x-gitlab-token'] ?? ''))) { res.writeHead(403).end(); return; }
    let event;
    try { event = await jsonBody(req); }
    catch { res.writeHead(400).end(); return; }
    res.writeHead((await inbox.submit(event, ack)).status).end();
  }, options.port, options.host);
  try { inbox.recover(); }
  catch (error) { server.close(); await inbox.close(); await handler.close(); throw error; }
  let polling: Promise<void> | undefined;
  const timer = options.relay && setInterval(() => {
    polling ??= handler.poll().catch(() => console.error('RELAY_POLL_PENDING')).finally(() => { polling = undefined; });
  }, 15000).unref();
  return { ...server, async close() { clearInterval(timer); server.close(); await inbox.close(); await polling; await handler.close(); } };
}
