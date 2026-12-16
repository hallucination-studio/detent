import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { digest, fingerprints, ShrinkOnlyKillSwitch } from '../../effects/src/index.js';
import { fixture, population } from '../../effects/tests/fixtures.js';
import { StorageError, type MysqlClient } from '../../storage/src/index.js';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { RUNTIME_MIGRATIONS_DIR, verifyTurnToken } from '../../runtime/src/index.js';
import { ApprovalRegistry, ControlPlaneInbox, createControlPlaneServer, createMysqlIssueLock,
  GITLAB_MIGRATIONS_DIR, GitLabClient, OverviewProjector,
  overviewMarker, parseShortCodeReply, PipelineDispatcher, redactOutbound, runProtectedJob,
  runScheduledReconciliation, verifyOidcWorkloadToken, type ApprovalProposal, type ControlPlaneOptions,
  type DeliveryUnitView, type GitLabOptions, type ProtectedRunner } from '../src/index.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function gitlabDatabase() {
  const db = await createTestDatabase([{ domain: 'gitlab', dir: GITLAB_MIGRATIONS_DIR }]);
  cleanup.push(db.close);
  return db;
}

it('creates exactly three GitLab InnoDB tables', async () => {
  const { client } = await gitlabDatabase();
  const rows = await client.query(`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name <> 'detent_schema_migrations' ORDER BY table_name`);
  expect(rows).toEqual(['approval_proposals', 'approval_votes', 'inbox'].map(name => ({ name, engine: 'InnoDB' })));
});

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

it('serializes MySQL Issue writes across pools, retains both units and allows other Issues in parallel', async () => {
  const db = await gitlabDatabase();
  const peer = db.createClient();
  const { client, notes, overview } = gitlab();
  const first = new OverviewProjector(client, { refreshBeforeWrite: true, serializeIssue: createMysqlIssueLock(db.client) });
  const second = new OverviewProjector(client, { refreshBeforeWrite: true, serializeIssue: createMysqlIssueLock(peer) });
  const read = vi.spyOn(client, 'getBotOverviewNote');
  const publish = client.upsertBotOverviewNote.bind(client);
  const resume = Promise.withResolvers<void>();
  const write = vi.spyOn(client, 'upsertBotOverviewNote').mockImplementationOnce(async (...args) => {
    await resume.promise;
    return publish(...args);
  });
  const updates = [first.updateUnit(ctx, unit('one'))];
  try {
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce(), { timeout: 10000 });
    const immediate = createMysqlIssueLock(peer, 0);
    await expect(immediate(ctx, async () => true)).rejects.toMatchObject({ kind: 'LOCK_WAIT_TIMEOUT' });
    await expect(immediate({ ...ctx, issueIid: 2 }, async () => true)).resolves.toBe(true);
    const lock = vi.spyOn(peer, 'withAdvisoryLock');
    updates.push(second.updateUnit(ctx, unit('two')));
    await vi.waitFor(() => expect(lock).toHaveBeenCalledWith('gitlab-overview:21:1', expect.any(Function), { timeoutSeconds: 15 }));
    expect(read).toHaveBeenCalledOnce();
  } finally {
    resume.resolve();
    await Promise.all(updates);
  }
  expect(notes).toHaveLength(3);
  expect(read).toHaveBeenCalledTimes(2);
  expect(overview()).toContain('交付 one');
  expect(overview()).toContain('交付 two');
  const tables = await db.client.query(`SELECT TABLE_NAME AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name <> 'detent_schema_migrations' ORDER BY table_name`);
  expect(tables.map(row => row.name)).toEqual(['approval_proposals', 'approval_votes', 'inbox']);
});

it('serializes refreshes across projectors, retains pending progress and skips identical Note writes', async () => {
  vi.useFakeTimers();
  const { client, overview } = gitlab();
  const upsert = vi.spyOn(client, 'upsertBotOverviewNote');
  let tail = Promise.resolve();
  const serializeIssue = <T>(issue: typeof ctx, work: () => Promise<T>) => {
    expect(issue).toEqual(ctx);
    const result = tail.then(work);
    tail = result.then(() => {});
    return result;
  };
  const settings = { refreshBeforeWrite: true, serializeIssue };
  const first = new OverviewProjector(client, settings);
  const second = new OverviewProjector(client, settings);
  await Promise.all([first.updateUnit(ctx, unit('one')), second.updateUnit(ctx, unit('two'))]);
  await first.onProgress(ctx, 'one', { stage: 'running', step: 7, elapsedMs: 1000, toolSummary: {} });
  await second.updateUnit(ctx, { ...unit('two'), status: 'done' });
  await vi.advanceTimersByTimeAsync(3000);
  expect(overview()).toContain('第 7 步');
  expect(overview()).toContain('交付 two');
  expect(overview()).toContain('已完成');
  upsert.mockClear();
  await second.flush(ctx);
  expect(upsert).not.toHaveBeenCalled();

  const receipt = { resourceScope: 'example', expected: 1, confirmed: 1, pending: 0, settled: true,
    signedReceipts: { count: 1, confirmed: 1, digest: digest('receipt') }, exceptions: [],
    checkpointDigest: digest('checkpoint'), checkpointSignature: digest('signature'), sequence: 5, signature: digest('sign') };
  await first.updateUnit(ctx, { ...unit('one'), status: 'done' }, receipt);
  expect(await second.updateUnit(ctx, unit('one'), { ...receipt, sequence: 4 })).toBe(false);
  expect(overview()).toContain('已结清');
  expect(overview()).toContain('完成 2/2');

  await second.updateUnit(ctx, { ...unit('secret-restricted'), classification: 'restricted', status: 'done' });
  await first.updateUnit(ctx, { ...unit('three'), status: 'done' });
  await second.updateUnit(ctx, { ...unit('four'), status: 'done' });
  expect(overview().split('[高密级单元 · 详情留在受限来源仓]').length).toBe(2);
  expect(overview()).not.toContain('secret-restricted');
  expect(overview()).toContain('交付 three');
  expect(overview()).toContain('交付 four');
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

it('paginates once under the Issue lock and self-heals a Note deleted between read and PUT', async () => {
  const { client, notes, calls, overview } = gitlab();
  for (let id = 3; id <= 100; id++) notes.push({ id, body: 'comment', author: { id: 2 } });
  notes.push({ id: 101, author: { id: botUserId }, body: overviewMarker });
  const board = new OverviewProjector(client, { refreshBeforeWrite: true });
  await board.updateUnit(ctx, unit('new'));
  expect(calls.filter(c => c.path.endsWith('/notes') && c.method === 'GET')).toHaveLength(2);
  expect(overview()).toContain('交付 new');
  const stale = notes.pop()!;
  const fixed = gitlab({ fetch: vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ id: 102, body: overviewMarker + '\nrestored' })) });
  const read = vi.spyOn(fixed.client, 'getBotOverviewNote');
  expect(await fixed.client.upsertBotOverviewNote(21, 1, stale.body, stale)).toBe(stale);
  expect(read).not.toHaveBeenCalled();
  expect(await fixed.client.upsertBotOverviewNote(21, 1, 'restored', stale)).toMatchObject({ id: 102 });
  expect(read).toHaveBeenCalledOnce();
});

