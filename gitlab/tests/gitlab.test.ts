import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { digest, fingerprints } from '../../effects/src/index.js';
import { fixture, population } from '../../effects/tests/fixtures.js';
import { verifyTurnToken } from '../../runtime/src/index.js';
import { ApprovalRegistry, ControlPlaneInbox, createControlPlaneServer, GitLabClient, OverviewProjector,
  overviewMarker, parseShortCodeReply, PipelineDispatcher, redactOutbound, runProtectedJob,
  runScheduledReconciliation, verifyOidcWorkloadToken, type ApprovalProposal, type ControlPlaneOptions,
  type DeliveryUnitView, type GitLabOptions, type ProtectedRunner } from '../src/index.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) close();
});
function temporaryFile() {
  const dir = mkdtempSync(join(tmpdir(), 'detent-control-'));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  return join(dir, 'db');
}
const ctx = { projectId: 21, issueIid: 1 };
const botUserId = 90;
const unit = (unitId: string): DeliveryUnitView => ({
  unitId, title: '交付 ' + unitId, impactSummary: '范围 ' + unitId, status: 'working',
  updatedAt: '2026-12-01T12:00:00Z', classification: 'internal',
});
const options = {
  baseUrl: 'https://gitlab.test', protectedDefaultBranch: 'main', botUserId,
  collabToken: 'collab-secret', readToken: 'read-secret', pipelineToken: 'pipeline-secret',
};
function gitlab(overrides: Partial<GitLabOptions> = {}) {
  const issue = { iid: 1, confidential: false, description: '用户原文', labels: ['business', 'bot::blocked'] };
  const project = { visibility: 'internal' };
  const notes = [{ id: 1, author: { id: 2 }, body: overviewMarker }, { id: 2, author: { id: botUserId }, body: '普通回复' }];
  const calls: { method: string; path: string; body: Record<string,string>; token: string | null }[] = [];
  const threads: { id: string; notes: (typeof notes[number] & { resolvable: boolean; pinned: boolean })[] }[] = [];
  const api: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.replace('/api/v4/projects/21', '');
    const method = init!.method!;
    const body = init!.body ? JSON.parse(String(init!.body)) : {};
    const token = new Headers(init!.headers).get('private-token');
    calls.push({ method, path, body, token });
    const json = (data: unknown) => Response.json(data);
    if (method === 'GET') {
      if (path === '') return json(project);
      if (path === '/issues') return json([issue]);
      if (path === '/issues/1') return json(issue);
      if (path === '/issues/1/notes') {
        const start = (Number(u.searchParams.get('page')) - 1) * 100;
        return json(notes.slice(start, start + 100));
      }
      if (path === '/issues/1/discussions') return json(threads);
      if (path.startsWith('/issues/1/discussions/')) return json(threads.find(t => path.endsWith('/' + t.id)));
      if (path === '/members/all/7' || path === '/members/all/8')
        return json({ id: Number(path.at(-1)), state: 'active', access_level: 30 });
      if (path === '/protected_environments' || path === '/approval_rules') return json([]);
      if (path === '/protected_branches/main') return json({ code_owner_approval_required: true });
      return new Response(null, { status: 404 });
    }
    if (path === '/pipeline') return json({ id: 42, ref: 'main' });
    if (path === '/issues/1' && method === 'PUT') {
      issue.labels = issue.labels.filter(l => !body.remove_labels.split(',').includes(l));
      if (!issue.labels.includes(body.add_labels)) issue.labels.push(body.add_labels);
      return json(issue);
    }
    if (path === '/issues/1/notes' && method === 'POST') {
      const note = { id: notes.length + 1, author: { id: botUserId }, body: body.body };
      notes.push(note);
      return json(note);
    }
    if (path.startsWith('/issues/1/notes/') && method === 'PUT') {
      const note = notes.find(n => n.id === Number(path.split('/').at(-1)))!;
      note.body = body.body;
      return json(note);
    }
    if (path === '/issues/1/discussions') {
      const thread = { id: 'd' + threads.length, notes: [{ id: 100 + threads.length, author: { id: botUserId },
        body: body.body, resolvable: true, pinned: false }] };
      threads.push(thread);
      return json(thread);
    }
    if (path === '/api/graphql') return json({ data: { discussionToggleResolve: { discussion: { resolved: true } } } });
    if (path.endsWith('/notes') || path.endsWith('/award_emoji')) return json({ id: 32 });
    throw Error('unexpected API call ' + method + ' ' + path);
  };
  const client = new GitLabClient({ ...options, fetch: api, ...overrides });
  return { client, calls, notes, threads, issue, project, overview: () => notes.at(-1)!.body };
}

