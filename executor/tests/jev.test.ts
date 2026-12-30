import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import type { Grant, Preparation } from '../../clearinghouse/src/index.ts';
import { gatewayActionRequestSchema, hubGovernanceSchema, type GatewayCallMeta, type Partition } from '../contracts.ts';
import { RatchetGateway, type GatewayOptions } from '../gateway/engine.ts';
import { evaluateJevProposal, parseJevDecision, resolveJevConfig, type JevConfig, type JevDecision } from '../jev.ts';
import { resolveKeyring } from '../keyring/index.ts';
import { Seals } from '../seal.ts';

const host = { DEEPSEEK_API_KEY: 'host-key', DEEPSEEK_BASE_URL: 'https://model.example/anthropic/',
  DETENT_MODEL_NAME: 'host-model', DETENT_MODEL_PROVIDER: 'deepseek-official' };

it('resolves dedicated review settings first, with bounded timeouts and provider-specific defaults', () => {
  expect(resolveJevConfig(host)).toEqual({ provider: 'deepseek-official', apiKey: 'host-key',
    baseUrl: 'https://model.example/anthropic', model: 'host-model', timeoutMs: 20_000 });
  expect(resolveJevConfig({ ...host, DETENT_JEV_TOKEN: ' token ', DETENT_JEV_TIMEOUT_MS: '499' }))
    .toMatchObject({ apiKey: 'token', timeoutMs: 20_000 });
  expect(resolveJevConfig({ ...host, DETENT_JEV_TOKEN: 'token', DETENT_JEV_API_KEY: ' review-key ',
    DETENT_JEV_PROVIDER: 'openai-compatible', DETENT_JEV_MODEL: 'review', DETENT_JEV_TIMEOUT_MS: '300000' }))
    .toEqual({ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', apiKey: 'review-key',
      model: 'review', timeoutMs: 120_000 });
  expect(resolveJevConfig({ DETENT_JEV_TOKEN: 'token', DETENT_JEV_TIMEOUT_MS: '512.9' }))
    .toMatchObject({ model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/anthropic', timeoutMs: 512 });
});

it('disables review without credentials, when switched off or given an unsafe endpoint', () => {
  expect(resolveJevConfig({})).toBeUndefined();
  for (const value of ['false', '0']) expect(resolveJevConfig({ ...host, DETENT_JEV_ENABLED: value })).toBeUndefined();
  for (const base of ['https://host/?', 'https://host/#', 'invalid', 'file:///etc', 'https://a:b@host', 'http://host?q=1', 'https://host/#frag',
    'http://remote.example/v1', 'http://localhost.example/v1', 'http://127.0.0.1?q=1'])
    expect(resolveJevConfig({ ...host, DETENT_JEV_BASE_URL: base })).toBeUndefined();
  for (const base of ['http://127.0.0.1:8080/v1', 'http://localhost/v1', 'http://[::1]:8080/v1'])
    expect(resolveJevConfig({ ...host, DETENT_JEV_BASE_URL: base })?.baseUrl).toBe(base);
});

const allow: JevDecision = { risk: 'low', decision: 'allow' };
it('accepts exactly the six stock decision shapes, including optional denial reasons', () => {
  for (const verdict of [allow, { risk: 'medium', decision: 'allow' },
    ...['medium', 'high'].flatMap(risk => [{ risk, decision: 'deny' }, { risk, decision: 'deny', reason: 'scope' }])])
    expect(parseJevDecision(' \n' + JSON.stringify(verdict) + ' ')).toEqual(verdict);
});

it.each([
  'null', '[]', '{}', '{"risk":"low","decision":"deny"}', '{"risk":"high","decision":"allow"}',
  '{"risk":"low","decision":"allow","reason":"ok"}', '{"risk":"medium","decision":"deny","reason":42}',
  '{"risk":"medium","decision":"deny","extra":true}', 'Here is ' + JSON.stringify(allow),
  '```json\n' + JSON.stringify(allow) + '\n```', JSON.stringify(allow) + ' more',
  '{"risk":"low","risk":"high","decision":"allow"}', '{"risk":"high","risk":"low","decision":"allow"}',
  '{"risk":"low","decision":"deny","decis\\u0069on":"allow"}',
])('rejects non-protocol output %s', raw => {
  expect(() => parseJevDecision(raw)).toThrow('INVALID_JEV_DECISION');
});

const owner: Partition = { channel: 'gitlab', permissionDomain: 'ops', projectId: 7, topic: 'issue/1',
  threadScope: 'timeline', speakerId: '7', audience: 'restricted', internal: true };
const speakerRef = 'gitlab:7';
const reviewer = 'jev:' + speakerRef;
const post = { carrier: 'http', serviceId: 'api', method: 'POST', path: '/jobs' };
const keyring = resolveKeyring({ services: [
  { kind: 'http', id: 'api', origin: 'https://service.example', read: { kind: 'bearer', tokenEnv: 'READ' },
    write: { kind: 'bearer', tokenEnv: 'WRITE' } },
  { kind: 'http', id: 'repo-api', origin: 'https://git.example', write: { kind: 'bearer', tokenEnv: 'WRITE' } },
  { kind: 'git', id: 'git', origin: 'https://git.example', readTokenEnv: 'READ', writeTokenEnv: 'WRITE' },
] }, { READ: 'read-credential', WRITE: 'write-credential' });

function setup(ctx: TestContext, bootstrap = false, hubRepoIds: GatewayOptions['hubRepoIds'] | null = [8]) {
  const dir = mkdtempSync(join(tmpdir(), 'detent-jev-'));
  ctx.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const signingKey = 'test-signing-key'.repeat(3);
  const governance = hubGovernanceSchema.parse({
    projects: { app: { repos: [7], owners: [speakerRef, 'gitlab:9'],
      environments: { prod: { owners: ['gitlab:9'] }, dual: { owners: [speakerRef, 'gitlab:9'], minApprovers: 2 } } } },
    autoApprove: [{ kind: 'http_rule', project: 'app', id: 'limited', method: 'POST', serviceId: 'api', pathPrefix: '/jobs' }],
  });
  let epoch = 1;
  let grant: Grant, preparation: Preparation;
  const issueGrant = vi.fn(async (value: Grant) => { grant = value; });
  const markMayHaveApplied = vi.fn(async () => {});
  const ledger: GatewayOptions['ledger'] = {
    assertAvailable() {}, issueGrant, async getGrant() { return { ...grant, revoked: false }; },
    async getAttempt() { return undefined; }, async activeAttempt() { return undefined; },
    async reserveAndAcquireEpoch(binding, attempt) {
      preparation = { ...binding, ...attempt!, fencingEpoch: 1 };
      return 1;
    },
    markMayHaveApplied, async markAborted() {}, async latestReceipt() { return undefined; },
    async settleAttempt(settlement) {
      return { ...grant, ...preparation, ...settlement, seq: 1, signature: 'signed' };
    },
  };
  const budget = vi.fn(() => true);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ revision: 1 }));
  const seals = new Seals(dir, signingKey);
  const registry = new Map(keyring);
  const gateway = new RatchetGateway({ signingKey, keyring: registry, seals, ledger, fetch, ...(hubRepoIds && { hubRepoIds }),
    deferAutoApprove: true, onAutoApproveBudget: budget, authority: async () => { throw Error('NO_HUMAN_VOTE'); },
    killSwitch: { assertNotHeld: () => epoch },
    currentHub: () => ({ revision: 'a'.repeat(40), rootOwners: ['root'], fileCount: 1, isBootstrap: bootstrap, governance }),
  });
  async function propose(request: object = post, meta: GatewayCallMeta = {}, channel = owner.channel) {
    const result = await gateway.dispatch({ ...owner, channel }, 'session', gatewayActionRequestSchema.parse(request), meta);
    if (result.outcome !== 'gated') throw Error(JSON.stringify(result));
    return result.proposal;
  }
  return { gateway, registry, propose, issueGrant, markMayHaveApplied, fetch, seals, budget, advance: () => epoch++ };
}

