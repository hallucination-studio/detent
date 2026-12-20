import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { equal, jsonBody, listen } from '../../executor/server.ts';
import { visible } from '../../executor/connectors/types.ts';
import type { PreparedChange } from '../../executor/change.ts';
import { GitLabClient, internalNote, NotSent, signedReply, verifyReply, type Note, type Topic } from '../../gitlab/src/index.ts';
import { partition, type Colleague, type Partition } from '../colleague.ts';
import { parseShortCodeReply, rejectReply, lookupReply } from '../../gitlab/src/approvals.ts';
import { formatTimestampInZone, mergeBotLabel, type BotLabelPrefix } from '../labels.ts';
import { deliveries, restrictedProgress, type SettledCardResult } from './delivery.ts';
import type { DeliveryOutbox, MysqlWebhookInbox, ReconcileQueue } from '../../executor/relay/control-plane.ts';
import { relayEvents, trackBranch, type RelayOptions } from './relay.ts';
import { gitlabEventKey, hook, type GitLabHookEvent, type PipelineEvent } from './events.ts';
import {
  dispatchGenericWebhook, ingestGenericWebhook, type GenericWebhookEnvelope,
  type ResolvedWebhookSource, type WebhookSourceConfig,
} from '../webhooks/generic.ts';

const id = z.int().positive();
const PERMANENT_GITLAB_ERRORS = new Set([
  'WRONG_TARGET', 'INELIGIBLE', 'UNVERIFIED', 'AUDIENCE_CHANGED', 'NOTE_CHANGED', 'THREAD_CHANGED',
  'WRONG_AUTHOR', 'MISSING_THREAD', 'ALREADY_REJECTED', 'NO_DECISION', 'WRONG_THREAD', 'NOT_HUMAN',
  'UNVERIFIED_DECISION', 'OUT_OF_SCOPE', 'WRONG_AUDIENCE', 'WRONG_TOPIC', 'OWNER_CHANGED',
]);
const formatElapsed = (sec: number) => sec < 60 ? sec + ' 秒' : Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';

export async function backfillVisibleHistory(
  client: GitLabClient,
  projectId: number,
  topic: Topic,
  opts: {
    internal: boolean;
    discussionId?: string;
    afterNoteId?: number;
    beforeNoteId?: number;
    speakerId?: number;
    botId?: number;
    conversationRef?: string;
    signingKey?: string;
    maxPages?: number;
    maxItems?: number;
  },
): Promise<Note[]> {
  const maxPages = opts.maxPages ?? 5;
  const maxItems = opts.maxItems ?? 50;
  const allowNote = (n: Note) => {
    if (n.system || internalNote(n) !== opts.internal) return false;
    if (opts.afterNoteId !== undefined && n.id <= opts.afterNoteId) return false;
    if (opts.beforeNoteId !== undefined && n.id >= opts.beforeNoteId) return false;
    if (opts.speakerId !== undefined) {
      if (n.author.id === opts.speakerId) return true;
      if (opts.botId !== undefined && n.author.id === opts.botId && opts.conversationRef && opts.signingKey) {
        const meta = verifyReply(n.body, opts.signingKey);
        return meta?.conversationRef === opts.conversationRef;
      }
      return false;
    }
    return true;
  };
  const notes: Note[] = [];
  if (opts.discussionId) {
    const disc = await client.getDiscussion(projectId, topic, opts.discussionId);
    for (const n of disc.notes) if (allowNote(n)) notes.push(n);
    return notes.sort((a, b) => a.id - b.id).slice(-maxItems);
  }
  for (let page = 1; page <= maxPages; page++) {
    const batch = await client.listNotes(projectId, topic, page);
    for (const n of batch) if (allowNote(n)) notes.push(n);
    if (batch.length < 100 || notes.length >= maxItems) break;
  }
  return notes.sort((a, b) => a.id - b.id).slice(-maxItems);
}