it('V4 serializes four units, coalesces milestones, flushes urgent changes and never writes a description', async () => {
  vi.useFakeTimers();
  const { client, notes, calls, threads, issue, overview } = gitlab();
  const board = new OverviewProjector(client);
  const units = ['MR', '数据修补', '配置', '索引'].map(unit);
  await Promise.all(units.map(u => board.updateUnit(ctx, u)));
  for (let step = 1; step <= 30; step++) await board.onProgress(ctx, '配置', {
    stage: 'running', elapsedMs: 2000, toolSummary: {}, step,
  });
  expect(threads).toHaveLength(0);
  expect(notes).toHaveLength(3);
  expect(overview()).not.toContain('第 30 步');
  await vi.advanceTimersByTimeAsync(3000);
  for (const u of units) expect(overview()).toContain(u.title);
  expect(overview()).toContain('第 30 步');
  expect(calls.filter(c => c.method !== 'GET' && c.path.includes('/notes'))).toHaveLength(2);
  await board.updateUnit(ctx, { ...units[1], status: 'waiting_approval' });
  expect(issue.labels).toEqual(['business','bot::waiting-approval']);
  expect(overview()).toContain('待决策');
  await board.openUnitThreadIfNeeded(ctx, units[0], 'routine' as never, 'skip');
  await Promise.all([1,2].map(() => board.openUnitThreadIfNeeded(ctx, units[1], 'decision', '审批')));
  expect(overview()).toContain('[交付 数据修补](#note_100)');
  await board.updateUnit(ctx, { ...units[3], status: 'blocked' });
  await board.openUnitThreadIfNeeded(ctx, units[3], 'exception', '异常');
  expect(threads).toHaveLength(2);
  expect(issue.labels).toEqual(['business','bot::blocked']);
  await board.resolveUnitThread(ctx, units[1].unitId);
  expect(calls.find(c => c.path === '/api/graphql')?.body.variables).toEqual({ id: 'gid://gitlab/Discussion/d0' });
  await Promise.all(units.map(u => board.updateUnit(ctx, { ...u, status: 'done' })));
  expect(overview()).toContain('4/4');
  expect(issue.labels).toEqual(['business','bot::done']);
  expect(notes).toHaveLength(3);
  expect(notes[0].body).toBe(overviewMarker);
  expect(notes[1].body).toBe('普通回复');
  expect(issue.description).toBe('用户原文');
  for (const call of calls) {
    expect(call.body).not.toHaveProperty('description');
    expect(call.token).toBe(call.method === 'GET' ? options.readToken : options.collabToken);
  }
});

it('finds a bot note past the first page and rejects non-coarse labels', async () => {
  const { client, notes } = gitlab();
  for (let id = 3; id <= 100; id++) notes.push({ id, body: 'comment', author: { id: 2 } });
  notes.push({ id: 101, author: { id: botUserId }, body: overviewMarker });
  await client.upsertBotOverviewNote(21, 1, 'new');
  expect(notes).toHaveLength(101);
  expect(notes[100].body).toContain('new');
  await expect(client.setCoarseStateLabel(21, 1, 'bot::extra' as never)).rejects.toThrow();
});

it('shares a four-category notification budget across threads and suppresses duplicates per issue and unit', async () => {
  const { client, threads } = gitlab();
  const notify = vi.fn(async () => {});
  const board = new OverviewProjector(client, { notify });
  const u = unit('a');
  await board.openUnitThreadIfNeeded(ctx, u, 'high_risk', 'check');
  for (const category of ['accepted','decision','exception','completed','other' as never] as const)
    await Promise.all([1,2].map(() => board.notifyOnce(ctx, u, category, 'glpat-abcd')));
  expect(threads).toHaveLength(1);
  expect(notify).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(notify.mock.calls)).not.toContain('glpat');
  expect(await new OverviewProjector(client, { notify }).notifyOnce(ctx, u, 'completed', 'again')).toBe(false);
  expect(await board.notifyOnce(ctx, unit('b'), 'accepted', 'ok')).toBe(true);
});

