import { GitLabClient } from '../src/gitlab/client.js';
import { expect, it, vi } from 'vitest';
import { createDecisionClient, loadConfig, resolveJevEndpoint, type DecisionQuestion } from '../src/index.js';

const base = 'https://workspace.example';
const full = base + '/compatible-mode/v1/systemone';
const secret = 'decision-secret';
const bailian = { JEV_PROVIDER: ' BAILIAN ', JEV_BASE_URL: base, JEV_API_KEY: ' ' + secret + ' ' };
const questions = {
  category: { type: 'choice', criteria: { readonly_inspect: 'inspect', workspace_dev: 'develop' } },
  no_external_impact: { type: 'noul' }, impact: { type: 'score', criteria: ['none', 'low'] },
} satisfies Record<string, DecisionQuestion>;
const answers = (choice = 'readonly_inspect', noul = 0.96, score = 0) => ({
  category: { type: 'choice' as const, choice }, no_external_impact: { type: 'noul' as const, noul },
  impact: { type: 'score' as const, score },
});

it('normalizes provider-specific endpoints and defaults', () => {
  for (const url of [base, base + '/', base + '/compatible-mode/', base + '/compatible-mode/v1', full + '/'])
    expect(resolveJevEndpoint('bailian', url)).toBe(full);
  expect(resolveJevEndpoint('custom', base + '/proxy/v1/')).toBe(base + '/proxy/v1/systemone');
  expect(resolveJevEndpoint('typesafe', base)).toBe(base + '/v1/systemone');
  for (const provider of [undefined, ' ', 'off'])
    expect(createDecisionClient(loadConfig({ JEV_PROVIDER: provider }))).toBeUndefined();
  expect(loadConfig(bailian)).toMatchObject({ jevProvider: 'bailian', jevModel: 'decision-model-preview', jevApiKey: secret });
  const typesafe = { JEV_PROVIDER: 'typesafe', JEV_API_KEY: secret };
  expect(loadConfig(typesafe)).toMatchObject({ jevBaseUrl: 'https://api.typesafe.ai/v1/systemone', jevModel: 'jev-latest' });
  expect(loadConfig({ ...typesafe, JEV_BASE_URL: base }).jevBaseUrl).toBe(base);
  expect(loadConfig({ JEV_PROVIDER: 'custom', JEV_BASE_URL: base, JEV_API_KEY: ' ' })).toMatchObject({
    jevApiKey: undefined, jevModel: 'jev-latest', jevTimeoutMs: 10000,
  });
  expect(loadConfig({ ...bailian, JEV_PROVIDER: 'custom', JEV_MODEL: ' override ' }).jevModel).toBe('override');
});

it('rejects incomplete providers, unsafe URLs and out-of-range policy', () => {
  for (const overrides of [
    { JEV_PROVIDER: 'unknown' }, { JEV_API_KEY: ' ' }, { JEV_BASE_URL: ' ' },
    { JEV_PROVIDER: 'typesafe', JEV_API_KEY: '' }, { JEV_PROVIDER: 'custom', JEV_BASE_URL: '' },
    { JEV_TIMEOUT_MS: '0' },
    { JEV_TIMEOUT_MS: '1.1' }, { JEV_TIMEOUT_MS: '30001' },
    ...['bad', 'ftp://host', 'https://user:pass@host', base + '?x', base + '#x'].map(JEV_BASE_URL => ({ JEV_BASE_URL })),
  ]) expect(() => loadConfig({ ...bailian, ...overrides })).toThrow();
});

it.each([true, false])('posts one typed batch with optional authentication (%s)', async authenticated => {
  const http = vi.fn<typeof fetch>(async () => Response.json({ answers: answers() }));
  const config = loadConfig({ JEV_PROVIDER: 'custom', JEV_BASE_URL: full, JEV_API_KEY: authenticated ? secret : '' });
  const client = createDecisionClient(config, http)!;
  const state = { surface: 'test' };
  expect(await client.decide(state, questions)).toEqual(answers());
  const [url, init] = http.mock.calls[0];
  expect(url).toBe(full);
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBe(authenticated ? 'Bearer ' + secret : null);
  expect(headers.get('content-type')).toBe('application/json');
  expect(JSON.parse(String(init?.body))).toEqual({ model: 'jev-latest', state, questions });
});

it('reports redacted transport, parsing and validation failures', async () => {
  const config = loadConfig({ ...bailian, JEV_TIMEOUT_MS: '5' });
  const bad = [
    new Response(secret, { status: 401 }), new Response(secret), Response.json({}),
    ...[{}, { ...answers(), impact: { type: 'noul', noul: 0 } }, answers('', 1, 0),
      answers('invalid'), answers(undefined, 1.1), answers(undefined, 0.99, -1),
    ].map(value => Response.json({ answers: value })),
  ];
  const failures: (typeof fetch)[] = [
    async () => { throw Error(secret); },
    async (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(Error(secret)))),
    ...bad.map(r => async () => r),
  ];
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const http of failures) {
      const failure = createDecisionClient(config, http)!.decide('state', questions);
      await expect(failure).rejects.toThrow(/^System One decision unavailable or invalid: ./);
      await expect(failure).rejects.not.toThrow(secret);
    }
    expect(logs.mock.calls.flat().join(' ')).not.toContain(secret);
  } finally { logs.mockRestore(); }
});