interface Options extends RelayOptions {
  inbox?: MysqlWebhookInbox;
  outbox?: DeliveryOutbox;
  reconcileQueue?: ReconcileQueue;
  webhookSources?: ReadonlyMap<string, ResolvedWebhookSource>;
  onGenericWebhook?: (spec: WebhookSourceConfig, envelope: GenericWebhookEnvelope, matched: number) => Promise<void> | void;
  autoReconcileDelaysMs?: readonly number[];
  autoResolveDiscussions?: boolean;
  autoContinueOnSettle?: boolean;
  backfillHistory?: boolean;
  syncLabels?: boolean;
  labelPrefix?: BotLabelPrefix;
  timeZone?: string;
  botUsername?: string;
  requireMention?: boolean;
  onCardSettled?: (change: PreparedChange, result: SettledCardResult, meta?: { sourceNoteId?: number }) => Promise<void> | void;
  allowedProjectIds?: (projectId: number) => boolean;
  additionalProjectIds?: readonly number[];
  pollIntervalMs?: number;
  drainIntervalMs?: number;
  reconcilePollMs?: number;
  client: GitLabClient; brain: Colleague; projectId: number; botId: number; permissionDomain: string;
  secret: string; signingKey: string; receiptDir: string; port?: number; host?: string; ackTimeoutMs?: number; cardKey?: string;
}

