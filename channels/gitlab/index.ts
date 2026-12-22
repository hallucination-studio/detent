import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { equal, jsonBody, listen } from '../../executor/server.ts';
import type { ApprovalLocation, PreparedChange } from '../../executor/change.ts';
import { classification, visible } from '../../executor/connectors/types.ts';
import { GitLabClient, internalNote, NotSent, signedReply, verifyReply, type Note, type Topic } from '../../gitlab/src/index.ts';
import { assemble, signPreassembled, verifyPreassembled } from '../../gitlab/src/outbound.ts';
import { caseIdentity, roomPartition, type Colleague, type Partition } from '../colleague.ts';
import { parseShortCodeReply, rejectReply, lookupReply } from '../../gitlab/src/approvals.ts';
import { createChannelEngine, tryDelegatedAutoApprove, type SettledCardResult } from '../engine.ts';
import {
  classifyReviewTier, formatChangeRequestPrompt, formatThreadCommentContext,
  type InboundEventKind, type PriorityTier, type TurnPriorityGate,
} from '../events.ts';
import { formatTimestampInZone, mergeBotLabel, type BotLabelPrefix } from '../labels.ts';
import { deliveries, restrictedProgress } from './delivery.ts';
import type { DeliveryOutbox, MysqlWebhookInbox, OutboxRecord, ReconcileQueue } from '../../executor/relay/control-plane.ts';
import type { DeliveryStore } from '../../executor/relay/delivery-store.ts';
import type { SealBackend } from '../../executor/seal.ts';
import type { ArtifactStore } from '../../executor/artifact-store.ts';
import { relayEvents, type RelayOptions } from './relay.ts';
import { gitlabEventKey, hook, type GitLabHookEvent } from './events.ts';
import {
  ingestGenericWebhook, type GenericWebhookEnvelope,
  type ResolvedWebhookSource, type WebhookSourceConfig,
} from '../webhooks/generic.ts';

const id = z.int().positive();
const PERMANENT_GITLAB_ERRORS = new Set([
  'WRONG_TARGET', 'INELIGIBLE', 'UNVERIFIED', 'AUDIENCE_CHANGED', 'NOTE_CHANGED', 'THREAD_CHANGED',
  'WRONG_AUTHOR', 'MISSING_THREAD', 'ALREADY_REJECTED', 'NO_DECISION', 'WRONG_THREAD', 'NOT_HUMAN',
  'UNVERIFIED_DECISION', 'OUT_OF_SCOPE', 'WRONG_AUDIENCE', 'WRONG_TOPIC', 'OWNER_CHANGED',
]);
const formatElapsed = (sec: number) => sec < 60 ? sec + ' 秒' : Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';