it.each(['public','internal'])('hides every high-side field, thread and notification from %s', async visibility => {
  const { client, calls, project, overview, threads } = gitlab();
  project.visibility = visibility;
  const notify = vi.fn();
  const board = new OverviewProjector(client, { notify });
  const u = { ...unit('private-fact'), ownerLabel: 'private-owner', classification: 'confidential' as const,
    discussionUrl: 'https://private-url', progressStage: 'private-progress', status: 'waiting_approval' as const };
  await board.updateUnit(ctx, u, gatewayFixture().ledger.buildAggregateReceipt('private-receipt'));
  expect(overview()).toContain('[高密级单元 · 详情留在受限来源仓]');
  await board.openUnitThreadIfNeeded(ctx, u, 'cross_team', 'private-reason');
  await board.notifyOnce(ctx, u, 'decision', 'private-notice');
  expect(threads).toHaveLength(0);
  expect(notify).not.toHaveBeenCalled();
  expect(JSON.stringify(calls.map(c => c.body))).not.toMatch(/private-|waiting-approval/);
});
it('redacts tokens, secrets, private addresses, paths and GitLab quick actions on every text surface', async () => {
  const { client, calls } = gitlab();
  const secrets = ['glpat-secret','Bearer xyz','sk-12345','BOT_TURN_TOKEN=payload', 'f'.repeat(64),
    '?access_token=abc', '172.16.2.4', '10.1.1.2', '192.168.0.2', '/private/var/folders/y/work',
    '/tmp/detent-h/work', '/Users/user/project', 'secret-value'];
  const body = secrets.join(' ') + '\n/close';
  const clean = redactOutbound(body, ['secret-value']);
  for (const secret of secrets) expect(clean).not.toContain(secret);
  expect(clean).not.toContain('\n/close');
  const board = new OverviewProjector(client, { extraSecrets: ['secret-value'] });
  const u = { ...unit('a'), impactSummary: body };
  await board.updateUnit(ctx, u);
  await board.openUnitThreadIfNeeded(ctx, u, 'decision', body);
  await board.openUnitThreadIfNeeded(ctx, u, 'exception', body);
  await new OverviewProjector(client).flush(ctx);
  for (const call of calls.filter(c => c.body.body)) for (const secret of secrets) expect(call.body.body).not.toContain(secret);
});

it('resolves ceilings conservatively and checks live membership including access level', async () => {
  const { client, project, issue } = gitlab({ projectClassifications: { 21: 'restricted' } });
  expect(await client.checkSpeakerAccess(21, 7)).toBe(true);
  expect(await client.checkSpeakerAccess(21, 7, 40)).toBe(false);
  expect(await client.checkSpeakerAccess(21, 12)).toBe(false);
  for (const [visibility, confidential, level] of [['public', true, 'public'], ['internal', false, 'internal'],
    ['private', false, 'confidential'], ['private', true, 'restricted']] as const) {
    project.visibility = visibility;
    issue.confidential = confidential;
    expect(await client.resolveIssueAudience(21, 1)).toBe(level);
  }
  const limited = gitlab({ projectClassifications: { 21: 'public' } });
  expect(await limited.client.resolveIssueAudience(21, 1)).toBe('public');
});
it.each([403,404,500,0])('falls back conservatively on CE, missing permissions or outage (%i)', async status => {
  const { client } = gitlab({ fetch: async () => {
    if (!status) throw Error('offline');
    return new Response(null, { status });
  } });
  expect(await client.checkSpeakerAccess(21, 7)).toBe(false);
  expect(await client.resolveIssueAudience(21, 1)).toBe('public');
  expect(Object.values(await client.probeCapabilities(21))).toEqual([false,false,false,false,false]);
});
it('probes EE features individually', async () => {
  const { client } = gitlab();
  await client.createDiscussion(21, 1, 'hello');
  expect(Object.values(await client.probeCapabilities(21))).toEqual([true,true,true,true,true]);
});

const { batch } = population();
const proposal: ApprovalProposal = {
  ...ctx, unitId: 'unit-a', discussionId: 'd0', shortCode: 'D-0123ABCD', kind: 'side_effect_grant',
  riskTier: 'T4', ...fingerprints(batch), baselineDigest: digest('current'), requiredRoles: ['owner'],
  minApprovals: 1, expiresAt: '2099-01-01T00:00:00Z', proposerId: 9,
};
const vote = {
  ...ctx, unitId: proposal.unitId, discussionId: proposal.discussionId, botUserId, shortCode: proposal.shortCode,
  actorId: 7, actorUsername: 'alice', actorRoles: ['owner'], kind: proposal.kind, currentBaselineDigest: proposal.baselineDigest,
  nowIso: '2030-01-01T00:00:00Z', independent: true,
};
function registry(file = temporaryFile(), resolveBatch = () => batch) {
  const db = new ApprovalRegistry(file, resolveBatch);
  cleanup.push(() => db.close());
  return db;
}
it('accepts only one explicit approval line', () => {
  for (const text of ['同意 D-0123ABCD','reason\n approve d-0123abcd \n']) expect(parseShortCodeReply(text)).toBe(proposal.shortCode);
  for (const text of ['同意', 'looks good', 'please approve D-0123ABCD', '同意 D-0123ABCDF', 'approve D-0123ABCD? no',
    'approve D-0123ABCD\n同意 D-FEDCBA98', '> 同意 D-0123ABCD']) expect(parseShortCodeReply(text)).toBeUndefined();
});

