import { expect, it, vi } from 'vitest';
import { digest, type Classification } from '../../effects/src/index.js';
import { decodeUtf8 } from '../../storage/src/index.js';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { ApprovalRegistry, ControlPlaneInbox, createControlPlaneServer, GITLAB_MIGRATIONS_DIR, GitLabClient,
  OverviewProjector, resolveUnitKind, type CoarseLabel, type DeliveryUnitView } from '../src/index.js';

const ctx = { projectId: 1, issueIid: 4 };
const updatedAt = '2026-12-01T12:00:00Z';
const delivery: DeliveryUnitView = { unitId: 'release', unitKind: 'delivery', source: 'verification',
  classification: 'public', status: 'waiting_approval', updatedAt, title: 'release', impactSummary: 'review' };
const failure: DeliveryUnitView = { ...delivery, unitId: 'chat-1-public', unitKind: 'conversation',
  source: 'turn', status: 'blocked', title: 'chat', impactSummary: 'exception' };
const milestone = { stage: 'running' as const, step: 999, elapsedMs: 1000, toolSummary: {} };
const receipt = { resourceScope: 'sample', expected: 1, confirmed: 1, pending: 0, settled: true,
  signedReceipts: { count: 1, confirmed: 1, digest: digest('receipt') }, exceptions: [],
  checkpointDigest: digest('checkpoint'), checkpointSignature: digest('signature'), sequence: 7, signature: digest('sign') };

function issue() {
  const state = { audience: 'internal' as Classification, body: '', reads: 0, label: '' as CoarseLabel | '',
    publicWrites: [] as string[], threads: [] as string[], replies: [] as string[], resolved: [] as string[] };
  const client = new GitLabClient({ baseUrl: 'https://gitlab.test', protectedDefaultBranch: 'main', botUserId: 9,
    collabToken: 'collab', readToken: 'reader', pipelineToken: 'pipeline',
    async fetch(input, init) {
      const path = new URL(String(input)).pathname;
      const note = () => ({ id: 1, body: state.body, author: { id: 9 } });
      if (init?.method === 'GET' && path.endsWith('/notes')) {
        state.reads++;
        return Response.json(state.body ? [note()] : []);
      }
      if (init?.method === (state.body ? 'PUT' : 'POST') && path.endsWith(state.body ? '/notes/1' : '/notes')) {
        state.body = JSON.parse(String(init.body)).body;
        if (state.audience === 'public') state.publicWrites.push(state.body);
        return Response.json(note());
      }
      throw Error('UNEXPECTED_REQUEST');
    },
  });
  client.resolveIssueAudience = async () => state.audience;
  client.checkSpeakerAccess = async () => true;
  client.probeCapabilities = async () => ({ protectedEnvironments: false, multiApproverRules: false,
    codeowners: false, pinnableNotes: false, resolvableDiscussions: false });
  client.setCoarseStateLabel = async (_, __, label) => { state.label = label; };
  client.createDiscussion = async (_, __, body) => {
    const id = state.threads.push(body);
    return { id: String(id), notes: [{ id, body, author: { id: 9 } }] };
  };
  client.findBotDiscussion = async (_, __, id) => String(id);
  client.replyDiscussion = async (_, __, id, body) => {
    state.replies.push(id);
    return { id: 10, body, author: { id: 9 } };
  };
  client.resolveDiscussion = async (_, __, id) => { state.resolved.push(id); return true; };
  let tail = Promise.resolve();
  const serializeIssue = <T>(_: typeof ctx, work: () => Promise<T>) => {
    const next = tail.then(work);
    tail = next.then(() => {});
    return next;
  };
  const pod = () => new OverviewProjector(client, { throttleMs: 0, refreshBeforeWrite: true, serializeIssue });
  return { state, client, pod };
}

it('uses one Note lookup per write and limits coarse labels to visible delivery units when present', async () => {
  const { state, pod } = issue();
  const board = pod();
  expect(resolveUnitKind({ unitId: 'chat-old' })).toBe('conversation');
  expect(resolveUnitKind({ unitId: 'old' })).toBe('delivery');
  await board.updateUnit(ctx, failure);
  expect(state.reads).toBe(1);
  expect(state.label).toBe('bot::blocked');
  await board.updateUnit(ctx, { ...delivery, classification: 'internal' });
  expect(state.reads).toBe(2);
  expect(state.label).toBe('bot::waiting-approval');
  state.audience = 'public';
  await board.flush(ctx);
  expect(state.label).toBe('bot::blocked');
  expect(state.body).not.toContain(delivery.title);
});

