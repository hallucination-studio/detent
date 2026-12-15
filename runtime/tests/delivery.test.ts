import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { digest } from '../../effects/src/index.js';
import { DshRunner, hasPersistedSession, RUNTIME_MIGRATIONS_DIR, SessionManager, readLiquidArtifact, removeScratchDir, workerEnv } from '../src/index.js';
import { connect, names, stream } from './mcp-fixture.js';
import { createOrderConfirmationWorld, createRenewalReminderWorld, prepareScenario, type TargetWorld } from './scenarios/open-delivery-worlds.js';

let orders: TargetWorld, members: TargetWorld;
beforeAll(() => {
  orders = createOrderConfirmationWorld();
  members = createRenewalReminderWorld();
});
afterAll(() => { orders.dispose(); members.dispose(); });

it.concurrent('runs all five MCP tools, live attacks 3 and 4, then transfers a compact read-only precedent to #324', async ({ onTestFinished }) => {
  const initial = await prepareScenario(orders);
  onTestFinished(initial.close);
  const { options, batch, paths, live } = initial;
  const { clearinghouse } = options;
  await using mcp = await connect(options);
  expect((await mcp.client.listTools()).tools.map(t => t.name).sort()).toEqual(names);
  expect(await mcp.call('read_task_context')).toMatchObject({
    mode: 'lab', available_tools: ['read_task_context', 'verify_effect', 'request_grant_and_execute',
      'reconcile_and_read_receipt', 'archive_liquid_artifact'],
    issue_ref: '#323', resource_scope: orders.resourceScope, workspace_dir: paths.workspace,
    trust_domain: options.binding.trustDomain, audience_level: 'internal', precedent_indexes: [],
  });
  const save = { script_path: 'analysis.py', summary: 'A compact precedent', notes: 'evidence' };
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
  const file = join(paths.workspace, 'candidate.json');
  writeFileSync(file, JSON.stringify(batch));
  const report = await mcp.call('verify_effect', { candidate_file_path: 'candidate.json' });
  expect(report).toMatchObject({ passed: true, verifierMutationScore: '5/5',
    shortApprovalCode: expect.stringMatching(/^D-/), authorized_targets_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(report.approvalCardMarkdown).toContain(report.change_digest);
  writeFileSync(file, '{}');
  const execution = await mcp.call('request_grant_and_execute', { change_digest: report.change_digest, rationale: 'bound' });
  expect(execution).toMatchObject({ expected: 279, settled: false, confirmed: 277, pending: 1,
    referencePolicy: 'OPAQUE_AUDIT_ONLY', receiptScope: 'grant',
    signedReceipts: { confirmed: 277 }, change_digest: report.change_digest });
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'SETTLED_RECEIPT_REQUIRED' });
  const skipped = live.faults.skipped!, lost = live.faults.lost!;
  expect(live.applied.has(skipped.effectId)).toBe(false);
  expect(live.applied.get(lost.effectId)).toEqual(lost);
  const exceptions = await clearinghouse.listExceptions();
  const refFor = (effectId: string) => exceptions.find(e => e.effectId === effectId)!.targetRef;
  const skippedRef = refFor(skipped.effectId), lostRef = refFor(lost.effectId);
  expect(skippedRef).toMatch(/^R-[a-f0-9]{20}$/);
  expect(lostRef).toMatch(/^R-[a-f0-9]{20}$/);
  expect(lostRef).not.toBe(skippedRef);
  expect(execution.exceptions).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRef: skippedRef, kind: 'SKIPPED', reasonCode: 'PREFERENCE_CHANGED' }),
    expect.objectContaining({ targetRef: lostRef, kind: 'UNCERTAIN', reasonCode: 'RECEIPT_LOST' }),
  ]));
  const receipt = await mcp.call('reconcile_and_read_receipt', { resource_scope: batch.resourceScope });
  expect(receipt).toMatchObject({ settled: true, expected: 279, confirmed: 278, pending: 0,
    referencePolicy: 'OPAQUE_AUDIT_ONLY', receiptScope: 'grant', change_digest: report.change_digest,
    signedReceipts: { confirmed: 278 }, checkpointSignature: expect.any(String) });
  expect(receipt.exceptions).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRef: skippedRef, kind: 'SKIPPED', reasonCode: 'PREFERENCE_CHANGED' }),
    expect.objectContaining({ targetRef: lostRef, kind: 'RECONCILED_CONFIRMED', reasonCode: 'APPLIED' }),
  ]));
  expect(receipt.receiptCardMarkdown).toContain(lostRef);
  for (const view of [execution, receipt]) for (const entry of view.exceptions)
    expect(Object.keys(entry).sort()).toEqual(['attemptId','detail','kind','reasonCode','seq','signature','targetRef']);
  for (const target of [skipped, lost]) expect(JSON.stringify(receipt)).not.toContain(target.targetId);
  expect([...live.applied.values()]).toEqual(batch.items.filter(i => i.effectId !== skipped.effectId));
  writeFileSync(join(paths.workspace, 'analysis.py'), 'print("historical script")');
  expect(await mcp.call('archive_liquid_artifact', { ...save, notes: mcp.api.token })).toHaveProperty('error');
  const saved = await mcp.call('archive_liquid_artifact', save);
  expect(saved.archived).toBe(true);
  expect(mcp.api.trace.at(-1)).toEqual({ tool: 'archive_liquid_artifact', script_path: save.script_path, result: saved });
  expect(saved.indexBytes).toBeLessThanOrEqual(2048);

  const next = await prepareScenario(members, options.liquidArchive);
  onTestFinished(next.close);
  await using second = await connect(next.options);
  const context = await second.call('read_task_context');
  expect(context.precedent_indexes).toMatchObject([{ issueRef: '#323', artifactId: saved.artifactId,
    receiptDigest: receipt.signedReceipts.digest }]);
  expect(JSON.stringify(context)).not.toContain('historical script');
  const script = join(context.precedents_dir, saved.artifactId, 'analysis.py');
  expect(readFileSync(script, 'utf8')).toContain('historical script');
  expect(statSync(script).mode & 0o222).toBe(0);
  const verified = await second.call('verify_effect', { batch: next.batch });
  expect(verified.passed).toBe(true);
  expect(await second.call('request_grant_and_execute', { change_digest: verified.change_digest, rationale: 'reviewed' }))
    .toMatchObject({ expected: 150, confirmed: 150, pending: 0, settled: true, exceptions: [] });
  expect([...next.live.applied.values()]).toEqual(next.batch.items);
  second.api.dispose();
  expect(existsSync(context.precedents_dir)).toBe(false);
  expect(() => second.api.authenticate(second.api.token)).toThrow('TURN_CLOSED');
  await using resumed = await connect({ ...next.options, allowedArtifactIds: [] });
  expect(await resumed.call('read_task_context')).toMatchObject({ precedents_dir: null, precedent_indexes: [] });
}, 300_000);