it('issues a single-use policy grant and commits exactly once through the real gateway', async ctx => {
  const f = setup(ctx);
  const p = await f.propose();
  const id = await f.gateway.authorizeAutoReview(p.id, reviewer);
  expect(f.budget).toHaveBeenCalledExactlyOnceWith(p);
  expect(f.issueGrant).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ grantId: id, issueRef: p.id,
    singleUse: true, grantedBudget: 1, approverId: reviewer, authorization: 'policy', resourceScope: p.resourceScope }));
  expect(await f.seals.getAsync(p.id + '.vote')).toMatchObject({ policyRef: 'jev/auto-review', approver: reviewer });
  await expect(f.gateway.authorizeAutoReview(p.id, reviewer)).rejects.toThrow('POLICY_NOT_DELEGATED');
  const result = await f.gateway.commit(p.id, id);
  expect(result).toMatchObject({ status: 'confirmed', proposalId: p.id });
  expect(await f.gateway.commit(p.id, id)).toEqual(result);
  expect(f.markMayHaveApplied).toHaveBeenCalledBefore(f.fetch);
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.issueGrant).toHaveBeenCalledOnce();
});

it('requires a JEV principal eligible for the exact project or environment before consuming a budget', async ctx => {
  const f = setup(ctx);
  const project = await f.propose();
  expect(project.eligibleApprovers).toContain(speakerRef);
  for (const name of [speakerRef, 'jev:', 'jev:gitlab:other', 'other:' + speakerRef])
    await expect(f.gateway.authorizeAutoReview(project.id, name)).rejects.toThrow('POLICY_NOT_DELEGATED');
  const prod = await f.propose(post, { environment: 'prod' });
  expect(prod.eligibleApprovers).toEqual(['gitlab:9']);
  await expect(f.gateway.authorizeAutoReview(prod.id, reviewer)).rejects.toThrow('POLICY_NOT_DELEGATED');
  expect(f.budget).not.toHaveBeenCalled();
  expect(f.issueGrant).not.toHaveBeenCalled();
  await f.gateway.authorizeAutoReview(prod.id, 'jev:gitlab:9');
  expect(f.issueGrant).toHaveBeenCalledOnce();
});

