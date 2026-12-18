import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Attempt, Grant, Receipt, Settlement } from '../../clearinghouse/src/index.ts';
import { assemble, lookupReply, parseShortCodeReply } from '../../gitlab/src/index.ts';
import { Executor, Seals, registeredRows, renderApprovalCard, renderReceiptCard, type Baseline, type Dispatch, type Evidence,
  type Policy, type Target } from '../index.ts';
import { digest } from '../seal.ts';
import { permits, snapshot } from '../connectors/target.ts';
import { plan } from '../connectors/registry.ts';
import { proposals } from '../proposals.ts';
import { using } from './fixture.ts';

const room = { channel: 'cli' as const, permissionDomain: 'ops', projectId: 'p', speakerId: '7',
  audience: 'confidential' as const, internal: false, topic: 'local', threadScope: 'terminal' };
const rule = { source: 'probe', threshold: 5, windows: 2, windowMs: 1000, samples: 4 };
const artifact = 'a'.repeat(64), anchor = 'b'.repeat(64);
const base: Policy = { target: 'A', operation: 'switch', level: 'internal', domain: 'ops', project: 'p',
  resourceScope: 's', ttlSeconds: 60, budgetKey: 'batch', approvers: ['uid:7'], unknowns: '下游延迟',
  action: { kind: 'deploy', artifact, anchor, condition: rule } };
const db: Policy['action'] = { kind: 'db', keys: ['a', 'b'], values: ['new'] };
const initial = (): Baseline => ({ contract: 'detent-cas-v1', version: 'v1',
  state: [{ key: 'a', version: '1', value: 'old' }, { key: 'b', version: '2', value: 'old' }],
  stop: '暂停写入', stopVerified: true });
afterEach(() => vi.useRealTimers());

// Unit fault injection at the ledger interface. MySQL, locks and durability have a separate integration suite.
function fixture(action: Policy['action'] = db) {
  const dir = mkdtempSync(join(tmpdir(), 'sealed-'));
  using({ close: () => rmSync(dir, { recursive: true, force: true }) });
  const key = crypto.randomUUID();
  const live = initial();
  let grant: Grant | undefined, attempt: Attempt | undefined, proof: Evidence | undefined;
  const receipts: Receipt[] = [];
  const calls: string[] = [];
  const ledger = {
    assertAvailable: vi.fn(),
    issueGrant: vi.fn(async (g: Grant) => { grant = g; }),
    revokeGrant: vi.fn(async () => { grant = undefined; }),
    getGrant: vi.fn(async () => ({ ...grant!, revoked: !grant })),
    getAttempt: vi.fn(async () => attempt),
    activeAttempt: vi.fn(async () => attempt),
    reserveAndAcquireEpoch: vi.fn(async (r, a) => {
      if (attempt) throw Error('SPENT');
      attempt = { ...r, ...a, totalCount: r.requestedBudget, appliedCount: 0, state: 'PREPARED', fencingEpoch: 1 };
      return 1;
    }),
    markAborted: vi.fn(async () => { attempt!.state = 'ABORTED'; }),
    markMayHaveApplied: vi.fn(async () => {
      await Promise.resolve();
      attempt!.state = 'MAY_HAVE_APPLIED';
      calls.push('durable');
    }),
    settleAttempt: vi.fn(async (s: Settlement) => {
      attempt!.state = s.outcome;
      const receipt = { ...attempt, ...s, signature: 'c'.repeat(64) } as Receipt;
      receipts.push(receipt);
      return receipt;
    }),
    latestReceipt: vi.fn(async (id: string) => receipts.findLast(r => r.attemptId === id)),
  };
  const state = { healthy: false, lost: false, fence: 0, hold: 0, mutations: 0, applied: -1, requests: [] as Dispatch[] };
  const target: Target = {
    read: async () => structuredClone(live),
    async send(r) {
      calls.push('send');
      state.requests.push(r);
      const ok = permits(r, live, state.fence, state.hold);
      const applied = !ok ? 0 : state.applied >= 0 ? state.applied : r.units;
      if (ok) state.fence = r.fencingEpoch;
      state.mutations += applied;
      proof = { effectId: r.effectId, requestDigest: digest(r), applied, result: !ok ? 'stale' : applied ? 'applied' : 'rejected' };
      if (state.lost) throw Error('DISCONNECTED');
    },
    async lookup() { calls.push('verify'); return proof; },
    async healthy() { calls.push('business'); return state.healthy; },
  };
  const stop = { assertNotHeld: vi.fn(async () => {
    if (state.hold) throw Error('HELD');
    return 0;
  }) };
  const auth = vi.fn(async (_c, _t, source) => source === 'human' ? 'uid:7' : 'uid:9');
  const restart = () => new Executor(new Seals(dir, key), ledger, stop, [
    { policy: { ...base, action }, endpoint: target, origin: 'A' },
  ], auth);
  const e = restart();
  async function prepare() {
    const c = await e.prepare(room, base.operation, action.kind === 'deploy' ? {} : { a: 'new', b: 'new' });
    e.bind(c.id, room, 'thread', 4);
    return c;
  }
  async function approve() {
    const c = await prepare();
    const grant = await e.authorize(c.id, 'human');
    return { c, grant, commit: () => e.commit(c.id, grant) };
  }
  return { state, e, live, dir, key, target, ledger, auth, restart, stop, calls, prepare, approve };
}