it('isolates MR, job and effect votes, counting two distinct humans for T4 across restarts', () => {
  const file = temporaryFile();
  const db = new ApprovalRegistry(file, () => batch);
  db.registerProposal(proposal);
  for (const [kind, shortCode] of [['code_mr_merge','D-11111111'],['job_trigger','D-22222222']] as const) {
    db.registerProposal({ ...proposal, shortCode, kind, riskTier: 'T3-B' });
    expect(db.recordApproval({ ...vote, kind, shortCode }).approved).toBe(true);
    expect(() => db.recordApproval({ ...vote, shortCode })).toThrow('APPROVAL_KIND_MISMATCH');
    expect(() => db.recordApproval({ ...vote, kind })).toThrow('APPROVAL_KIND_MISMATCH');
  }
  expect(db.recordApproval(vote)).toMatchObject({ approved: false, remainingApprovals: 1 });
  db.close();
  const reopened = registry(file);
  expect(reopened.recordApproval({ ...vote, actorUsername: 'renamed' }).remainingApprovals).toBe(1);
  expect(reopened.recordApproval({ ...vote, actorId: 8, actorUsername: 'bob' }))
    .toMatchObject({ approved: true, remainingApprovals: 0, proposal: { minApprovals: 2 } });
});
it.each([
  [{ actorId: botUserId }, 'BOT_SELF_APPROVAL_DENIED'],
  [{ actorId: 9 }, 'INDEPENDENT_APPROVER_REQUIRED'],
  [{ independent: false }, 'INDEPENDENT_APPROVER_REQUIRED'],
  [{ actorRoles: [] }, 'INSUFFICIENT_APPROVER_ROLE'],
  [{ discussionId: 'elsewhere' }, 'DISCUSSION_CONTEXT_MISMATCH'],
  [{ unitId: 'unit-b' }, 'DISCUSSION_CONTEXT_MISMATCH'],
  [{ issueIid: 2 }, 'DISCUSSION_CONTEXT_MISMATCH'],
  [{ nowIso: proposal.expiresAt }, 'PROPOSAL_EXPIRED'],
  [{ currentBaselineDigest: digest('stale') }, 'BASELINE_DRIFTED'],
] as const)('rejects invalid approval evidence %#', (change, code) => {
  const db = registry();
  db.registerProposal(proposal);
  expect(() => db.recordApproval({ ...vote, ...change })).toThrow(code);
  if (code === 'BASELINE_DRIFTED') expect(() => db.recordApproval(vote)).toThrow(code);
  else expect(db.recordApproval(vote).remainingApprovals).toBe(1);
});
it('forbids locator reuse, restores active version on collision and invalidates a drifted scope', () => {
  const db = registry();
  db.registerProposal(proposal);
  const shortCode = 'D-FEDCBA98';
  db.registerProposal({ ...proposal, shortCode });
  expect(() => db.recordApproval(vote)).toThrow('PROPOSAL_SUPERSEDED');
  expect(() => db.registerProposal(proposal)).toThrow();
  expect(db.invalidateByDrift(batch.resourceScope, proposal.baselineDigest)).toBe(0);
  expect(db.invalidateByDrift(batch.resourceScope, digest('drift'))).toBe(1);
  expect(() => db.recordApproval({ ...vote, shortCode })).toThrow('BASELINE_DRIFTED');
});
it('re-verifies frozen manifests at quorum and fails closed without the protected batch', () => {
  let current = structuredClone(batch);
  const db = registry(temporaryFile(), () => current);
  expect(() => db.registerProposal({ ...proposal, authorizedTargetsDigest: digest('wrong') })).toThrow('FROZEN_CHANGE_MISMATCH');
  db.registerProposal(proposal);
  db.recordApproval(vote);
  current = { ...batch, items: batch.items.slice(1) };
  expect(() => db.recordApproval({ ...vote, actorId: 8 })).toThrow('FROZEN_CHANGE_MISMATCH');
  const missing = new ApprovalRegistry(temporaryFile());
  cleanup.push(() => missing.close());
  missing.registerProposal({ ...proposal, riskTier: 'T3-B' });
  expect(() => missing.recordApproval(vote)).toThrow('FROZEN_BATCH_REQUIRED');
});

it('dispatches four typed pipelines exclusively on the protected ref without caller variables', async () => {
  const { client, calls } = gitlab();
  const dispatcher = new PipelineDispatcher(client);
  const job = { projectId: 21, issueRef: '#1', unitId: 'u', resourceScope: 'scope/a', changeDigest: digest('a') };
  const revision = { mrIid: 11, headSha: 'f'.repeat(40), track: 'skills' };
  await dispatcher.dispatchIndependentVerify(job);
  await dispatcher.dispatchProtectedExecute({ ...job, grantId: 'g' });
  await dispatcher.dispatchScheduledReconcile({ projectId: 21 });
  await dispatcher.dispatchEvolutionGate({ projectId: 21, ...revision });
  for (const { path, method, body, token } of calls) {
    expect([path, method, token]).toEqual(['/pipeline', 'POST', options.pipelineToken]);
    expect(body.ref).toBe('main');
    expect(body).not.toHaveProperty('variables');
  }
  expect(calls[3].body.inputs).toEqual({ purpose: 'evolution_gate', mr_iid: 11, change_digest: digest(revision) });
  const valid = { projectId: 21, ref: 'main', inputs: { purpose: 'reconcile' } };
  for (const invalid of [{ ...valid, ref: 'feature' }, { ...valid, variables: [] },
    { ...valid, inputs: { purpose: 'reconcile', variables: [] } }, { ...valid, inputs: { purpose: 'verify' } },
    { ...valid, inputs: { purpose: 'reconcile', mr_iid: '11' } }])
    await expect(client.triggerProtectedPipeline(invalid as never)).rejects.toThrow();
  expect(calls).toHaveLength(4);
});

