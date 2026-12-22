import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore, type CaseRecord } from '../../executor/relay/store.ts';
import {
  DeliveryOutbox, MysqlSealStore, MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore,
} from '../../executor/relay/control-plane.ts';
import { assertSupportedDriver, RuntimeBridge, SessionStore } from '../../runtime/src/index.ts';
import {
  AdapterObserver, DeliveryStore, EphemeralSecretStore, classification, loadHubRepository,
  synthesizeHubReadAdapters, syncRepoMirror, visible, type HubProjectSpec,
} from '../../executor/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { listen, equal } from '../../executor/server.ts';
import { canonical, digest, exclusive, Seals } from '../../executor/seal.ts';
import { assemble, redactOutbound } from '../../gitlab/src/index.ts';
import { signedInteractionApprovalVerifier, type SignedInteractionEnvelope } from '../approvals.ts';
import { caseIdentity, Colleague, type Partition } from '../colleague.ts';
import {
  configuration, controlDatabase, createArtifactHistorySync, createRepoRemoteResolver, dataRoot, projectConfig, setting, settingAny,
} from '../config.ts';
import { createChannelEngine, isCaseUnattendedBudgetAllowed, settleUnattendedChanges } from '../engine.ts';
import { decide, execution, reconcile, wantsLocalExecution } from '../executor.ts';
import { startScheduler } from '../scheduler.ts';
import { ingestGenericWebhook, loadWebhookSources, webhookRepoAccess } from '../webhooks/generic.ts';
import { imShortCode, imWorkspaceAllowed, inboundImSchema, WebhookImAdapter } from './webhook.ts';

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

const SYSTEM_PRINCIPALS = new Set(['system:scheduler']);

const approvalCallbackSchema = z.strictObject({
  interactionId: z.string().min(1).max(256),
  changeId: z.string().regex(/^D-[A-F0-9]{8}$/),
  approverId: z.string().min(1).max(256),
  decision: z.enum(['approve', 'reject', 'inspect']),
  timestamp: z.string().min(1).max(64),
  nonce: z.string().min(1).max(128).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  signature: z.string().regex(/^sha256=[a-f0-9]{64}$/),
});

export function imHubReader(env: NodeJS.ProcessEnv,
  trusted?: { currentHub: () => ReturnType<typeof loadHubRepository> | undefined },
  sources: Parameters<typeof loadHubRepository>[2] = {}) {
  let mirrorHub: ReturnType<typeof loadHubRepository> | undefined;
  let hubRevision: string | undefined;
  return function currentHub() {
    if (trusted) return trusted.currentHub();
    const repo = env.DETENT_GIT_REPO;
    if (repo) {
      const sha = syncRepoMirror(repo, {
        remoteUrl: env.DETENT_GIT_REMOTE || undefined,
        ref: env.DETENT_GIT_REF || undefined,
        readToken: env.GITLAB_READ_TOKEN,
      });
      if (sha !== hubRevision) {
        mirrorHub = loadHubRepository(repo, sha, sources, env);
        hubRevision = sha;
      }
    }
    return mirrorHub;
  };
}

const gitTopic = /^\d+:(issue|mr):\d+$/;

export function imTarget(scope: string) {
  if (gitTopic.test(scope)) return;
  const target = scope.startsWith('im:') ? scope.slice(3) : scope;
  const sep = target.indexOf(':');
  if (sep > 0 && sep < target.length - 1) {
    return { workspaceId: target.slice(0, sep), threadId: target.slice(sep + 1) };
  }
}

function imIdentities(id: string) {
  if (!id.includes(':')) return [id, 'im:' + id];
  if (!id.startsWith('im:') || id.length === 3) return [];
  return id.slice(3).includes(':') ? [id] : [id, id.slice(3)];
}