it('binds the MySQL inbox key to the projected turn, rechecks audience and rejects chat proposals', async () => {
  const db = await createTestDatabase([{ domain: 'gitlab', dir: GITLAB_MIGRATIONS_DIR }]);
  const { state, pod, client } = issue();
  const projector = pod(), approvals = new ApprovalRegistry(db.client), inbox = new ControlPlaneInbox(db.client);
  const ids: string[] = [];
  const onError = vi.fn();
  const server = createControlPlaneServer({
    projectId: 1, client, botUserId: 9, webhookToken: 'hook', callbackSecret: 'callback', turnSecret: 'turn',
    inbox, projector, approvals, onError, async onTurn({ binding, mode, onProgress }) {
      ids.push(binding.unitId);
      if (mode !== 'hot-chat') throw Error('WRONG_MODE');
      onProgress(milestone);
      throw Error('DSH_SPIN_ABORTED');
    },
  });
  try {
    await projector.updateUnit(ctx, delivery);
    await projector.openUnitThreadIfNeeded(ctx, delivery, 'decision', 'review');
    const base = 'chat-' + digest([7, undefined]).slice(0, 16);
    const unitId = base + '-internal';
    await expect(approvals.registerProposal({ ...ctx, unitId, shortCode: 'D-1234ABCD', kind: 'job_trigger', riskTier: 'T2',
      changeDigest: digest(1), authorizedTargetsDigest: digest(2), baselineDigest: digest(3), requiredRoles: ['owner'],
      minApprovals: 1, expiresAt: '2099-01-01T00:00:00Z' })).rejects.toThrow('CONVERSATION_UNIT_FORBIDDEN');
    const request = (event: string) => server.handle(new Request('http://local/webhooks/gitlab', {
      method: 'POST', headers: { 'x-gitlab-token': 'hook', 'x-gitlab-event-uuid': event },
      body: JSON.stringify({ object_kind: 'note', project: { id: 1 }, issue: { iid: 4 }, user: { id: 7, username: 'user' },
        object_attributes: { action: 'create', noteable_type: 'Issue', note: 'status?' } }),
    }));
    expect((await request('first')).status).toBe(202);
    await server.drain();
    const [row] = await db.client.query('SELECT queue_key, failure FROM inbox WHERE row_kind=1');
    expect(JSON.parse(decodeUtf8(row.queue_key))).toEqual([1, 4, unitId]);
    expect(row.failure).toBe('DELIVERY_FAILED');
    expect(ids).toEqual([unitId]);
    expect(await projector.readVisibleUnits(ctx)).toContainEqual(expect.objectContaining({ unitId, status: 'blocked' }));
    const access = vi.spyOn(client, 'checkSpeakerAccess').mockImplementationOnce(async () => {
      state.audience = 'public';
      return true;
    });
    expect((await request('second')).status).toBe(202);
    await server.drain();
    expect(access).toHaveBeenCalledOnce();
    expect(ids).toEqual([unitId, base + '-public']);
    expect(onError.mock.calls.map(([e]) => e.message)).toEqual(['DSH_SPIN_ABORTED', 'DSH_SPIN_ABORTED']);
    expect(state.body).not.toContain(unitId);
    expect(state.label).toBe('bot::waiting-approval');
    expect(state.replies).toEqual([]);
    expect(state.resolved).toEqual([]);
  } finally {
    await server.stopRecovery();
    await server.drain();
    await db.close();
  }
});

it('replays #4 across two writers 100 times without status, receipt, thread or audience contamination', async () => {
  for (let i = 0; i < 100; i++) {
    const { state, pod } = issue();
    const a = pod(), b = pod();
    const { unitId } = delivery;
    const collision = { ...failure, unitId, unitKind: i % 2 ? 'conversation' as const : 'delivery' as const };
    await a.updateUnit(ctx, { ...delivery, status: 'working' });
    await a.openUnitThreadIfNeeded(ctx, delivery, 'decision', 'decision');
    await b.updateUnit(ctx, { ...delivery, unitId: 'private-id', classification: 'internal', title: 'private-title',
      status: 'done', impactSummary: 'private-summary' });
    const rejectTurn = async () => {
      expect(await b.updateUnit(ctx, collision)).toBe(false);
      expect(await b.openUnitThreadIfNeeded(ctx, collision, 'exception', 'bad reply')).toBeUndefined();
      await b.resolveUnitThread(ctx, unitId, 'conversation');
    };
    const failChat = async () => {
      await b.updateUnit(ctx, failure);
      await b.openUnitThreadIfNeeded(ctx, failure, 'exception', 'exception');
    };
    const race = [rejectTurn, failChat, () => a.updateUnit(ctx, delivery), () => b.onProgress(ctx, unitId, milestone)];
    const start = i % race.length;
    await Promise.all([...race.slice(start), ...race.slice(0, start)].map(run => run()));
    expect(state.label).toBe('bot::waiting-approval');
    expect(state.body).not.toContain('999 步');
    expect(state.threads).toEqual(['decision', 'exception']);
    state.audience = 'public';
    const approved = { ...delivery, status: 'deploying' as const, source: 'approval' as const };
    await Promise.all([a.updateUnit(ctx, approved), rejectTurn(), b.onProgress(ctx, unitId, milestone)]);
    expect(state.label).toBe('bot::deploying');
    const done = { ...delivery, status: 'done' as const, source: 'receipt' as const };
    await Promise.all([a.updateUnit(ctx, done, receipt), b.updateUnit(ctx, done, receipt), rejectTurn(),
      b.onProgress(ctx, unitId, milestone)]);
    expect(await b.updateUnit(ctx, delivery, { ...receipt, sequence: 6 })).toBe(false);
    await rejectTurn();
    expect(state.label).toBe('bot::done');
    expect(state.body).toContain('已结清');
    expect(state.body).toContain('"sequence":7');
    expect(state.publicWrites.length).toBeGreaterThan(0);
    expect(state.publicWrites.join('')).not.toMatch(/private-|bad reply|999 步/);
    const units = await a.readVisibleUnits(ctx);
    expect(units.map(u => [u.unitId, u.status])).toEqual([[unitId, 'done'], [failure.unitId, 'blocked']]);
    expect(state.replies).toEqual([]);
    expect(state.resolved).toEqual([]);
    await a.resolveUnitThread(ctx, unitId, 'delivery');
    expect(state.resolved).toEqual(['1']);
  }
});
