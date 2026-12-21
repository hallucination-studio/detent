import { adapterModule, moduleSource } from './adapter-fixture.ts';
import { expect, it } from 'vitest';
import { evaluateCapabilityCheck, evaluateHubGovernance, tightenApprovalPolicy, verifyHubEvolution, loadHubRepository,
  type HubProjectSpec } from '../index.ts';
import { repository } from './hub-fixture.ts';
import { adapterCapabilitiesSchema, deriveAdapterCapabilities } from '../adapters/schema.ts';

const input = { operation: 'promote', project: 'one', timestampIso: '2026-03-06T14:00:00Z' };
it('derives adapter guard semantics and clamps unsupported reconciliation claims', () => {
  const base = { id: 'sync', binding: 'svc', version: 1, carrier: 'http', resourceType: 'app', effect: 'write' };
  const derive = (hooks: string, fields = {}) => deriveAdapterCapabilities(adapterModule({ ...base, ...fields }, hooks));
  const read = 'export const reads = () => []; export const plan = () => ({});';
  const reconcile = 'export const reconcile = () => ({ state: "unknown" });';
  expect(derive('')).toEqual({ cas: 'none', idempotency: 'none', reconcilable: false });
  expect(derive(read + reconcile)).toEqual({ cas: 'precheck', idempotency: 'none', reconcilable: true });
  const capabilities = { cas: 'native', idempotency: 'request-key', reconcilable: true, rollbackAdapterId: 'svc.rollback' };
  expect(derive(read, { capabilities })).toEqual({ ...capabilities, reconcilable: false });
  expect(derive(reconcile, { capabilities })).toEqual(capabilities);
  expect(derive('export const verify = () => ({passed: true});', { effect: 'probe' }).reconcilable).toBe(true);
  expect(() => adapterCapabilitiesSchema.parse({ ...capabilities, extra: true })).toThrow();
});

it('requires a human for weak target capabilities even when delegation is allowed', async () => {
  const evaluate = (cas: 'none' | 'native', idempotency: 'none' | 'request-key', reconcilable: boolean) =>
    evaluateHubGovernance({ checks: [], matchScopes: [],
      evalInput: input, base: { eligibleApprovers: ['owner'], minDistinctApprovers: 1 },
      capabilities: { cas, idempotency, reconcilable } });
  for (const result of [await evaluate('native', 'request-key', false), await evaluate('none', 'none', true)])
    expect(result).toMatchObject({ allowed: true, requiresHuman: true, verdicts: expect.arrayContaining([
      { verdict: 'require', reason: 'WEAK_TARGET_CAPABILITY_REQUIRES_HUMAN' },
    ]) });
  for (const result of [await evaluate('native', 'none', true), await evaluate('none', 'request-key', true)])
    expect(result).toMatchObject({ allowed: true, requiresHuman: false });
});

it('runs pass, explicit refusal and Friday quorum checks with only the frozen input', async () => {
  const check = (body: string) => evaluateCapabilityCheck('export default (input) => (' + body + ')', input);
  expect(await check(`{ verdict: Object.isFrozen(input) ? 'pass' : 'refuse' }`)).toEqual({ verdict: 'pass' });
  expect(await check(`{ verdict: 'refuse', reason: 'FREEZE' }`)).toEqual({ verdict: 'refuse', reason: 'FREEZE' });
  expect(await check(`new Date(input.timestampIso).getUTCDay() === 5 ?
    { verdict: 'require', minDistinctApprovers: 2 } : { verdict: 'pass' }`))
    .toEqual({ verdict: 'require', minDistinctApprovers: 2 });
});

it.each(["await fetch('http://127.0.0.1:1')", "await import('node:fs')", "await import('node:child_process')",
  "await import('node:http')", "process.getBuiltinModule('fs')", "eval('1')", "new Function('return 1')",
  'while(true){}', 'return {verdict:"pass",unknown:1}', 'return {verdict:"require",minDistinctApprovers:0}',
  'return {verdict:"unrecognized"}', 'return {verdict:"pass",reason:"x".repeat(66000)}'])('fails closed on %s', async body => {
  const start = Date.now();
  const result = await evaluateCapabilityCheck(`export default async () => { ${body}; return {verdict:'pass'} }`, input, 300);
  expect(result).toEqual({ verdict: 'refuse', reason: 'CAPABILITY_CHECK_FAILED' });
  expect(Date.now() - start).toBeLessThan(1000);
});