const claims = { project_id: '21', ref: 'main', ref_protected: true, environment: 'prod', exp: 4070908800 };
const identity = { expectedProjectId: 21, expectedProtectedRef: 'main', expectedEnvironment: 'prod', secret: 'oidc' };
function jwt(fields: object, rsa?: KeyObject) {
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const content = encode({ alg: rsa ? 'RS256' : 'HS256' }) + '.' + encode({ ...claims, ...fields });
  return content + '.' + (rsa ? sign('RSA-SHA256', Buffer.from(content), rsa) :
    createHmac('sha256', identity.secret).update(content).digest()).toString('base64url');
}
it.each([
  [{ ref_protected: false }, 'UNPROTECTED_REF_DENIED'], [{ ref_protected: 'false' }, 'UNPROTECTED_REF_DENIED'],
  [{ ref: 'topic' }, 'OIDC_REF_MISMATCH'], [{ ref_type: 'tag' }, 'OIDC_REF_MISMATCH'],
  [{ project_id: 88 }, 'OIDC_PROJECT_MISMATCH'], [{ job_project_id: 88 }, 'OIDC_PROJECT_MISMATCH'],
  [{ environment: 'stage' }, 'OIDC_ENVIRONMENT_MISMATCH'], [{ exp: 1 }, 'OIDC_TOKEN_EXPIRED'],
])('rejects an invalid OIDC binding %#', (change, code) => {
  expect(() => verifyOidcWorkloadToken(jwt(change), identity)).toThrow(String(code));
});
it('verifies JWT signatures before using claims', () => {
  expect(verifyOidcWorkloadToken(jwt({ ref_protected: 'true' }), identity).project_id).toBe(21);
  expect(() => verifyOidcWorkloadToken(jwt({}), { ...identity, secret: 'other' })).toThrow('INVALID_OIDC_SIGNATURE');
});
function gatewayFixture() {
  const f = fixture();
  cleanup.push(f.dispose);
  return f;
}
it('runs protected verification, grant execution, scheduled recovery, expiry audit and exact-revision gate with RS256', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const f = gatewayFixture();
  const revision = { mrIid: 11, headSha: 'f'.repeat(40), track: 'skills' };
  const runner: ProtectedRunner = {
    issuer: 'https://gitlab.test', projectId: 21, protectedRef: 'main', environment: 'prod',
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    candidate: async () => f.batch, verifier: async () => f.verifier, authorizedGateway: async () => f.gateway,
    pendingGateways: async () => new Map([['sample', f.gateway]]),
    inventory: async () => [
      { id: 'old', kind: 'solution', expiresAt: '2000-01-01', drifted: false },
      { id: 'changed', kind: 'standing_grant', expiresAt: proposal.expiresAt, drifted: true },
      { id: 'valid', kind: 'solution', expiresAt: proposal.expiresAt, drifted: false },
    ],
    revokeEligibility: vi.fn(async () => {}), currentRevision: async () => revision, evolutionGate: async () => true,
  };
  const token = (job: string, source = 'api') => jwt({
    iss: runner.issuer, aud: 'detent:' + job, pipeline_source: source, ref_protected: 'true',
  }, privateKey);
  const inputs = { issue_ref: '#1', resource_scope: 'sample', change_digest: proposal.changeDigest, unit_id: 'a' };
  await expect(runProtectedJob('verify', { ...inputs, purpose: 'verify' }, token('verify'), runner))
    .resolves.toMatchObject({ passed: true });
  f.lose.add('effect-0');
  const execute = { ...inputs, purpose: 'execute' as const, grant_id: f.approve() };
  await expect(runProtectedJob('execute', execute, token('verify'), runner)).rejects.toThrow('OIDC_AUDIENCE_MISMATCH');
  await expect(runProtectedJob('execute', execute, token('execute', 'push'), runner)).rejects.toThrow('JOB_SOURCE_DENIED');
  await expect(runProtectedJob('execute', execute, token('execute'), runner)).resolves.toMatchObject({ pending: 1 });
  const schedule = { purpose: 'default' as const };
  await expect(runProtectedJob('reconcile', schedule, token('reconcile','schedule'), runner)).resolves.toMatchObject({
    pending: 0, checkpoints: [{ checkpointSignature: expect.stringMatching(/^[a-f0-9]{64}$/) }],
    exceptions: expect.arrayContaining([expect.objectContaining({ kind: 'RECONCILED_CONFIRMED', reasonCode: 'APPLIED' })]),
  });
  await runProtectedJob('audit', schedule, token('audit','schedule'), runner);
  expect(runner.revokeEligibility).toHaveBeenCalledTimes(2);
  const gate = { purpose: 'evolution_gate' as const, mr_iid: 11, change_digest: digest(revision) };
  await expect(runProtectedJob('evolution_gate', gate, token('evolution_gate'), runner)).resolves.toEqual(revision);
  revision.headSha = 'a'.repeat(40);
  await expect(runProtectedJob('evolution_gate', gate, token('evolution_gate'), runner)).rejects.toThrow('MR_REVISION_DRIFTED');
});