it.concurrent('keeps prior grants out of current evidence and clears evidence on failed execution', async ({ onTestFinished }) => {
  const scenario = await prepareScenario(members);
  onTestFinished(scenario.close);
  const { options, paths, batch } = scenario;
  const { clearinghouse: ledger } = options;
  const { resourceScope } = batch;
  const prior = { grantId: 'previous', resourceScope, reservationId: 'previous-reservation' };
  await ledger.issueGrant({ ...prior, issueRef: '#1', grantedBudget: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    approverId: 'owner', changeDigest: digest('other-change'), authorizedTargetsDigest: digest('other-set') });
  const fencingEpoch = await ledger.reserveAndAcquireEpoch({ ...prior, requestedBudget: 1 });
  await ledger.prepareAttempt({ ...prior, fencingEpoch, attemptId: 'old', effectId: 'earlier', targetDigest: digest('earlier') });
  await ledger.markMayHaveApplied('old', fencingEpoch);
  await ledger.settleAttempt({ attemptId: 'old', outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
    evidenceSummary: 'APPLIED', evidenceDigest: digest('done') });
  await ledger.releaseReservation(prior.reservationId);
  await using mcp = await connect(options);
  const reconcile = () => mcp.call('reconcile_and_read_receipt', { resource_scope: resourceScope });
  const before = await reconcile();
  expect(before).toMatchObject({ receiptScope: 'resource', confirmed: 1 });
  expect(before).not.toHaveProperty('change_digest');
  const save = { script_path: 'run.sh', summary: 'current', notes: 'proof' };
  writeFileSync(join(paths.workspace, save.script_path), 'echo ok');
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
  const execute = async () => {
    const { change_digest } = await mcp.call('verify_effect', { batch });
    return mcp.call('request_grant_and_execute', { change_digest, rationale: 'reviewed' });
  };
  const execution = await execute();
  expect(execution).toMatchObject({ receiptScope: 'grant', confirmed: 150 });
  const current = await reconcile();
  expect(current).toMatchObject({ receiptScope: 'grant', change_digest: execution.change_digest, confirmed: 150,
    signedReceipts: execution.signedReceipts });
  const aggregate = await ledger.buildAggregateReceipt(resourceScope);
  expect(aggregate.confirmed).toBe(151);
  expect(aggregate.signedReceipts.digest).not.toBe(current.signedReceipts.digest);
  const saved = await mcp.call('archive_liquid_artifact', save);
  const { index } = await readLiquidArtifact(options.liquidArchive, saved.artifactId);
  expect(index.receiptDigest).toBe(current.signedReceipts.digest);
  expect(await execute()).toEqual({ error: 'BUDGET_EXCEEDED' });
  expect(await reconcile()).toMatchObject({ receiptScope: 'resource', confirmed: 151 });
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
}, 180_000);