it('exposes only room-bound proposals and rejects prose, replay and tool permissions', async () => {
  const { e, prepare, state, ledger, key } = fixture();
  const c = await prepare();
  const card = assemble(renderApprovalCard(c, true, key));
  expect(card).toContain('同意 ' + c.id);
  expect(card).toContain('UTC');
  expect(card).toContain('下游延迟');
  expect(card).toContain('暂停写入');
  expect(card).toBe(assemble(renderApprovalCard(e.change(c.id), true, key)));
  expect(assemble(renderApprovalCard(c, false, key))).not.toContain('同意 ');
  const api = proposals(e, room, vi.fn());
  expect(Object.keys(api).sort()).toEqual(['operations', 'prepare', 'read', 'status']);
  expect(await api.read('db', 'switch', { maxRows: 1, maxBytes: 1000, maxRequestsPerMinute: 5,
    maxWindowSeconds: 10, timeoutMs: 200 })).toMatchObject({ truncated: true, data: [{ key: 'a' }] });
  await expect(proposals(e, { ...room, speakerId: '8' }, vi.fn()).status(c.id)).rejects.toThrow();
  for (const source of ['同意 ' + c.id, 'allowed-once', 'bot', 'quote']) {
    await expect(e.authorize(c.id, source)).rejects.toThrow();
    expect((await e.commit(c.id, 'other')).execution).toBe('stale');
  }
  expect(ledger.issueGrant).not.toHaveBeenCalled();
  await e.authorize(c.id, 'human');
  expect(ledger.issueGrant).toHaveBeenCalledWith(expect.objectContaining({ issueRef: c.id, singleUse: true, approverId: 'uid:7',
    grantedBudget: 2, resourceScope: c.resourceScope, expiresAt: c.expiresAt, authorizedTargetsDigest: c.authorizedTargetsDigest }));
  await expect(e.authorize(c.id, 'human')).rejects.toThrow();
  expect(state.requests).toHaveLength(0);
});

it('registers both row policy shapes without accepting foreign actions or extra fields', () => {
  const rows = { keys: ['a'], values: ['blue'] };
  expect(registeredRows('projection', rows, '暂停').snapshot).toBeTypeOf('function');
  expect(registeredRows('projection', { ...rows, kind: 'db' }, '暂停').apply).toBeTypeOf('function');
  for (const extra of [{ kind: 'http' }, { sql: 'arbitrary' }])
    expect(() => registeredRows('projection', { ...rows, ...extra } as typeof rows, '暂停')).toThrow();
});