function inboxAt(file = temporaryFile()) {
  const inbox = new ControlPlaneInbox(file);
  cleanup.push(() => inbox.close());
  return inbox;
}
it('durably deduplicates across restart, runs distinct units concurrently and serializes one unit', async () => {
  const path = temporaryFile();
  const initial = new ControlPlaneInbox(path);
  const comment = { ...ctx, unitId: 'a', eventId: 'e1', type: 'comment' as const, username: 'a', speakerId: 7, body: 'first' };
  initial.enqueue(comment);
  initial.close();
  const inbox = inboxAt(path);
  expect(inbox.enqueue(comment)).toBe(false);
  inbox.enqueue({ ...comment, eventId: 'e2', speakerId: 8 });
  inbox.enqueue({ ...comment, eventId: 'e3', unitId: 'b' });
  const active: string[] = [];
  const release = Promise.withResolvers<void>();
  const handle = async (e: { eventId: string }) => {
    active.push(e.eventId);
    if (e.eventId === 'e1') await release.promise;
  };
  const draining = Promise.all([inbox.drain(handle, vi.fn()), inbox.drain(handle, vi.fn())]);
  await Promise.resolve();
  expect(active.toSorted()).toEqual(['e1','e3']);
  release.resolve();
  await draining;
  expect(active).toEqual(['e1','e3','e2']);
  expect(inbox.enqueue(comment)).toBe(false);
});

const signature = (key: string, raw: string) => 'sha256=' + createHmac('sha256', key).update(raw).digest('hex');
function control(overrides: Partial<ControlPlaneOptions> = {}) {
  const f = gatewayFixture();
  const api = gitlab();
  const approvals = registry();
  approvals.registerProposal(proposal);
  const projector = new OverviewProjector(api.client, { throttleMs: 0 });
  const onTurn = vi.fn<ControlPlaneOptions['onTurn']>(async () => 'result');
  const onError = vi.fn();
  const approvalEvidence = vi.fn(async () => ({
    roles: ['owner'], baselineDigest: proposal.baselineDigest, independent: true, isBot: false,
  }));
  const server = createControlPlaneServer({
    projectId: 21, botUserId, client: api.client, approvals, projector, killSwitch: f.killSwitch, onTurn, onError,
    webhookToken: 'webhook', callbackSecret: 'callback', killSwitchSecret: 'emergency', turnSecret: 'turn',
    inbox: inboxAt(), approvalEvidence, ...overrides,
  });
  const post = (path: string, data: unknown, headers: Record<string,string>) =>
    server.handle(new Request('http://detent' + path, { method: 'POST', body: JSON.stringify(data), headers }));
  const webhook = (payload: unknown, eventId: string, token = 'webhook') => post('/webhooks/gitlab', payload, {
    'x-gitlab-token': token, 'x-gitlab-event-uuid': eventId,
  });
  const callback = (path: 'kill-switch' | 'reconcile', data: object, key: string) =>
    post('/callbacks/' + path, data, { 'x-detent-signature': signature(key, JSON.stringify(data)) });
  return { f, api, server, approvals, approvalEvidence, projector, onTurn, onError, webhook, callback };
}
const note = (body: string, speaker = 7) => ({
  object_kind: 'note', project: { id: 21 }, issue: { iid: 1 }, user: { id: speaker, username: 'user' + speaker },
  object_attributes: { noteable_type: 'Issue', note: body, action: 'create' },
});

