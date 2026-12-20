import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { adapterManifest } from '../../executor/adapters/schema.ts';
import { admitCliRequest, connectionEnvelope, resolveConnection } from '../../executor/exchange/envelope.ts';
import { AdapterObserver } from '../../executor/exchange/observer.ts';
import { EphemeralSecretStore } from '../../executor/exchange/secrets.ts';
import { loadHubRepository, synthesizeHubRegistrations } from '../../executor/hub.ts';
import * as workspaceMod from '../../executor/lab/workspace.ts';
import type { ExecutorService } from '../../executor/service.ts';
import type { ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore } from '../../executor/relay/control-plane.ts';
import type { CaseWatch, ClaimedWakeup, RelayStore } from '../../executor/relay/store.ts';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { reconcile } from '../executor.ts';
import { backfillVisibleHistory, webhook } from '../gitlab/index.ts';
import { reportPromotionOutcome } from '../gitlab/automation.ts';
import { relayEvents } from '../gitlab/relay.ts';
import { findDueSlots, startScheduler } from '../scheduler.ts';
import { loadWebhookSources, ingestGenericWebhook } from '../webhooks/generic.ts';
import { WebhookImAdapter } from '../im/webhook.ts';
import { Colleague, type Partition } from '../colleague.ts';
import { formatTimestampInZone, mergeBotLabel } from '../labels.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('advances authorized composite changes instead of sticking on lookupOnly, keeping readOnly strict', async () => {
  const composite = {
    id: 'D-AABBCCDD',
    effectId: 'e'.repeat(64),
    steps: [{ stepOrdinal: 0 }, { stepOrdinal: 1 }],
  };
  const service = {
    status: vi.fn(async () => ({ execution: 'partial' as const, delivery: 'blocked' as const })),
    change: vi.fn(async () => composite),
    voted: vi.fn(async () => true),
    advance: vi.fn(async () => ({ execution: 'confirmed' as const, delivery: 'done' as const })),
    lookupOnly: vi.fn(async () => ({ execution: 'partial' as const, delivery: 'blocked' as const })),
    reconcile: vi.fn(async () => ({ execution: 'confirmed' as const, delivery: 'done' as const })),
  } as unknown as ExecutorService;

  await reconcile(service, composite.id);
  expect(service.advance).toHaveBeenCalledExactlyOnceWith(composite.id);
  expect(service.lookupOnly).not.toHaveBeenCalled();

  await reconcile(service, composite.id, { readOnly: true });
  expect(service.lookupOnly).toHaveBeenCalledExactlyOnceWith(composite.effectId);
  expect(service.advance).toHaveBeenCalledOnce();
});

it('isolates speakers in backfillVisibleHistory for internal threads and reports dev->main failures to GitLab', async () => {
  const client = {
    getDiscussion: vi.fn(async () => ({
      id: 'd1',
      notes: [
        { id: 1, author: { id: 10 }, internal: true, system: false, body: 'speaker 10 secret' },
        { id: 2, author: { id: 20 }, internal: true, system: false, body: 'speaker 20 private' },
        { id: 3, author: { id: 10 }, internal: false, system: false, body: 'public note' },
      ],
    })),
    createNote: vi.fn(async () => ({ id: 99 })),
    createCommitComment: vi.fn(async () => ({ note: 'ok' })),
  } as unknown as GitLabClient;
  const history = await backfillVisibleHistory(client, 1, { kind: 'issue', iid: 2 }, {
    internal: true, discussionId: 'd1', speakerId: 10,
  });
  expect(history.map(n => n.id)).toEqual([1]);

  await reportPromotionOutcome(client, {
    projectId: 1, sha: 'a'.repeat(40), outcome: 'conflict', sourceBranch: 'dev', targetBranch: 'main',
  });
  expect(client.createCommitComment).toHaveBeenCalledWith(1, 'a'.repeat(40), expect.stringContaining('存在冲突'));
  await reportPromotionOutcome(client, {
    projectId: 1, sha: 'a'.repeat(40), outcome: 'red', mrIid: 12, sourceBranch: 'dev', targetBranch: 'main',
  });
  expect(client.createNote).toHaveBeenCalledWith(1, { kind: 'mr', iid: 12 }, expect.stringContaining('流水线或必需作业未通过'), false);

  expect(mergeBotLabel(['env::prod', 'bot::working'], 'done')).toEqual(['env::prod', 'bot::done']);
  expect(formatTimestampInZone('2026-12-20T00:00:00Z', 'Asia/Shanghai')).toContain('2026-12-20 08:00:00');
});