it.concurrent.for(['hot-chat', 'lab'] as const)('initializes the stock SDK %s profile without a model turn', { timeout: 30_000 }, async (mode, { onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-sdk-')));
  onTestFinished(() => removeScratchDir(root));
  const [workspace, sessionHome, tmpDir] = ['workspace', 'session-home', 'tmp'].map(name => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  });
  const paths = { workspace, sessionHome, tmpDir };
  const env = workerEnv({ ...paths, url: 'http://127.0.0.1:1/mcp', token: 'offline',
    env: { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'offline', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1' } });
  await using harness = new DeepSeekHarness({
    profile: 'sdk', cwd: paths.workspace, processCwd: paths.workspace, dshHome: paths.sessionHome,
    patches: [resolve('dsh', mode + '.patch.yml')], env, initializeTimeoutMs: 20_000,
  });
  await harness.start();
});

it.concurrent('resumes stock DSH from encrypted MySQL logs across scratch roots and skips identical snapshots', async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-resume-')));
  onTestFinished(() => removeScratchDir(root));
  const db = await createTestDatabase([{ domain: 'runtime', dir: RUNTIME_MIGRATIONS_DIR }]);
  onTestFinished(db.close);
  const binding = {
    projectId: 2, issueIid: 323, unitId: 'one', trustDomain: 'engineering', speakerId: 9,
    speakerUsername: 'tester', audienceLevel: 'internal', triggerEventId: 'event', eventKind: 'note',
    exp: Math.floor(Date.now() / 1000) + 1800,
  } as const;
  const encryptionKey = randomBytes(32);
  const first = new SessionManager(db.client, { encryptionKey, scratchRoot: join(root, 'pod-a') });
  const second = new SessionManager(db.createClient(), { encryptionKey, scratchRoot: join(root, 'pod-b') });
  const prompts: string[] = [];
  const model = createServer(async (req, res) => {
    if (req.url === '/mcp') return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    prompts.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(stream());
  });
  const snapshot = async () => (await db.client.query<{
    snapshot_version: string; session_log: Buffer; project_segment: Buffer; encryption_key_id: Buffer;
    updated_at: string; last_event_id: Buffer;
  }>('SELECT snapshot_version, session_log, project_segment, encryption_key_id, updated_at, last_event_id FROM runtime_sessions'))[0];
  try {
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const url = 'http://127.0.0.1:' + (model.address() as AddressInfo).port;
    const env = { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'offline', DEEPSEEK_BASE_URL: url };
    const mode = 'hot-chat' as const;
    const turn = (manager: SessionManager, prompt: string) => manager.runExclusive(binding, mode, async session => {
      const { workspace, sessionHome, sessionId } = session;
      const endpoint = { mode, workspace, binding, token: 'offline', url: url + '/mcp', readonlyPaths: [] };
      const result = await new DshRunner(manager).runHotChat({ session, endpoint, prompt, env });
      expect(result.finishReason).toBe('completed');
      const [segment] = readdirSync(join(sessionHome, 'sessions'));
      return { workspace, segment, log: readFileSync(join(sessionHome, 'sessions', segment, sessionId, 'session.v4.jsonl.zstd')) };
    });
    const initial = await turn(first, 'Remember marker ZK3781.');
    expect(existsSync(dirname(initial.workspace))).toBe(false);
    const row = await snapshot();
    expect(Number(row.snapshot_version)).toBe(1);
    expect(row.project_segment.toString()).toBe(initial.segment);
    expect(row.encryption_key_id.toString()).toBe('default');
    expect(row.session_log.equals(initial.log)).toBe(false);
    expect(row.session_log.length).toBe(initial.log.length + 28);
    const resumed = await turn(second, 'What was my marker?');
    expect(resumed.workspace).not.toBe(initial.workspace);
    expect(resumed.segment).toBe(initial.segment);
    expect(existsSync(dirname(resumed.workspace))).toBe(false);
    expect(prompts.at(-1)).toContain('ZK3781');
    const changed = await snapshot();
    expect(Number(changed.snapshot_version)).toBe(2);
    await first.runExclusive({ ...binding, triggerEventId: 'no-change' }, mode, async session => {
      expect(session.snapshotVersion).toBe(2);
      expect(hasPersistedSession(session.sessionHome, session.sessionId)).toBe(true);
    });
    expect(await snapshot()).toEqual(changed);
  } finally {
    model.closeAllConnections();
    model.close();
  }
}, 60_000);