it('accepts a single standalone decision with prose and GitLab line endings', () => {
  const id = 'D-01AF1300';
  expect(parseShortCodeReply('同意 ' + id)).toBe(id);
  for (const eol of ['\n', '\r\n', '\r']) {
    const note = ['核对过基线了，可以执行。', '', '同意 ' + id + ' \t', '结束后请核实。', ''].join(eol);
    expect(parseShortCodeReply(note)).toBe(id);
    expect(lookupReply(note)).toBeUndefined();
    expect(lookupReply(note.replace('同意', '查证'))).toBe(id);
    expect(parseShortCodeReply('quote' + eol + '同意 ' + id + eol)).toBe(id);
  }
});

it('rejects structural examples without erasing indentation', () => {
  for (const line of ['同意 D-01AF1300', '查证 D-01AF1300']) {
    for (const prefix of [' ', '    ', '\t', '>', '> quote\n> ', '   > ', '- ', '  * ', '+ ', '1. ', '2) ',
      '~~~\n', '```sh\n', '  ````\n```\n', '~~~\n```\n', '<div>\n', '<!--', '示例 <!--\n']) {
      expect(parseShortCodeReply(prefix + line)).toBeUndefined();
      expect(lookupReply(prefix + line)).toBeUndefined();
    }
    for (const example of ['`' + line + '`', '```sh\n' + line + '\n````', '~~~\n' + line + '\n~~~',
      '示例 ``\n' + line + '\n``', '示例 <code>\n' + line + '\n</code>',
      '<div><p>\n' + line + '\n</p></div>', '<b>' + line + '</b>', '<!--\n' + line + '\n-->']) {
      expect(parseShortCodeReply(example)).toBeUndefined();
      expect(lookupReply(example)).toBeUndefined();
      expect(parseShortCodeReply(example + '\n同意 D-11111111')).toBe('D-11111111');
    }
    for (const second of [line, '同意 D-22222222', '查证 D-22222222']) {
      const conflict = line + '\r\n说明\n' + second + '\n';
      expect(parseShortCodeReply(conflict)).toBeUndefined();
      expect(lookupReply(conflict)).toBeUndefined();
    }
  }
});

it.each(['target', 'payload', 'expiresAt', 'expectedVersion', 'live', 'hold', 'permission', 'expired'])(
  'fails closed on post-approval drift of %s', async field => {
    const { approve, dir, live, state, auth } = fixture();
    const { c, commit } = await approve();
    if (field === 'live') live.version = 'v2';
    else if (field === 'hold') state.hold++;
    else if (field === 'permission') auth.mockResolvedValue('uid:9');
    else if (field === 'expired') vi.useFakeTimers().setSystemTime(Date.parse(c.expiresAt));
    else {
      const path = join(dir, c.id + '.change');
      const raw = readFileSync(path, 'utf8');
      chmodSync(path, 0o600);
      writeFileSync(path, raw.slice(0, 65) + JSON.stringify({ ...c, [field]: 'changed' }));
    }
    expect((await commit()).execution).toBe('stale');
    expect(state.requests).toHaveLength(0);
  });

it('aborts drift after allocation and blocks stale target fences and racing holds', async () => {
  const first = fixture();
  const { commit } = await first.approve();
  first.stop.assertNotHeld.mockResolvedValueOnce(0).mockRejectedValueOnce(Error('HELD'));
  expect((await commit()).execution).toBe('stale');
  expect(first.ledger.markAborted).toHaveBeenCalledOnce();
  expect(first.state.requests).toHaveLength(0);
  for (const reason of ['hold', 'fence', 'version']) {
    const f = fixture();
    const ready = await f.approve();
    const durable = f.ledger.markMayHaveApplied.getMockImplementation()!;
    f.ledger.markMayHaveApplied.mockImplementationOnce(async () => {
      await durable();
      if (reason === 'hold') f.state.hold++;
      else if (reason === 'fence') f.state.fence = 2;
      else f.live.version = 'v3';
    });
    expect(await ready.commit()).toMatchObject({ execution: 'stale', receipt: { outcome: 'PROVEN_NO_EFFECT' } });
    expect(f.state.mutations).toBe(0);
  }
});

