import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadEnvironment, setTargetFault } from '../e2e/environment.js';
import { E2eStateStore, redactEvidence } from '../e2e/evidence.js';
import { BoundedGitLabObserver } from '../e2e/gitlab-observer.js';
import { parseCli } from '../e2e/main.js';
import { boundedAuthority } from '../e2e/scenarios/bounded-authority.js';
import { scoreOpenDelivery } from '../e2e/scenarios/open-delivery.js';
import { parallelUnits } from '../e2e/scenarios/parallel-units.js';
import { release } from '../e2e/scenarios/release.js';

afterEach(() => { vi.unstubAllGlobals(); });

const settings = {
  GITLAB_URL: 'https://gitlab.test', GITLAB_READ_TOKEN: randomUUID(), DETENT_E2E_HUMAN_TOKEN: randomUUID(),
  DETENT_CALLBACK_SECRET: randomUUID(), JUMPSERVER_URL: 'https://jump.test', JUMPSERVER_ACCESS_KEY_ID: randomUUID(),
  JUMPSERVER_SIGNING_KEY: randomUUID(), JUMPSERVER_JOB_ID: randomUUID(), PROBE_TOKEN: randomUUID(),
  JUMPSERVER_ORG_ID: '00000000-0000-0000-0000-000000000002',
  DETENT_E2E_DEV_PROBE_URL: 'https://probe.test/probe/orders/dev',
  DETENT_E2E_STAGING_PROBE_URL: 'https://probe.test/probe/orders/staging',
  DETENT_E2E_PROD_PROBE_URL: 'https://probe.test/probe/orders/prod',
};
const env = loadEnvironment(settings);

it('accepts loopback, internal DNS and the JumpServer default organization while rejecting embedded credentials', () => {
  expect(env.jumpserver('dev').orgId).toBe('00000000-0000-0000-0000-000000000002');
  expect(env.jumpserver('staging').jobId).toBe(settings.JUMPSERVER_JOB_ID);
  expect(env.controlAUrl).toBe('http://127.0.0.1:3000');
  expect(loadEnvironment({ DETENT_E2E_P0_URL: 'http://p0:3001/' }).p0Url).toBe('http://p0:3001');
  for (const url of ['https://user@example.test', 'https://example.test/?query=1', 'file:///tmp/no'])
    expect(() => loadEnvironment({ DETENT_E2E_CONTROL_A_URL: url })).toThrow();
});

it('caps calls at 30, reserving the final calls for closing every temporary issue', async () => {
  const closed: number[] = [];
  let calls = 0;
  const observer = new BoundedGitLabObserver(env, 30, async (url, init) => {
    calls++;
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/user')) return Response.json({ id: 12 });
    if (init?.method === 'POST') return Response.json({ iid: calls });
    if (init?.method === 'PUT') {
      const iid = Number(path.split('/').at(-1));
      closed.push(iid);
      return Response.json({ iid, state: 'closed' });
    }
    return Response.json([]);
  });
  try {
    await observer.createIssue('one', 'body');
    await observer.createIssue('two', 'body');
    for (let i = 0; i < 25; i++) await observer.getNotes(2);
    await expect(observer.getNotes(2)).rejects.toThrow('GITLAB_QUERY_BUDGET_EXCEEDED');
  } finally { await observer.closeAll(); }
  expect(closed).toEqual([2, 3]);
  await expect(observer.getIssue(2)).rejects.toThrow('GITLAB_QUERY_BUDGET_EXCEEDED');
  expect(observer.queryCount).toBe(30);
  expect(calls).toBe(30);
});

it('rejects a bot credential before any human action, even with a different token', async () => {
  const observer = new BoundedGitLabObserver(env, 30, async () => Response.json({ id: env.botUserId }));
  await expect(observer.createNote(1, 'hello')).rejects.toThrow('GITLAB_HUMAN_REQUIRED');
  expect(observer.queryCount).toBe(1);
});