it('keeps upstream HTTP details in logs and exceptions while redacting credentials before truncation', async () => {
  const config = loadConfig({ ...bailian, GITLAB_TOKEN: 'pat/credential', DETENT_SECRET_EXTRA: 'private-value' });
  const raw = 'validation failed\n' + secret + ' pat%2Fcredential private-value ' + 'x'.repeat(350) + ' diagnostic-id ' + 'y'.repeat(1200);
  const http = async () => new Response(raw, { status: 403 });
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const gitlab = new GitLabClient(config, http);
    const jev = createDecisionClient(config, http)!;
    for (const [scope, request] of [
      ['gitlab', () => gitlab.getBotUser()], ['jev', () => jev.decide('state', questions)],
    ] as const) {
      const failure = request();
      await expect(failure).rejects.toThrow(/HTTP 403: validation failed \*\*\* \*\*\* \*\*\*/);
      await expect(failure).rejects.not.toThrow('diagnostic-id');
      if (scope === 'gitlab') await expect(failure).rejects.toMatchObject({ status: 403 });
      const lines = logs.mock.calls.flat().filter(line => line.startsWith('[detent:' + scope + ']'));
      expect(lines.some(line => line.includes('diagnostic-id'))).toBe(true);
      for (const line of lines) {
        expect(line.length).toBeLessThan(1030);
        expect(line).not.toMatch(/decision-secret|pat%2Fcredential|private-value|[\r\n]/);
      }
    }
    expect(logs.mock.calls.flat()).toContainEqual(expect.stringContaining('GET /user HTTP 403'));
    expect(await gitlab.hasApprovalPermission(1, 2)).toBe(false);
  } finally { logs.mockRestore(); }
});

it('retries a transient transport timeout once and preserves denial on persistent timeout', async () => {
  const timeout = new DOMException('Timed out', 'TimeoutError');
  const http = vi.fn<typeof fetch>().mockRejectedValueOnce(timeout).mockResolvedValueOnce(Response.json({ answers: answers() }));
  const client = createDecisionClient(loadConfig(bailian), http)!;
  expect(await client.decide('state', questions)).toEqual(answers());
  expect(http).toHaveBeenCalledTimes(2);
  http.mockClear().mockRejectedValue(timeout);
  await expect(client.decide('state', questions)).rejects.toThrow('System One decision unavailable');
  expect(http).toHaveBeenCalledTimes(2);
});

it('propagates caller cancellation and never retries a caller abort', async () => {
  const controller = new AbortController();
  const http = vi.fn<typeof fetch>(async (_url, init) => {
    const signal = init!.signal!;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () =>
      reject(Object.assign(Error('socket reset'), { code: 'ECONNRESET' })), { once: true }));
  });
  const client = createDecisionClient(loadConfig(bailian), http)!;
  const pending = client.decide('state', questions, controller.signal);
  controller.abort();
  expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await expect(pending).rejects.toThrow();
  await expect(client.decide('state', questions, controller.signal)).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(1);
});

it('retries a reset before response once and records only safe measurements', async () => {
  const reset = TypeError('fetch failed', { cause: Object.assign(Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  const http = vi.fn<typeof fetch>().mockRejectedValueOnce(reset).mockResolvedValueOnce(Response.json({ answers: answers() }));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const client = createDecisionClient(loadConfig(bailian), http)!;
    expect(await client.decide('unconfigured-command-secret', questions)).toEqual(answers());
    const metrics = (calls: unknown[][]) => calls.map(call => JSON.parse(String(call[0]).replace('[detent:jev] ', '')));
    expect(metrics(error.mock.calls)).toContainEqual(expect.objectContaining({
      event: 'retry', reason: 'socket_reset', attempt: 1, questions: 3, elapsedMs: expect.any(Number),
    }));
    expect(metrics(info.mock.calls)).toContainEqual(expect.objectContaining({
      event: 'success', attempts: 2, questions: 3, elapsedMs: expect.any(Number),
    }));
    expect(JSON.stringify([info.mock.calls, error.mock.calls])).not.toMatch(/unconfigured-command-secret|decision-secret/);
    http.mockClear().mockRejectedValue(reset);
    await expect(client.decide('state', questions)).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(2);
    http.mockClear().mockResolvedValue(new Response(new ReadableStream({ start(controller) { controller.error(reset); } })));
    await expect(client.decide('state', questions)).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(1);
  } finally { info.mockRestore(); error.mockRestore(); }
});