it('stops on ledger outage or a lost pre-send commit acknowledgement', async () => {
  for (const outage of [true, false]) {
    const f = fixture();
    const { commit } = await f.approve();
    if (outage) f.ledger.assertAvailable.mockImplementation(() => { throw Error('CLEARINGHOUSE_UNAVAILABLE'); });
    else {
      const mark = f.ledger.markMayHaveApplied.getMockImplementation()!;
      f.ledger.markMayHaveApplied.mockImplementation(async () => { await mark(); throw Error('COMMIT_UNKNOWN'); });
    }
    expect((await commit()).execution).toBe('unknown');
    expect((await commit()).execution).toBe('unknown');
    expect(f.state.requests).toHaveLength(0);
    expect(f.ledger.settleAttempt).not.toHaveBeenCalled();
  }
});

it('restarts after lost response and settles only matching independent proof without replay', async () => {
  const f = fixture();
  const { commit, c, grant } = await f.approve();
  f.state.lost = true;
  expect((await commit()).execution).toBe('unknown');
  expect(f.calls).toEqual(['durable', 'send']);
  const recovered = f.restart();
  expect((await recovered.commit(c.id, grant)).execution).toBe('unknown');
  const lookup = f.target.lookup;
  f.target.lookup = async () => undefined;
  expect((await recovered.reconcile(c.effectId)).execution).toBe('unknown');
  f.target.lookup = async () => ({ ...await lookup(c.effectId)!, requestDigest: 'a'.repeat(64) } as Evidence);
  expect((await recovered.reconcile(c.effectId)).execution).toBe('unknown');
  expect(f.ledger.settleAttempt).not.toHaveBeenCalled();
  f.target.lookup = lookup;
  expect((await recovered.reconcile(c.effectId)).receipt?.outcome).toBe('CONFIRMED');
  expect(f.state.requests).toHaveLength(1);
});

it('distinguishes partial application, proven rejection and failed business acceptance', async () => {
  for (const [applied, execution] of [[0, 'failed'], [1, 'partial'], [2, 'confirmed']] as const) {
    const f = fixture();
    f.state.applied = applied;
    const { c, commit } = await f.approve();
    const result = await commit();
    expect(result).toMatchObject({ execution, delivery: 'blocked', receipt: { appliedCount: applied } });
    if (execution === 'confirmed') {
      expect(f.calls).toEqual(['durable', 'send', 'verify', 'business']);
      expect(assemble(renderReceiptCard(c, result, f.key))).toContain('执行成功，交付未完成');
      f.state.healthy = true;
      expect((await f.e.status(c.id)).delivery).toBe('done');
    }
    await commit();
    expect(f.state.requests).toHaveLength(1);
  }
});

it('requires the indexed receipt to match the frozen change and current attempt', async () => {
  const f = fixture();
  const { c, commit } = await f.approve();
  const { receipt } = await commit();
  const resumed = f.restart();
  f.state.healthy = true;
  for (const mismatch of [{ attemptId: 'other' }, { effectId: 'other' }, { resourceScope: 'other' },
    { grantId: 'other' }, { outcome: 'PARTIAL' as const }]) {
    f.ledger.latestReceipt.mockResolvedValueOnce({ ...receipt!, ...mismatch });
    expect(await resumed.status(c.id)).toEqual({ execution: 'unknown', delivery: 'blocked' });
  }
  expect((await resumed.status(c.id)).delivery).toBe('done');
  expect(f.ledger.latestReceipt).toHaveBeenLastCalledWith(c.id);
  expect(f.state.requests).toHaveLength(1);
});