it.each([['hot-chat', 120], ['lab', 1800]] as const)('issues %s tokens with a %i second TTL', async (mode, ttl) => {
  const now = Date.parse('2026-12-14T09:30:00.927Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const { server, webhook, onTurn } = control({ selectMode: () => mode });
  await webhook(note('probe'), 'ttl-' + mode);
  await server.drain();
  const { token, binding } = onTurn.mock.calls[0][0];
  expect(binding.exp).toBe(Math.floor(now / 1000) + ttl);
  expect(verifyTurnToken(token, 'turn', binding.exp * 1000 - 1)).toEqual(binding);
  expect(() => verifyTurnToken(token, 'turn', binding.exp * 1000)).toThrow('EXPIRED_TURN_TOKEN');
});

it('checks tokens and live permissions, ignores echoes and empty issues, coalesces adjacent plain comments', async () => {
  const { server, webhook, api, onTurn, onError } = control({ selectMode: c => c.speakerId === 7 ? 'lab' : 'hot-chat' });
  const health = await server.handle(new Request('http://detent/healthz'));
  expect(await health.json()).toEqual({ ok: true });
  expect((await webhook(note('bad'), 'id', 'wrong')).status).toBe(401);
  expect((await webhook({ ...note('bad'), project: { id: 33 } }, 'id')).status).toBe(403);
  await webhook(note('echo', botUserId), 'echo');
  await webhook({ ...note(''), object_kind: 'issue', object_attributes: { action: 'open', iid: 1, description: '' } }, 'empty');
  await webhook(note('missing', 11), 'missing');
  expect((await webhook(note('first'), '1')).status).toBe(202);
  await webhook(note('first'), '1');
  await webhook(note('second'), '2');
  expect(onTurn).not.toHaveBeenCalled();
  await server.drain();
  expect(onError).toHaveBeenCalledWith(Error('SPEAKER_ACCESS_DENIED'));
  expect(onTurn).toHaveBeenCalledTimes(1);
  const first = onTurn.mock.calls[0][0];
  expect(first).toMatchObject({ mode: 'lab', body: 'first\n\nsecond' });
  expect(verifyTurnToken(first.token, 'turn')).toMatchObject({ ...ctx, speakerId: 7, audienceLevel: 'internal' });
  api.project.visibility = 'public';
  await webhook(note('third', 8), '3');
  await server.drain();
  const second = onTurn.mock.calls[1][0];
  expect(second.mode).toBe('hot-chat');
  expect(second.binding.trustDomain).not.toBe(first.binding.trustDomain);
  expect(second.binding.audienceLevel).toBe('public');
  expect(api.overview()).toContain('高密级单元');
});
it('routes approval replies using live server evidence and refuses wrong threads and bots', async () => {
  const { server, approvals, webhook, onTurn, approvalEvidence, onError } = control();
  const reply = note('同意 D-0123ABCD');
  const inThread = { ...reply, object_attributes: { ...reply.object_attributes, type: 'DiscussionNote', discussion_id: 'd0' } };
  await webhook(reply, 'outside');
  await webhook(inThread, 'inside');
  await webhook(note('同意 D-0123ABCD', botUserId), 'bot');
  await server.drain();
  expect(approvalEvidence).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledWith(Error('DISCUSSION_CONTEXT_MISMATCH'));
  expect(onTurn).not.toHaveBeenCalled();
  expect(approvals.recordApproval({ ...vote, actorId: 8 }).approved).toBe(true);
});
it('does not treat labels as truth and invalidates proposals on authoritative pipeline drift', async () => {
  const resolvePipeline = vi.fn(async () => ({
    issueIid: 1, unit: { ...unit('unit-a'), status: 'blocked' as const }, baselineDigest: digest('new'),
  }));
  const { server, webhook, api, approvals } = control({ resolvePipeline });
  await webhook({ project: { id: 21 }, object_kind: 'pipeline', object_attributes: { id: 17 }, labels: ['bot::done'] }, 'p');
  await server.drain();
  expect(resolvePipeline).toHaveBeenCalledWith({ projectId: 21, type: 'pipeline', id: 17 });
  expect(() => approvals.recordApproval(vote)).toThrow('BASELINE_DRIFTED');
  expect(api.issue.labels).toContain('bot::blocked');
});
it('closes a failed turn with a sanitized exception thread', async () => {
  const { server, webhook, api } = control({ onTurn: async () => { throw Error('/Users/user/secret'); } });
  await webhook(note('test'), 'failed');
  await server.drain();
  expect(api.overview()).toContain('受阻');
  expect(api.threads).toHaveLength(1);
  expect(JSON.stringify(api.threads)).not.toContain('secret');
});
it('ingests authenticated pending and reconciled receipts, preserving exceptions and closing the thread once', async () => {
  const { server, callback, f, api, onError } = control();
  f.lose.add('effect-2');
  const pending = await f.execute();
  const data = { ...ctx, unitId: 'unit-a', eventId: 'e1', classification: 'internal', receipt: pending };
  expect((await callback('reconcile', data, 'wrong')).status).toBe(401);
  expect((await callback('reconcile', data, 'callback')).status).toBe(202);
  await server.drain();
  expect(api.overview()).toContain('RECEIPT_LOST');
  expect(api.threads).toHaveLength(1);
  const { receipts } = await runScheduledReconciliation(new Map([['sample', f.gateway]]));
  for (let i = 0; i < 2; i++)
    await callback('reconcile', { ...data, eventId: 'e2', receipt: receipts[0] }, 'callback');
  await server.drain();
  expect(onError).not.toHaveBeenCalled();
  expect(api.overview()).toContain('RECONCILED_CONFIRMED');
  expect(api.overview()).toContain('已结清');
  expect(api.overview()).not.toContain('effect-2');
  expect(api.calls.filter(c => c.path === '/api/graphql')).toHaveLength(1);
});
it('invokes the independent shrink-only P0 switch while the ledger and GitLab are unavailable', async () => {
  const offline = gitlab({ fetch: async () => { throw Error('offline'); } });
  const { server, callback, f } = control({ client: offline.client });
  f.ledger.setAvailable(false);
  expect(() => f.ledger.assertAvailable()).toThrow('CLEARINGHOUSE_UNAVAILABLE');
  const request = { resourceScope: 'sample', action: 'pause_consumer' };
  expect((await callback('kill-switch', request, 'callback')).status).toBe(401);
  expect((await callback('kill-switch', { ...request, action: 'grant_write' }, 'emergency')).status).toBe(400);
  expect((await callback('kill-switch', { ...request, action: 'block_new_writes' }, 'emergency')).status).toBe(403);
  const result = await callback('kill-switch', request, 'emergency');
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ ...request, protectionEpoch: 1 });
  expect(() => f.killSwitch.assertNotHeld('sample')).toThrow('PROTECTION_HELD');
  await server.drain();
});