it('excludes bootstrap, hub Git and HTTP targets, multiple approvers, delegation and unattended sources', async ctx => {
  const bootstrap = setup(ctx, true);
  const initial = await bootstrap.propose();
  await expect(bootstrap.gateway.authorizeAutoReview(initial.id, reviewer)).rejects.toThrow('POLICY_NOT_DELEGATED');
  expect(bootstrap.issueGrant).not.toHaveBeenCalled();
  const f = setup(ctx);
  const multi = await f.propose(post, { environment: 'dual' });
  expect(multi.minApprovers).toBe(2);
  const policy = await f.propose(post, { precheck: { carrier: 'http', serviceId: 'api', path: '/version', jsonPointer: '/revision' } });
  expect(policy.autoApproveRuleId).toBe('limited');
  const git = await f.propose({ carrier: 'git', serviceId: 'git', repo: 8, action: 'merge_mr',
    mrIid: 1, expectedSourceSha: 'a'.repeat(40) });
  const http = await f.propose({ ...post, serviceId: 'repo-api', path: '/jobs' });
  const plan = await f.propose({ carrier: 'plan', serviceId: 'plan', plan: '# Update' });
  for (const p of [multi, policy, git, http, plan, await f.propose(post, {}, 'webhook'), await f.propose(post, {}, 'schedule')])
    await expect(f.gateway.authorizeAutoReview(p.id, reviewer)).rejects.toThrow('POLICY_NOT_DELEGATED');
  expect(f.budget).not.toHaveBeenCalled();
  expect(f.issueGrant).not.toHaveBeenCalled();
});

