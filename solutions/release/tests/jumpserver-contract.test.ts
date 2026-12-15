import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { digest, fingerprints, type EffectEnvelope } from '../../../effects/src/index.js';
import { buildContainerReleaseBatch, HttpJumpServerTransport, JumpServerAdapter, type ReleasePlan } from '../src/index.js';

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
    if (req.method === 'GET' && req.url === path + '?job=' + jobId + '&limit=20') {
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
      expect(result).toEqual({ job: id, taskId: id });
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
    expect(result).toEqual({ job: executions[2].id, taskId: executions[2].id });
    expect(executions.map(e => e.parameters)).toEqual(['wave-0', 'wave-5', 'rollback'].map((action, index) => ({
      jms_action: action, jms_external_key: batch.items[index]?.effectId ?? 'rollback', jms_service: 'orders',
      jms_environment: plan.targetEnv, jms_git_sha: gitSha, jms_image_digest: imageDigest, jms_rollback_sha: currentSha,
    })));
  } finally { server.closeAllConnections(); server.close(); }
});
