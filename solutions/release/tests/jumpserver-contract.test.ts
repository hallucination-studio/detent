import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { digest, fingerprints, type EffectEnvelope } from '../../../effects/src/index.js';
import { buildContainerReleaseBatch, HttpJumpServerTransport, JumpServerAdapter, JumpServerExecutionReceipt, type ReleasePlan } from '../src/index.js';

const gitSha = '2'.repeat(40), imageDigest = 'sha256:' + 'a'.repeat(64), currentSha = '1'.repeat(40);
const resourceScope = 'orders/staging';
const plan: ReleasePlan = {
  issueRef: '#4', resourceScope, targets: [{ service: 'orders', env: 'staging' }], targetEnv: 'staging',
  currentSha, stepPercent: 5, ttlSeconds: 300, sqlDiff: [],
  attestation: { service: 'orders', gitSha, imageDigest, protectedDefaultBranch: true,
    buildUrl: 'https://gitlab.test/orders/-/jobs/1' },
};
const batch = buildContainerReleaseBatch(plan);
const [artifact, pointer] = batch.items;
const context = (item: EffectEnvelope) => ({
  resourceScope, effectId: item.effectId, targetDigest: digest(item), idempotencyKey: item.effectId,
  fencingEpoch: 1, protectionEpoch: 0, authorizedTargetsDigest: fingerprints(batch).authorizedTargetsDigest,
});

it.each([true, false])('JumpServer CE 4.10.20 accepts object parameters and task-only receipts (paginated=%s)', async paged => {
  const jobId = randomUUID(), signingKey = randomUUID(), path = '/api/v1/ops/job-executions/';
  const exact: string[] = [];
  const executions: { id: string; parameters: Record<string, string> }[] = [];
  const probe = { ready: true, restarts: 0, error_rate: 0, p99_ms: 1, git_sha: currentSha,
    image_digest: 'sha256:' + 'b'.repeat(64), published_digests: [] as string[] };
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/probe' && req.method === 'GET') return void json(200, probe);
    const date = req.headers.date;
    const input = '(request-target): ' + req.method!.toLowerCase() + ' ' + req.url + '\naccept: application/json\ndate: ' + date;
    const signature = createHmac('sha256', signingKey).update(input).digest('base64');
    if (!date || !Number.isFinite(Date.parse(date)) || req.headers.accept !== 'application/json' ||
        req.headers['x-jms-org'] !== '00000000-0000-0000-0000-000000000002' ||
        req.headers.authorization !== 'Signature keyId="test",algorithm="hmac-sha256",headers="(request-target) accept date",signature="' + signature + '"')
      return void json(401, {});
    if (req.method === 'GET') {
      const found = executions.find(e => req.url === path + e.id + '/');
      if (found) {
        exact.push(found.id);
        if (!paged) return void json(200, { ...found, status: { value: 'success' } });
        return void json(404, {});
      }
    }
    if (req.method === 'GET' && req.url === path + '?job=' + jobId + '&limit=50&offset=0') {
      const rows = executions.map(({ id, parameters }) => ({ id, status: { value: 'success' },
        parameters: paged ? JSON.stringify(parameters) : parameters }));
      return void json(200, paged ? { results: rows } : rows);
    }
    if (req.method !== 'POST' || req.url !== path) return void json(404, {});
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { job, parameters } = JSON.parse(Buffer.concat(chunks).toString());
    if (job !== jobId || req.headers['content-type'] !== 'application/json') return void json(400, {});
    // CE job.py:126 uses mapping operations on parameters.
    if (!parameters || Object.getPrototypeOf(parameters) !== Object.prototype) return void json(500, {});
    const id = randomUUID();
    executions.push({ id, parameters });
    json(201, { task_id: id });
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  try {
    const { address, family, port } = server.address() as AddressInfo;
    const baseUrl = 'http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port;
    const transport = new HttpJumpServerTransport({
      baseUrl, accessKeyId: 'test', signingKey, jobId, probeUrl: baseUrl + '/probe',
      environment: plan.targetEnv, action: 'wave-0', rollbackSha: currentSha,
      targetDigests: new Map(batch.items.map(i => [i.effectId, digest(i)])),
      expectedArtifacts: new Map(batch.items.map(i => [i.effectId, imageDigest])),
    });
    const adapter = new JumpServerAdapter(plan, transport, { windows: [] });
    const submit = async (item: EffectEnvelope) => {
      const result = await transport.execute({ externalKey: item.effectId, item, context: context(item), gitSha, imageDigest });
      const { id } = executions.at(-1)!;
      expect(result).toEqual({ taskId: id });
    };
    await submit(artifact);
    expect((await adapter.queryLiveReality(context(artifact))).status).toBe('UNKNOWN');
    probe.published_digests.push(imageDigest);
    expect((await adapter.queryLiveReality(context(artifact))).status).toBe('APPLIED');
    await submit(pointer);
    expect((await adapter.queryLiveReality(context(pointer))).status).toBe('UNKNOWN');
    probe.git_sha = gitSha;
    probe.image_digest = imageDigest;
    expect((await adapter.queryLiveReality(context(pointer))).status).toBe('APPLIED');
    const result = await transport.rollback({ externalKey: 'rollback', gitSha, imageDigest, rollbackSha: currentSha });
    expect(result).toEqual({ taskId: executions[2].id });
    expect(exact).toEqual(executions.slice(0, 2).flatMap(e => [e.id, e.id]));
    expect(executions.map(e => e.parameters)).toEqual(['wave-0', 'wave-5', 'rollback'].map((action, index) => ({
      ...(index < 2 ? { jms_fencing_epoch: '1', jms_protection_epoch: '0' } : {}),
      jms_action: action, jms_external_key: batch.items[index]?.effectId ?? 'rollback', jms_service: 'orders',
      jms_environment: plan.targetEnv, jms_git_sha: gitSha, jms_image_digest: imageDigest, jms_rollback_sha: currentSha,
    })));
  } finally { server.closeAllConnections(); server.close(); }
});