it.for([[8, 'team%2Fhub'], ['team/hub', '8'], [8, 'team%2Fapp']] as const)(
  'excludes every HTTP route on a Git origin with hub %s, including target %s', async ([hub, target], ctx) => {
    const f = setup(ctx, false, [hub]);
    const p = await f.propose({ ...post, serviceId: 'repo-api', path: '/api/v4/projects/' + target + '/hooks' });
    await expect(f.gateway.authorizeAutoReview(p.id, reviewer)).rejects.toThrow('POLICY_NOT_DELEGATED');
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.issueGrant).not.toHaveBeenCalled();
    expect(f.budget).not.toHaveBeenCalled();
  });

it.for(['/api/v4/projects/8/hooks', '/api/v4/projects/team%2Fhub/hooks'])(
  'authorizes a distinct HTTP origin independently of route text %s', async (path, ctx) => {
    const f = setup(ctx);
    const p = await f.propose({ ...post, path });
    const grant = await f.gateway.authorizeAutoReview(p.id, reviewer);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await f.gateway.commit(p.id, grant)).toMatchObject({ status: 'confirmed' });
    expect(f.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST']);
  });

it.for([null, []] as const)('rejects HTTP on a shared Git origin without hub IDs (%j)', async (ids, ctx) => {
  const f = setup(ctx, false, ids);
  const p = await f.propose({ ...post, serviceId: 'repo-api' });
  await expect(f.gateway.authorizeAutoReview(p.id, reviewer)).rejects.toThrow('POLICY_NOT_DELEGATED');
  expect(f.issueGrant).not.toHaveBeenCalled();
  expect(f.budget).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});

it('rechecks the current Git origins before sending an authorized HTTP request', async ctx => {
  const f = setup(ctx);
  const p = await f.propose();
  const grant = await f.gateway.authorizeAutoReview(p.id, reviewer);
  const git = f.registry.get('git');
  if (git?.kind !== 'git') throw Error('MISSING_SERVICE');
  f.registry.set('mirror', { ...git, id: 'mirror', origin: 'https://service.example:443' });
  expect(await f.gateway.commit(p.id, grant)).toMatchObject({ status: 'stale' });
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.markMayHaveApplied).not.toHaveBeenCalled();
});

it('refuses stale protection epochs and exhausted budgets before issuing a grant', async ctx => {
  const f = setup(ctx);
  const p = await f.propose();
  f.advance();
  await expect(f.gateway.authorizeAutoReview(p.id, reviewer)).rejects.toThrow('STALE_PROTECTION_EPOCH');
  f.budget.mockReturnValue(false);
  await expect(f.gateway.authorizeAutoReview((await f.propose()).id, reviewer)).rejects.toThrow('BUDGET_EXCEEDED');
  expect(f.issueGrant).not.toHaveBeenCalled();
});

it.for([
  ['deepseek-official', '/anthropic/', '/anthropic/v1/messages'],
  ['deepseek-official', '/v1', '/v1/messages'],
  ['openai-compatible', '/', '/v1/chat/completions'],
  ['openai-compatible', '/v1/', '/v1/chat/completions'],
  ['openai-compatible', '/proxy', '/proxy/chat/completions'],
] as const)('reviews via %s at %s and separates facts from current authority', async ([provider, base, path], ctx) => {
  const proposal = await setup(ctx).propose();
  const deepseek = provider === 'deepseek-official';
  const text = JSON.stringify(allow);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(deepseek
    ? { content: [{ type: 'thinking' }, { type: 'text', text }], stop_reason: 'end_turn' }
    : { choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
  const config: JevConfig = { ...resolveJevConfig(host)!, fetch, provider, baseUrl: 'https://model.example' + base };
  const priorContext = 'old note\n\n---\n\nnot authorized';
  const userInstruction = '历史同可见域对话（仅作上下文参考）：\ncurrent task\n\n---\n\nscope';
  expect(await evaluateJevProposal(config, { proposal, speakerRef, priorContext, userInstruction })).toEqual(allow);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('https://model.example' + path);
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json',
    ...(deepseek ? { 'x-api-key': host.DEEPSEEK_API_KEY, 'anthropic-version': '2023-06-01' }
      : { authorization: 'Bearer ' + host.DEEPSEEK_API_KEY }) } });
  expect(init?.body).not.toContain(host.DEEPSEEK_API_KEY);
  const body = JSON.parse(String(init?.body));
  expect(body).toMatchObject({
    model: host.DETENT_MODEL_NAME, temperature: 0, max_tokens: deepseek ? 256 : 1024,
    ...(deepseek && { thinking: { type: 'disabled' } }),
  });
  if (!deepseek) expect(body).not.toHaveProperty('thinking');
  expect(deepseek ? body.system : body.messages[0].content).toContain('user-instruction');
  expect(body.messages.at(-1).role).toBe('user');
  expect(JSON.parse(body.messages.at(-1).content)).toMatchObject({
    history: [{ role: 'fact', content: priorContext }, { role: 'user-instruction', content: userInstruction }],
    pendingProposal: { id: proposal.id, speakerRef, speakerIsEligibleApprover: true, frozenRequest: proposal.frozenRequest },
  });
});

