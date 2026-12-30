import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore, type CaseRecord } from '../../executor/relay/store.ts';
import {
  DeliveryOutbox, MysqlSealStore, MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore,
} from '../../executor/relay/control-plane.ts';
import { assertSupportedDriver } from '../../runtime/src/index.ts';
import { classification, visible, type ActionProposal, type ExecutionReceipt, type GatewayDispatchResult, type Partition, type WakeupPayload } from '../../executor/contracts.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { listen, equal } from '../../executor/server.ts';
import { canonical, digest, Seals } from '../../executor/seal.ts';
import { assemble } from '../../gitlab/src/index.ts';
import { signedInteractionPayload, type SignedInteractionEnvelope } from '../approvals.ts';
import { caseIdentity, Colleague, partition } from '../colleague.ts';
import { channelArtifacts, configuration, controlDatabase, createGovernanceRepoAccessCheck, createKeyringRepoResolver,
  openChannelHub, remoteGateway, setting } from '../config.ts';
import { settleProposalAndContinue, acceptsUnattended, caseOwner, commitOnce, createChannelEngine, tryDelegatedAutoApprove, wakeupPrompt } from '../engine.ts';
import { startScheduler, type SchedulerOptions } from '../scheduler.ts';
import { ingestGenericWebhook, loadWebhookSources } from '../webhooks/generic.ts';
import { checkLiveWatch } from '../gitlab/automation.ts';
import { imApprovalReply, imWorkspaceAllowed, inboundImSchema, WebhookImAdapter } from './webhook.ts';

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