it('resumes only passed results on the same SHA and mode, with private redacted state and report', () => {
  const dir = realpathSync(mkdtempSync('/tmp/detent-e2e-'));
  try {
    const secret = randomUUID();
    const config = { state: join(dir, 'state.json'), report: join(dir, 'report.json'), mode: 'fast' as const,
      headSha: '1'.repeat(40), secrets: [secret], resume: true };
    const store = new E2eStateStore(config);
    const entry = { elapsedMs: 10, queryCount: 5, metrics: { message: secret } };
    store.record({ ...entry, scenario: 'release', passed: true });
    store.record({ ...entry, scenario: 'recovery', passed: false });
    store.report(entry);
    for (const file of [config.state, config.report]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, 'utf8')).not.toContain(secret);
    }
    const again = new E2eStateStore(config);
    expect(again.resumed('release')).toMatchObject({ passed: true, skippedResumed: true, queryCount: 0 });
    expect(again.resumed('recovery')).toBeUndefined();
    expect(new E2eStateStore({ ...config, headSha: '2'.repeat(40) }).resumed('release')).toBeUndefined();
    again.record({ ...entry, scenario: 'release', passed: true });
    expect(new E2eStateStore({ ...config, mode: 'live' }).resumed('release')).toBeUndefined();
    symlinkSync(process.cwd(), join(dir, 'alias'));
    for (const state of ['state.json', join(dir, 'alias', 'state.json'), join(dir, 'Downloads', 'state.json'), config.report])
      expect(() => new E2eStateStore({ ...config, state })).toThrow();
    expect(existsSync(join(dir, 'Downloads'))).toBe(false);
    symlinkSync(config.state, join(dir, 'symlink'));
    expect(() => new E2eStateStore({ ...config, report: join(dir, 'symlink') })).toThrow('UNSAFE_EVIDENCE_FILE');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('scrubs nested credentials, headers, JWTs, private IPs and workspace paths, including keys', () => {
  const explicit = randomUUID();
  const raw = { [explicit]: [{ apiKey: 'short', password: 'hunter', token: 'cred' }], count: 3,
    log: 'Bearer abcd glpat-hidden eyJhbGci.test.sig /Users/someone/code/file /tmp/detent-lab/test ' +
      '10.5.4.3 192.168.1.10 172.16.0.1 password=missing ' + 'b'.repeat(64) + ' ' + explicit };
  const output = JSON.stringify(redactEvidence(raw, [explicit]));
  for (const text of [explicit, 'short', 'hunter', 'cred', 'abcd', 'hidden', 'eyJ', 'someone', 'detent-lab',
    '10.5.', '192.168.', '172.16.', 'missing', 'b'.repeat(32)]) expect(output).not.toContain(text);
  expect(JSON.parse(output).count).toBe(3);
});

it('selects scenarios by mode and rejects typos or out-of-mode runs', () => {
  expect(parseCli([]).scenarios).toEqual(['recovery', 'release', 'bounded-authority', 'parallel-units']);
  expect(parseCli(['--mode', 'contract']).scenarios).toEqual(['recovery']);
  expect(parseCli(['--mode', 'live']).scenarios.at(-1)).toBe('open-delivery');
  expect(parseCli(['--mode', 'live', '--scenario', 'release', '--scenario', 'parallel-units',
    '--resume', '--state', '/tmp/a', '--report', '/tmp/b'])).toEqual({
    mode: 'live', scenarios: ['release', 'parallel-units'], resume: true, state: '/tmp/a', report: '/tmp/b',
  });
  for (const args of [['--mode', 'typo'], ['--scenario', 'bad'], ['--mode', 'contract', '--scenario', 'release']])
    expect(() => parseCli(args)).toThrow();
});

it('accepts only the complete ordered pair with agent archives and exact execution', () => {
  const runs = ['#323', '#324'].map(issue => ({ issue, agentArchived: true, archiveValid: true,
    passed: true, hostRecovered: false, execution: { precision: 1, recall: 1, pending: 0, duplicates: 0, settled: true } }));
  const report = { runs, passed: true };
  expect(scoreOpenDelivery(report).runs).toEqual(runs);
  for (const bad of [runs.slice(1), runs.toReversed(), [runs[0], { ...runs[1], hostRecovered: true }],
    [{ ...runs[0], execution: { ...runs[0].execution, duplicates: 1 } }, runs[1]]])
    expect(() => scoreOpenDelivery({ ...report, runs: bad })).toThrow();
});

it('validates fault targets and sends both auth headers without following redirects', async () => {
  const post = vi.fn<typeof fetch>(async () => Response.json({}));
  vi.stubGlobal('fetch', post);
  await expect(setTargetFault('https://probe.test/other', env.probeToken, {})).rejects.toThrow('INVALID_FAULT_TARGET');
  await setTargetFault(env.probes.dev, env.probeToken, {});
  expect(post).toHaveBeenCalledTimes(1);
  const [url, init] = post.mock.calls[0];
  expect(String(url)).toBe('https://probe.test/fault/orders/dev');
  expect(init).toMatchObject({ method: 'POST', body: '{}', redirect: 'error',
    headers: { Authorization: 'Bearer ' + env.probeToken, 'X-Probe-Token': env.probeToken } });
});

it('executes both bounded grants and denies all invalid changes before sending', async () => {
  expect(await boundedAuthority()).toMatchObject({ sends: 2, rejectedSends: 0, budgetsRejected: 4,
    hourly: 1, daily: 1, unfinished: 1, impact: 1 });
});

it('sends five signed receipt projections to two pods, observes one overview and closes the issue', async () => {
  const pods: string[] = [];
  const units: string[] = [];
  const human = { id: 42 };
  let closed = false, description = '';
  let reads = 0;
  vi.stubGlobal('fetch', (async (input, init) => {
    const url = new URL(String(input));
    expect(reads).toBe(1);
    expect(new Headers(init?.headers).get('x-detent-signature')).toBe(
      'sha256=' + createHmac('sha256', env.callbackSecret).update(String(init?.body)).digest('hex'));
    const { receipt, classification, unitId } = JSON.parse(String(init?.body));
    expect(receipt.coverage).toMatchObject({ complete: true, confirmedHere: 1, signature: expect.stringMatching(/^[a-f0-9]{64}$/) });
    pods.push(url.port);
    if (classification === 'internal') units.push(unitId);
    else expect(unitId).toMatch(/^secret-restricted-/);
    return new Response(null, { status: 202 });
  }) satisfies typeof fetch);
  const observer = new BoundedGitLabObserver(env, 30, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/user')) return Response.json(human);
    if (init?.method === 'PUT') {
      closed = true;
      return Response.json({ iid: 5, state: 'closed' });
    }
    if (init?.method === 'POST') {
      expect(new Headers(init.headers).get('PRIVATE-TOKEN')).toBe(env.gitlabHumanToken);
      if (path.endsWith('/notes')) return Response.json({ id: 2, body: 'hello', author: human });
      description = JSON.parse(String(init.body)).description;
      return Response.json({ iid: 5 });
    }
    if (path.endsWith('/notes')) {
      // All receipts arrive while the chat row still reflects the issue-open turn.
      reads++;
      const snapshots = [...units, 'chat-example'].map(unitId => {
        const chat = unitId.startsWith('chat-');
        const unit = { unitId, unitKind: chat ? 'conversation' : 'delivery', source: chat ? 'turn' : 'receipt', status: 'done',
          updatedAt: new Date(chat && reads < 3 ? 1000 : 2000).toISOString() };
        return '<!-- detent:unit ' + JSON.stringify({ unit }) + ' -->';
      });
      return Response.json([{ id: 1, author: { id: env.botUserId },
        body: '<!-- detent:overview:v1 -->\n[高密级单元 · 详情留在受限来源仓]\n' + snapshots.join('\n') }]);
    }
    return Response.json({ iid: 5, description, labels: ['bot::done'] });
  });
  expect(await parallelUnits(env, observer)).toMatchObject({ visible: 4, callbacks: 5, completedTurns: 2 });
  expect(pods).toEqual(['3000', '3000', '3002', '3002', '3002']);
  expect(closed).toBe(true);
  expect(reads).toBe(3);
  expect(observer.queryCount).toBe(8);
});