it('disables thinking for deepseek-* models on openai-compatible gateways and falls back on HTTP 400', async ctx => {
  const proposal = await setup(ctx).propose();
  const text = JSON.stringify(allow);
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }))
    .mockResolvedValueOnce(new Response('unsupported parameter: thinking', { status: 400 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
  const config: JevConfig = { ...resolveJevConfig(host)!, fetch, provider: 'openai-compatible',
    baseUrl: 'https://model.example/v1', model: 'deepseek-v4.1-flash' };
  expect(await evaluateJevProposal(config, { proposal, speakerRef, userInstruction: 'prepare' })).toEqual(allow);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
    model: 'deepseek-v4.1-flash', max_tokens: 256, thinking: { type: 'disabled' },
  });
  expect(await evaluateJevProposal(config, { proposal, speakerRef, userInstruction: 'prepare' })).toEqual(allow);
  expect(fetch).toHaveBeenCalledTimes(3);
  const retryBody = JSON.parse(String(fetch.mock.calls[2][1]?.body));
  expect(retryBody).toMatchObject({ model: 'deepseek-v4.1-flash', max_tokens: 1024 });
  expect(retryBody).not.toHaveProperty('thinking');
});

it('never sends a frozen request containing credentials to the review endpoint', async ctx => {
  const base = await setup(ctx).propose();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const config = { ...resolveJevConfig(host)!, fetch, secrets: ['opaque-credential'] };
  for (const sensitive of [
    { body: { nested: [{ password: 'private' }] } }, { headers: { Authorization: 'Basic private' } },
    ...['glpat-private', 'sk-private', 'Bearer private', 'https://user:pass@example.com/',
      '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----', config.apiKey, 'opaque-credential']
      .map(value => ({ body: { value } })),
  ]) {
    const frozenRequest = gatewayActionRequestSchema.parse({ ...post, ...sensitive });
    const proposal = { ...base, frozenRequest };
    expect(await evaluateJevProposal(config, { proposal, speakerRef, userInstruction: 'rotate' })).toBeUndefined();
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('redacts summary, facts and verified instructions without altering the proposed action', async ctx => {
  const proposal = { ...await setup(ctx).propose(), summary: 'rotate sk-secret opaque-credential' };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ content: [{ type: 'text', text: JSON.stringify(allow) }] }));
  const config = { ...resolveJevConfig(host)!, fetch, secrets: ['opaque-credential'] };
  expect(await evaluateJevProposal(config, { proposal, speakerRef, userInstruction: 'prepare ' + config.apiKey,
    priorContext: 'old glpat-private' })).toEqual(allow);
  const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
  expect(JSON.parse(body.messages[0].content)).toMatchObject({
    history: [{ role: 'fact', content: 'old [redacted]' }, { role: 'user-instruction', content: 'prepare [redacted]' }],
    pendingProposal: { summary: 'rotate [redacted] [redacted]', frozenRequest: proposal.frozenRequest },
  });
});

