import { randomUUID } from 'node:crypto';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore } from '../../executor/relay/store.ts';
import {
  DeliveryOutbox, MysqlWebhookInbox, ScheduleFireStore, SessionWriterLeaseStore,
} from '../../executor/relay/control-plane.ts';
import { assertSupportedDriver, RuntimeBridge, SessionStore } from '../../runtime/src/index.ts';
import { classification, loadHubRepository, syncRepoMirror, type HubProjectSpec } from '../../executor/index.ts';
import { listen } from '../../executor/server.ts';
import { digest } from '../../executor/seal.ts';
import { Colleague, type Partition } from '../colleague.ts';
import { configuration, setting, settingAny } from '../config.ts';
import { execution } from '../executor.ts';
import { startScheduler } from '../scheduler.ts';
import { dispatchGenericWebhook, ingestGenericWebhook, loadWebhookSources, type GenericWebhookEnvelope } from '../webhooks/generic.ts';
import { inboundImSchema, WebhookImAdapter } from './webhook.ts';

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

async function main() {
  const env = process.env;
  assertSupportedDriver(env);
  const permissionDomain = env.DETENT_PERMISSION_DOMAIN?.trim() || 'im';
  const requireMention = env.DETENT_IM_REQUIRE_MENTION !== 'false';
  const adapter = new WebhookImAdapter({
    channel: env.DETENT_IM_CHANNEL?.trim() || 'im',
    outboundUrl: setting('DETENT_IM_OUTBOUND_URL'),
    signingSecret: settingAny('DETENT_IM_SIGNING_SECRET', 'DETENT_IM_SECRET'),
    accessCheckUrl: env.DETENT_IM_ACCESS_CHECK_URL?.trim() || undefined,
    allowedWorkspaces: env.DETENT_IM_ALLOWED_WORKSPACES?.split(',').map(v => v.trim()).filter(Boolean),
    allowedSenders: env.DETENT_IM_ALLOWED_SENDERS?.split(',').map(v => v.trim()).filter(Boolean),
    maxAudience: classification.parse(env.DETENT_IM_MAX_AUDIENCE ?? 'confidential'),
  });

  const config = configuration(env.DETENT_GIT_REPO);
  const control = (env.DETENT_CONTROL_MYSQL_DATABASE || env.MYSQL_DATABASE) ? createRoleMysqlClient('control') : undefined;
  const relay = control ? new RelayStore(control) : undefined;
  const inbox = control ? new MysqlWebhookInbox(control) : undefined;
  const outbox = control ? new DeliveryOutbox(control) : undefined;
  const sessionLeases = control ? new SessionWriterLeaseStore(control) : undefined;
  const fireStore = control ? new ScheduleFireStore(control) : undefined;
  const writerOwner = 'im-' + randomUUID();
  const sessionStore = new SessionStore(sessionLeases);
  const runtimeBridge = new RuntimeBridge(writerOwner);
  const webhookSources = loadWebhookSources(env);

  let hubProjects: HubProjectSpec[] = [];
  let hubRevision: string | undefined;
  function currentProjects(): HubProjectSpec[] {
    const repo = env.DETENT_GIT_REPO;
    if (repo) {
      const sha = syncRepoMirror(repo, {
        remoteUrl: env.DETENT_GIT_REMOTE || undefined,
        ref: env.DETENT_GIT_REF || undefined,
        readToken: env.GITLAB_READ_TOKEN,
      });
      if (sha !== hubRevision) {
        hubProjects = loadHubRepository(repo, sha, {}, {}).hubProjects;
        hubRevision = sha;
      }
    }
    return hubProjects;
  }

  // IM channel is intentionally read/propose-only until a dedicated human approval verifier is configured.
  const trusted = env.DETENT_EXECUTOR_URL
    ? execution(async () => { throw Error('IM_APPROVAL_NOT_CONFIGURED: read/propose-only IM channel'); })
    : undefined;
  const brain = new Colleague(config, trusted?.service ?? trusted?.executor, relay, undefined, {
    sessionLeases,
    writerOwner,
    sessionStore,
    runtimeBridge,
    resolveLabImage: projectId => currentProjects().find(p => p.id === String(projectId))?.labImage,
  });

  const workerId = 'im-' + randomUUID();

  async function handleImMessage(raw: unknown) {
    const msg = inboundImSchema.parse(raw);
    if (!adapter.shouldTrigger(msg, { requireMention })) return;
    const verify = () => adapter.verifySenderAccess(msg.workspaceId, msg.senderId, msg.audience);
    if (!await verify()) throw Error('ACCESS_DENIED');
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
    const replyText = await brain.ask(room, msg.text, verify);
    const dedupKey = digest(['im-reply', msg.workspaceId, msg.threadId, msg.messageId]);
    if (outbox) {
      await outbox.enqueue({
        dedupKey,
        channel: adapter.channel,
        destination: msg.workspaceId + ':' + msg.threadId,
        kind: 'reply',
        payload: {
          workspaceId: msg.workspaceId,
          threadId: msg.threadId,
          replyToMessageId: msg.messageId,
          body: replyText,
        },
      });
      await drainOutbox();
    } else {
      await adapter.sendMessage({
        dedupKey,
        workspaceId: msg.workspaceId,
        threadId: msg.threadId,
        replyToMessageId: msg.messageId,
        body: replyText,
      });
    }
  }

  async function drainInbox(): Promise<number> {
    if (!inbox) return 0;
    const sources = [adapter.channel, ...webhookSources.keys()];
    let processed = 0;
    for (const source of sources) {
      for (;;) {
        const item = await inbox.claimNext(workerId, 60_000, undefined, source);
        if (!item) break;
        processed++;
        try {
          const raw = item.payload as Record<string, unknown>;
          if (source !== adapter.channel || (raw?.kind === 'generic' && typeof raw.source === 'string' && raw.envelope)) {
            const targetSource = typeof raw?.source === 'string' ? raw.source : source;
            const spec = webhookSources.get(targetSource);
            if (!spec || !raw?.envelope) {
              await inbox.markDone(item.eventKey, workerId, true);
              continue;
            }
            await dispatchGenericWebhook(spec, raw.envelope as GenericWebhookEnvelope, { relay, permissionDomain });
            await inbox.markDone(item.eventKey, workerId, false);
            continue;
          }
          await handleImMessage(raw?.kind === 'im' ? raw.message : raw);
          await inbox.markDone(item.eventKey, workerId, false);
        } catch (err) {
          const code = err instanceof Error ? err.message : 'IM_INBOX_ERROR';
          if (code === 'ACCESS_DENIED') {
            await inbox.markDone(item.eventKey, workerId, true);
          } else {
            await inbox.markFailed(item.eventKey, workerId, code).catch(e =>
              console.warn('IM_INBOX_FAIL_ERROR', item.eventKey, e instanceof Error ? e.message : 'UNKNOWN'));
          }
        }
      }
    }
    return processed;
  }

  async function drainOutbox(): Promise<number> {
    if (!outbox) return 0;
    let processed = 0;
    for (;;) {
      const item = await outbox.claimNext(workerId, 30_000);
      if (!item) break;
      processed++;
      try {
        if (item.channel !== adapter.channel) {
          await outbox.markRetry(item.outboxId, workerId, 'WRONG_CHANNEL');
          continue;
        }
        const p = item.payload;
        const sent = await adapter.sendMessage({
          dedupKey: item.dedupKey,
          workspaceId: String(p.workspaceId),
          threadId: String(p.threadId),
          body: String(p.body ?? ''),
          ...(typeof p.replyToMessageId === 'string' ? { replyToMessageId: p.replyToMessageId } : {}),
        });
        await outbox.markSent(item.outboxId, workerId, sent.externalMessageId);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'IM_OUTBOX_ERROR';
        await outbox.markRetry(item.outboxId, workerId, code).catch(e =>
          console.warn('IM_OUTBOX_RETRY_ERROR', item.outboxId, e instanceof Error ? e.message : 'UNKNOWN'));
      }
    }
    return processed;
  }

  const server = await listen(async (req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && urlPath.startsWith('/webhooks/') && urlPath !== '/webhooks/im') {
      const source = urlPath.slice('/webhooks/'.length);
      let rawBody: Buffer;
      try { rawBody = await rawRequestBody(req); }
      catch { res.writeHead(400).end(); return; }
      const result = await ingestGenericWebhook(source, rawBody, req.headers, webhookSources, {
        inbox, relay, permissionDomain,
      });
      if (result.status === 202) void drainInbox().catch(e => console.warn('IM_INBOX_KICK_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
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
      void drainInbox().catch(e => console.warn('IM_INBOX_KICK_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
      res.writeHead(202).end();
      return;
    }
    try { await handleImMessage(parsed.data); res.writeHead(204).end(); }
    catch { res.writeHead(409).end(); }
  }, Number(env.DETENT_IM_PORT ?? env.PORT ?? 3003), env.HOST ?? '127.0.0.1');

  let drainingInbox: Promise<number> | undefined;
  let drainingOutbox: Promise<number> | undefined;
  const inboxTimer = inbox && setInterval(() => {
    drainingInbox ??= drainInbox().catch(() => 0).finally(() => { drainingInbox = undefined; });
  }, 1000).unref();
  const outboxTimer = outbox && setInterval(() => {
    drainingOutbox ??= drainOutbox().catch(() => 0).finally(() => { drainingOutbox = undefined; });
  }, 1000).unref();
  const scheduler = startScheduler({
    currentProjects,
    fireStore,
    relay,
    permissionDomain,
    tickMs: Number(env.DETENT_SCHEDULER_TICK_MS ?? 30_000),
    async onTrigger(fire) {
      const target = fire.schedule.target ?? 'default';
      let caseId: string | undefined;
      if (relay) {
        const c = await relay.ensureCase({
          permissionDomain,
          originChannel: 'schedule',
          originProjectId: fire.projectId,
          originTopic: 'schedule/' + fire.schedule.id,
          threadScope: target,
          speakerId: 'system:scheduler',
          audience: fire.schedule.audience,
          internal: false,
          sessionId: 'session-' + fire.fireKey.slice(0, 32),
        });
        caseId = c.caseId;
      }
      const room: Partition = {
        channel: 'schedule',
        permissionDomain,
        projectId: fire.projectId,
        topic: 'schedule/' + fire.schedule.id,
        threadScope: target,
        speakerId: 'system:scheduler',
        audience: fire.schedule.audience,
        internal: false,
      };
      const result = await brain.ask(room, fire.schedule.prompt, async () => true);
      const sep = target.indexOf(':');
      if (sep > 0 && sep < target.length - 1) {
        const workspaceId = target.slice(0, sep);
        const threadId = target.slice(sep + 1);
        const dedupKey = 'schedule-im:' + fire.fireKey;
        if (outbox) {
          await outbox.enqueue({
            dedupKey,
            caseId,
            channel: adapter.channel,
            destination: target,
            kind: 'reply',
            payload: { workspaceId, threadId, body: result },
          });
          await drainOutbox();
        } else {
          await adapter.sendMessage({ dedupKey, workspaceId, threadId, body: result });
        }
      }
      return caseId;
    },
  });

  const shutdown = async () => {
    clearInterval(inboxTimer);
    clearInterval(outboxTimer);
    server.close();
    await Promise.all([scheduler.close(), drainingInbox, drainingOutbox]);
    await Promise.all([brain.close(), trusted?.close(), control?.close()]);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch(() => {
  console.error('无法启动 IM 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