it('only intersects eligibility, counts distinct identities, retains the strongest quorum and honors refusal', () => {
  const base = { eligibleApprovers: ['a', 'b', 'b', 'c'], minDistinctApprovers: 2 };
  expect(tightenApprovalPolicy(base, [{ verdict: 'require', minDistinctApprovers: 1, requiredApprovers: ['a', 'b', 'new'] }]))
    .toEqual({ allowed: true, requirement: { eligibleApprovers: ['a', 'b'], minDistinctApprovers: 2 } });
  expect(tightenApprovalPolicy(base, [{ verdict: 'require', requiredApprovers: ['b', 'new'] }]))
    .toEqual({ allowed: false, reason: 'INSUFFICIENT_ELIGIBLE_APPROVERS' });
  expect(tightenApprovalPolicy(base, [{ verdict: 'require', minDistinctApprovers: 3 }, { verdict: 'pass' }]))
    .toMatchObject({ allowed: true, requirement: { minDistinctApprovers: 3 } });
  expect(tightenApprovalPolicy(base, [{ verdict: 'refuse' }])).toEqual({ allowed: false, reason: 'POLICY_CHECK_REFUSED' });
});

const project = (id: string, ...owners: string[]): HubProjectSpec => ({ id, repositories: { app: { projectId: 3,
  defaultBranch: 'main' } }, owners: { project: owners }, environments: {}, resources: {}, httpSources: [] });
it('uses only bootstrap, prior project and prior root authorities, excluding bot and author', () => {
  const before = project('one', 'old', 'author', 'bot'), after = project('one', 'new');
  const base = { authorId: 'author', botId: 'bot', bootstrapOwners: ['boot'], nextHub: { hubProjects: [after] } };
  expect(verifyHubEvolution({ ...base, approverIds: ['new'] }).ok).toBe(false);
  expect(verifyHubEvolution({ ...base, approverIds: ['boot'] })).toEqual({ ok: true, effectiveApprovers: ['boot'] });
  const priorHub = { hubProjects: [before] };
  for (const approver of ['new', 'author', 'bot'])
    expect(verifyHubEvolution({ ...base, priorHub, approverIds: [approver] }).ok).toBe(false);
  expect(verifyHubEvolution({ ...base, priorHub, approverIds: ['new', 'old', 'old'] }))
    .toEqual({ ok: true, effectiveApprovers: ['old'] });
  const global = { ...base, priorHub: { ...priorHub, rootOwners: ['root'] },
    nextHub: { hubProjects: [after, project('two', 'owner')] } };
  expect(verifyHubEvolution({ ...global, approverIds: ['old'] }).ok).toBe(false);
  expect(verifyHubEvolution({ ...global, approverIds: ['old', 'root'] }).ok).toBe(true);
  expect(verifyHubEvolution({ ...global, nextHub: { hubProjects: [] }, approverIds: ['new'] }).ok).toBe(false);
});

it('loads pinned projects, SOP scripts, capability checks, templates and environment-bound HTTP reads', async () => {
  const repo = repository();
  const spec = { ...project('one', 'p'), httpSources: [{ name: 'metrics', baseUrl: 'https://metrics.example',
    paths: ['/data'], readTokenEnv: 'MON_READ_TOKEN', level: 'confidential', maxStalenessSeconds: 120 }] };
  const sha = repo.commit({
    'projects/one.yaml': JSON.stringify(spec),
    'skills/check/SKILL.md': '---\nname: check\ndescription: Verify changes\n---\nRead the result.',
    'skills/check/scripts/check.sh': 'echo ok',
    'policies/git/checks/freeze.mjs': "export default () => ({verdict:'pass'})",
    'adapters/ops/templates/check.mjs': moduleSource({ version: 1, resourceType: 'node', binding: 'ops',
      id: 'inspect', carrier: 'http', effect: 'read' },
      "export const reads = () => [{ id: 'job', operation: 'inspect', path: '/node' }]"),
  });
  const hub = loadHubRepository(repo.repo, sha, {}, { MON_READ_TOKEN: 'host-only' });
  expect(hub.hubProjects).toEqual([spec]);
  expect(hub.hubSkills[0].scripts).toEqual({ 'check.sh': 'echo ok' });
  expect(hub.hubChecks[0]).toMatchObject({ name: 'freeze', scope: 'git' });
  expect(await evaluateCapabilityCheck(hub.hubChecks[0].source, input)).toEqual({ verdict: 'pass' });
  expect(hub.hubAdapters).toHaveLength(1);
  expect(hub.sources.http?.[0].readToken).toBe('host-only');
  expect(JSON.stringify(hub.hubAdapters)).not.toContain('host-only');
});