it('returns only redacted visible fields under both the live audience and the bound ceiling', async () => {
  const { client, calls, project } = gitlab();
  const board = new OverviewProjector(client, { throttleMs: 0, extraSecrets: ['sensitive'] });
  await board.updateUnit(ctx, { ...unit('hidden'), classification: 'confidential' });
  await board.updateUnit(ctx, { ...unit('chat-x'), impactSummary: 'sensitive', ownerLabel: 'owner' });
  calls.length = 0;
  expect(await board.readVisibleUnits(ctx)).toEqual([{ unitId: 'chat-x', unitKind: 'conversation', title: '交付 chat-x',
    status: 'working', impactSummary: '[redacted]', updatedAt: unit('chat-x').updatedAt }]);
  expect(await board.readVisibleUnits(ctx, 'public')).toEqual([]);
  project.visibility = 'public';
  expect(await board.readVisibleUnits(ctx)).toEqual([]);
  expect(calls.every(call => call.method === 'GET')).toBe(true);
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
  const { ledger } = await gatewayFixture();
  await board.updateUnit(ctx, u, await ledger.buildAggregateReceipt('private-receipt'));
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
function registry(client: MysqlClient, resolveBatch = () => batch) {
  const db = new ApprovalRegistry(client, resolveBatch);
  cleanup.push(() => db.close());
  return db;
}
it('lists only live proposals for the exact project and Issue in code order', async () => {
  const db = new ApprovalRegistry((await gitlabDatabase()).client);
  const add = (suffix: string, change: Partial<ApprovalProposal> = {}) => db.registerProposal({
    ...proposal, unitId: suffix, shortCode: 'D-' + suffix.padStart(8, '0'), ...change,
  });
  await add('1');
  const later = await add('9', { unitId: '1' });
  const first = await add('2');
  await add('3', { issueIid: 2 });
  await add('4', { projectId: 22 });
  await add('5', { expiresAt: vote.nowIso });
  await add('6');
  await db.invalidateByDrift('6', digest('drift'), ctx);
  expect(await db.listActiveProposals(ctx, vote.nowIso)).toEqual([first, later]);
  expect(await db.listActiveProposals(ctx, proposal.expiresAt)).toEqual([]);
});

it('accepts only one explicit approval line', () => {
  for (const text of ['同意 D-0123ABCD','reason\n approve d-0123abcd \n']) expect(parseShortCodeReply(text)).toBe(proposal.shortCode);
  for (const text of ['同意', 'looks good', 'please approve D-0123ABCD', '同意 D-0123ABCDF', 'approve D-0123ABCD? no',
    'approve D-0123ABCD\n同意 D-FEDCBA98', '> 同意 D-0123ABCD']) expect(parseShortCodeReply(text)).toBeUndefined();
});

it('isolates MR, job and effect votes, counting two distinct humans for T4 across restarts', async () => {
  const { client, createClient } = await gitlabDatabase();
  const db = new ApprovalRegistry(client, () => batch, { ownsClient: true });
  await db.registerProposal(proposal);
  for (const [kind, shortCode] of [['code_mr_merge','D-11111111'],['job_trigger','D-22222222']] as const) {
    await db.registerProposal({ ...proposal, shortCode, kind, riskTier: 'T3-B' });
    expect((await db.recordApproval({ ...vote, kind, shortCode })).approved).toBe(true);
    await expect(db.recordApproval({ ...vote, shortCode })).rejects.toThrow('APPROVAL_KIND_MISMATCH');
    await expect(db.recordApproval({ ...vote, kind })).rejects.toThrow('APPROVAL_KIND_MISMATCH');
  }
  expect(await db.recordApproval(vote)).toMatchObject({ approved: false, remainingApprovals: 1 });
  await db.close();
  expect(client.closed).toBe(true);
  const reopened = registry(createClient());
  expect((await reopened.recordApproval({ ...vote, actorUsername: 'renamed' })).remainingApprovals).toBe(1);
  expect(await reopened.recordApproval({ ...vote, actorId: 8, actorUsername: 'bob' }))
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
] as const)('rejects invalid approval evidence %#', async (change, code) => {
  const db = registry((await gitlabDatabase()).client);
  await db.registerProposal(proposal);
  await expect(db.recordApproval({ ...vote, ...change })).rejects.toThrow(code);
  if (code === 'BASELINE_DRIFTED') await expect(db.recordApproval(vote)).rejects.toThrow(code);
  else expect((await db.recordApproval(vote)).remainingApprovals).toBe(1);
});
it('forbids locator reuse, restores active version on collision and invalidates a drifted scope', async () => {
  const db = registry((await gitlabDatabase()).client);
  await db.registerProposal(proposal);
  const shortCode = 'D-FEDCBA98';
  await db.registerProposal({ ...proposal, shortCode });
  await expect(db.recordApproval(vote)).rejects.toThrow('PROPOSAL_SUPERSEDED');
  await expect(db.registerProposal(proposal)).rejects.toThrow();
  expect(await db.invalidateByDrift(batch.resourceScope, proposal.baselineDigest)).toBe(0);
  expect(await db.invalidateByDrift(batch.resourceScope, digest('drift'))).toBe(1);
  await expect(db.recordApproval({ ...vote, shortCode })).rejects.toThrow('BASELINE_DRIFTED');
});
it('re-verifies frozen manifests at quorum and fails closed without the protected batch', async () => {
  let current = structuredClone(batch);
  const { client } = await gitlabDatabase();
  const db = registry(client, () => current);
  await expect(db.registerProposal({ ...proposal, authorizedTargetsDigest: digest('wrong') })).rejects.toThrow('FROZEN_CHANGE_MISMATCH');
  await db.registerProposal(proposal);
  await db.recordApproval(vote);
  current = { ...batch, items: batch.items.slice(1) };
  await expect(db.recordApproval({ ...vote, actorId: 8 })).rejects.toThrow('FROZEN_CHANGE_MISMATCH');
  expect(await db.getProposalState(proposal.shortCode)).toMatchObject({ voters: [7], revision: 2 });
  const missing = new ApprovalRegistry(client);
  cleanup.push(() => missing.close());
  const shortCode = 'D-33333333';
  await missing.registerProposal({ ...proposal, shortCode, riskTier: 'T3-B' });
  await expect(missing.recordApproval({ ...vote, shortCode })).rejects.toThrow('FROZEN_BATCH_REQUIRED');
  expect(await missing.voters(shortCode)).toEqual([]);
});

it('commits drift before rejecting and checks optimistic revisions and voter sets across pools', async () => {
  const { client, createClient } = await gitlabDatabase();
  const first = new ApprovalRegistry(client, async () => batch);
  const second = registry(createClient());
  await first.registerProposal(proposal);
  const state = await second.getProposalState(proposal.shortCode);
  expect(state).toMatchObject({ revision: 1, voters: [] });
  await Promise.all([first.recordApproval(vote), second.recordApproval(vote)]);
  expect(await first.getProposalState(proposal.shortCode)).toMatchObject({ revision: 2, voters: [7] });
  const next = { ...vote, actorId: 8 };
  await expect(second.recordApproval({ ...next, expectedRevision: state.revision })).rejects.toThrow('APPROVAL_STATE_CHANGED');
  await expect(second.recordApproval({ ...next, expectedVoters: state.voters })).rejects.toThrow('APPROVAL_STATE_CHANGED');
  await expect(first.recordApproval({ ...next, currentBaselineDigest: digest('changed') })).rejects.toThrow('BASELINE_DRIFTED');
  await expect(second.getProposal(proposal.shortCode)).rejects.toThrow('BASELINE_DRIFTED');
  expect(await second.voters(proposal.shortCode)).toEqual([7]);
});

it('allocates a fresh server locator only on request without reusing the original code', async () => {
  const db = registry((await gitlabDatabase()).client);
  const original = await db.registerProposal(proposal);
  const another = { ...proposal, unitId: 'other' };
  await expect(db.registerProposal(another)).rejects.toMatchObject({ kind: 'DUPLICATE_KEY' });
  const allocated = await db.registerProposal(another, { allocateOnCollision: true });
  expect(allocated.shortCode).toMatch(/^D-[A-F0-9]{8}$/);
  expect(allocated.shortCode).not.toBe(original.shortCode);
  expect(await db.getProposal(original.shortCode)).toEqual(original);
  expect(await db.getProposal(allocated.shortCode)).toEqual(allocated);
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
function jwt(fields: object, rsa?: KeyObject, kid?: string) {
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const content = encode({ alg: rsa ? 'RS256' : 'HS256', kid }) + '.' + encode({ ...claims, ...fields });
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
it('selects RS256 public keys by kid and rejects missing, inherited or unknown keys without fallback', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const runner = {
    issuer: 'https://gitlab.test', projectId: 21, protectedRef: 'main', environment: 'prod',
    publicKeys: { current: pem }, inventory: async () => [],
    candidate: vi.fn(), verifier: vi.fn(), authorizedGateway: vi.fn(), pendingGateways: vi.fn(),
    revokeEligibility: vi.fn(), currentRevision: vi.fn(), evolutionGate: vi.fn(),
  } satisfies ProtectedRunner;
  const token = (kid?: string) => jwt({ iss: runner.issuer, aud: 'detent:audit', pipeline_source: 'schedule' }, privateKey, kid);
  const inputs = { purpose: 'default' as const };
  await expect(runProtectedJob('audit', inputs, token('current'), runner)).resolves.toEqual({ revoked: [] });
  for (const kid of [undefined, 'unknown', 'toString', '__proto__'])
    await expect(runProtectedJob('audit', inputs, token(kid), { ...runner, publicKey: pem })).rejects.toThrow('INVALID_OIDC_SIGNATURE');
});

async function gatewayFixture() {
  const f = await fixture(undefined, undefined, [{ domain: 'gitlab', dir: GITLAB_MIGRATIONS_DIR }]);
  cleanup.push(f.dispose);
  return f;
}
it('runs protected verification, grant execution, scheduled recovery, expiry audit and exact-revision gate with RS256', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const f = await gatewayFixture();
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
  const execute = { ...inputs, purpose: 'execute' as const, grant_id: await f.approve() };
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

const comment = { ...ctx, unitId: 'a', eventId: 'e1', type: 'comment' as const, username: 'a', speakerId: 7, body: 'first' };

it('loads a CLI provider factory, finalizes within the lease and closes each turn before shutdown', async () => {
  const db = await createTestDatabase([{ domain: 'gitlab', dir: GITLAB_MIGRATIONS_DIR },
    { domain: 'runtime', dir: RUNTIME_MIGRATIONS_DIR }], { isolated: true });
  cleanup.push(db.close);
  const { client, config } = db;
  const inbox = new ControlPlaneInbox(client);
  await inbox.enqueue({ ...comment, type: 'issue' });
  await inbox.enqueue({ ...comment, eventId: 'e2', body: 'second' });
  const dir = mkdtempSync(join(tmpdir(), 'detent-provider-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'provider.mjs');
  writeFileSync(path, `
    import assert from 'node:assert/strict';
    export default async ({ client, runner, dispatcher, getApprovals, getProjector }) => {
      assert.equal(typeof dispatcher.dispatchIndependentVerify, 'function');
      assert.equal(typeof getApprovals().registerProposal, 'function');
      client.probeCapabilities = async () => ({});
      client.checkSpeakerAccess = async () => true;
      client.resolveIssueAudience = async () => 'internal';
      getProjector().updateUnit = async (_, unit) => console.log(unit.status, unit.impactSummary);
      getProjector().openUnitThreadIfNeeded = async () => {};
      runner.runIsolatedLab = async ({ endpoint, prompt, session, readonlyPaths }) => {
        assert.equal(endpoint.workspace, session.workspace);
        assert.deepEqual(readonlyPaths, [session.workspace]);
        return { finalText: prompt };
      };
      runner.runHotChat = async () => { throw Error('offline failure /private/log Bearer glpat-test-secret'); };
      return {
        selectMode: event => event.type === 'issue' ? 'lab' : 'hot-chat',
        async prepareTurn({ mode, session, binding, token, body }) {
          assert.ok(await session.verifyLease());
          return {
            endpoint: { mode, binding, token, workspace: session.workspace, url: 'http://localhost/mcp', readonlyPaths: [] },
            readonlyPaths: [session.workspace],
            async finalize({ finalText }) {
              assert.ok(await session.verifyLease());
              console.log('finalize', body);
              return { status: 'waiting_approval', summary: finalText };
            },
            async close() { console.log('closed', mode); }
          };
        },
        async close() { console.log('closed provider'); }
      };
    };
  `);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  await new Promise<void>(resolve => probe.close(() => resolve()));
  if (!address || typeof address === 'string') throw Error('TCP_PORT_REQUIRED');
  const child = spawn(process.execPath, ['--import', 'tsx', 'gitlab/src/server.ts'], { env: {
    PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(address.port), DETENT_CONTROL_PROVIDER: path,
    DETENT_PROJECT_ID: String(ctx.projectId), GITLAB_BOT_ID: String(botUserId), GITLAB_URL: options.baseUrl,
    GITLAB_TOKEN: options.collabToken, GITLAB_READ_TOKEN: options.readToken, DETENT_PIPELINE_TOKEN: options.pipelineToken,
    GITLAB_WEBHOOK_TOKEN: 'webhook', DETENT_CALLBACK_SECRET: 'callback', BOT_TURN_KEY: 'turn',
    MYSQL_HOST: config.host, MYSQL_PORT: String(config.port), MYSQL_USER: config.user, MYSQL_PASSWORD: config.password,
    MYSQL_DATABASE: config.database, MYSQL_CONNECT_TIMEOUT_MS: String(config.connectTimeoutMs),
    MYSQL_SSL_REJECT_UNAUTHORIZED: String(config.ssl.rejectUnauthorized),
    MYSQL_SSL_CA: config.ssl.ca ? process.env.DETENT_CONTROL_MYSQL_SSL_CA ?? process.env.MYSQL_SSL_CA : undefined,
  } });
  const exited = once(child, 'exit');
  let output = '';
  let diagnostics = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  try {
    await vi.waitFor(() => expect(output).toContain('blocked'), { timeout: 15000 });
    child.kill('SIGTERM');
    await expect(exited).resolves.toEqual([0, null]);
    const records = diagnostics.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'turn_complete', mode: 'lab', status: 'waiting_approval' }),
      expect.objectContaining({ event: 'turn_failed', mode: 'hot-chat', status: 'blocked', reasonCode: 'INTERNAL_ERROR' }),
      expect.objectContaining({ event: 'control_plane_error', phase: 'delivery', eventType: 'comment',
        queueWaitMs: null, reasonCode: 'INTERNAL_ERROR' }),
    ]));
    for (const record of records) {
      expect(new Date(record.timestamp).toISOString()).toBe(record.timestamp);
      if (record.event !== 'session_timing') expect(record.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    expect(diagnostics).not.toMatch(/offline failure|private\/log|glpat-test-secret|first|second/);
    expect(output.trim().split('\n').filter(line => !line.startsWith('working ') && !line.startsWith('blocked ')))
      .toEqual(['finalize first', 'closed lab', 'waiting_approval first', 'closed hot-chat', 'closed provider']);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

it('deduplicates across pools, drains distinct units concurrently and serializes one unit across Pods', async () => {
  const { client, createClient } = await gitlabDatabase();
  const initial = new ControlPlaneInbox(createClient(), { ownsClient: true });
  expect(await initial.enqueue(comment)).toBe(true);
  await initial.close();
  const inbox = new ControlPlaneInbox(client);
  const other = new ControlPlaneInbox(createClient());
  expect(await inbox.enqueue(comment)).toBe(false);
  await inbox.enqueue({ ...comment, eventId: 'e2', speakerId: 8 });
  await other.enqueue({ ...comment, eventId: 'e3', unitId: 'b' });
  const active: string[] = [];
  const release = Promise.withResolvers<void>();
  const handle = async (e: { eventId: string }) => {
    active.push(e.eventId);
    if (e.eventId === 'e1') await release.promise;
  };
  const report = vi.fn();
  const draining = Promise.all([inbox.drain(handle, report), inbox.drain(handle, report), other.drain(handle, report)]);
  try {
    await vi.waitFor(() => expect(active.toSorted()).toEqual(['e1', 'e3']), { timeout: 10000 });
  } finally {
    release.resolve();
    await draining;
  }
  expect(report).not.toHaveBeenCalled();
  expect(active.toSorted()).toEqual(['e1', 'e2', 'e3']);
  expect(active.at(-1)).toBe('e2');
  expect(await other.enqueue(comment)).toBe(false);
  const rows = await client.query('SELECT payload, payload_digest FROM inbox WHERE row_kind=1');
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row.payload).toBeNull();
    expect(row.payload_digest).toHaveLength(32);
  }
});

it('coalesces adjacent comments across enqueues but stops at another queue, speaker or discussion', async () => {
  const { client } = await gitlabDatabase();
  const inbox = new ControlPlaneInbox(client);
  for (const event of [comment, { ...comment, eventId: '2', body: 'second' },
    { ...comment, eventId: '3', unitId: 'b' }, { ...comment, eventId: '4', body: 'fourth' },
    { ...comment, eventId: '5', body: 'fifth', discussionId: 'd' },
    { ...comment, eventId: '6', body: 'sixth', discussionId: 'd', speakerId: 8 }]) await inbox.enqueue(event);
  const bodies: string[] = [];
  await inbox.drain(async e => {
    if (e.type === 'comment' && e.unitId === 'a') bodies.push(e.body);
  }, vi.fn());
  expect(bodies).toEqual(['first\n\nsecond', 'fourth', 'fifth', 'sixth']);
});

it('renews a live lease after a transient failure and retains failed payloads outside the pending queue', async () => {
  const { client, createClient } = await gitlabDatabase();
  const observer = createClient();
  const inbox = new ControlPlaneInbox(client, { renewIntervalMs: 50 });
  await inbox.enqueue(comment);
  const unavailable = new StorageError('UNAVAILABLE');
  const failed = Error('delivery failed');
  const errors: unknown[] = [];
  const leaseUntil = async () => (await observer.query('SELECT lease_until FROM inbox WHERE row_kind=0'))[0].lease_until;
  let renewed = false;
  await inbox.drain(async () => {
    const initial = await leaseUntil();
    vi.spyOn(client, 'execute').mockRejectedValueOnce(unavailable);
    await vi.waitFor(async () => {
      expect(errors).toContain(unavailable);
      expect(await leaseUntil()).not.toEqual(initial);
    }, { timeout: 10000 });
    renewed = true;
    throw failed;
  }, error => errors.push(error));
  expect(renewed).toBe(true);
  expect(errors).toEqual([unavailable, failed]);
  expect(await leaseUntil()).toBeNull();
  const [row] = await observer.query('SELECT failure, payload, pending FROM inbox WHERE row_kind=1');
  expect(row.failure).toBe('DELIVERY_FAILED');
  expect(row.payload).not.toBeNull();
  expect(Number(row.pending)).toBe(0);
});

it('replays only the expired claimed prefix and fences stale completion after a takeover', async () => {
  const { client, createClient } = await gitlabDatabase();
  const old = new ControlPlaneInbox(client, { renewIntervalMs: 60000 });
  const next = new ControlPlaneInbox(createClient());
  await old.enqueue(comment);
  await old.enqueue({ ...comment, eventId: 'e2', body: 'second' });
  const started = Promise.withResolvers<void>();
  const abandoned = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const report = vi.fn();
  const first = old.drain(async () => {
    started.resolve();
    await abandoned.promise;
  }, report);
  await started.promise;
  await next.enqueue({ ...comment, eventId: 'e3', body: 'third' });
  const replay: string[] = [];
  const handle: Parameters<ControlPlaneInbox['drain']>[0] = async event => {
    if (event.type === 'comment') replay.push(event.body);
    await finish.promise;
  };
  await next.drain(handle, report);
  expect(replay).toEqual([]);
  await client.execute('UPDATE inbox SET lease_until=TIMESTAMPADD(SECOND, -1, UTC_TIMESTAMP(3)) WHERE row_kind=0');
  const recovery = next.drain(handle, report);
  try {
    await vi.waitFor(() => expect(replay).toEqual(['first\n\nsecond']), { timeout: 10000 });
    abandoned.resolve();
    await first;
    expect(await client.query('SELECT seq FROM inbox WHERE row_kind=0 AND lease_epoch=2 AND lease_owner IS NOT NULL'))
      .toHaveLength(1);
    expect(await client.query('SELECT seq FROM inbox WHERE pending=1')).toHaveLength(3);
  } finally {
    abandoned.resolve();
    finish.resolve();
    await Promise.all([first, recovery]);
  }
  expect(report).not.toHaveBeenCalled();
  expect(replay).toEqual(['first\n\nsecond', 'third']);
});

const signature = (key: string, raw: string) => 'sha256=' + createHmac('sha256', key).update(raw).digest('hex');
async function control(overrides: Partial<ControlPlaneOptions> = {}) {
  const f = await gatewayFixture();
  const api = gitlab();
  const approvals = registry(f.testDb.client);
  await approvals.registerProposal(proposal);
  const projector = new OverviewProjector(api.client, { throttleMs: 0 });
  const onTurn = vi.fn<ControlPlaneOptions['onTurn']>(async () => 'result');
  const onError = vi.fn();
  const approvalEvidence = vi.fn(async () => ({
    roles: ['owner'], baselineDigest: proposal.baselineDigest, independent: true, isBot: false,
  }));
  const server = createControlPlaneServer({
    projectId: 21, botUserId, client: api.client, approvals, projector, killSwitch: f.killSwitch, onTurn, onError,
    webhookToken: 'webhook', callbackSecret: 'callback', killSwitchSecret: 'emergency', turnSecret: 'turn',
    inbox: new ControlPlaneInbox(f.testDb.client), approvalEvidence, ...overrides,
  });
  cleanup.push(() => server.stopRecovery());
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

it('reports known delivery codes and local monotonic waits without echoing unknown codes or payloads', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const onTurn = vi.fn().mockRejectedValueOnce(Error('DSH_TIMEOUT'))
      .mockRejectedValueOnce(Object.assign(Error('PRIVATE_API_KEY'), { code: 'SECRET_VALUE' }));
    const { server, webhook } = await control({ onError: undefined, onTurn });
    for (const id of ['event-a', 'event-b']) {
      await webhook(note('private prompt'), id);
      await server.drain();
    }
    const records = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(records.map(r => r.reasonCode)).toEqual(['DSH_TIMEOUT', 'INTERNAL_ERROR']);
    for (const record of records) {
      expect(record).toMatchObject({ event: 'control_plane_error', phase: 'delivery', eventType: 'comment' });
      expect(record.queueWaitMs).toBeGreaterThanOrEqual(0);
      expect(record.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    expect(JSON.stringify(records)).not.toMatch(/SECRET|PRIVATE|private prompt|event-[ab]/);
  } finally { log.mockRestore(); }
});

function controlWithoutP0(sql: MysqlClient) {
  const { client } = gitlab();
  return {
    projectId: 21, botUserId, client, approvals: registry(sql), inbox: new ControlPlaneInbox(sql),
    projector: new OverviewProjector(client, { throttleMs: 0 }), webhookToken: 'webhook',
    callbackSecret: 'callback', turnSecret: 'turn', onError: vi.fn(),
    onTurn: vi.fn<ControlPlaneOptions['onTurn']>(async () => 'result'),
  };
}

it('runs without P0 and rejects partial or shared kill switch credentials', async () => {
  const sql = { query: vi.fn().mockResolvedValue([]) } as unknown as MysqlClient;
  const config = controlWithoutP0(sql);
  const killSwitch = new ShrinkOnlyKillSwitch(sql, {});
  for (const partial of [{ killSwitch }, { killSwitchSecret: 'emergency' }])
    expect(() => createControlPlaneServer({ ...config, ...partial })).toThrow('KILL_SWITCH_CONFIG_INCOMPLETE');
  expect(() => createControlPlaneServer({ ...config, killSwitch, killSwitchSecret: config.callbackSecret }))
    .toThrow('DISTINCT_SECRETS_REQUIRED');
  const server = createControlPlaneServer(config);
  cleanup.push(() => server.stopRecovery());
  expect((await server.handle(new Request('http://detent/healthz'))).status).toBe(200);
  expect((await server.handle(new Request('http://detent/callbacks/kill-switch', { method: 'POST' }))).status).toBe(404);
  await server.drain();
  expect(config.onError).not.toHaveBeenCalled();
});

it('keeps recovery scans single-flight, reports failures and waits for an in-flight scan on close', async () => {
  vi.useFakeTimers();
  const config = controlWithoutP0({ query: vi.fn().mockResolvedValue([]) } as unknown as MysqlClient);
  for (const recoveryIntervalMs of [0, -1, 1.5, 2_147_483_648])
    expect(() => createControlPlaneServer({ ...config, recoveryIntervalMs })).toThrow();
  const pending = Promise.withResolvers<boolean>();
  const failure = new StorageError('UNAVAILABLE');
  const scan = vi.spyOn(config.inbox, 'hasClaimablePending').mockRejectedValueOnce(failure).mockReturnValue(pending.promise);
  const drain = vi.spyOn(config.inbox, 'drain');
  const server = createControlPlaneServer(config);
  cleanup.push(() => server.stopRecovery());
  await server.drain();
  drain.mockClear();
  await vi.advanceTimersByTimeAsync(14999);
  expect(scan).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(45001);
  expect(config.onError).toHaveBeenCalledWith(failure);
  expect(scan).toHaveBeenCalledTimes(2);
  server.emit('close');
  expect(vi.getTimerCount()).toBe(0);
  const stopped = vi.fn();
  const stopping = server.stopRecovery().then(stopped);
  await vi.advanceTimersByTimeAsync(15000);
  expect(stopped).not.toHaveBeenCalled();
  pending.resolve(true);
  await stopping;
  await vi.advanceTimersByTimeAsync(15000);
  expect(scan).toHaveBeenCalledTimes(2);
  expect(drain).not.toHaveBeenCalled();
});

it('recovers an expired prefix and unclaimed work across Pods without a new webhook', async () => {
  const db = await gitlabDatabase();
  const old = new ControlPlaneInbox(db.client, { renewIntervalMs: 60000 });
  await old.enqueue(comment);
  await old.enqueue({ ...comment, eventId: 'e2', body: 'second' });
  const claimed = Promise.withResolvers<void>();
  const abandoned = Promise.withResolvers<void>();
  const config = controlWithoutP0(db.createClient());
  const original = old.drain(async () => {
    claimed.resolve();
    await abandoned.promise;
  }, config.onError);
  await claimed.promise;
  await old.enqueue({ ...comment, eventId: 'e3', body: 'third' });
  const server = createControlPlaneServer({ ...config, recoveryIntervalMs: 50 });
  cleanup.push(() => server.stopRecovery());
  const bodies = () => config.onTurn.mock.calls.map(([turn]) => turn.body);
  try {
    await server.drain(); // Finish startup while the other Pod still owns its lease.
    expect(bodies()).toEqual([]);
    await db.client.execute('UPDATE inbox SET lease_until=TIMESTAMPADD(SECOND, -1, UTC_TIMESTAMP(3)) WHERE row_kind=0');
    await vi.waitFor(() => expect(bodies()).toEqual(['first\n\nsecond', 'third']), { timeout: 10000 });
    await server.drain();
    await old.enqueue({ ...comment, eventId: 'e4', unitId: 'b', body: 'unclaimed' });
    await vi.waitFor(() => expect(bodies()).toEqual(['first\n\nsecond', 'third', 'unclaimed']), { timeout: 10000 });
    await server.stopRecovery();
    await server.drain();
    await old.enqueue({ ...comment, eventId: 'e5', unitId: 'c', body: 'after stop' });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(await config.inbox.hasClaimablePending()).toBe(true);
    expect(bodies()).toEqual(['first\n\nsecond', 'third', 'unclaimed']);
  } finally {
    abandoned.resolve();
    await original;
    await server.stopRecovery();
    await server.drain();
  }
  expect(config.onError).not.toHaveBeenCalled();
});

it.each([['hot-chat', 120], ['lab', 1800]] as const)('issues %s tokens with a %i second TTL', async (mode, ttl) => {
  const now = Date.parse('2026-12-14T09:30:00.927Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const { server, webhook, onTurn } = await control({ selectMode: () => mode });
  await webhook(note('probe'), 'ttl-' + mode);
  await server.drain();
  const { token, binding } = onTurn.mock.calls[0][0];
  expect(binding.exp).toBe(Math.floor(now / 1000) + ttl);
  expect(verifyTurnToken(token, 'turn', binding.exp * 1000 - 1)).toEqual(binding);
  expect(() => verifyTurnToken(token, 'turn', binding.exp * 1000)).toThrow('EXPIRED_TURN_TOKEN');
});

it('checks tokens and live permissions, ignores echoes and empty issues, preserves comment order', async () => {
  const { server, webhook, api, onTurn, onError } = await control({ selectMode: c => c.speakerId === 7 ? 'lab' : 'hot-chat' });
  const health = await server.handle(new Request('http://detent/healthz'));
  expect(await health.json()).toEqual({ ok: true });
  expect((await webhook(note('bad'), 'id', 'wrong')).status).toBe(401);
  expect((await webhook({ ...note('bad'), project: { id: 33 } }, 'id')).status).toBe(403);
  await webhook(note('echo', botUserId), 'echo');
  await webhook({ ...note(''), object_kind: 'issue', object_attributes: { action: 'open', iid: 1, description: '' } }, 'empty');
  await webhook(note('missing', 11), 'missing');
  expect((await webhook(note('first'), '1')).status).toBe(202);
  await webhook(note('second'), '2');
  await webhook(note('first'), '1');
  await server.drain();
  expect(onError).toHaveBeenCalledWith(Error('SPEAKER_ACCESS_DENIED'));
  // A background worker may already have claimed the first delivery while the second HTTP request was in flight.
  expect(onTurn.mock.calls.map(([turn]) => turn.body).join('\n\n')).toBe('first\n\nsecond');
  const first = onTurn.mock.calls[0][0];
  expect(first.mode).toBe('lab');
  expect(verifyTurnToken(first.token, 'turn')).toMatchObject({ ...ctx, speakerId: 7, audienceLevel: 'internal' });
  api.project.visibility = 'public';
  await webhook(note('third', 8), '3');
  await server.drain();
  const second = onTurn.mock.calls.at(-1)![0];
  expect(second.mode).toBe('hot-chat');
  expect(second.binding.trustDomain).not.toBe(first.binding.trustDomain);
  expect(second.binding.audienceLevel).toBe('public');
  expect(api.overview()).toContain('高密级单元');
});
it.each(['complete', { summary: 'complete', status: 'done' }, { summary: 'complete' }] as const)(
  'keeps approval and deployment discussions open until a completed turn returns %j', async outcome => {
    const { server, webhook, api, projector, onTurn, onError } = await control();
    const resolve = vi.spyOn(projector, 'resolveUnitThread');
    onTurn.mockImplementationOnce(async ({ binding }) => {
      await projector.openUnitThreadIfNeeded(ctx, unit(binding.unitId), 'decision', 'Request');
      return { summary: 'vote needed', status: 'waiting_approval' };
    }).mockResolvedValueOnce({ summary: 'in progress', status: 'deploying' }).mockResolvedValueOnce(outcome);

    for (const [status, summary] of [['waiting_approval', 'vote needed'], ['deploying', 'in progress'], ['done', 'complete']]) {
      expect((await webhook(note('update'), status)).status).toBe(202);
      await server.drain();
      expect(onError).not.toHaveBeenCalled();
      expect(api.overview()).toContain('"status":"' + status + '"');
      expect(api.overview()).toContain(summary);
      expect(api.threads).toHaveLength(1);
      expect(resolve).toHaveBeenCalledTimes(status === 'done' ? 1 : 0);
      expect(api.calls.filter(c => c.path === '/api/graphql')).toHaveLength(status === 'done' ? 1 : 0);
    }
  });

it('blocks malformed structured turn results without publishing their contents', async () => {
  const { server, webhook, api, onError } = await control({ onTurn: async () => ({ summary: 'untrusted', extra: true }) });
  await webhook(note('test'), 'invalid');
  await server.drain();
  expect(onError).toHaveBeenCalledOnce();
  expect(api.issue.labels).toContain('bot::blocked');
  expect(api.overview()).not.toContain('untrusted');
});

it('routes approval replies using live server evidence and refuses wrong threads and bots', async () => {
  const onApprovalRecorded = vi.fn(async () => {});
  const { server, approvals, webhook, onTurn, approvalEvidence, onError } = await control({ onApprovalRecorded });
  expect((await webhook(note('approve D-FFFFFFFE'), 'unknown')).status).toBe(403);
  const reply = note('同意 D-0123ABCD');
  const inThread = { ...reply, object_attributes: { ...reply.object_attributes, type: 'DiscussionNote', discussion_id: 'd0' } };
  await webhook(reply, 'outside');
  await webhook(inThread, 'inside');
  await webhook(note('同意 D-0123ABCD', botUserId), 'bot');
  await server.drain();
  expect(approvalEvidence).toHaveBeenCalledTimes(2);
  expect(onApprovalRecorded).toHaveBeenCalledExactlyOnceWith({
    approved: false, remainingApprovals: 1, voters: [7], proposal: await approvals.getProposal(proposal.shortCode),
  });
  expect(onError).toHaveBeenCalledWith(Error('DISCUSSION_CONTEXT_MISMATCH'));
  expect(onTurn).not.toHaveBeenCalled();
  expect((await approvals.recordApproval({ ...vote, actorId: 8 })).approved).toBe(true);
});
it('rechecks live evidence when another Pod votes between the snapshot and the vote', async () => {
  const onApprovalRecorded = vi.fn(async () => {});
  const { f, server, webhook, approvalEvidence, onError } = await control({ onApprovalRecorded });
  const other = registry(f.testDb.createClient());
  approvalEvidence.mockImplementationOnce(async () => {
    await other.recordApproval(vote);
    return { roles: ['owner'], baselineDigest: proposal.baselineDigest, independent: true, isBot: false };
  });
  const reply = note('approve D-0123ABCD', 8);
  await webhook({ ...reply, object_attributes: { ...reply.object_attributes, discussion_id: 'd0' } }, 'racing');
  await server.drain();
  expect(approvalEvidence).toHaveBeenCalledTimes(3);
  expect(onApprovalRecorded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ approved: true, voters: [7, 8] }));
  expect(onError).not.toHaveBeenCalled();
});

it('reports async approval lookup and payload errors before acknowledging a webhook', async () => {
  const { server, webhook, approvals } = await control();
  vi.spyOn(approvals, 'getProposal').mockRejectedValueOnce(new StorageError('UNAVAILABLE'));
  expect((await webhook(note('approve D-0123ABCD'), 'unavailable')).status).toBe(503);
  expect((await webhook(note('a'.repeat(65536)), 'large')).status).toBe(413);
  await approvals.invalidateByDrift(proposal.unitId, digest('new'), ctx);
  expect((await webhook(note('approve D-0123ABCD'), 'expired')).status).toBe(403);
  await server.drain();
});

it('does not treat labels as truth and invalidates proposals on authoritative pipeline drift', async () => {
  const resolvePipeline = vi.fn(async () => ({
    issueIid: 1, unit: { ...unit('unit-a'), status: 'blocked' as const }, baselineDigest: digest('new'),
  }));
  const { server, webhook, api, approvals } = await control({ resolvePipeline });
  await webhook({ project: { id: 21 }, object_kind: 'pipeline', object_attributes: { id: 17 }, labels: ['bot::done'] }, 'p');
  await server.drain();
  expect(resolvePipeline).toHaveBeenCalledWith({ projectId: 21, type: 'pipeline', id: 17 });
  await expect(approvals.recordApproval(vote)).rejects.toThrow('BASELINE_DRIFTED');
  expect(api.issue.labels).toContain('bot::blocked');
});
it('closes a failed turn with a sanitized exception thread', async () => {
  const { server, webhook, api } = await control({ onTurn: async () => { throw Error('/Users/user/secret'); } });
  await webhook(note('test'), 'failed');
  await server.drain();
  expect(api.overview()).toContain('受阻');
  expect(api.threads).toHaveLength(1);
  expect(JSON.stringify(api.threads)).not.toContain('secret');
});
it('ingests authenticated pending and reconciled receipts, preserving exceptions and closing the thread once', async () => {
  const { server, callback, f, api, onError } = await control();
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
  const { server, callback, f } = await control({ client: offline.client });
  f.ledger.setAvailable(false);
  expect(() => f.ledger.assertAvailable()).toThrow('CLEARINGHOUSE_UNAVAILABLE');
  const request = { resourceScope: 'sample', action: 'pause_consumer' };
  expect((await callback('kill-switch', request, 'callback')).status).toBe(401);
  expect((await callback('kill-switch', { ...request, action: 'grant_write' }, 'emergency')).status).toBe(400);
  expect((await callback('kill-switch', { ...request, action: 'block_new_writes' }, 'emergency')).status).toBe(403);
  const result = await callback('kill-switch', request, 'emergency');
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ ...request, protectionEpoch: 1 });
  await expect(f.killSwitch.assertNotHeld('sample')).rejects.toThrow('PROTECTION_HELD');
  await server.drain();
});

it('recovers visible units, resolves a bot thread after restart and rejects late checkpoint regression', async () => {
  const { client, overview, calls, project } = gitlab();
  const f = await gatewayFixture();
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
  const { server, webhook, onTurn } = await control();
  const voteNote = note('同意 D-0123ABCD');
  await webhook(note('first'), 'a');
  await webhook({ ...voteNote, object_attributes: { ...voteNote.object_attributes, discussion_id: 'd0' } }, 'b');
  await webhook(note('second'), 'c');
  await server.drain();
  expect(onTurn.mock.calls.map(([turn]) => turn.body)).toEqual(['first','second']);
});

it('rechecks an earlier voter before reaching quorum and fails closed when their role is gone', async () => {
  const { server, webhook, approvals, onError } = await control({
    approvalEvidence: async (_, actor) => ({ independent: true, isBot: false, baselineDigest: proposal.baselineDigest,
      roles: actor === 7 ? [] : ['owner'] }),
  });
  await approvals.recordApproval(vote);
  const incoming = note('approve D-0123ABCD', 8);
  await webhook({ ...incoming, object_attributes: { ...incoming.object_attributes, discussion_id: 'd0' } }, 'b');
  await server.drain();
  expect(onError).toHaveBeenCalledWith(Error('APPROVER_EVIDENCE_REQUIRED'));
  expect(await approvals.voters(proposal.shortCode)).toEqual([7]);
});

it('acknowledges a deployment durably before looking up the independent baseline', async () => {
  const resolvePipeline = vi.fn(async () => ({ issueIid: 1, unit: unit('unit-a'), baselineDigest: digest('deployment') }));
  const { server, webhook, approvals } = await control({ resolvePipeline });
  await server.drain();
  const payload = { project: { id: 21 }, object_kind: 'deployment', deployment_id: 22 };
  expect((await webhook(payload, 'deployment')).status).toBe(202);
  expect(resolvePipeline).not.toHaveBeenCalled();
  await server.drain();
  await webhook(payload, 'deployment');
  await server.drain();
  expect(resolvePipeline).toHaveBeenCalledTimes(1);
  await expect(approvals.recordApproval(vote)).rejects.toThrow('BASELINE_DRIFTED');
});