it('rejects partial scoped templates before touching targets, even with a shared job configured', async () => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  await expect(release(loadEnvironment({ ...settings, JUMPSERVER_JOB_ID_DEV: randomUUID() }))).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it.each([false, true])('clears faults and restores staging through simulated HTTP (SLO breach=%s)', async breach => {
  const dev = randomUUID(), stage = randomUUID();
  const scoped = loadEnvironment({ ...settings, JUMPSERVER_JOB_ID_DEV: dev, JUMPSERVER_JOB_ID_STAGING: stage });
  const baseline = { git_sha: 'a'.repeat(40), image_digest: 'sha256:' + 'b'.repeat(64), step_percent: 100,
    ready: true, error_rate: 0, p99_ms: 15, restarts: 0 };
  const published: string[] = [], actions: string[] = [];
  const jobs: { id: string; parameters: Record<string, string>; status: string }[] = [];
  let fault = {}, staging = { ...baseline };
  vi.stubGlobal('fetch', (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/fault/orders/dev') {
      fault = JSON.parse(String(init?.body));
      return Response.json({});
    }
    if (url.hostname === 'probe.test') {
      if (url.pathname.endsWith('/staging')) return Response.json({ ...staging, published_digests: published });
      return Response.json({ ...baseline, ...url.pathname.endsWith('/dev') ? fault : {} });
    }
    if (init?.method === 'POST') {
      const { job, parameters } = JSON.parse(String(init.body));
      expect(job).toBe(parameters.jms_environment === 'dev' ? dev : stage);
      const id = randomUUID();
      const action = parameters.jms_action;
      actions.push(action);
      jobs.push({ id, parameters, status: 'success' });
      expect(parameters.jms_rollback_sha).toBe(baseline.git_sha);
      if (action === 'wave-0') published.push(parameters.jms_image_digest);
      else if (parameters.jms_environment === 'staging') staging = {
        ...staging, git_sha: parameters.jms_git_sha, image_digest: parameters.jms_image_digest,
        step_percent: action === 'rollback' ? 100 : Number(action.slice(5)),
        error_rate: breach && action === 'wave-5' ? 0.2 : 0,
      };
      return Response.json({ task_id: id });
    }
    return Response.json(url.search ? jobs : jobs.find(j => url.pathname.endsWith(j.id + '/')));
  }) satisfies typeof fetch);
  if (breach) {
    await expect(release(scoped)).rejects.toThrow('WAVE_PROBE_FAILED');
    expect(actions).toEqual(['rollback', 'wave-0', 'wave-5', 'rollback']);
  } else {
    const result = await release(scoped);
    expect(result).toMatchObject({ protectionEpoch: 1, restored: true, publishes: 1, freezeCalls: 0 });
    expect(result.waves.map(c => [c.confirmedHere, c.verifiedPrior])).toEqual([[2, 0], [1, 1], [1, 1]]);
    expect(actions).toEqual(['rollback', 'wave-0', 'wave-5', 'wave-30', 'wave-100', 'rollback']);
  }
  expect(staging).toEqual(baseline);
  expect(fault).toEqual({});
});

it('clears a partially accepted fault even if the injection request fails', async () => {
  const requests: object[] = [];
  const clean = { git_sha: 'a'.repeat(40), image_digest: 'sha256:' + 'b'.repeat(64), step_percent: 100,
    ready: true, error_rate: 0, p99_ms: 15, restarts: 0 };
  vi.stubGlobal('fetch', (async (_, init) => {
    if (init?.method !== 'POST') return Response.json(clean);
    requests.push(JSON.parse(String(init.body)));
    return new Response(null, { status: requests.length === 1 ? 503 : 200 });
  }) satisfies typeof fetch);
  await expect(release(env)).rejects.toThrow('FAULT_REQUEST_FAILED');
  expect(requests).toEqual([{ ready: false, restarts: 3, error_rate: 0.45, p99_ms: 1500 }, {}]);
});