it.each([['skills/one/scripts/x.sh', 'Bearer secret-credential'], ['policies/test/checks/one.mjs', 'glpat-secret'],
  ['policies/test/checks/one.mjs', 'x'.repeat(512 * 1024 + 1)], ['policies/test/cordis.patch.yml', '[]'],
  ['policies/test/plugin.js', 'export default {}'], ['policies/test/api.yml', 'readToken: raw']])
('rejects unsafe Hub entry %s', (path, raw) => {
  const repo = repository();
  const sha = repo.commit({ [path]: raw, 'skills/one/SKILL.md': '---\nname: one\ndescription: One\n---\nBody' });
  expect(() => loadHubRepository(repo.repo, sha)).toThrow();
});

it('stages scripts with mode 0500 inside the Lab read-only skill tree', async () => {
  const { statSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { openLab } = await import('../index.ts');
  const { identity } = await import('./fixture.ts');
  const repo = repository();
  repo.commit({ 'skills/check/SKILL.md': '---\nname: check\ndescription: Test\n---\nRead samples.',
    'skills/check/scripts/check.sh': 'echo pinned' });
  let mode = 0, content = '';
  await expect(openLab({ apiKey: 'test-key', sources: { git: { repo: repo.repo, level: 'internal' } },
    testDriver: { platform: 'darwin', prepareLaunch(spec) {
      const skills = spec.readonlyPaths.find(file => file.endsWith('/skills'))!;
      const script = join(skills, 'check/scripts/check.sh');
      mode = statSync(script).mode & 0o777;
      content = readFileSync(script, 'utf8');
      throw Error('END_BEFORE_LAUNCH');
    } } }, identity, async () => true)).rejects.toThrow('END_BEFORE_LAUNCH');
  expect(mode).toBe(0o500);
  expect(content).toBe('echo pinned');
});

it('applies scoped path, quorum and freeze checks monotonically in isolated modules', async () => {
  const checks = [
    { scope: 'other', source: "export default () => ({ verdict: 'refuse' })" },
    { scope: 'svc', source: `export default ({timestampIso, changedPaths, environment}) => {
      if (environment !== 'prod') return { verdict: 'pass' };
      if (changedPaths.some(p => !p.startsWith('charts/') || p === 'charts/secrets.yaml'))
        return { verdict: 'refuse', reason: 'PATH_DENIED' };
      const date = new Date(timestampIso), hour = date.getUTCHours();
      return date.getUTCDay() === 5 && hour >= 12 && hour < 20 ? { verdict: 'refuse', reason: 'FRIDAY_FREEZE' } :
        { verdict: 'require', requiredApprovers: ['a','b'], minDistinctApprovers: 2 };
    }` },
    { scope: 'global', source: `export default ({timestampIso}) => {
      const hour = new Date(timestampIso).getUTCHours();
      return hour >= 22 || hour < 6 ? { verdict: 'require', minDistinctApprovers: 3 } : { verdict: 'pass' };
    }` },
  ];
  const check = (timestampIso: string, path = 'charts/values.yaml') => evaluateHubGovernance({
    checks, matchScopes: ['global', 'svc'], evalInput: { ...input, environment: 'prod', timestampIso, changedPaths: [path] },
    base: { eligibleApprovers: ['a', 'b', 'c'], minDistinctApprovers: 1 },
  });
  expect(await check(input.timestampIso)).toMatchObject({ allowed: false, reason: 'FRIDAY_FREEZE' });
  const day = '2026-03-03T10:00:00Z';
  for (const path of ['charts/secrets.yaml', 'src/app.ts'])
    expect(await check(day, path)).toMatchObject({ allowed: false, reason: 'PATH_DENIED' });
  expect(await check('2026-03-03T23:00:00Z')).toMatchObject({ allowed: false, reason: 'INSUFFICIENT_ELIGIBLE_APPROVERS' });
  expect(await check(day)).toMatchObject({ allowed: true, minApprovers: 2, eligibleApprovers: ['a', 'b'], requiresHuman: true });
});

it('honors timeoutMs up to 5000ms and outputs larger than 64 KiB up to 2 MiB', async () => {
  const slowPass = 'export default () => { const end = Date.now() + 260; while (Date.now() < end) {} return { verdict: "pass" }; }';
  expect(await evaluateCapabilityCheck(slowPass, input, 1500)).toEqual({ verdict: 'pass' });
  const largeApprovers = 'export default () => ({ verdict: "require", requiredApprovers: Array.from({ length: 4000 }, (_, i) => "user-" + String(i).padStart(16, "0")) })';
  const largeResult = await evaluateCapabilityCheck(largeApprovers, input, 1500);
  expect(largeResult.verdict).toBe('require');
  expect(largeResult.requiredApprovers).toHaveLength(4000);
});