function continuationBody(c: PreparedChange, result: SettledCardResult): string {
  const applied = result.execution !== 'rejected' ? (result.receipt?.appliedCount ?? c.units) : 0;
  if (result.execution === 'confirmed' && result.delivery === 'done') {
    return '变更 ' + c.id + '（' + c.operation + '）已审批并确认执行完成（已生效 ' +
      applied + '/' + c.units + '）。若当前任务还有后续步骤请继续推进，若已全部闭环请做最终复查总结。';
  }
  if (result.execution === 'confirmed') {
    return '变更 ' + c.id + '（' + c.operation + '）已确认执行（已生效 ' +
      applied + '/' + c.units + '），但交付/健康核验尚未完成（状态：' + result.delivery +
      '）。请独立核验目标业务健康状态并汇报缺口或后续建议，勿重复发送已确认变更。';
  }
  if (result.execution === 'rejected') {
    return '变更 ' + c.id + '（' + c.operation + '）已被人工拒绝（未授权发送，未执行）。请根据拒绝原因调整方案或向负责人确认下一步。';
  }
  if (result.execution === 'failed') {
    return '变更 ' + c.id + '（' + c.operation + '）执行失败，请查明根因并决定后续方案，禁止盲目重发。';
  }
  if (result.execution === 'stale') {
    return '变更 ' + c.id + '（' + c.operation + '）在执行前已过期或基线漂移（未执行）。请重新核对基线并决定是否重新准备提案。';
  }
  return '变更 ' + c.id + '（' + c.operation + '）执行结果尚未完全确认（状态：' + result.execution +
    '）。请先查证目标实际状态，禁止盲目重发。';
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
  const outboxWorker = 'outbox-' + randomUUID();
  const allowed = (pid: number) => pid === projectId || !!options.additionalProjectIds?.includes(pid) ||
    options.allowedProjectIds?.(pid) === true;
  const delivery = brain.executor && deliveries({ ...options, allowedProjectIds: allowed, onCardSettled,
    cardKey: z.string().min(32).parse(options.cardKey) }, brain.executor);
  const events = relayEvents(options, allowed, respond);

  async function syncIssueLabel(targetProject: number, topic: Topic, state: string) {
    if (!options.syncLabels || topic.kind !== 'issue') return;
    try {
      const issue = await client.getIssue(targetProject, topic.iid);
      const next = mergeBotLabel(issue.labels ?? [], state, options.labelPrefix);
      if (JSON.stringify(issue.labels ?? []) === JSON.stringify(next)) return;
      await client.updateIssueLabels(targetProject, topic.iid, next);
    } catch (err) {
      console.warn('LABEL_SYNC_FAILED', targetProject, topic.iid, err instanceof Error ? err.message : 'UNKNOWN');
    }
  }

  async function verifyRoomOrigin(owner: Partition, sourceNoteId?: number) {
    const project = Number(owner.projectId), speakerId = Number(owner.speakerId);
    const [kind, rawIid] = owner.topic.split('/');
    if (kind !== 'issue' && kind !== 'mr') return false;
    const topic: Topic = { kind, iid: id.parse(Number(rawIid)) };
    const discussionId = owner.threadScope.startsWith('discussion/')
      ? owner.threadScope.slice('discussion/'.length) : undefined;
    if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, owner.internal ? 30 : 20)) return false;
    const a = await client.resolveWriteAudience(project, topic, { internal: owner.internal, discussionId, sourceNoteId, speakerId });
    return a.verified && a.level === owner.audience;
  }

  async function drainOutbox(): Promise<number> {
    if (!options.outbox) return 0;
    let processed = 0;
    for (;;) {
      const item = await options.outbox.claimNext(outboxWorker, 30_000);
      if (!item) break;
      processed++;
      try {
        const p = item.payload;
        if (item.kind === 'route') {
          await options.outbox.markSent(item.outboxId, outboxWorker, 'route-stored');
          continue;
        }
        if (item.kind === 'notice') {
          const targetProject = id.parse(Number(p.projectId));
          const body = String(p.body ?? '');
          if (typeof p.sha === 'string' && !p.mrIid) {
            await client.createCommitComment(targetProject, p.sha, body);
            await options.outbox.markSent(item.outboxId, outboxWorker, p.sha);
          } else if (p.mrIid) {
            const note = await client.createNote(targetProject, { kind: 'mr', iid: id.parse(Number(p.mrIid)) }, body, false);
            await options.outbox.markSent(item.outboxId, outboxWorker, String(note.id));
          } else if (p.topic && typeof p.topic === 'object') {
            const t = p.topic as Topic;
            const note = await client.createNote(targetProject, t, body, Boolean(p.internal));
            await options.outbox.markSent(item.outboxId, outboxWorker, String(note.id));
          } else {
            throw Error('INVALID_NOTICE_PAYLOAD');
          }
          continue;
        }
        if (item.kind === 'continuation') {
          const owner = p.owner as Partition;
          const body = String(p.body ?? '');
          const key = String(p.key ?? item.dedupKey);
          const sourceNoteId = typeof p.sourceNoteId === 'number' ? p.sourceNoteId : undefined;
          const verifyOrigin = () => verifyRoomOrigin(owner, sourceNoteId);
          if (!await verifyOrigin()) {
            await options.outbox.markSent(item.outboxId, outboxWorker, 'skipped-access');
            continue;
          }
          await respond(owner, body, key, verifyOrigin, sourceNoteId);
          await options.outbox.markSent(item.outboxId, outboxWorker, key);
          continue;
        }
        // 'reply', 'running_note', 'approval_card'
        const targetProject = id.parse(Number(p.projectId));
        const topic = p.topic as Topic;
        const internal = Boolean(p.internal);
        const discussionId = typeof p.discussionId === 'string' ? p.discussionId : undefined;
        const body = p.body as string;
        if (p.noteId && item.kind === 'running_note') {
          const current = await client.getNote(targetProject, topic, id.parse(Number(p.noteId)));
          const meta = verifyReply(current.body, signingKey);
          if (meta?.phase === 'sealed') {
            await options.outbox.markSent(item.outboxId, outboxWorker, String(current.id));
            continue;
          }
        }
        const note = p.noteId
          ? await client.updateNote(targetProject, topic, id.parse(Number(p.noteId)), body, internal, discussionId)
          : discussionId
            ? await client.replyDiscussion(targetProject, topic, discussionId, body, internal)
            : await client.createNote(targetProject, topic, body, internal);
        await options.outbox.markSent(item.outboxId, outboxWorker, String(note.id));
      } catch (err) {
        const code = err instanceof Error ? err.message : 'OUTBOX_ERROR';
        console.warn('OUTBOX_DELIVERY_RETRY', item.outboxId, item.kind, code);
        await options.outbox.markRetry(item.outboxId, outboxWorker, code).catch(markErr =>
          console.warn('OUTBOX_MARK_RETRY_FAILED', item.outboxId, markErr instanceof Error ? markErr.message : 'UNKNOWN'));
      }
    }
    return processed;
  }

  async function onCardSettled(c: PreparedChange, result: SettledCardResult, meta?: { sourceNoteId?: number }) {
    await options.onCardSettled?.(c, result, meta);
    const { owner } = c;
    if (!options.relay || options.autoContinueOnSettle === false) return;
    if (c.level && !visible(c.level, owner.audience)) return;
    const [kind, rawIid] = owner.topic.split('/');
    if (kind !== 'issue' && kind !== 'mr') return;
    const topic: Topic = { kind, iid: id.parse(Number(rawIid)) };
    const project = Number(owner.projectId);
    let sourceNoteId = meta?.sourceNoteId;
    if (owner.internal && !sourceNoteId) {
      const discussionId = owner.threadScope.startsWith('discussion/')
        ? owner.threadScope.slice('discussion/'.length) : undefined;
      const history = await backfillVisibleHistory(client, project, topic, {
        internal: true, discussionId, speakerId: Number(owner.speakerId), maxPages: 2, maxItems: 5,
      }).catch(() => []);
      sourceNoteId = history.at(-1)?.id;
    }
    const verifyOrigin = () => verifyRoomOrigin(owner, sourceNoteId);
    if (!await verifyOrigin()) return;
    const record = await options.relay.ensureCase({
      originChannel: owner.channel, originProjectId: String(project),
      originTopic: owner.topic, threadScope: owner.threadScope, permissionDomain: owner.permissionDomain,
      speakerId: owner.speakerId, audience: owner.audience, internal: owner.internal,
      sessionId: 'session-' + randomUUID().replaceAll('-', ''), budget: { maxRepairCommits: 4 },
    });
    if (record.watches.length || record.status === 'BLOCKED') return;
    const conversationRef = ref('conversation', partition(owner));
    const key = 'settled-' + c.id + '-' + result.execution + '-' + result.delivery;
    const body = continuationBody(c, result);
    if (options.outbox) {
      await options.outbox.enqueue({
        dedupKey: 'continuation:' + conversationRef + ':' + c.id + ':' + result.execution + ':' + result.delivery,
        caseId: record.caseId,
        channel: owner.channel,
        destination: owner.topic + ':' + owner.threadScope,
        kind: 'continuation',
        payload: { changeId: c.id, owner, body, key, ...(sourceNoteId ? { sourceNoteId } : {}) },
      });
      await drainOutbox();
      return;
    }
    return respond(owner, body, key, verifyOrigin, sourceNoteId);
  }

  async function deliver(event: GitLabHookEvent) {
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
      async function send(parts: ReturnType<typeof reply> | string, kind: 'reply' | 'running_note' = 'reply', dedupSuffix?: string) {
        if (running) {
          await check();
          const current = await client.getNote(projectId, topic, running.id);
          if (current.author.id !== botId || current.id !== running.id || current.body !== running.body ||
              internalNote(current) !== internal || verifyReply(current.body, signingKey)?.phase !== 'running')
            throw Error('REPLY_CHANGED');
          await check();
          if (options.outbox) {
            await options.outbox.enqueue({
              dedupKey: 'turn:' + turnRef + ':' + kind + ':' + (dedupSuffix ?? 'update'),
              channel: 'gitlab',
              destination: `project/${projectId}/${room.topic}:${threadScope}`,
              kind,
              payload: { projectId, topic, internal, discussionId, noteId: current.id, body: parts },
            });
            await drainOutbox();
            return (await discover())?.candidate ?? current;
          }
          return client.updateNote(projectId, topic, current.id, parts, internal, discussionId);
        }
        await check();
        if (options.outbox) {
          await options.outbox.enqueue({
            dedupKey: 'turn:' + turnRef + ':' + kind + ':' + (dedupSuffix ?? 'initial'),
            channel: 'gitlab',
            destination: `project/${projectId}/${room.topic}:${threadScope}`,
            kind,
            payload: { projectId, topic, internal, discussionId, body: parts },
          });
          await drainOutbox();
          return (await discover())?.candidate;
        }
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
      let effectiveInput = input;
      if (options.backfillHistory && !halt && sourceNoteId && !repair) {
        const priorNotes = await backfillVisibleHistory(client, projectId, topic, {
          internal, discussionId, beforeNoteId: sourceNoteId,
          speakerId: Number(room.speakerId), botId, conversationRef, signingKey, maxPages: 3, maxItems: 20,
        }).catch(() => []);
        if (priorNotes.length) {
          const transcript = priorNotes.map(n => `[#${n.id} ${n.author.id === botId ? 'bot' : 'user'}]: ${n.body.split('\n\n<!-- detent:reply ')[0].slice(0, 600)}`).join('\n');
          effectiveInput = `历史同可见域对话（仅作上下文参考）：\n${transcript}\n\n---\n\n${input}`;
        }
      }
      await syncIssueLabel(projectId, topic, 'working');
      let progress: Promise<void> | undefined;
      const started = Date.now();
      let settled = false;
      let timer = setTimeout(heartbeat, 2000);
      function heartbeat() {
        progress = (progress ?? Promise.resolve()).then(async () => {
          if (settled) return;
          const elapsed = formatElapsed(Math.floor((Date.now() - started) / 1000));
          const stamp = options.timeZone ? ' · ' + formatTimestampInZone(Date.now(), options.timeZone) : '';
          running = await send(reply('还在核对 · ' + elapsed + stamp, 'running', 'working'), 'running_note', elapsed);
        }).catch(() => console.error('PROGRESS_UNCONFIRMED')).then(() => {
          if (!settled && running) timer = setTimeout(heartbeat, Date.now() - started < 60_000 ? 15_000 : 60_000);
        });
      }
      let output: string;
      let status: 'done' | 'blocked' | 'waiting_approval' = 'done';
      const changes = new Set<string>();
      try {
        if (halt) { output = input; status = 'blocked'; }
        else output = await brain.ask(room, effectiveInput, verify, id => changes.add(id), sourceNoteId);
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
        const compositeEligible = Boolean(c.steps?.length && await executor.canAutoApprove?.(id));
        const singleEligible = Boolean(policy?.delegatedAutoApprove && (repairable || a?.kind === 'adapter' && !append));
        if ((compositeEligible || singleEligible) && !await executor.voted(id)) {
          await check();
          const grantId = await Promise.resolve(executor.authorizeByPolicy(id, policy?.operation ?? c.operation)).catch(() => undefined);
          if (grantId) {
            const result = await executor.commit(id, grantId);
            if (repairable) {
              repaired = true;
              if (result.execution === 'confirmed') await trackBranch(options.relay, executor, c, sourceNoteId, options.currentProjects);
            }
            const confirmed = result.execution === 'confirmed';
            if (!confirmed) {
              status = 'blocked';
              if ((result.execution === 'unknown' || result.execution === 'partial') && options.reconcileQueue) {
                const firstDelay = options.autoReconcileDelaysMs?.[0] ?? 2000;
                const expiresMs = Date.parse(c.expiresAt);
                if (expiresMs > Date.now()) {
                  await options.reconcileQueue.enqueue({
                    effectId: c.effectId,
                    changeId: c.id,
                    mode: c.steps?.length ? 'auto' : 'lookup',
                    expiresAt: c.expiresAt,
                    nextAttemptAt: new Date(Math.min(expiresMs, Date.now() + firstDelay)).toISOString(),
                  });
                }
              }
            }
            const note = confirmed ? '执行端已确认策略授权的变更，业务结果仍需复查。' :
              '策略授权的变更尚未确认完成，请先查证执行结果。';
            output = output.trim() ? output.trim() + '\n\n---\n' + note : note;
            continue;
          }
        }
        const current = await delivery.preview(id, room, check, false, sourceNoteId);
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
        await syncIssueLabel(projectId, topic, 'waiting-approval');
        return;
      }
      let final;
      try { final = reply(changes.size && !output.trimStart().startsWith('**AI 研判**') ? '**AI 研判**\n\n' + output : output, 'sealed', status); }
      catch { final = reply('这轮回答未通过出站检查。', 'sealed', 'blocked'); }
      await send(final, 'reply', 'sealed-' + status);
      await syncIssueLabel(projectId, topic, status);
    }
    const previous = pending.get(conversationRef) ?? Promise.resolve();
    const task = previous.then(publish, publish);
    pending.set(conversationRef, task);
    try { await task; } finally { if (pending.get(conversationRef) === task) pending.delete(conversationRef); }
  }

  async function drainInbox(): Promise<number> {
    if (!options.inbox) return 0;
    const worker = 'inbox-' + randomUUID();
    const sources = ['gitlab', ...(options.webhookSources ? [...options.webhookSources.keys()] : [])];
    let processed = 0;
    for (const source of sources) {
      for (;;) {
        const item = await options.inbox.claimNext(worker, 60_000, undefined, source);
        if (!item) break;
        processed++;
        try {
          const raw = item.payload as Record<string, unknown>;
          if (source !== 'gitlab' || (raw?.kind === 'generic' && typeof raw.source === 'string' && raw.envelope)) {
            const targetSource = typeof raw?.source === 'string' ? raw.source : source;
            const spec = options.webhookSources?.get(targetSource);
            if (!spec || !raw?.envelope) {
              await options.inbox.markDone(item.eventKey, worker, true);
              continue;
            }
            await dispatchGenericWebhook(spec, raw.envelope as GenericWebhookEnvelope, {
              relay: options.relay,
              permissionDomain,
              onEvent: options.onGenericWebhook,
            });
            await options.inbox.markDone(item.eventKey, worker, false);
            continue;
          }
          const eventData = raw?.kind === 'gitlab' ? raw.event : raw;
          const parsed = hook.safeParse(eventData);
          if (!parsed.success) {
            await options.inbox.markDone(item.eventKey, worker, true);
            continue;
          }
          try {
            await deliver(parsed.data);
            await options.inbox.markDone(item.eventKey, worker, false);
          } catch (err) {
            const code = err instanceof Error ? err.message : 'UNKNOWN';
            if (PERMANENT_GITLAB_ERRORS.has(code)) {
              console.warn('INBOX_GITLAB_CONFLICT', item.eventKey, code);
              await options.inbox.markDone(item.eventKey, worker, true);
            } else {
              throw err;
            }
          }
        } catch (err) {
          const code = err instanceof Error ? err.message : 'INBOX_ERROR';
          console.warn('INBOX_DRAIN_RETRY', item.eventKey, code);
          await options.inbox.markFailed(item.eventKey, worker, code).catch(e =>
            console.warn('INBOX_FAIL_RECORD_FAILED', item.eventKey, e instanceof Error ? e.message : 'UNKNOWN'));
        }
      }
    }
    return processed;
  }

  return Object.assign(async (raw: unknown) => {
    const parsed = hook.safeParse(raw);
    if (!parsed.success) return 400;
    try { await deliver(parsed.data); return 204; }
    catch { return 409; }
  }, {
    poll: events.poll,
    drainInbox,
    drainOutbox,
    drainReconciles: () => delivery ? delivery.drainReconciles() : Promise.resolve(0),
    async close() { await delivery?.close(); },
  });
}