it('recovers visible units, resolves a bot thread after restart and rejects late checkpoint regression', async () => {
  const { client, overview, calls, project } = gitlab();
  const f = gatewayFixture();
  f.lose.add('effect-0');
  const pending = await f.execute();
  const before = new OverviewProjector(client, { throttleMs: 0 });
  const a = { ...unit('a'), status: 'blocked' as const };
  await before.updateUnit(ctx, unit('other'));
  await before.updateUnit(ctx, a, pending);
  await before.openUnitThreadIfNeeded(ctx, a, 'exception', 'check');
  const resumed = new OverviewProjector(client);
  const settled = await f.gateway.reconcileScope('sample');
  await resumed.updateUnit(ctx, { ...a, status: 'done' }, settled);
  await resumed.resolveUnitThread(ctx, 'a');
  expect(calls.filter(c => c.path === '/api/graphql')).toHaveLength(1);
  expect(overview()).toContain('交付 other');
  const again = new OverviewProjector(client);
  expect(await again.updateUnit(ctx, a, pending)).toBe(false);
  expect(overview()).toContain('RECONCILED_CONFIRMED');
  project.visibility = 'public';
  await new OverviewProjector(client).flush(ctx);
  expect(overview()).toContain('高密级单元');
  expect(overview()).not.toMatch(/other|RECONCILED_CONFIRMED|detent:unit/);
});

it('keeps an intervening approval separate even when assigned a different queue', async () => {
  const { server, webhook, onTurn } = control();
  const voteNote = note('同意 D-0123ABCD');
  await webhook(note('first'), 'a');
  await webhook({ ...voteNote, object_attributes: { ...voteNote.object_attributes, discussion_id: 'd0' } }, 'b');
  await webhook(note('second'), 'c');
  await server.drain();
  expect(onTurn.mock.calls.map(([turn]) => turn.body)).toEqual(['first','second']);
});

it('rechecks an earlier voter before reaching quorum and fails closed when their role is gone', async () => {
  const { server, webhook, approvals, onError } = control({
    approvalEvidence: async (_, actor) => ({ independent: true, isBot: false, baselineDigest: proposal.baselineDigest,
      roles: actor === 7 ? [] : ['owner'] }),
  });
  approvals.recordApproval(vote);
  const incoming = note('approve D-0123ABCD', 8);
  await webhook({ ...incoming, object_attributes: { ...incoming.object_attributes, discussion_id: 'd0' } }, 'b');
  await server.drain();
  expect(onError).toHaveBeenCalledWith(Error('APPROVER_EVIDENCE_REQUIRED'));
  expect(approvals.voters(proposal.shortCode)).toEqual([7]);
});

it('acknowledges a deployment durably before looking up the independent baseline', async () => {
  const resolvePipeline = vi.fn(async () => ({ issueIid: 1, unit: unit('unit-a'), baselineDigest: digest('deployment') }));
  const { server, webhook, approvals } = control({ resolvePipeline });
  const payload = { project: { id: 21 }, object_kind: 'deployment', deployment_id: 22 };
  expect((await webhook(payload, 'deployment')).status).toBe(202);
  expect(resolvePipeline).not.toHaveBeenCalled();
  await server.drain();
  await webhook(payload, 'deployment');
  await server.drain();
  expect(resolvePipeline).toHaveBeenCalledTimes(1);
  expect(() => approvals.recordApproval(vote)).toThrow('BASELINE_DRIFTED');
});