it('keeps template identity separate from task identity and rejects conflicting task ids', () => {
  const job = randomUUID(), taskId = randomUUID();
  expect(JumpServerExecutionReceipt.parse({ task_id: taskId })).toEqual({ taskId });
  expect(JumpServerExecutionReceipt.parse({ job })).toEqual({ job });
  expect(JumpServerExecutionReceipt.parse({ job: { id: job }, taskId })).toEqual({ job, taskId });
  expect(JumpServerExecutionReceipt.safeParse({ taskId, task_id: randomUUID() }).success).toBe(false);
});

const options = { baseUrl: 'https://jms.test', jobId: randomUUID(), probeUrl: 'https://target.test/probe',
  accessKeyId: 'test', signingKey: randomUUID() };
const ref = { resourceScope, externalKey: artifact.effectId, targetId: artifact.targetId };
const observed = { ready: true, restarts: 0, error_rate: 0, p99_ms: 1, image_digest: imageDigest };

it.each([2, 6])('checks task parameters then searches at most five pages (match on page %d)', async page => {
  const taskId = randomUUID();
  const paths: string[] = [];
  const transport = new HttpJumpServerTransport({ ...options, async fetch(input) {
    const url = new URL(String(input));
    if (url.href === options.probeUrl) return Response.json(observed);
    paths.push(url.pathname + url.search);
    const unrelated = { id: taskId, status: 'success', parameters: { jms_external_key: 'another' } };
    if (!url.search) return Response.json(unrelated);
    const match = { id: randomUUID(), status: 'success', parameters: { jms_external_key: ref.externalKey } };
    return Response.json({ results: paths.length === page + 1 ? [match] : Array(50).fill(unrelated), next: '/next' });
  } });
  expect((await transport.readReality({ ...ref, taskId })).state).toBe(page === 2 ? 'succeeded' : 'absent');
  const base = '/api/v1/ops/job-executions/';
  expect(paths).toEqual([base + taskId + '/', ...Array.from({ length: Math.min(5, page) },
    (_, i) => base + '?job=' + options.jobId + '&limit=50&offset=' + i * 50)]);
});