async function rawRequestBody(req: NodeJS.ReadableStream, limit = 4 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) throw Error('BODY_TOO_LARGE');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function createGitLabWebhookServer(options: Options) {
  z.int().min(0).max(9000).optional().parse(options.ackTimeoutMs);
  const handler = webhook(options);
  const server = await listen(async (req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && urlPath.startsWith('/webhooks/') && urlPath !== '/webhooks/gitlab') {
      const source = urlPath.slice('/webhooks/'.length);
      if (!options.webhookSources?.has(source)) { res.writeHead(404).end(); return; }
      let rawBody: Buffer;
      try { rawBody = await rawRequestBody(req); }
      catch { res.writeHead(400).end(); return; }
      const result = await ingestGenericWebhook(source, rawBody, req.headers, options.webhookSources, {
        inbox: options.inbox,
        relay: options.relay,
        permissionDomain: options.permissionDomain,
        onEvent: options.onGenericWebhook,
      });
      if (result.status === 202) void handler.drainInbox().catch(e => console.warn('INBOX_KICK_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
      res.writeHead(result.status).end();
      return;
    }
    if (!['/webhook', '/webhooks/gitlab'].includes(urlPath) || req.method !== 'POST') { res.writeHead(404).end(); return; }
    if (!equal(options.secret, String(req.headers['x-gitlab-token'] ?? ''))) { res.writeHead(403).end(); return; }
    let event: unknown;
    try { event = await jsonBody(req); }
    catch { res.writeHead(400).end(); return; }
    if (options.inbox) {
      const parsed = hook.safeParse(event);
      if (!parsed.success) { res.writeHead(400).end(); return; }
      const eventKey = gitlabEventKey(parsed.data);
      const result = await options.inbox.submit(eventKey, { kind: 'gitlab', event: parsed.data }, undefined, 'gitlab');
      if (result.status === 'conflict') { res.writeHead(409).end(); return; }
      void handler.drainInbox().catch(e => console.warn('INBOX_KICK_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
      res.writeHead(202).end();
      return;
    }
    res.writeHead(await handler(event)).end();
  }, options.port, options.host);

  let polling: Promise<void> | undefined;
  let drainingInbox: Promise<number> | undefined;
  let drainingOutbox: Promise<number> | undefined;
  let drainingReconciles: Promise<number> | undefined;
  const pollTimer = options.relay && setInterval(() => {
    polling ??= handler.poll().catch(() => console.error('RELAY_POLL_PENDING')).finally(() => { polling = undefined; });
  }, options.pollIntervalMs ?? 15000).unref();
  const inboxTimer = options.inbox && setInterval(() => {
    drainingInbox ??= handler.drainInbox().catch(() => { console.error('INBOX_DRAIN_PENDING'); return 0; }).finally(() => { drainingInbox = undefined; });
  }, options.drainIntervalMs ?? 1000).unref();
  const outboxTimer = options.outbox && setInterval(() => {
    drainingOutbox ??= handler.drainOutbox().catch(() => { console.error('OUTBOX_DRAIN_PENDING'); return 0; }).finally(() => { drainingOutbox = undefined; });
  }, options.drainIntervalMs ?? 1000).unref();
  const reconcileTimer = options.reconcileQueue && setInterval(() => {
    drainingReconciles ??= handler.drainReconciles().catch(() => { console.error('RECONCILE_DRAIN_PENDING'); return 0; }).finally(() => { drainingReconciles = undefined; });
  }, options.reconcilePollMs ?? 2000).unref();

  return {
    ...server,
    drainInbox: handler.drainInbox,
    drainOutbox: handler.drainOutbox,
    drainReconciles: handler.drainReconciles,
    poll: handler.poll,
    async close() {
      clearInterval(pollTimer);
      clearInterval(inboxTimer);
      clearInterval(outboxTimer);
      clearInterval(reconcileTimer);
      server.close();
      await Promise.all([polling, drainingInbox, drainingOutbox, drainingReconciles]);
      await handler.close();
    },
  };
}