it('preserves failure trace extraction for resourceKey pipeline watches on poll and dispatches scheduled wakeups', async () => {
  const sha = 'a'.repeat(40);
  const watch: CaseWatch = {
    watchId: 'w1', kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab',
    resourceKey: 'svc.pipeline', projectId: '2', targetId: 'dev', targetSha: sha,
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const watchRecord = {
    caseId: 'c1', permissionDomain: 'ops', originChannel: 'gitlab', originProjectId: '2',
    originTopic: 'issue/3', threadScope: 'timeline', speakerId: '7', audience: 'internal',
    internal: false, watches: [watch],
  };
  const schedRecord = {
    caseId: 'c-sched', permissionDomain: 'ops', originChannel: 'schedule', originProjectId: 'svc',
    originTopic: 'schedule/nightly', threadScope: 'default', speakerId: 'system:scheduler',
    audience: 'internal', internal: false, watches: [],
  };
  const schedWake: ClaimedWakeup = {
    wakeupId: 'wk-sched', caseId: 'c-sched', dedupKey: 'schedule:slot1', kind: 'OVERDUE_POLL',
    state: 'READY', leaseOwner: 'w', leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    generation: 1, dshMessageId: 'dsh-1', payload: { scheduleId: 'nightly', prompt: 'inspect now' },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let returnedSched = false;
  const satisfied: Array<{ payload: Record<string, unknown> }> = [];
  const admitted = vi.fn(async () => undefined);
  const settled = vi.fn(async () => undefined);
  const onScheduledWakeup = vi.fn(async () => undefined);
  const relay = {
    expireOverdueWatches: vi.fn(async () => 0),
    enqueueOverdueWatchWakeups: vi.fn(async () => 0),
    claimNextWakeup: vi.fn(async () => {
      if (returnedSched) return undefined;
      returnedSched = true;
      return schedWake;
    }),
    getCase: vi.fn(async (id: string) => id === 'c-sched' ? schedRecord : watchRecord),
    markWakeupAdmitted: admitted,
    settleWakeup: settled,
    watchingCases: vi.fn(async () => [watchRecord]),
    satisfyWatch: vi.fn(async (_c, _w, input) => { satisfied.push(input); }),
  } as unknown as RelayStore;
  const onPipelineEvent = vi.fn(async () => 'unit test failed at line 42');
  const events = relayEvents({
    client: {} as GitLabClient,
    permissionDomain: 'ops',
    secret: 'hook-secret',
    relay,
    onPipelineEvent,
    onScheduledWakeup,
    checkLiveWatch: async () => ({
      terminal: true,
      summary: 'failed',
      data: { id: 12, sha, ref: 'dev', status: 'failed' },
    }),
  }, () => true, async () => undefined);

  await events.poll();
  expect(relay.expireOverdueWatches).toHaveBeenCalledOnce();
  expect(relay.enqueueOverdueWatchWakeups).toHaveBeenCalledOnce();
  expect(onPipelineEvent).toHaveBeenCalledOnce();
  expect(satisfied[0].payload.cause).toContain('unit test failed at line 42');
  expect(onScheduledWakeup).toHaveBeenCalledOnce();
  expect(admitted).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledOnce();
});

it('auto-approves eligible composites via canAutoApprove and enqueues ReconcileQueue when commit is pending', async () => {
  const receiptDir = makeTempDir('auto-composite-');
  const notes: Array<{ id: number; body: string }> = [];
  const client = new GitLabClient({
    baseUrl: 'https://git.example', readToken: 'read-s', collabToken: 'write-s',
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (path.includes('/members/all/')) return Response.json({ id: 7, state: 'active', access_level: 40, bot: false });
      if (path.endsWith('/projects/1')) return Response.json({ id: 1, visibility: 'private' });
      if (path.endsWith('/issues/2')) return Response.json({ iid: 2, author: { id: 7 }, title: 'go', confidential: false });
      if (init?.method === 'GET') return Response.json(notes);
      const body = JSON.parse(String(init?.body)).body;
      const note = { id: notes.length + 1, body, author: { id: 88 }, system: false, internal: false };
      notes.push(note);
      return Response.json(note);
    },
  });
  const reconcileQueue = {
    enqueue: vi.fn(async () => ({ inserted: true, job: {} })),
    claimNext: vi.fn(async () => undefined),
    settle: vi.fn(async () => undefined),
    reschedule: vi.fn(async () => undefined),
    expireOverdue: vi.fn(async () => 0),
  } as unknown as ReconcileQueue;
  const executor = {
    change: vi.fn(async () => ({
      id: 'D-11223344', effectId: 'f'.repeat(64), operation: 'composite', payload: {},
      steps: [{ stepOrdinal: 0 }, { stepOrdinal: 1 }], expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    available: vi.fn(async () => []),
    canAutoApprove: vi.fn(async () => true),
    voted: vi.fn(async () => false),
    authorizeByPolicy: vi.fn(async () => 'grant-comp'),
    commit: vi.fn(async () => ({ execution: 'unknown' as const, delivery: 'blocked' as const })),
  };
  const brain = {
    executor,
    async ask(_room: Partition, _input: string, _verify: unknown, onChange: (id: string) => void) {
      onChange('D-11223344');
      return 'prepared composite';
    },
  } as unknown as Colleague;
  const handle = webhook({
    client, brain, reconcileQueue, projectId: 1, botId: 88, permissionDomain: 'ops',
    signingKey: randomUUID(), cardKey: randomUUID(), secret: 'hook-secret', receiptDir,
  });
  expect(await handle({
    object_kind: 'issue', project: { id: 1 }, user: { id: 7 }, object_attributes: { id: 2, iid: 2, action: 'open' },
  })).toBe(204);
  expect(executor.canAutoApprove).toHaveBeenCalledExactlyOnceWith('D-11223344');
  expect(executor.authorizeByPolicy).toHaveBeenCalledExactlyOnceWith('D-11223344', 'composite');
  expect(reconcileQueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
    changeId: 'D-11223344', mode: 'auto',
  }));
});

it('ingests signed generic webhooks, schedules cron fires via ScheduleFireStore, and runs WebhookImAdapter', async () => {
  const secret = 'generic-secret-' + randomUUID();
  const sources = loadWebhookSources({
    DETENT_WEBHOOK_SOURCES: JSON.stringify([{
      source: 'deploy-hook',
      auth: { kind: 'hmac-sha256', secretEnv: 'TEST_HOOK_SECRET' },
      binding: 'deployer',
      adapterId: 'deploy.status',
      eventIdPath: '/id',
      targetIdPath: '/service',
      statusPath: '/state',
    }]),
    TEST_HOOK_SECRET: secret,
  });
  const body = Buffer.from(JSON.stringify({ id: 'evt-1', service: 'api', state: 'ok' }));
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  expect((await ingestGenericWebhook('deploy-hook', body, { 'x-webhook-signature': 'sha256=bad' }, sources, {
    permissionDomain: 'ops',
  })).status).toBe(403);
  const seen: string[] = [];
  expect((await ingestGenericWebhook('deploy-hook', body, { 'x-webhook-signature': sig }, sources, {
    permissionDomain: 'ops',
    onEvent: async (spec, env) => { seen.push(spec.source + ':' + env.eventKey); },
  })).status).toBe(204);
  expect(seen).toHaveLength(1);

  const slots = findDueSlots(
    { id: 'nightly', cron: '0 * * * *', prompt: 'check health', audience: 'internal', enabled: true },
    new Date('2026-12-20T00:59:00Z'),
    new Date('2026-12-20T02:01:00Z'),
  );
  expect(slots).toEqual(['2026-12-20T01:00:00.000Z', '2026-12-20T02:00:00.000Z']);

  const claimed = new Set<string>();
  const fireStore = {
    claimFire: vi.fn(async ({ projectId, scheduleId, scheduledFor }) => {
      const k = `${projectId}:${scheduleId}:${scheduledFor}`;
      if (claimed.has(k)) return { claimed: false, fireKey: k };
      claimed.add(k);
      return { claimed: true, fireKey: k };
    }),
    markDispatched: vi.fn(async () => undefined),
    markFailed: vi.fn(async () => undefined),
  } as unknown as ScheduleFireStore;
  const triggered: string[] = [];
  const sched = startScheduler({
    currentProjects: () => [{
      id: 'svc', owners: { project: ['1'] }, repositories: {}, resources: {}, environments: {}, httpSources: [],
      schedules: [{ id: 'hourly', cron: '0 * * * *', prompt: 'ping', audience: 'internal', enabled: true }],
    }],
    fireStore,
    permissionDomain: 'ops',
    now: () => new Date('2026-12-20T01:00:10Z'),
    tickMs: 60_000,
    onTrigger: async fire => { triggered.push(fire.scheduledFor); },
  });
  expect(await sched.tick()).toBe(1);
  expect(await sched.tick()).toBe(0);
  expect(triggered).toEqual(['2026-12-20T01:00:00.000Z']);
  await sched.close();

  const imSecret = 'im-secret-' + randomUUID();
  const sentRequests: Array<{ headers: Headers; body: string }> = [];
  const im = new WebhookImAdapter({
    outboundUrl: 'https://chat.example/webhook',
    signingSecret: imSecret,
    allowedWorkspaces: ['ws1'],
    allowedSenders: ['u1'],
    maxAudience: 'confidential',
    fetch: async (_url, init) => {
      sentRequests.push({ headers: new Headers(init?.headers), body: String(init?.body) });
      return Response.json({ externalMessageId: 'msg-42' });
    },
  });
  const sent = await im.sendMessage({ dedupKey: 'd1', workspaceId: 'ws1', threadId: 't1', body: 'token ' + imSecret });
  expect(sent.externalMessageId).toBe('msg-42');
  expect(sentRequests[0].body).not.toContain(imSecret);
  expect(im.verifyInboundSignature(Buffer.from(sentRequests[0].body), sentRequests[0].headers.get('x-detent-signature') ?? undefined)).toBe(true);
  expect(await im.verifySenderAccess('ws1', 'u1', 'internal')).toBe(true);
  expect(await im.verifySenderAccess('ws1', 'u1', 'restricted')).toBe(false);
  expect(im.shouldTrigger({
    channel: 'im', workspaceId: 'ws1', threadId: 't1', messageId: 'm1', senderId: 'u1',
    text: 'hi', mentionedBot: false, audience: 'internal', internal: false, timestamp: new Date().toISOString(),
  }, { requireMention: true })).toBe(false);
});

it('acquires, verifies, and releases SessionWriterLeaseStore and executes pinned-cli preset end-to-end', async () => {
  const sessionLeases = {
    acquire: vi.fn(async () => ({ sessionKey: 'k', writerOwner: 'w', sessionWriterEpoch: 7, leaseUntil: new Date(Date.now() + 60_000).toISOString() })),
    verify: vi.fn(async () => true),
    release: vi.fn(async () => undefined),
  } as unknown as SessionWriterLeaseStore;
  vi.spyOn(workspaceMod, 'openLab').mockResolvedValueOnce({
    expiresAt: Date.now() + 60_000,
    run: async () => ({ finishReason: 'completed', finalResponse: 'leased ok' }),
    clean: (s: string) => s,
    close: async () => undefined,
  } as unknown as Awaited<ReturnType<typeof workspaceMod.openLab>>);
  const brain = new Colleague({ apiKey: 'unused' }, undefined, undefined, undefined, { sessionLeases, writerOwner: 'w' });
  const room: Partition = {
    channel: 'cli', permissionDomain: 'ops', projectId: 'svc', topic: 'local',
    threadScope: 't1', speakerId: 'u1', audience: 'internal', internal: false,
  };
  expect(await brain.ask(room, 'hello', async () => true)).toBe('leased ok');
  expect(sessionLeases.acquire).toHaveBeenCalledOnce();
  expect(sessionLeases.verify).toHaveBeenCalledOnce();
  expect(sessionLeases.release).toHaveBeenCalledOnce();
  await brain.close();

  // Standalone create-project preset parses cleanly.
  const root = join(process.cwd(), 'examples/hub-presets/adapters');
  const createProj = parse(readFileSync(join(root, 'gitlab/create-project.yaml'), 'utf8'));
  expect(adapterManifest.parse(createProj).id).toBe('gitlab.create-project');

  // Execute the pinned-cli preset end-to-end through loadHubRepository -> synthesizeHubRegistrations -> admitCliRequest -> AdapterObserver.read.
  const cliDir = makeTempDir('pinned-cli-e2e-');
  const cliBin = join(cliDir, 'deploy-ctl');
  const secretToken = 'cli-secret-' + randomUUID();
  writeFileSync(cliBin, [
    '#!/bin/sh',
    'cmd="$1"',
    'if [ "$cmd" = "status" ]; then',
    '  printf \'{"revision":"v1.0.0","status":"ready","token":"%s"}\n\' "$SERVICE_TOKEN"',
    '  exit 0',
    'fi',
    'printf \'{"revision":"v1.2.3","status":"ready","args":"%s"}\n\' "$*"',
  ].join('\n'), { mode: 0o755 });
  chmodSync(cliBin, 0o755);

  const hubDir = makeTempDir('pinned-cli-hub-');
  mkdirSync(join(hubDir, 'projects'), { recursive: true });
  mkdirSync(join(hubDir, 'adapters/pinned-cli'), { recursive: true });
  writeFileSync(join(hubDir, 'adapters/pinned-cli/service-deploy.yaml'),
    readFileSync(join(root, 'pinned-cli/service-deploy.yaml'), 'utf8'));
  writeFileSync(join(hubDir, 'projects/api.yaml'), JSON.stringify({
    id: 'api',
    owners: { project: ['gitlab:7'] },
    resources: {
      svc: {
        binding: 'deploy-cli',
        type: 'service',
        identity: { namespace: 'prod', service: 'order-api' },
        allowedOperations: ['cli.service-deploy'],
      },
    },
    environments: {},
    repositories: {},
    httpSources: [],
  }));
  execFileSync('git', ['init', '-b', 'main', hubDir]);
  execFileSync('git', ['-C', hubDir, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', hubDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', hubDir, 'add', '.']);
  execFileSync('git', ['-C', hubDir, 'commit', '-m', 'init']);
  const sha = execFileSync('git', ['-C', hubDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const rawConns = JSON.parse(readFileSync(join(root, 'pinned-cli/connections.example.json'), 'utf8'));
  rawConns[0].binary = cliBin;
  const resolved = resolveConnection(connectionEnvelope.parse(rawConns[0]), { DEPLOY_CTL_TOKEN: secretToken });
  const connections = new Map([[resolved.envelope.binding, resolved]]);

  const hub = loadHubRepository(hubDir, sha, { connections }, {});
  const synth = synthesizeHubRegistrations(hub, {
    domain: 'ops',
    callerProjects: ['1'],
    defaultIdentityPrefix: 'gitlab:',
    defaultLevel: 'confidential',
    connections,
    stateDir: makeTempDir('pinned-cli-state-'),
    signingKey: randomUUID(),
    stop: { assertNotHeld: async () => 0 },
    secrets: new EphemeralSecretStore(),
    extraSecrets: [secretToken],
  });
  expect(synth.registrations).toHaveLength(1);
  expect(synth.unconfigured).toEqual([]);

  const admitted = admitCliRequest(resolved.envelope, {
    operationId: 'apply',
    effect: 'write',
    resourceType: 'service',
    resourceSlots: { namespace: 'prod', service: 'order-api' },
    args: ['apply', '--namespace', 'prod', '--service', 'order-api', '--tag', 'v1.2.3', '--output', 'json'],
  });
  expect(admitted.args).toContain('v1.2.3');

  const manifest = hub.hubAdapters[0].manifest;
  const observer = new AdapterObserver({ connections, secrets: new EphemeralSecretStore(), extraSecrets: [secretToken] });
  const observed = await observer.read(
    {
      ...manifest,
      effect: 'read',
      input: {},
      render: undefined,
      level: 'confidential',
    },
    undefined,
    { namespace: 'prod', service: 'order-api' },
    {},
    'confidential',
  );
  expect(observed.status).toBe('ok');
  expect(JSON.stringify(observed)).toContain('v1.0.0');
  expect(JSON.stringify(observed)).not.toContain(secretToken);

  // Also run the real synthesized registration's baseline read() against the executable pinned-cli script.
  const baseline = await synth.registrations[0].endpoint.read();
  expect(baseline.version).toBe('v1.0.0');
  expect(JSON.stringify(baseline)).not.toContain(secretToken);
});