it('bounds both polling and the independent probe by the original expiry', async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    const taskId = randomUUID();
    const transport = new HttpJumpServerTransport({ ...options, pollIntervalMs: 100, settleWaitMs: 250,
      async fetch(input, init) {
        if (init?.method === 'POST') return Response.json({ task_id: taskId });
        if (String(input) === options.probeUrl) return Response.json(observed);
        await new Promise(resolve => setTimeout(resolve, 115));
        return Response.json({ id: taskId, status: 'running' });
      } });
    const start = Date.now();
    const result = transport.execute({ externalKey: ref.externalKey, item: artifact, context: context(artifact), gitSha, imageDigest });
    await vi.advanceTimersByTimeAsync(250);
    expect(await result).toEqual({ taskId });
    expect(Date.now() - start).toBe(250);
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([15000, 150, 35]);
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

it('checks both SHA and live traffic before and after every switch', async () => {
  for (const [currentStepPercent, stepPercent] of [[100, 5], [5, 30], [30, 100]]) {
    const wave = { ...plan, currentSha: stepPercent === 5 ? currentSha : gitSha,
      currentStepPercent, stepPercent, rollbackSha: currentSha };
    const items = buildContainerReleaseBatch(wave).items;
    const [published, change] = items;
    let switched = false;
    let traffic: number | undefined;
    const transport = new HttpJumpServerTransport({ ...options,
      targetDigests: new Map(items.map(i => [i.effectId, digest(i)])),
      async fetch(input) {
        if (String(input) === options.probeUrl) return Response.json({ ...observed,
          git_sha: switched ? gitSha : wave.currentSha, [switched ? 'stepPercent' : 'step_percent']: traffic });
        return Response.json((switched ? items : [published]).map(i => ({
          id: randomUUID(), parameters: { jms_external_key: i.effectId }, status: 'success' })));
      },
    });
    const query = () => new JumpServerAdapter(wave, transport, { windows: [] }).queryLiveReality(context(change));
    expect((await query()).status).toBe('UNKNOWN');
    traffic = stepPercent;
    expect((await query()).status).toBe('UNKNOWN');
    traffic = currentStepPercent;
    expect((await query()).status).toBe('ABSENT');
    switched = true;
    expect((await query()).status).toBe('UNKNOWN');
    traffic = stepPercent;
    expect((await query()).status).toBe('APPLIED');
    traffic = 101;
    await expect(query()).rejects.toThrow();
  }
});

it('forwards the original anchor on later waves even when the observed SHA is the target', async () => {
  const wave = { ...plan, currentSha: gitSha, currentStepPercent: 5, stepPercent: 30, rollbackSha: currentSha };
  const item = buildContainerReleaseBatch(wave).items[1];
  const transport = new HttpJumpServerTransport({ ...options, async fetch(_, init) {
    expect(JSON.parse(String(init?.body)).parameters).toMatchObject({
      jms_action: 'wave-30', jms_git_sha: gitSha, jms_rollback_sha: currentSha,
    });
    return Response.json({ task_id: randomUUID() });
  } });
  await transport.execute({ externalKey: item.effectId, item, context: context(item), gitSha, imageDigest });
});

it('blocks stale wave submissions, ambiguous probes and conflicting rollback anchors before POST', async () => {
  const wave = { ...plan, currentSha: gitSha, currentStepPercent: 5, stepPercent: 30, rollbackSha: currentSha };
  const candidate = buildContainerReleaseBatch(wave);
  const [published, change] = candidate.items;
  const ctx = { ...context(change), authorizedTargetsDigest: fingerprints(candidate).authorizedTargetsDigest };
  let posts = 0;
  let step = 5;
  const transport = new HttpJumpServerTransport({ ...options, rollbackSha: gitSha,
    targetDigests: new Map(candidate.items.map(item => [item.effectId, digest(item)])),
    async fetch(input, init) {
      if (init?.method === 'POST') posts++;
      if (String(input) === options.probeUrl) return Response.json({ ...observed, git_sha: gitSha,
        step_percent: step, stepPercent: step === 10 ? 5 : step });
      return Response.json([{ id: randomUUID(), parameters: { jms_external_key: published.effectId }, status: 'success' }]);
    },
  });
  const adapter = new JumpServerAdapter(wave, transport, { windows: [] });
  expect((await adapter.queryLiveReality(ctx)).status).toBe('ABSENT');
  step = 15;
  await expect(adapter.invoke(change, ctx)).rejects.toThrow('POINTER_CAS_REJECTED');
  step = 10;
  await expect(adapter.queryLiveReality(ctx)).rejects.toThrow('INVALID_PROBE_PAYLOAD');
  step = 5;
  await expect(adapter.invoke(change, ctx)).rejects.toThrow('ROLLBACK_ANCHOR_MISMATCH');
  expect(posts).toBe(0);
});

it('does not count a published digest as the active image for a switch', async () => {
  const transport = new HttpJumpServerTransport({ ...options,
    expectedArtifacts: new Map([[pointer.effectId, imageDigest]]),
    async fetch(input) {
      if (String(input) === options.probeUrl) return Response.json({ ...observed, git_sha: gitSha, step_percent: 5,
        published_digests: [imageDigest], image_digest: 'sha256:' + 'b'.repeat(64) });
      return Response.json([{ id: randomUUID(), parameters: { jms_external_key: pointer.effectId }, status: 'success' }]);
    },
  });
  const reality = await transport.readReality({ resourceScope, targetId: pointer.targetId, externalKey: pointer.effectId });
  expect(reality).toMatchObject({ state: 'running', imageDigest: undefined });
});