function reviewEvidence(item: Awaited<ReturnType<GitLabClient['getMergeRequest']>>) {
  const paths = new Set<string>();
  const addPath = (p: unknown) => { if (typeof p === 'string' && p) paths.add(p); };
  if (Array.isArray(item.changed_paths)) item.changed_paths.forEach(addPath);
  let additions = 0, deletions = 0, hasDiff = false;
  if (Array.isArray(item.changes)) for (const file of item.changes) {
    addPath(file?.old_path);
    addPath(file?.new_path);
    if (typeof file?.diff !== 'string') continue;
    hasDiff = true;
    for (const line of file.diff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++ ')) additions++;
      if (line.startsWith('-') && !line.startsWith('--- ')) deletions++;
    }
  }
  const files = Number(item.changes_count);
  const diffStats = item.diff_stats ?? (hasDiff ? { additions, deletions, files: item.changes?.length }
    : Number.isSafeInteger(files) ? { files } : undefined);
  const pipelineStatus = item.head_pipeline?.status ?? item.pipeline?.status;
  const changedPaths = paths.size ? [...paths] : undefined;
  const reviewTier = classifyReviewTier({
    changedPaths, pipelineFailed: pipelineStatus === 'failed',
    diffLineCount: (diffStats?.additions ?? 0) + (diffStats?.deletions ?? 0),
  });
  return { baseSha: item.diff_refs?.base_sha, changedPaths, diffStats, pipelineStatus, reviewTier };
}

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
    sharedThreadSessions?: boolean;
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
    if (opts.sharedThreadSessions && !opts.discussionId && n.type) return false;
    if (opts.botId !== undefined && n.author.id === opts.botId) {
      if (!opts.conversationRef || !opts.signingKey) return false;
      return verifyReply(n.body, opts.signingKey)?.conversationRef === opts.conversationRef;
    }
    return opts.sharedThreadSessions || opts.speakerId === undefined || n.author.id === opts.speakerId;
  };
  const notes: Note[] = [];
  if (opts.discussionId) {
    const disc = await client.getDiscussion(projectId, topic, opts.discussionId);
    if (disc.id !== opts.discussionId) return [];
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
  sharedThreadSessions?: boolean;
  priorityGate?: TurnPriorityGate;
  maxConcurrentTurns?: number;
  maxConcurrentInbox?: number;
  verifyUnattended?: (owner: Partition) => Promise<boolean>;
  continueUnattended?: (owner: Partition, body: string, key: string, verify: () => Promise<boolean>) => Promise<void>;
  minApproverAccessLevel?: number;
  inbox?: MysqlWebhookInbox;
  outbox?: DeliveryOutbox;
  reconcileQueue?: ReconcileQueue;
  deliveryStore?: DeliveryStore;
  sealBackend?: SealBackend;
  artifactStore?: ArtifactStore;
  artifactDomain?: string;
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

export function webhook(options: Options) {
  const { client, brain, projectId, botId, signingKey, permissionDomain, receiptDir } = options;
  if (!options.secret || signingKey.length < 32 || options.secret === signingKey || !permissionDomain)
    throw Error('INVALID_WEBHOOK_SETTINGS');
  id.parse(projectId);
  id.parse(botId);
  mkdirSync(receiptDir, { mode: 0o700, recursive: true });
  const ref = (purpose: string, raw: string) => createHmac('sha256', signingKey).update(purpose + '\n' + raw).digest('hex');
  const pending = new Map<string, Promise<void>>();
  const reviews = new Map<string, { headSha?: string; controller: AbortController }>();
  const issues = new Map<string, AbortController>();
  let closing = false;
  const allowed = (pid: number) => pid === projectId || !!options.additionalProjectIds?.includes(pid) ||
    options.allowedProjectIds?.(pid) === true;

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

  async function verifyRoomOrigin(owner: Partition, meta?: { sourceNoteId?: number }) {
    if (owner.permissionDomain !== permissionDomain) return false;
    if (owner.channel === 'schedule' || owner.channel === 'webhook') return options.verifyUnattended?.(owner) ?? false;
    if (owner.channel !== 'gitlab') return false;
    const project = Number(owner.projectId), speakerId = Number(owner.speakerId);
    const [kind, rawIid] = owner.topic.split('/');
    if (kind !== 'issue' && kind !== 'mr') return false;
    const topic: Topic = { kind, iid: id.parse(Number(rawIid)) };
    const discussionId = owner.threadScope.startsWith('discussion/')
      ? owner.threadScope.slice('discussion/'.length) : undefined;
    if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, owner.internal ? 30 : 20)) return false;
    const a = await client.resolveWriteAudience(project, topic, {
      internal: owner.internal, discussionId, sourceNoteId: meta?.sourceNoteId, speakerId,
    });
    return a.verified && a.level === owner.audience;
  }

  async function deliverOutboxItem(item: OutboxRecord): Promise<string | undefined> {
    const p = item.payload;
    if (item.kind === 'route') return 'route-stored';
    if (item.kind === 'notice') {
      const targetProject = id.parse(Number(p.projectId));
      const body = String(p.body ?? '');
      if (typeof p.sha === 'string' && !p.mrIid) {
        await client.createCommitComment(targetProject, p.sha, body);
        return p.sha;
      }
      const topic: Topic | undefined = p.mrIid ? { kind: 'mr', iid: id.parse(Number(p.mrIid)) }
        : p.topic && typeof p.topic === 'object' ? p.topic as Topic : undefined;
      if (topic) {
        const internal = Boolean(p.internal);
        if (p.audience !== undefined) {
          if (!allowed(targetProject)) throw Error('OUT_OF_SCOPE');
          const a = await client.resolveWriteAudience(targetProject, topic, { internal });
          if (!a.verified || !visible(classification.parse(p.audience), a.level)) throw Error('AUDIENCE_CHANGED');
        }
        const note = await client.createNote(targetProject, topic, body, internal);
        return String(note.id);
      }
      throw Error('INVALID_NOTICE_PAYLOAD');
    }
    const targetProject = id.parse(Number(p.projectId));
    const topic = p.topic as Topic;
    const internal = Boolean(p.internal);
    const discussionId = typeof p.discussionId === 'string' ? p.discussionId : undefined;
    const body = typeof p.bodyMac === 'string' && typeof p.body === 'string'
      ? verifyPreassembled(p.body, p.bodyMac, signingKey, [options.secret])
      : p.body as string;
    if (p.noteId && item.kind === 'running_note') {
      const current = await client.getNote(targetProject, topic, id.parse(Number(p.noteId)));
      const meta = verifyReply(current.body, signingKey);
      if (meta?.phase === 'sealed') return String(current.id);
    }
    const note = p.noteId
      ? await client.updateNote(targetProject, topic, id.parse(Number(p.noteId)), body, internal, discussionId)
      : discussionId
        ? await client.replyDiscussion(targetProject, topic, discussionId, body, internal)
        : await client.createNote(targetProject, topic, body, internal);
    return String(note.id);
  }

  let engineRef: ReturnType<typeof createChannelEngine>;
  const events = relayEvents(
    options,
    allowed,
    (room, input, key, verify, sourceNoteId, halt) => respond(room, input, key, verify, sourceNoteId, halt),
    () => engineRef.drainWakeups(),
  );
  const delivery = brain.executor && deliveries(
    {
      ...options,
      allowedProjectIds: allowed,
      onCardSettled: (c, result, meta) => engineRef.onCardSettled(c, result, meta),
      cardKey: z.string().min(32).parse(options.cardKey),
    },
    brain.executor,
  );
  engineRef = createChannelEngine({
    channel: 'gitlab',
    sharedThreadSessions: options.sharedThreadSessions,
    priorityGate: options.priorityGate,
    maxConcurrentTurns: options.maxConcurrentTurns,
    maxConcurrentInbox: options.maxConcurrentInbox,
    continuationChannels: options.continueUnattended ? ['gitlab', 'schedule', 'webhook'] : ['gitlab'],
    inboxPriority: 'manual',
    permissionDomain,
    limiter: options.limiter,
    relay: options.relay,
    inbox: options.inbox,
    outbox: options.outbox,
    reconcileQueue: options.reconcileQueue,
    deliveryStore: options.deliveryStore,
    executor: brain.executor,
    webhookSources: options.webhookSources,
    permanentInboxErrors: PERMANENT_GITLAB_ERRORS,
    autoReconcileDelaysMs: options.autoReconcileDelaysMs,
    autoContinueOnSettle: options.autoContinueOnSettle,
    pollIntervalMs: options.pollIntervalMs,
    drainIntervalMs: options.drainIntervalMs,
    reconcilePollMs: options.reconcilePollMs,
    wakeupChannels: ['gitlab', 'policy', 'schedule', 'webhook'],
    checkLiveWatch: options.checkLiveWatch,
    canPollWatch: events.canPollWatch,
    formatWatchMatch: events.formatWatchMatch,
    verifyOrigin: verifyRoomOrigin,
    resolveContinuationMeta: async (c, meta) => {
      if (meta?.sourceNoteId || !c.owner.internal) return meta ?? {};
      const [kind, rawIid] = c.owner.topic.split('/');
      if (kind !== 'issue' && kind !== 'mr') return meta ?? {};
      const discussionId = c.owner.threadScope.startsWith('discussion/')
        ? c.owner.threadScope.slice('discussion/'.length) : undefined;
      const history = await backfillVisibleHistory(client, Number(c.owner.projectId), { kind, iid: id.parse(Number(rawIid)) }, {
        internal: true, discussionId, speakerId: Number(c.owner.speakerId), maxPages: 2, maxItems: 5,
      }).catch(() => []);
      return { sourceNoteId: history.at(-1)?.id };
    },
    respondContinuation: (owner, body, key, verify, sourceNoteId) => owner.channel === 'gitlab'
      ? respond(owner, body, key, verify, sourceNoteId)
      : options.continueUnattended!(owner, body, key, verify),
    deliverOutboxItem,
    handleInboxItem: async raw => {
      const payload = raw as Record<string, unknown>;
      const eventData = payload?.kind === 'gitlab' ? payload.event : payload;
      const parsed = hook.safeParse(eventData);
      if (!parsed.success) throw Error('WRONG_TARGET');
      await deliver(parsed.data);
    },
    handleWakeup: events.handleWakeup,
    onGenericWebhook: options.onGenericWebhook,
    onCardSettled: options.onCardSettled,
    onReconcileCleanup: id => delivery?.onReconcileCleanup(id),
    onReconcileUpdate: (c, last, asyncRunning) => delivery ? delivery.onReconcileUpdate(c, last, asyncRunning) : Promise.resolve(),
    onReconcileSettled: (c, latest) => delivery ? delivery.onReconcileSettled(c, latest) : Promise.resolve(),
  });

  async function deliver(event: GitLabHookEvent) {
    const projectId = event.project.id;
    if (!allowed(projectId)) throw Error('WRONG_TARGET');
    if (event.object_kind === 'pipeline') return events.pipeline(event);
    if (event.object_kind === 'push') {
      if (event.after !== '0'.repeat(40)) {
        await options.onPushEvent?.(event);
        await engineRef.drainWakeups();
      }
      return;
    }
    const { object_attributes: attrs, object_kind: kind, user } = event;
    const inbound: InboundEventKind = kind === 'note' ? 'thread_comment' : kind === 'issue' ? 'work_item' : 'change_request';
    const note = inbound === 'thread_comment';
    if (inbound !== 'change_request' && (attrs.system || user.id === botId ||
        (note ? attrs.action && attrs.action !== 'create' : attrs.action !== 'open' && attrs.action !== 'close'))) return;
    if (note && !['Issue', 'MergeRequest'].includes(attrs.noteable_type ?? ''))
      throw Error('WRONG_TARGET');
    const issue = note ? attrs.noteable_type === 'Issue' : kind === 'issue';
    const topic: Topic = { kind: issue ? 'issue' : 'mr',
      iid: id.parse(note ? (issue ? event.issue : event.merge_request)?.iid : attrs.iid) };
    if (kind === 'issue' && attrs.action === 'close') {
      issues.get(projectId + ':issue/' + topic.iid)?.abort(Error('ISSUE_CLOSED'));
      return;
    }
    if (kind === 'issue' && closing) return;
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
    if (kind === 'merge_request') {
      const key = projectId + ':mr/' + topic.iid;
      const active = reviews.get(key);
      const action = attrs.action;
      if (action === 'merge' || action === 'close') {
        active?.controller.abort(Error('MR_TERMINAL'));
        return;
      }
      if (closing || action !== 'open' && action !== 'update') return;
      const headSha = attrs.last_commit?.id;
      if (action === 'update' && (!headSha || active?.headSha === headSha || !active && attrs.oldrev === headSha)) return;
      if (active && action === 'open') return;
      const controller = new AbortController();
      const review = { headSha, controller };
      reviews.set(key, review);
      active?.controller.abort(Error('MR_SUPERSEDED'));
      try {
        const audience = await access();
        if (controller.signal.aborted) return;
        const item = await client.getMergeRequest(projectId, topic.iid);
        if (controller.signal.aborted || item.state === 'closed' || item.state === 'merged') return;
        // A push can be made by another eligible member. Only the opening event asserts authorship.
        if ((action === 'open' && item.author?.id !== user.id) || item.iid !== topic.iid || !item.title) throw Error('WRONG_AUTHOR');
        if (!issue && /(?:^|\n)detent-effect: [a-f0-9]{64}\ndetent-request: [a-f0-9]{64}(?:\ndetent-fence: \d+)?\s*$/.test(item.description ?? '')) return;
        review.headSha = headSha ?? item.sha ?? item.diff_refs?.head_sha;
        const input = formatChangeRequestPrompt({
          action, mrIid: topic.iid, title: item.title, description: item.description,
          sourceBranch: item.source_branch ?? attrs.source_branch, targetBranch: item.target_branch ?? attrs.target_branch,
          headSha: review.headSha, ...reviewEvidence(item),
        });
        const room: Partition = { channel: 'gitlab', permissionDomain, projectId, topic: 'mr/' + topic.iid,
          speakerId: String(user.id), audience, internal: false, threadScope: 'timeline' };
        const turnKey = kind + '/' + attrs.id + (review.headSha ? '/' + review.headSha : '');
        await respond(room, input, turnKey, async () => await access() === audience, undefined, false,
          { kind: inbound, signal: controller.signal, priority: 'P2' });
      } finally {
        if (reviews.get(key) === review) reviews.delete(key);
      }
      return;
    }
    if (kind === 'issue') {
      const issueKey = projectId + ':issue/' + topic.iid;
      const controller = new AbortController();
      const active = issues.get(issueKey);
      issues.set(issueKey, controller);
      active?.abort(Error('ISSUE_SUPERSEDED'));
      try {
        const audience = await access();
        if (controller.signal.aborted) return;
        const item = await client.getIssue(projectId, topic.iid);
        if (controller.signal.aborted) return;
        if (item.author?.id !== user.id || item.iid !== topic.iid || !item.title) throw Error('WRONG_AUTHOR');
        const input = [item.title, item.description].filter(Boolean).join('\n\n');
        const room: Partition = { channel: 'gitlab', permissionDomain, projectId, topic: 'issue/' + topic.iid,
          speakerId: String(user.id), audience, internal: false, threadScope: 'timeline' };
        const verify = async () => await access() === audience;
        return await respond(room, input, kind + '/' + attrs.id, verify, sourceNoteId, false,
          { kind: inbound, signal: controller.signal, priority: 'P0' });
      } finally {
        if (issues.get(issueKey) === controller) issues.delete(issueKey);
      }
    }
    const audience = await access();
    const verify = async () => await access() === audience;
    const check = async () => { if (!await verify()) throw Error('AUDIENCE_CHANGED'); };
    const original = await client.getNote(projectId, topic, attrs.id);
    if (original.id !== attrs.id || original.author.id !== user.id || original.system !== false ||
        internalNote(original) !== internal || original.type === 'DiscussionNote' && !discussionId) throw Error('NOTE_CHANGED');
    if (discussionId) {
      await check();
      const discussion = await client.getDiscussion(projectId, topic, discussionId);
      if (discussion.id !== discussionId || !discussion.notes.some(n => n.id === attrs.id)) throw Error('THREAD_CHANGED');
      if (discussion.individual_note === true) discussionId = undefined;
    }
    const room: Partition = { channel: 'gitlab', permissionDomain, projectId, topic: topic.kind + '/' + topic.iid,
      speakerId: String(user.id), audience, internal, threadScope: discussionId ? 'discussion/' + discussionId : 'timeline' };
    if (delivery && discussionId) {
      const approval = parseShortCodeReply(original.body);
      const rejection = rejectReply(original.body);
      const lookup = lookupReply(original.body);
      const code = approval ?? rejection ?? lookup;
      if (code) return delivery.reply(code, approval ? 'approve' : rejection ? 'reject' : 'inspect', room, attrs.id, check);
    }
    if (options.requireMention && options.botUsername) {
      const escaped = options.botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const noteText = original.body;
      const mentioned = new RegExp('(?:^|[^\\w@])@' + escaped + '(?![\\w-])', 'i').test(noteText);
      if (!mentioned) return;
    }

    const mr = issue ? undefined : await Promise.resolve().then(() => client.getMergeRequest?.(projectId, topic.iid))
      .catch(() => undefined);
    const input = formatThreadCommentContext({
      anchorKind: issue ? 'work_item' : 'change_request', body: original.body,
      mr: issue ? undefined : { iid: topic.iid, sourceBranch: mr?.source_branch, targetBranch: mr?.target_branch, headSha: mr?.sha },
    });
    return respond(room, input, kind + '/' + attrs.id, verify, sourceNoteId, false, { kind: inbound, priority: 'P0' });
  }

  async function respond(room: Partition, input: string, key: string, verify: () => Promise<boolean>, sourceNoteId?: number,
    halt = false, opts?: { kind?: InboundEventKind; signal?: AbortSignal; priority?: PriorityTier }) {
    const signal = opts?.signal;
    const projectId = Number(room.projectId);
    const [kind, iid] = room.topic.split('/');
    const topic: Topic = { kind: z.enum(['issue', 'mr']).parse(kind), iid: id.parse(Number(iid)) };
    const { internal, threadScope } = room;
    const discussionId = threadScope === 'timeline' ? undefined : threadScope.split('/')[1];
    const check = async () => { if (!await verify()) throw Error('AUDIENCE_CHANGED'); };
    const conversationRef = ref('conversation', roomPartition(room, options.sharedThreadSessions));
    const [eventKind, eventId, ...revision] = key.split('/');
    const turnRef = ref('turn', JSON.stringify([conversationRef, ...(
      eventId === undefined ? ['wake', key] : [eventKind, Number(eventId), ...revision])]));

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
      if (signal?.aborted) return;
      const privateNotice = join(receiptDir, turnRef + '.notice');
      if (existsSync(privateNotice)) return;
      const prior = await discover();
      if (prior?.phase === 'sealed') return;
      let running = prior?.candidate;
      const reply = (body: string, phase: 'running' | 'sealed', status: 'working' | 'done' | 'blocked' | 'waiting_approval') =>
        signedReply(body, { v: 1, conversationRef, turnRef, phase, status, time: new Date().toISOString() },
          signingKey, [options.secret], [client.baseUrl], { allowLocalRefs: true });
      async function send(parts: ReturnType<typeof reply> | string, kind: 'reply' | 'running_note' = 'reply', dedupSuffix?: string) {
        if (kind === 'running_note' && (settled || signal?.aborted)) return running;
        if (running) {
          await check();
          const current = await client.getNote(projectId, topic, running.id);
          if (current.author.id !== botId || current.id !== running.id || current.body !== running.body ||
              internalNote(current) !== internal || verifyReply(current.body, signingKey)?.phase !== 'running')
            throw Error('REPLY_CHANGED');
          await check();
          if (options.outbox) {
            const rendered = assemble(parts, [options.secret]);
            const bodyMac = signPreassembled(rendered, signingKey);
            await options.outbox.enqueue({
              dedupKey: 'turn:' + turnRef + ':' + kind + ':' + (dedupSuffix ?? 'update'),
              permissionDomain: room.permissionDomain,
              channel: 'gitlab',
              destination: `project/${projectId}/${room.topic}:${threadScope}`,
              kind,
              payload: { projectId, topic, internal, discussionId, noteId: current.id, body: rendered, bodyMac },
            });
            await engineRef.drainOutbox();
            return (await discover())?.candidate ?? current;
          }
          return client.updateNote(projectId, topic, current.id, parts, internal, discussionId);
        }
        await check();
        if (options.outbox) {
          const rendered = assemble(parts, [options.secret]);
          const bodyMac = signPreassembled(rendered, signingKey);
          await options.outbox.enqueue({
            dedupKey: 'turn:' + turnRef + ':' + kind + ':' + (dedupSuffix ?? 'initial'),
            permissionDomain: room.permissionDomain,
            channel: 'gitlab',
            destination: `project/${projectId}/${room.topic}:${threadScope}`,
            kind,
            payload: { projectId, topic, internal, discussionId, body: rendered, bodyMac },
          });
          await engineRef.drainOutbox();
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
      if (options.backfillHistory && !halt && sourceNoteId) {
        const priorNotes = await backfillVisibleHistory(client, projectId, topic, {
          internal, discussionId, beforeNoteId: sourceNoteId,
          sharedThreadSessions: options.sharedThreadSessions,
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
      const stopTimer = () => clearTimeout(timer);
      signal?.addEventListener('abort', stopTimer, { once: true });
      function heartbeat() {
        progress = (progress ?? Promise.resolve()).then(async () => {
          if (settled || signal?.aborted) return;
          const elapsed = formatElapsed(Math.floor((Date.now() - started) / 1000));
          const stamp = options.timeZone ? ' · ' + formatTimestampInZone(Date.now(), options.timeZone) : '';
          running = await send(reply('还在核对 · ' + elapsed + stamp, 'running', 'working'), 'running_note', elapsed);
        }).catch(() => console.error('PROGRESS_UNCONFIRMED')).then(() => {
          if (!settled && !signal?.aborted && running) timer = setTimeout(heartbeat, Date.now() - started < 60_000 ? 15_000 : 60_000);
        });
      }
      let output: string;
      let status: 'done' | 'blocked' | 'waiting_approval' = 'done';
      const changes = new Set<string>();
      try {
        if (halt) { output = input; status = 'blocked'; }
        else {
          signal?.throwIfAborted();
          if (options.relay && (opts?.kind === 'thread_comment' || opts?.kind === 'work_item')) {
            const record = await options.relay.findCaseByIdentity?.(caseIdentity(room, { sharedThread: options.sharedThreadSessions }));
            if (record?.status === 'BLOCKED') {
              await check();
              signal?.throwIfAborted();
              await options.relay.reopenBlockedCase(record.caseId, 'human-turn');
            }
          }
          // An automatic review cannot turn proposed changes into approvals or writes.
          const onChange = opts?.kind === 'change_request' ? undefined : (id: string) => changes.add(id);
          output = await brain.ask(room, effectiveInput, verify, onChange, sourceNoteId,
            { signal, sharedThreadSessions: options.sharedThreadSessions });
        }
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        changes.clear();
        if (signal?.aborted) output = '';
        else if (code === 'SESSION_WRITER_BUSY' || code === 'LAB_LIMIT') throw err;
        else if (/disposed|ABORTED|LAB_EXPIRED/i.test(code)) {
          output = '本轮实验室会话超时中止，未完成全部核查（请按需手动续跑）。';
          status = 'blocked';
        } else {
          console.warn('TURN_FAILED', err instanceof Error ? err.message : 'UNKNOWN');
          output = '这轮没能取得完整答案，结论仍未知。';
          status = 'blocked';
        }
      } finally {
        settled = true;
        stopTimer();
        signal?.removeEventListener('abort', stopTimer);
      }
      await progress;
      if (progress && !running) {
        const remote = await discover();
        if (remote?.phase === 'sealed') return;
        running = remote?.candidate;
      }
      if (signal?.aborted) {
        if (!running) return;
        const reason = signal.reason?.message;
        output = reason === 'MR_TERMINAL' ? 'MR 已合并或关闭，自动评审已结束。'
          : reason === 'MR_SUPERSEDED' ? 'MR 已更新至新提交，旧评审已自动终止。'
          : reason === 'ISSUE_CLOSED' ? 'Issue 已关闭，本轮处理已结束。'
          : reason === 'ISSUE_SUPERSEDED' ? 'Issue 已有新请求，旧处理已终止。'
          : '服务正在关闭，本轮评审未完成。';
        status = ['MR_TERMINAL', 'MR_SUPERSEDED', 'ISSUE_CLOSED', 'ISSUE_SUPERSEDED'].includes(reason) ? 'done' : 'blocked';
        changes.clear();
      }
      let hidden = false;
      const caseRecord = delivery && brain.executor && changes.size && options.relay && typeof options.relay.ensureCase === 'function'
        ? await options.relay.ensureCase({
          ...caseIdentity(room, { sharedThread: options.sharedThreadSessions }),
          sessionId: 'session-' + conversationRef.slice(0, 32),
          budget: { maxRepairCommits: 4 },
        }).catch(() => undefined)
        : undefined;
      if (delivery && brain.executor) for (const id of changes) {
        const outcome = await tryDelegatedAutoApprove({
          executor: brain.executor,
          changeId: id,
          room,
          caseRecord,
          reconcileQueue: options.reconcileQueue,
          deliveryStore: options.deliveryStore,
          autoReconcileDelaysMs: options.autoReconcileDelaysMs,
          beforeCommit: check,
        });
        if (outcome.attempted) {
          if (!outcome.confirmed) status = 'blocked';
          output = output.trim() ? output.trim() + '\n\n---\n' + outcome.note : outcome.note!;
          continue;
        }
        const current = await delivery.preview(id, room, check, false, sourceNoteId);
        if (current === 'restricted') { hidden = true; continue; }
        if (status === 'done' || current === 'blocked') status = current;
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
    async function serialize() {
      const previous = pending.get(conversationRef) ?? Promise.resolve();
      const task = previous.then(publish, publish);
      pending.set(conversationRef, task);
      try { await task; } finally { if (pending.get(conversationRef) === task) pending.delete(conversationRef); }
    }
    // Engine wakeups and continuations already own a slot.
    if (!opts?.priority) return serialize();
    try { await engineRef.runWithPriority(opts.priority, serialize, signal); }
    catch (err) { if (!signal?.aborted || err !== signal.reason) throw err; }
  }

  return Object.assign(async (raw: unknown) => {
    const parsed = hook.safeParse(raw);
    if (!parsed.success) return 400;
    try { await deliver(parsed.data); return 204; }
    catch { return 409; }
  }, {
    limiter: engineRef.limiter,
    async previewChange(changeId: string, owner: Partition, verify: () => Promise<boolean>,
      notifyOrigin = true, sourceNoteId?: number, fallbackLocation?: ApprovalLocation) {
      if (!delivery) throw Error('MISSING_EXECUTOR');
      const check = async () => { if (!await verify()) throw Error('AUDIENCE_CHANGED'); };
      await check();
      const status = await delivery.preview(changeId, owner, check, notifyOrigin, sourceNoteId, fallbackLocation);
      return status === 'done' ? undefined : status;
    },
    poll: engineRef.pollWatches,
    drainInbox: engineRef.drainInbox,
    drainOutbox: engineRef.drainOutbox,
    drainWakeups: engineRef.drainWakeups,
    drainReconciles: engineRef.drainReconciles,
    startTimers: engineRef.start,
    async close() {
      closing = true;
      for (const { controller } of reviews.values()) controller.abort(Error('ABORTED'));
      for (const controller of issues.values()) controller.abort(Error('ABORTED'));
      await engineRef.close();
      await Promise.allSettled(pending.values());
      await delivery?.close();
    },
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
        limiter: handler.limiter,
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

  handler.startTimers();

  return {
    ...server,
    previewChange: handler.previewChange,
    drainInbox: handler.drainInbox,
    drainOutbox: handler.drainOutbox,
    drainWakeups: handler.drainWakeups,
    drainReconciles: handler.drainReconciles,
    poll: handler.poll,
    async close() {
      server.close();
      await handler.close();
    },
  };
}