export async function startIm() {
  const env = process.env;
  assertSupportedDriver(env);
  const permissionDomain = env.DETENT_PERMISSION_DOMAIN?.trim() || 'im';
  const sharedThreadSessions = env.DETENT_SHARED_THREAD_SESSIONS !== '0';
  const requireMention = env.DETENT_IM_REQUIRE_MENTION !== 'false';
  const signingSecret = setting('DETENT_IM_SIGNING_SECRET');
  const approvalThread = z.string().trim().min(1).max(256).optional().parse(env.DETENT_IM_APPROVAL_THREAD);
  const approvalSecret = env.DETENT_IM_APPROVAL_SECRET?.trim();
  const allowedApprovers = env.DETENT_IM_ALLOWED_APPROVERS?.split(',').map(v => v.trim()).filter(Boolean) ?? [];
  const accessCheckUrl = env.DETENT_IM_ACCESS_CHECK_URL?.trim();
  const gateway = remoteGateway();
  const cardKey = gateway ? setting('BOT_TURN_KEY') : '';
  if (gateway && (!approvalSecret || approvalSecret.length < 32 || approvalSecret === signingSecret ||
      !allowedApprovers.length && !accessCheckUrl)) throw Error('IM_APPROVAL_NOT_CONFIGURED');
  const config = configuration();
  const webhookSources = loadWebhookSources(env);
  const secrets = [config.apiKey, signingSecret, approvalSecret ?? '', cardKey, env.DETENT_EXECUTOR_TOKEN ?? '',
    ...[...webhookSources.values()].map(spec => spec.secret)];
  const adapter = new WebhookImAdapter({
    channel: env.DETENT_IM_CHANNEL, outboundUrl: setting('DETENT_IM_OUTBOUND_URL'), signingSecret, secrets, accessCheckUrl,
    allowedWorkspaces: env.DETENT_IM_ALLOWED_WORKSPACES?.split(',').map(v => v.trim()).filter(Boolean),
    allowedSenders: env.DETENT_IM_ALLOWED_SENDERS?.split(',').map(v => v.trim()).filter(Boolean),
    maxAudience: classification.parse(env.DETENT_IM_MAX_AUDIENCE ?? 'confidential'),
  });
  const control = controlDatabase(env) ? createRoleMysqlClient('control') : undefined;
  if (gateway && !control) throw Error('MISSING_CONTROL_DATABASE');
  const relay = control && new RelayStore(control);
  const inbox = control && new MysqlWebhookInbox(control, { permissionDomain, channel: adapter.channel });
  const outbox = control && new DeliveryOutbox(control);
  const fireStore = control && new ScheduleFireStore(control);
  const { artifactStore, historySync } = channelArtifacts(fireStore, permissionDomain, adapter.channel);
  const backend = control && new MysqlSealStore(control);
  const seals = backend && approvalSecret ? new Seals(undefined, approvalSecret, { backend, artifactStore, artifactDomain: permissionDomain }) : undefined;
  const hub = await openChannelHub(gateway);
  const poll = (watch: Parameters<typeof checkLiveWatch>[0]) => checkLiveWatch(watch, { gateway });
  const reconcileQueue = control && new ReconcileQueue(control);
  const brain = new Colleague(config, gateway, relay, poll, {
    onDispatchReceipt: relay && ((p, r, sourceNoteId) => settleProposalAndContinue(p, r,
      { relay, reconcileQueue, sharedThreadSessions, sourceNoteId })),
    historySync, sharedThreadSessions, currentHub: hub.currentHub, resolveProjectConfig: hub.resolveProjectConfig,
    resolveRepoRemote: createKeyringRepoResolver(env), canAccessRepo: createGovernanceRepoAccessCheck(hub.currentGovernance),
    sessionLeases: control && new SessionWriterLeaseStore(control),
  });

  async function verifyRoom(room: Partition) {
    if (room.permissionDomain !== permissionDomain) return false;
    if (room.channel !== adapter.channel) return acceptsUnattended(room, hub.currentGovernance());
    const workspaceId = String(room.projectId);
    return imWorkspaceAllowed(hub.currentGovernance(), workspaceId, room.audience) &&
      await adapter.verifySenderAccess(workspaceId, room.speakerId, room.audience);
  }

  function notifyThread(room: Partition) {
    const rules = hub.currentGovernance().wakeups.filter(w =>
      w.id === room.threadScope && (w.project ?? 'hub') === String(room.projectId));
    if (rules.length === 1 && rules[0].audience === room.audience) return rules[0].notifyTarget?.imThreadId;
  }

  function unattendedWorkspaceAllowed(room: Partition) {
    const workspaceId = String(room.projectId);
    return acceptsUnattended(room, hub.currentGovernance()) &&
      adapter.permitsWorkspace(workspaceId, room.audience) &&
      imWorkspaceAllowed(hub.currentGovernance(), workspaceId, room.audience);
  }

  function permittedThreads(room: Partition): string[] {
    if (room.channel === adapter.channel) return [room.threadScope];
    if (!unattendedWorkspaceAllowed(room)) return [];
    return [...new Set([approvalThread, notifyThread(room)].filter((t): t is string => Boolean(t)))];
  }

  function approvalDestination(room: Partition) {
    const workspaceId = String(room.projectId);
    if (room.channel === adapter.channel) return { workspaceId, threadId: room.threadScope };
    const threadId = approvalThread ?? notifyThread(room);
    if (threadId && unattendedWorkspaceAllowed(room)) return { workspaceId, threadId };
  }

  function notifyDestination(room: Partition) {
    const workspaceId = String(room.projectId);
    if (room.channel === adapter.channel) return { workspaceId, threadId: room.threadScope };
    const threadId = notifyThread(room);
    if (threadId && unattendedWorkspaceAllowed(room)) return { workspaceId, threadId };
  }

  async function send(room: Partition, key: string, body: string, threadId?: string, requiresNotify = false) {
    const workspaceId = String(room.projectId);
    const allowedThreads = permittedThreads(room);
    const resolvedThread = threadId ?? (requiresNotify ? notifyDestination(room)?.threadId : approvalDestination(room)?.threadId);
    if (!resolvedThread || !allowedThreads.includes(resolvedThread) ||
        requiresNotify && notifyThread(room) !== resolvedThread || !await verifyRoom(room)) throw Error('ACCESS_DENIED');
    const msg = { workspaceId, threadId: resolvedThread, body, dedupKey: key };
    if (!outbox) return adapter.sendMessage(msg);
    await outbox.enqueue({ dedupKey: key, permissionDomain, channel: adapter.channel,
      destination: msg.workspaceId + ':' + msg.threadId, kind: 'reply', payload: { room, msg, requiresNotify } });
    await engine.drainOutbox();
  }

  async function showReceipt(proposal: ActionProposal, receipt: ExecutionReceipt) {
    const room = proposal.owner;
    if (!visible(proposal.level, room.audience)) return;
    const bound = room.channel === adapter.channel ? room.threadScope : (await gateway?.thread(proposal.id))?.id;
    if (!bound || !permittedThreads(room).includes(bound)) return;
    await send(room, digest(['receipt', proposal.id, receipt.status, receipt.appliedCount]),
      assemble(renderReceiptCard(proposal, receipt, cardKey), secrets), bound);
  }

  async function respond(room: Partition, text: string, key: string, record?: CaseRecord,
    options?: { postUnattendedReply?: boolean; settledProposalId?: string; continuation?: boolean; wakePayload?: WakeupPayload }) {
    const verify = () => verifyRoom(room);
    const check = async () => { if (!await verify()) throw Error('ACCESS_DENIED'); };
    await check();
    let mutated = false;
    const onMutation = () => { mutated = true; };
    const proposals = new Map<string, Extract<GatewayDispatchResult, { outcome: 'gated' }>>();
    const settle = engine.settleProposalAndContinue;
    try {
      const answer = await brain.ask(room, text, verify, (id, result) => proposals.set(id, result), undefined,
        { onMutation, continuation: options?.continuation, wakePayload: options?.wakePayload });
      if (proposals.size && !record) record = await relay?.findCaseByIdentity(caseIdentity(room, { sharedThread: sharedThreadSessions }));
      let hidden = false;
      if (gateway) for (const [id, { receipt: dispatched }] of proposals) {
        const proposal = await gateway.proposal(id);
        if (proposal.id !== id || partition(proposal.owner) !== partition(room)) throw Error('OWNER_CHANGED');
        const prior = dispatched ?? await gateway.receipt(id);
        if (prior && prior.status !== 'waiting') {
          await settle(proposal, prior);
          await showReceipt(proposal, prior);
          continue;
        }
        const delegated = await tryDelegatedAutoApprove({ gateway, proposal, caseRecord: record,
          beforeCommit: check, settle, beforeSend: onMutation });
        if (delegated) {
          await showReceipt(proposal, delegated);
          continue;
        }
        if (!visible(proposal.level, room.audience)) { hidden = true; continue; }
        const target = approvalDestination(room);
        if (!target) {
          console.warn('IM_APPROVAL_TARGET_MISSING', id);
          continue;
        }
        await check();
        if (!await gateway.bound(id)) await gateway.bind(id, room, target.threadId, 0);
        const thread = await gateway.thread(id);
        if (!thread || !permittedThreads(room).includes(thread.id) || thread.root !== 0 || thread.approvalLocation)
          throw Error('WRONG_THREAD');
        await send(room, digest(['card', id]), assemble(renderApprovalCard(proposal, true, cardKey), secrets), thread.id);
        if (record) await relay?.markCaseWaitingApproval(record.caseId);
      }
      const unattended = room.channel !== adapter.channel;
      let targetThread: string | undefined;
      if (unattended) {
        if (!record || !options?.postUnattendedReply || !answer.trim() || proposals.size !== 0) return;
        const id = options.settledProposalId;
        if (id) {
          if (!gateway) return;
          const proposal = await gateway.proposal(id);
          const thread = await gateway.thread(id);
          if (proposal.id !== id || partition(proposal.owner) !== partition(room) || !visible(proposal.level, room.audience) ||
              !thread || !permittedThreads(room).includes(thread.id) || thread.root !== 0 || thread.approvalLocation) return;
          targetThread = thread.id;
        } else {
          targetThread = notifyDestination(room)?.threadId;
          if (!targetThread) return;
        }
      } else {
        targetThread = room.threadScope;
      }
      await send(room, digest(['reply', room, key]),
        hidden ? '另有仅限授权成员可见的进展未在此展开。' : assemble(answer, secrets),
        targetThread, unattended && !options?.settledProposalId);
    } catch (error) {
      if (!mutated) throw error;
      console.warn('IM_POST_MUTATION_ERROR', error instanceof Error ? error.message : 'UNKNOWN');
      if (gateway) for (const [id, { proposal, receipt: dispatched }] of proposals) {
        const prior = dispatched ?? await Promise.resolve().then(() => gateway.receipt(id)).catch(() => undefined);
        if (prior && prior.status !== 'waiting') {
          await settle(proposal, prior).catch(err =>
            console.warn('IM_SETTLE_RECOVERY_FAILED', id, err instanceof Error ? err.message : 'UNKNOWN'));
        }
      }
    }
  }

  async function handleImMessage(raw: unknown) {
    const msg = inboundImSchema.parse(raw);
    if (msg.channel !== adapter.channel || msg.senderId === env.DETENT_IM_BOT_ID) throw Error('WRONG_TARGET');
    const room: Partition = { channel: adapter.channel, permissionDomain, projectId: msg.workspaceId,
      topic: 'thread/' + msg.threadId, threadScope: msg.threadId, speakerId: msg.senderId,
      audience: msg.audience, internal: msg.internal };
    const approval = imApprovalReply(msg);
    if (approval) return handleImApprovalReply(approval, msg, room);
    if (!adapter.shouldTrigger(msg, { requireMention })) return;
    if (!await verifyRoom(room)) throw Error('ACCESS_DENIED');
    let record = await relay?.findCaseByIdentity(caseIdentity(room, { sharedThread: sharedThreadSessions }));
    if (relay && record) {
      await relay.clearRejectedDigests(record.caseId);
      await relay.reopenWaitingCase(record.caseId);
      if (record.status === 'BLOCKED') record = await relay.reopenBlockedCase(record.caseId, 'human-turn');
    }
    await respond(room, msg.text, msg.messageId, record);
  }

  async function handleImApprovalReply(
    reply: NonNullable<ReturnType<typeof imApprovalReply>>,
    msg: z.infer<typeof inboundImSchema>,
    room: Partition,
  ) {
    if (!gateway || !approvalSecret || !seals || !backend) throw Error('IM_APPROVAL_NOT_CONFIGURED');
    if (!await verifyRoom(room)) throw Error('ACCESS_DENIED');
    const candidates = await brain.pendingProposalIds(room);
    const matched: SignedInteractionEnvelope[] = [];
    for (const proposalId of candidates) {
      const unsigned = {
        interactionId: reply.interactionId, proposalId, approverId: reply.approverId,
        decision: reply.decision, timestamp: reply.timestamp, workspaceId: reply.workspaceId, threadId: reply.threadId,
      };
      const expected = 'sha256=' + createHmac('sha256', approvalSecret).update(canonical(unsigned)).digest('hex');
      if (equal(reply.signature, expected)) matched.push({ ...unsigned, signature: reply.signature });
    }
    if (!matched.length) throw Error('UNVERIFIED_DECISION');
    for (const envelope of matched) {
      await handleImApprovalCallback(envelope, msg, reply.reason);
    }
  }

  async function handleImApprovalCallback(
    envelope: SignedInteractionEnvelope,
    reply?: z.infer<typeof inboundImSchema>,
    replyReason?: string,
  ) {
    if (!gateway || !approvalSecret || !seals || !backend) throw Error('IM_APPROVAL_NOT_CONFIGURED');
    const { signature, ...unsigned } = envelope;
    const expected = 'sha256=' + createHmac('sha256', approvalSecret).update(canonical(unsigned)).digest('hex');
    if (!equal(signature, expected)) throw Error('UNVERIFIED_DECISION');
    const { proposalId: id, approverId, workspaceId, threadId, decision } = envelope;
    const proposal = await gateway.proposal(id);
    const room = proposal.owner;
    const thread = await gateway.thread(id);
    const ts = Date.parse(envelope.timestamp);
    if (proposal.id !== id || !thread || thread.id !== threadId || thread.root !== 0 || thread.approvalLocation ||
        !permittedThreads(room).includes(threadId) || String(room.projectId) !== workspaceId ||
        !visible(proposal.level, room.audience) || reply && (reply.internal !== room.internal || reply.audience !== room.audience) ||
        !Number.isFinite(ts) ||
        decision !== 'inspect' && ts > Date.parse(proposal.expiresAt)) throw Error('UNVERIFIED_DECISION');
    const identity = approverId.startsWith('im:') ? approverId : 'im:' + approverId;
    if (!await verifyRoom(room) || [identity, approverId].includes(env.DETENT_IM_BOT_ID ?? '') ||
        proposal.eligibleApprovers.length && !proposal.eligibleApprovers.includes(identity) ||
        allowedApprovers.length && !allowedApprovers.some(v => v === identity || v === approverId) ||
        !await adapter.verifySenderAccess(workspaceId, approverId, room.audience)) throw Error('ACCESS_DENIED');
    const receipt = await backend.withLock(id + '.im-decision', async lease => {
      const prior = await gateway.receipt(id);
      if (decision === 'inspect') {
        if (prior && prior.status !== 'waiting' && prior.status !== 'unknown' && prior.status !== 'partial') return prior;
        if (!prior && !await gateway.voted(id)) throw Error('NO_DECISION');
        return gateway.reconcile(proposal.effectId);
      }
      if (await seals.hasAsync(id + '.rejected')) throw Error('ALREADY_REJECTED');
      if (decision === 'reject') {
        if (prior && prior.status !== 'waiting' || await gateway.voted(id)) throw Error('ALREADY_DECIDED');
        lease?.assertHeld();
        const reason = replyReason;
        await gateway.rejectVote(id, identity, reason);
        await engine.settleRejectionAndContinue(proposal, {
          rejectedBy: identity, ...(reason && { reason }), rejectedAt: new Date().toISOString(),
        });
        if (!await seals.hasAsync(id + '.rejected')) await seals.putAsync(id + '.rejected', unsigned);
        await send(room, digest(['reject', id]), '已记录拒绝 ' + id + '。', thread.id);
        return;
      }
      if (prior && prior.status !== 'waiting') return prior;
      if (await gateway.voted(id)) return gateway.reconcile(proposal.effectId);
      lease?.assertHeld();
      const vote = await gateway.authorizeVote(id, JSON.stringify(envelope));
      if (!vote.ready) {
        await send(room, digest(['vote', id, vote.approvedCount]),
          assemble(renderApprovalCard(proposal, true, cardKey, vote), secrets), thread.id);
        return;
      }
      lease?.assertHeld();
      return commitOnce(gateway, proposal, vote.grantId);
    });
    if (receipt) {
      await engine.settleProposalAndContinue(proposal, receipt);
      await showReceipt(proposal, receipt);
    }
  }

  const acceptSchedule: SchedulerOptions['acceptSchedule'] = s => s.notifyTarget ? 'imThreadId' in s.notifyTarget : env.DETENT_IM_RUN_SILENT_SCHEDULES === 'true';
  const engine = createChannelEngine({
    channel: adapter.channel, sharedThreadSessions, permissionDomain, gateway, relay, inbox, outbox,
    acceptSchedule, webhookSources, currentGovernance: hub.currentGovernance, checkLiveWatch: poll,
    wakeupChannels: [adapter.channel, 'schedule', 'webhook'], reconcileQueue,
    async handleInboxItem(raw) { await handleImMessage((raw as { message: unknown }).message); },
    async deliverOutboxItem(item) {
      const { room, msg, requiresNotify } = item.payload as {
        room: Partition; msg: Parameters<WebhookImAdapter['sendMessage']>[0]; requiresNotify?: boolean;
      };
      if (msg.workspaceId !== String(room.projectId) || !permittedThreads(room).includes(msg.threadId) ||
          requiresNotify && notifyThread(room) !== msg.threadId ||
          !await verifyRoom(room)) throw Error('ACCESS_DENIED');
      return (await adapter.sendMessage(msg)).externalMessageId;
    },
    async handleWakeup(record, wake, admit) {
      await admit();
      const room = caseOwner(record);
      const settled = wake.kind === 'APPROVAL_SETTLED';
      await respond(room, wakeupPrompt(wake.payload), wake.dshMessageId, record, {
        continuation: true, wakePayload: wake.payload,
        postUnattendedReply: settled ? !!wake.payload.proposalId : !!notifyThread(room),
        settledProposalId: settled ? wake.payload.proposalId : undefined,
      });
    },
    onReconcileUpdate: showReceipt,
  });

  const server = await listen(async (req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/webhooks/im/approval') {
      if (!gateway || !approvalSecret) {
        res.writeHead(501).end();
        return;
      }
      let rawBody: Buffer;
      try { rawBody = await rawRequestBody(req); }
      catch { res.writeHead(400).end(); return; }
      let parsed;
      try { parsed = signedInteractionPayload.safeParse(JSON.parse(rawBody.toString('utf8'))); }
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
        inbox, relay, permissionDomain, limiter: engine.limiter, governance: hub.currentGovernance(),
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
      const eventKey = digest([permissionDomain, adapter.channel, parsed.data.workspaceId, parsed.data.threadId, parsed.data.messageId]);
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
  const scheduler = relay && startScheduler({ currentGovernance: hub.currentGovernance, fireStore,
    acceptSchedule,
    relay, permissionDomain, channel: adapter.channel, tickMs: Number(env.DETENT_SCHEDULER_TICK_MS ?? 30_000) });
  const shutdown = async () => {
    server.close();
    await Promise.all([scheduler?.close(), engine.close(), hub.close()]);
    await brain.close();
    await control?.close();
  };
  return shutdown;
}

if (import.meta.main) startIm().then(shutdown => {
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}).catch(() => {
  console.error('无法启动 IM 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