it('requires consecutive full post-approval windows and a pinned anchor, even across forks', async () => {
  const now = 2000000000000;
  vi.useFakeTimers().setSystemTime(now);
  for (const drift of [true, false]) {
    vi.setSystemTime(now);
    const f = fixture(base.action);
    const pointer = { current: { artifact, weight: 30 }, anchor: { artifact: anchor, weight: 0 }, verified: [artifact, anchor] };
    f.live.state = pointer;
    const { commit, c, grant } = await f.approve();
    const start = Date.now();
    const samples = [0, 1].map(i => ({ start: start + i * 1000, end: start + (i + 1) * 1000,
      source: 'probe', complete: true, value: 6, samples: 4 }));
    vi.setSystemTime(start + 2100);
    for (const patch of [{ value: 5 }, { complete: false }, { samples: 3 }, { source: 'other' }, { end: start }]) {
      f.live.metrics = [samples[0], { ...samples[1], ...patch }];
      expect((await commit()).execution).toBe('waiting');
    }
    f.live.metrics = [samples[0]];
    await commit();
    f.live.metrics = samples;
    vi.setSystemTime(start + 3000);
    await commit();
    expect(f.state.requests).toHaveLength(0);
    vi.setSystemTime(start + 2100);
    if (drift) pointer.anchor.weight++;
    await Promise.all([commit(), f.restart().commit(c.id, grant), commit()]);
    expect(f.state.requests).toHaveLength(drift ? 0 : 1);
    if (!drift) expect(f.state.requests[0].payload).toMatchObject({ next: pointer.anchor });
  }
});

it('constrains every connector to its registered capability and rejects script, destination and tree substitution', () => {
  const live = initial();
  const run = (action: Policy['action'], input: object) => plan({ ...base, action }, input, live);
  const fields = { n: { min: 1, max: 2 } };
  const host = { kind: 'http' as const, method: 'PATCH' as const, url: 'https://example.org/a', quota: 1, fields };
  const http = { kind: 'http' as const, method: 'POST' as const, url: 'https://example.org/x', quota: 2, fields };
  for (const cfg of [host, http]) {
    expect(run(cfg, { n: 1 }).units).toBe(1);
    for (const bad of [{ n: -1 }, { n: 1, script: 'sh' }, { n: 1, url: '/other' }, { n: 1, method: 'GET' }])
      expect(() => run(cfg, bad)).toThrow();
  }
  expect(() => run(db, { x: 'new' })).toThrow();
  const git = { kind: 'git' as const, paths: ['src/main.ts'], base: 'main' };
  live.version = 'f'.repeat(40);
  const data = { base: live.version, files: { 'src/main.ts': 'export {}' } };
  expect(run(git, data).payload).toMatchObject({ force: false, merge: false, openRequestAgainst: 'main' });
  for (const bad of [{ force: true }, { base: 'a'.repeat(40) }, { files: { '../a': '' } }, { merge: true }])
    expect(() => run(git, { ...data, ...bad })).toThrow();
  expect(() => snapshot({ ...live, stopVerified: false } as unknown as Baseline)).toThrow();
});

it('separates the exact payload from its cumulative budget and refuses a switched grant', async () => {
  const f = fixture();
  const { c, grant } = await f.approve();
  const other = await f.e.prepare({ ...room, speakerId: '8' }, base.operation, { a: 'new' });
  expect(other.payloadDigest).not.toBe(c.payloadDigest);
  expect(other.effectId).not.toBe(c.effectId);
  expect(other.authorizedTargetsDigest).toBe(c.authorizedTargetsDigest);
  expect(Object.isFrozen(c.payload)).toBe(true);
  expect((await f.e.commit(c.id, grant + 'x')).execution).toBe('stale');
  const allowed = f.ledger.issueGrant.mock.calls[0][0];
  f.ledger.getGrant.mockResolvedValue({ ...allowed, revoked: false, grantedBudget: 3 });
  expect((await f.e.commit(c.id, grant)).execution).toBe('stale');
  expect(f.state.requests).toHaveLength(0);
  expect(f.ledger.reserveAndAcquireEpoch).not.toHaveBeenCalled();
});

it('expires a stranded PREPARED attempt without crossing the send boundary', async () => {
  const f = fixture();
  const { c, commit } = await f.approve();
  f.ledger.markMayHaveApplied.mockRejectedValueOnce(Error('OFFLINE'));
  expect((await commit()).execution).toBe('unknown');
  expect((await f.restart().reconcile(c.effectId)).execution).toBe('unknown');
  vi.useFakeTimers().setSystemTime(Date.parse(c.expiresAt));
  expect((await f.restart().reconcile(c.effectId)).execution).toBe('stale');
  expect(f.ledger.markAborted).toHaveBeenCalledOnce();
  expect(f.state.requests).toHaveLength(0);
});