it('fails closed on HTTP failure, malformed output, timeout and caller cancellation', async ctx => {
  const input = { proposal: await setup(ctx).propose(), speakerRef, userInstruction: 'prepare' };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response('unavailable', { status: 500 }))
    .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'allow' }] }))
    .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: [JSON.stringify(allow)] }] }))
    .mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }));
  const config = { ...resolveJevConfig(host)!, fetch, timeoutMs: 20 };
  for (let i = 0; i < 4; i++) expect(await evaluateJevProposal(config, input)).toBeUndefined();
  expect(await evaluateJevProposal(config, input, AbortSignal.abort())).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('inherits a model only within the same provider and requires a compatible model name', () => {
  const compat = { ...host, DETENT_JEV_PROVIDER: 'openai-compatible' };
  expect(resolveJevConfig(compat)).toBeUndefined();
  expect(resolveJevConfig({ ...compat, DETENT_JEV_MODEL: 'explicit' })?.model).toBe('explicit');
  const matching = { ...compat, DETENT_MODEL_PROVIDER: 'openai-compatible' };
  expect(resolveJevConfig(matching)?.model).toBe('host-model');
  expect(resolveJevConfig({ ...matching, DETENT_MODEL_NAME: ' ' })).toBeUndefined();
  expect(resolveJevConfig({ ...matching, DETENT_JEV_PROVIDER: 'deepseek-official' })?.model).toBe('deepseek-flash');
});

it('limits both declared and streamed JEV response bodies and accepts exactly 65536 bytes', async ctx => {
  const input = { proposal: await setup(ctx).propose(), userInstruction: 'release', speakerRef };
  const text = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(allow) }] }).padEnd(65536);
  const cancel = vi.fn();
  const oversized = (length: string) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(text));
      controller.enqueue(Buffer.from(' '));
    }, cancel,
  }), { headers: { 'content-length': length } });
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(oversized('65537')).mockResolvedValueOnce(oversized('1'))
    .mockResolvedValueOnce(new Response(text));
  const config = { ...resolveJevConfig(host)!, fetch };
  for (let i = 1; i <= 2; i++) {
    expect(await evaluateJevProposal(config, input)).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(i);
  }
  expect(await evaluateJevProposal(config, input)).toEqual(allow);
});

it('refuses noncanonical or credential-bearing base64 in every supported attachment before fetch', async ctx => {
  const base = await setup(ctx).propose();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ content: [{ type: 'text', text: JSON.stringify(allow) }] }));
  const config = { ...resolveJevConfig(host)!, fetch, secrets: ['clé-opaque'] };
  const clean = Buffer.from('hello').toString('base64');
  for (const content of ['??', 'Zh==', clean + '\n', Buffer.from('glpat-credential').toString('base64'),
    Buffer.from('clé-opaque').toString('base64'), Buffer.from('clé-opaque', 'latin1').toString('base64'), clean]) {
    const file = { path: 'a', content, encoding: 'base64' };
    for (const request of [
      { carrier: 'git', serviceId: 'git', action: 'push_files', repo: 7, branch: 'dev', baseSha: 'a'.repeat(40),
        commitMessage: 'update', changes: [{ path: 'b', content: null }, file] },
      { carrier: 'cli', serviceId: 'cli', args: ['apply'], bundle: [file] },
      { ...post, multipart: [{ name: 'payload', base64: content }] },
    ]) {
      const frozenRequest = gatewayActionRequestSchema.parse(request);
      const proposal = { ...base, frozenRequest, carrier: frozenRequest.carrier };
      expect(await evaluateJevProposal(config, { proposal, userInstruction: 'prepare', speakerRef }))
        .toEqual(content === clean ? allow : undefined);
    }
  }
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const part of [{ name: 'password', value: 'private-value' }, { name: 'apiKey', base64: clean }]) {
    const frozenRequest = gatewayActionRequestSchema.parse({ ...post, multipart: [part] });
    const proposal = { ...base, frozenRequest, carrier: frozenRequest.carrier };
    expect(await evaluateJevProposal(config, { proposal, userInstruction: 'prepare', speakerRef })).toBeUndefined();
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});