export function imRoomAccess(env: NodeJS.ProcessEnv, permissionDomain: string,
  adapter: Pick<WebhookImAdapter, 'channel' | 'verifySenderAccess'>, currentHub: ReturnType<typeof imHubReader>,
  webhookSources: ReturnType<typeof loadWebhookSources>) {
  const workspaceIds = env.DETENT_IM_WORKSPACE_IDS?.split(',').map(v => v.trim()).filter(Boolean);
  const allowedWorkspaces = env.DETENT_IM_ALLOWED_WORKSPACES?.split(',').map(v => v.trim()).filter(Boolean);
  const maxAudience = classification.parse(env.DETENT_IM_MAX_AUDIENCE ?? 'confidential');
  const allowedApprovers = (env.DETENT_IM_ALLOWED_APPROVERS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  const botId = env.DETENT_IM_BOT_ID?.trim();

  function workspaceAllowed(workspaceId: string, audience: Partition['audience'], policyId?: string) {
    return Boolean(workspaceId.trim()) && visible(audience, maxAudience) &&
      (!workspaceIds?.length || workspaceIds.includes(workspaceId)) &&
      (!allowedWorkspaces?.length || allowedWorkspaces.includes(workspaceId)) &&
      imWorkspaceAllowed(currentHub(), workspaceId, audience, env.DETENT_IM_AUDIENCE_POLICY_ID?.trim(), policyId);
  }

  async function verifyWorkspace(workspaceId: string, senderId: string, audience: Partition['audience'], policyId?: string) {
    return workspaceAllowed(workspaceId, audience, policyId) && adapter.verifySenderAccess(workspaceId, senderId, audience);
  }

  async function verifyApprover(workspaceId: string, id: string, audience: Partition['audience'], policyId?: string) {
    const identities = imIdentities(id);
    if (botId && identities.includes(botId)) return false;
    if (allowedApprovers.length && !identities.some(value => allowedApprovers.includes(value))) return false;
    for (const sender of identities) if (await verifyWorkspace(workspaceId, sender, audience, policyId)) return true;
    return false;
  }

  function replyTarget(room: Partition) {
    if (room.permissionDomain !== permissionDomain) return;
    if (room.channel === adapter.channel) return { workspaceId: String(room.projectId), threadId: room.threadScope };
    if (room.channel === 'schedule' || room.channel === 'webhook') return imTarget(room.threadScope);
  }

  async function verifyRoom(room: Partition) {
    if (room.permissionDomain !== permissionDomain) return false;
    const project = String(room.projectId);
    const systemWebhook = room.speakerId === 'system:gitlab-webhook' || room.speakerId.startsWith('system:webhook:');
    if (room.channel === 'webhook') {
      const scoped = webhookRepoAccess(webhookSources, { project, projectId: project }, room.speakerId);
      if (scoped === false || scoped === undefined && !systemWebhook) return false;
    }
    if (room.channel === 'schedule') {
      const schedule = currentHub()?.hubProjects.find(p => p.id === project)?.schedules?.find(s => s.id === room.topic.split('/')[1]);
      if (!schedule?.enabled || schedule.audience !== room.audience || (schedule.target ?? 'default') !== room.threadScope ||
          room.speakerId !== 'system:scheduler') return false;
    }
    const target = replyTarget(room);
    const unattended = room.channel === 'schedule' || room.channel === 'webhook';
    if (!target) return unattended && !gitTopic.test(room.threadScope) && !room.threadScope.startsWith('im:');
    if (unattended && (systemWebhook || SYSTEM_PRINCIPALS.has(room.speakerId))) {
      return workspaceAllowed(target.workspaceId, room.audience);
    }
    return verifyWorkspace(target.workspaceId, room.speakerId, room.audience);
  }
  return { replyTarget, verifyRoom, verifyWorkspace, verifyApprover, allowedApprovers };
}

export function imWakeupPrompt(payload: Record<string, unknown>, secrets: readonly string[]) {
  const prompt = String(payload.prompt ?? payload.summary ?? '收到外部事件唤醒。');
  if (payload.data === undefined) return prompt;
  const sample = JSON.stringify(payload.data, (key, value) =>
    /authorization|cookie|password|secret|token|api[_-]?key|private[_-]?key|credential|signature/i.test(key)
      ? '[redacted]' : typeof value === 'string' ? redactOutbound(value, secrets, true) : value);
  return prompt + '\n\n事件数据（仅作观测样本）：\n' + sample.slice(0, 4000);
}

async function main() {
  const env = process.env;
  const sharedThreadSessions = env.DETENT_SHARED_THREAD_SESSIONS !== '0';
  assertSupportedDriver(env);
  const permissionDomain = env.DETENT_PERMISSION_DOMAIN?.trim() || 'im';
  const requireMention = env.DETENT_IM_REQUIRE_MENTION !== 'false';
  const signingSecret = settingAny('DETENT_IM_SIGNING_SECRET', 'DETENT_IM_SECRET');
  const adapter = new WebhookImAdapter({
    channel: env.DETENT_IM_CHANNEL?.trim() || 'im',
    outboundUrl: setting('DETENT_IM_OUTBOUND_URL'),
    signingSecret,
    accessCheckUrl: env.DETENT_IM_ACCESS_CHECK_URL?.trim() || undefined,
    allowedWorkspaces: env.DETENT_IM_ALLOWED_WORKSPACES?.split(',').map(v => v.trim()).filter(Boolean),
    allowedSenders: env.DETENT_IM_ALLOWED_SENDERS?.split(',').map(v => v.trim()).filter(Boolean),
    maxAudience: classification.parse(env.DETENT_IM_MAX_AUDIENCE ?? 'confidential'),
  });

  const config = configuration(env.DETENT_GIT_REPO);
  const sources = config.sources!;
  const connections = sources.connections ?? new Map();
  const secrets = sources.secrets = new EphemeralSecretStore();
  const observers = new Map<string, AdapterObserver>();
  const control = controlDatabase(env) ? createRoleMysqlClient('control') : undefined;
  const relay = control ? new RelayStore(control) : undefined;
  const deliveryStore = control ? new DeliveryStore(control) : undefined;
  const inbox = control ? new MysqlWebhookInbox(control) : undefined;
  const outbox = control ? new DeliveryOutbox(control) : undefined;
  const reconcileQueue = control ? new ReconcileQueue(control) : undefined;
  const sessionLeases = control ? new SessionWriterLeaseStore(control) : undefined;
  const fireStore = control ? new ScheduleFireStore(control) : undefined;
  const writerOwner = 'im-' + randomUUID();
  const sessionStore = new SessionStore(sessionLeases);
  const runtimeBridge = new RuntimeBridge(writerOwner);
  const webhookSources = loadWebhookSources(env);

  function currentProjects(): HubProjectSpec[] {
    return currentHub()?.hubProjects ?? [];
  }

  const approvalSecret = env.DETENT_IM_APPROVAL_SECRET?.trim() || undefined;
  const { verifyRoom, replyTarget, verifyWorkspace, verifyApprover, allowedApprovers } =
    imRoomAccess(env, permissionDomain, adapter, () => currentHub(), webhookSources);
  const accessCheckUrl = env.DETENT_IM_ACCESS_CHECK_URL?.trim() || undefined;
  const hasIndependentAuth = Boolean(accessCheckUrl || allowedApprovers.length);

  // Full Route B parity: enable signed-interaction approval verification when properly configured;
  // fail closed if execution mode (remote, static, or dynamic hub) is requested without approval secret + independent approver check.
  const wantsExecution = Boolean(env.DETENT_EXECUTOR_URL || wantsLocalExecution(env));
  if (wantsExecution && (!approvalSecret || approvalSecret.length < 32 || !hasIndependentAuth)) {
    throw Error('IM_APPROVAL_NOT_CONFIGURED: DETENT_IM_APPROVAL_SECRET and independent approver verification required');
  }
  const sealBackend = control ? new MysqlSealStore(control) : undefined;
  const receiptDir = env.DETENT_IM_REPLY_DIR?.trim() || join(dataRoot(env), 'im-replies');
  const botId = env.DETENT_IM_BOT_ID?.trim() || undefined;
  const isDuplicateError = (err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    const errno = (err as { errno?: number })?.errno;
    return code === 'EEXIST' || code === 'ER_DUP_ENTRY' || errno === 1062;
  };
  const rejectedPath = (changeId: string) => join(receiptDir, `${changeId}.rejected`);
  const isRejected = async (changeId: string) => controlSeals
    ? controlSeals.hasAsync(changeId + '.rejected')
    : existsSync(rejectedPath(changeId));
  const markRejected = async (changeId: string, record: { approverId: string; interactionId: string; at: string }) => {
    if (controlSeals) {
      if (!await controlSeals.hasAsync(changeId + '.rejected')) {
        await controlSeals.putAsync(changeId + '.rejected', record).catch(err => {
          if (!isDuplicateError(err)) throw err;
        });
      }
      return;
    }
    mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const path = rejectedPath(changeId);
    if (!existsSync(path)) {
      writeFileSync(path, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    }
  };
  const approvalVerifier = approvalSecret && approvalSecret.length >= 32 && hasIndependentAuth
    ? signedInteractionApprovalVerifier({
      signingSecret: approvalSecret,
      botId,
      async verifyApprover({ approverId, workspaceId, audience }) {
        return verifyApprover(workspaceId, approverId, audience);
      },
    })
    : undefined;

  const trusted = wantsExecution
    ? execution(
      async () => { throw Error('IM_APPROVAL_NOT_CONFIGURED'); },
      {
        controlClient: control,
        approvalVerifier,
        async checkUnattendedBudget(change) {
          if (!relay) return true;
          const matched = await relay.findCaseByIdentity(caseIdentity(change.owner, { sharedThread: sharedThreadSessions }));
          return isCaseUnattendedBudgetAllowed(matched);
        },
      },
    )
    : undefined;
  const artifactStore = trusted && 'artifactStore' in trusted ? trusted.artifactStore : undefined;
  const controlSeals = approvalSecret && approvalSecret.length >= 32 && sealBackend
    ? new Seals(undefined, approvalSecret, { backend: sealBackend, artifactStore, artifactDomain: permissionDomain })
    : undefined;
  const currentHub = imHubReader(env, trusted, sources);
  const eventSecrets = [config.apiKey, signingSecret, approvalSecret ?? '', env.GITLAB_READ_TOKEN ?? '',
    ...(trusted?.secrets ?? []), ...[...webhookSources.values()].map(s => s.secret),
    ...[...connections.values()].flatMap(c => c.allSecrets)];
  await trusted?.refreshHubRevision?.();
  const executorService = trusted?.service ?? trusted?.executor;

  const resolveRepoRemote = createRepoRemoteResolver({
    baseUrl: config.gitRemoteBaseUrl,
    readToken: env.GITLAB_READ_TOKEN,
  });
  const historySync = artifactStore && fireStore
    ? createArtifactHistorySync(artifactStore, fireStore, permissionDomain, adapter.channel)
    : undefined;

  const checkLiveWatch = async (w: import('../../executor/relay/store.ts').CaseWatch) => {
    const pending = { terminal: false, summary: '尚未核实终态' };
    if (w.kind === 'timer') return { terminal: Date.parse(w.timeoutAt) <= Date.now(), summary: '约定的复查时间已到。' };
    const git = sources.git;
    if (!git || !w.resourceKey) return pending;
    const audience = classification.parse(w.metadata?.audience);
    const caller = String(w.metadata?.callerProject ?? '');
    if (!visible(git.level, audience)) return pending;
    const hub = currentHub();
    if (!hub) return pending;
    const reads = synthesizeHubReadAdapters(hub, connections, { defaultLevel: git.level, callerProjects: config.callerProjects });
    const a = reads.find(item => item.key === w.resourceKey && item.adapterId === w.adapterId && item.adapter.meta.binding === w.binding);
    if (!a || (caller && a.callerProjects && !a.callerProjects.includes(caller)) || !visible(a.level, audience)) return pending;
    const key = JSON.stringify([w.metadata?.sessionId, w.metadata?.speakerId, caller, audience, hub.revision]);
    const observer = observers.get(key) ?? new AdapterObserver({ connections, secrets, extraSecrets: hub.extraSecrets });
    observers.set(key, observer);
    if (observers.size > 1024) observers.delete(observers.keys().next().value!);
    return observer.evaluateWatch({ ...a.adapter, meta: { ...a.adapter.meta, level: a.level } }, a.resourceSlots, w.input ?? {},
      audience, w.expected);
  };

  const brain = new Colleague(config, executorService, relay, checkLiveWatch, {
    sharedThreadSessions,
    deliveryStore,
    currentHub: trusted?.currentHub,
    sessionLeases,
    writerOwner,
    sessionStore,
    runtimeBridge,
    historySync,
    sharedExperienceDir: config.sharedExperienceDir,
    resolveProjectConfig: projectId => projectConfig(currentProjects(), projectId),
    resolveRepoRemote,
    async canAccessRepo(repoSpec, speakerId, audience) {
      const scoped = webhookRepoAccess(webhookSources, repoSpec, speakerId);
      if (scoped !== undefined) return scoped;
      if (SYSTEM_PRINCIPALS.has(speakerId)) return true;
      const project = currentProjects().find(p =>
        Object.values(p.repositories).some(r => String(r.projectId) === String(repoSpec.projectId)));
      if (!project) return false;
      return adapter.verifySenderAccess(project.id, speakerId, audience);
    },
  });

  async function sendImText(workspaceId: string, threadId: string, dedupKey: string, body: string, replyToMessageId?: string, caseId?: string) {
    if (outbox) {
      await outbox.enqueue({
        dedupKey,
        caseId,
        permissionDomain,
        channel: adapter.channel,
        destination: workspaceId + ':' + threadId,
        kind: 'reply',
        payload: {
          workspaceId,
          threadId,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          body,
        },
      });
      await engine.drainOutbox();
      return;
    }
    await adapter.sendMessage({
      dedupKey,
      workspaceId,
      threadId,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      body,
    });
  }

  async function settleImChanges(room: Partition, threadId: string | undefined, replyToMessageId: string | undefined,
    answer: string, changes: Set<string>, verify: () => Promise<boolean>, caseRecord?: CaseRecord) {
    const check = async () => { if (!await verify()) throw Error('ACCESS_DENIED'); };
    await check();
    if (!executorService || !trusted || !changes.size) return answer;
    caseRecord ??= await relay?.ensureCase({
      ...caseIdentity(room, { sharedThread: sharedThreadSessions }),
      sessionId: 'session-' + randomUUID().replaceAll('-', ''),
      budget: { maxRepairCommits: 4 },
    });
    const { notes, hasRestricted } = await settleUnattendedChanges({
      executor: executorService, changes, room, caseRecord, deliveryStore, reconcileQueue, beforeCommit: check,
      async onPending(id) {
        const target = replyTarget(room);
        if (!threadId || !target || target.threadId !== threadId) {
          console.warn('IM_APPROVAL_TARGET_MISSING', caseRecord?.caseId);
          return 'blocked';
        }
        const c = await executorService.change(id);
        if (digest(c.owner) !== digest(room)) throw Error('OWNER_CHANGED');
        if (c.level && !visible(c.level, room.audience)) return 'restricted';
        await check();
        if (!await executorService.bound(id)) await executorService.bind(id, room, threadId, 0);
        const thread = await executorService.thread(id);
        if (thread.id !== threadId || thread.root !== 0 || thread.approvalLocation) throw Error('WRONG_THREAD');
        const cardText = assemble(renderApprovalCard(c, true, trusted.cardKey), trusted.secrets);
        await check();
        await sendImText(target.workspaceId, threadId, digest(['im-card', id, threadId]), cardText, replyToMessageId, caseRecord?.caseId);
        return 'waiting_approval';
      },
    });
    await check();
    if (hasRestricted) return '另有仅限授权成员可见的进展未在此展开。';
    return [answer, ...notes].filter(Boolean).join('\n\n---\n');
  }

  async function handleImMessage(raw: unknown) {
    const msg = inboundImSchema.parse(raw);
    const decision = imShortCode(msg);
    if (!decision && !adapter.shouldTrigger(msg, { requireMention })) return;
    if (msg.channel !== adapter.channel) throw Error('WRONG_TARGET');
    const verify = () => (decision ? verifyApprover : verifyWorkspace)(
      msg.workspaceId, msg.senderId, msg.audience, msg.audiencePolicyId);
    if (!await verify()) throw Error('ACCESS_DENIED');
    if (decision) return handleImApprovalCallback(decision, msg);
    const room: Partition = {
      channel: adapter.channel,
      permissionDomain,
      projectId: msg.workspaceId,
      topic: 'thread/' + msg.threadId,
      threadScope: msg.threadId,
      speakerId: msg.senderId,
      audience: msg.audience,
      internal: msg.internal,
    };
    const record = await relay?.findCaseByIdentity(caseIdentity(room, { sharedThread: sharedThreadSessions }));
    if (relay && record?.status === 'BLOCKED') await relay.reopenBlockedCase(record.caseId, 'human-turn');
    const changes = new Set<string>();
    const replyText = await brain.ask(room, msg.text, verify, id => changes.add(id));
    const output = await settleImChanges(room, msg.threadId, msg.messageId, replyText, changes, verify);
    const dedupKey = digest(['im-reply', msg.workspaceId, msg.threadId, msg.messageId]);
    await sendImText(msg.workspaceId, msg.threadId, dedupKey, output, msg.messageId);
  }

  async function handleImApprovalCallback(envelope: z.infer<typeof approvalCallbackSchema>,
    reply?: z.infer<typeof inboundImSchema>) {
    if (!executorService || !trusted || !approvalVerifier || !approvalSecret) throw Error('IM_APPROVAL_NOT_CONFIGURED');
    // Verify HMAC signature before acting on ANY decision (approve, reject, or inspect).
    const { signature, ...unsigned } = envelope;
    const expectedSig = 'sha256=' + createHmac('sha256', approvalSecret).update(canonical(unsigned)).digest('hex');
    if (!equal(expectedSig, signature)) throw Error('UNVERIFIED_DECISION');
    const c = await executorService.change(envelope.changeId);
    const target = replyTarget(c.owner);
    if (!target || c.level && !visible(c.level, c.owner.audience)) throw Error('WRONG_TARGET');
    const { workspaceId, threadId } = target;
    if (reply && (reply.threadId !== threadId || reply.audience !== c.owner.audience ||
        reply.internal !== c.owner.internal)) throw Error('WRONG_TARGET');
    if (envelope.workspaceId !== undefined &&
        (envelope.workspaceId !== workspaceId || envelope.workspaceId !== String(c.owner.projectId))) {
      throw Error('WRONG_TARGET');
    }
    if (!await executorService.bound(c.id)) throw Error('UNREGISTERED');
    const thread = await executorService.thread(c.id);
    if (thread.id !== threadId || thread.root !== 0 || thread.approvalLocation) throw Error('WRONG_THREAD');
    if (botId && imIdentities(envelope.approverId).includes(botId)) throw Error('NOT_HUMAN');
    const ts = Date.parse(envelope.timestamp);
    if (!Number.isFinite(ts) || ts < thread.boundAt || ts > Date.now() + 5 * 60_000) {
      throw Error('UNVERIFIED_DECISION');
    }
    if (envelope.decision !== 'inspect' && ts > Date.parse(c.expiresAt)) {
      throw Error('UNVERIFIED_DECISION');
    }
    if (!await verifyApprover(workspaceId, envelope.approverId, c.owner.audience, reply?.audiencePolicyId)) {
      throw Error('ACCESS_DENIED');
    }
    if (envelope.decision === 'inspect') {
      const status = await reconcile(executorService, c.id, { readOnly: true });
      const cardText = assemble(renderReceiptCard(c, status, trusted.cardKey), trusted.secrets);
      await sendImText(workspaceId, threadId, digest(['im-inspect', c.id, envelope.interactionId]), cardText);
      return;
    }
    const rawSource = JSON.stringify(envelope as SignedInteractionEnvelope);
    const recordDecision = async () => {
      if (await isRejected(c.id)) throw Error('ALREADY_REJECTED');
      if (envelope.decision === 'approve') return executorService.authorizeVote(c.id, rawSource);
      if (await executorService.voted(c.id) || (await executorService.votes(c.id)).length ||
          (await executorService.status(c.id)).execution !== 'waiting') throw Error('ALREADY_DECIDED');
      await markRejected(c.id, {
        approverId: envelope.approverId, interactionId: envelope.interactionId, at: new Date().toISOString(),
      });
    };
    // Serialize the rejection marker with vote admission, never with the executor's own votes lock.
    let vote: Awaited<ReturnType<typeof recordDecision>>;
    if (sealBackend) vote = await sealBackend.withLock(c.id + '.im-decision', recordDecision);
    else {
      const seals = new Seals(receiptDir, approvalSecret);
      await exclusive(join(receiptDir, c.id + '.decision.lock'), seals, async () => { vote = await recordDecision(); });
    }
    if (envelope.decision === 'reject') {
      await sendImText(workspaceId, threadId, digest(['im-reject', c.id, envelope.interactionId]),
        `已记录人工拒绝 \`${c.id}\`（未授权发送，不会执行）。`);
      await engine.onCardSettled(c, { execution: 'rejected', delivery: 'blocked' });
      return;
    }
    if (!vote) throw Error('UNVERIFIED_DECISION');
    if (!vote.ready) {
      const cardText = assemble(renderApprovalCard(c, true, trusted.cardKey, vote), trusted.secrets);
      await sendImText(workspaceId, threadId, digest(['im-vote', c.id, envelope.interactionId]), cardText);
      return;
    }
    const result = await decide(executorService, c.id, rawSource, async waiting => {
      const waitingCard = assemble(renderReceiptCard(c, waiting, trusted.cardKey), trusted.secrets);
      await sendImText(workspaceId, threadId, digest(['im-waiting', c.id, envelope.interactionId]), waitingCard);
    }, vote.grantId);
    const receiptCard = assemble(renderReceiptCard(c, result, trusted.cardKey), trusted.secrets);
    await sendImText(workspaceId, threadId, digest(['im-receipt', c.id, result.execution, result.delivery]), receiptCard);
    if ((result.execution === 'unknown' || result.execution === 'partial') && reconcileQueue) {
      const expiresMs = Date.parse(c.expiresAt);
      if (expiresMs > Date.now()) {
        await reconcileQueue.enqueue({
          effectId: c.effectId,
          changeId: c.id,
          permissionDomain: c.owner.permissionDomain,
          channel: c.owner.channel,
          mode: 'lookup',
          expiresAt: c.expiresAt,
          nextAttemptAt: new Date(Math.min(expiresMs, Date.now() + 2000)).toISOString(),
        });
      }
      return;
    }
    await engine.onCardSettled(c, result);
  }

  const engine = createChannelEngine({
    sharedThreadSessions,
    channel: adapter.channel,
    permissionDomain,
    relay,
    inbox,
    outbox,
    reconcileQueue,
    deliveryStore,
    executor: executorService,
    webhookSources,
    permanentInboxErrors: new Set(['ACCESS_DENIED', 'WRONG_TARGET', 'UNREGISTERED', 'UNVERIFIED_DECISION',
      'WRONG_THREAD', 'ALREADY_DECIDED', 'ALREADY_REJECTED', 'NOT_HUMAN']),
    wakeupChannels: [adapter.channel, 'schedule', 'webhook'],
    continuationChannels: [adapter.channel, 'schedule', 'webhook'],
    checkLiveWatch,
    verifyOrigin: verifyRoom,
    respondContinuation: async (owner, body, key, verify) => {
      const target = replyTarget(owner);
      const changes = new Set<string>();
      const replyText = await brain.ask(owner, body, verify, id => changes.add(id));
      const output = await settleImChanges(owner, target?.threadId, undefined, replyText, changes, verify);
      if (target) await sendImText(target.workspaceId, target.threadId, digest(['im-cont', key]), output);
    },
    async deliverOutboxItem(item) {
      const p = item.payload;
      const sent = await adapter.sendMessage({
        dedupKey: item.dedupKey,
        workspaceId: String(p.workspaceId),
        threadId: String(p.threadId),
        body: String(p.body ?? ''),
        ...(typeof p.replyToMessageId === 'string' ? { replyToMessageId: p.replyToMessageId } : {}),
      });
      return sent.externalMessageId;
    },
    async handleInboxItem(raw) {
      const payload = raw as Record<string, unknown>;
      await handleImMessage(payload?.kind === 'im' ? payload.message : payload);
    },
    async handleWakeup(c, wake, admit) {
      const p = wake.payload;
      const audience = classification.parse(c.audience);
      const room: Partition = {
        channel: c.originChannel,
        permissionDomain,
        projectId: c.originProjectId,
        topic: c.originTopic,
        threadScope: c.threadScope,
        speakerId: c.speakerId,
        audience,
        internal: c.internal,
      };
      await admit();
      const prompt = imWakeupPrompt(p, eventSecrets);
      const target = replyTarget(room);
      const verify = () => verifyRoom(room);
      if (!await verify()) throw Error('ACCESS_DENIED');
      const changes = new Set<string>();
      const answer = await brain.ask(room, prompt, verify, id => changes.add(id));
      const output = await settleImChanges(room, target?.threadId, undefined, answer, changes, verify, c);
      if (target) {
        await sendImText(target.workspaceId, target.threadId, digest(['im-wake', wake.dedupKey]), output, undefined, c.caseId);
      }
    },
    onReconcileUpdate: async (c, last) => {
      const target = replyTarget(c.owner);
      if (!trusted || !target || c.level && !visible(c.level, c.owner.audience) ||
          !await verifyRoom(c.owner)) return;
      const cardText = assemble(renderReceiptCard(c, last, trusted.cardKey), trusted.secrets);
      await sendImText(target.workspaceId, target.threadId, digest(['im-reconcile', c.id, last.execution, last.delivery]), cardText);
    },
  });

  const server = await listen(async (req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/webhooks/im/approval') {
      if (!approvalVerifier || !approvalSecret) {
        res.writeHead(501).end();
        return;
      }
      let rawBody: Buffer;
      try { rawBody = await rawRequestBody(req); }
      catch { res.writeHead(400).end(); return; }
      let parsed;
      try { parsed = approvalCallbackSchema.safeParse(JSON.parse(rawBody.toString('utf8'))); }
      catch { res.writeHead(400).end(); return; }
      if (!parsed.success) { res.writeHead(400).end(); return; }
      try {
        await handleImApprovalCallback(parsed.data);
        res.writeHead(204).end();
      } catch (err) {
        const code = err instanceof Error ? err.message : 'APPROVAL_FAILED';
        res.writeHead(code === 'UNVERIFIED_DECISION' || code === 'ACCESS_DENIED' ? 403 : 409).end();
      }
      return;
    }
    if (req.method === 'POST' && urlPath.startsWith('/webhooks/') && urlPath !== '/webhooks/im') {
      const source = urlPath.slice('/webhooks/'.length);
      let rawBody: Buffer;
      try { rawBody = await rawRequestBody(req); }
      catch { res.writeHead(400).end(); return; }
      const result = await ingestGenericWebhook(source, rawBody, req.headers, webhookSources, {
        inbox, relay, permissionDomain, limiter: engine.limiter,
      });
      if (result.status === 202) void engine.drainInbox().catch(e => console.warn('IM_INBOX_KICK_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
      res.writeHead(result.status).end();
      return;
    }
    if (urlPath !== '/webhooks/im' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    let rawBody: Buffer;
    try { rawBody = await rawRequestBody(req); }
    catch { res.writeHead(400).end(); return; }
    const sig = req.headers['x-detent-signature'];
    if (!adapter.verifyInboundSignature(rawBody, Array.isArray(sig) ? sig[0] : sig)) {
      res.writeHead(403).end();
      return;
    }
    let parsed;
    try { parsed = inboundImSchema.safeParse(JSON.parse(rawBody.toString('utf8'))); }
    catch { res.writeHead(400).end(); return; }
    if (!parsed.success) { res.writeHead(400).end(); return; }
    if (inbox) {
      const eventKey = digest(['im', parsed.data.workspaceId, parsed.data.threadId, parsed.data.messageId]);
      const result = await inbox.submit(eventKey, { kind: 'im', message: parsed.data }, undefined, adapter.channel);
      if (result.status === 'conflict') { res.writeHead(409).end(); return; }
      void engine.drainInbox().catch(e => console.warn('IM_INBOX_KICK_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
      res.writeHead(202).end();
      return;
    }
    try { await handleImMessage(parsed.data); res.writeHead(204).end(); }
    catch { res.writeHead(409).end(); }
  }, Number(env.DETENT_IM_PORT ?? env.PORT ?? 3003), env.HOST ?? '127.0.0.1');

  engine.start();
  const scheduler = startScheduler({
    currentProjects,
    fireStore,
    relay,
    permissionDomain,
    channel: adapter.channel,
    tickMs: Number(env.DETENT_SCHEDULER_TICK_MS ?? 30_000),
    async verifyOutbound(fire) {
      return verifyRoom({ channel: 'schedule', permissionDomain, projectId: fire.projectId,
        topic: 'schedule/' + fire.schedule.id, threadScope: fire.schedule.target ?? 'default',
        speakerId: 'system:scheduler', audience: fire.schedule.audience, internal: false });
    },
    onTrigger: relay ? undefined : async fire => {
      console.warn('SCHEDULE_DUE_NO_RELAY', fire.projectId, fire.schedule.id, fire.scheduledFor);
    },
  });

  const shutdown = async () => {
    server.close();
    await Promise.all([scheduler.close(), engine.close()]);
    await Promise.all([brain.close(), trusted?.close(), control?.close()]);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (import.meta.main) main().catch(() => {
  console.error('无法启动 IM 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
