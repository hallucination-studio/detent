import { expect, it } from 'vitest';
import { evaluateCapabilityCheck, evaluateDeclarativePolicy, evaluateHubGovernance, tightenApprovalPolicy, verifyHubEvolution, loadHubRepository,
  type HubProjectSpec } from '../index.ts';
import { repository } from './hub-fixture.ts';

const input = { operation: 'promote', project: 'one', timestampIso: '2026-03-06T14:00:00Z' };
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
  const result = await evaluateCapabilityCheck(`export default async () => { ${body}; return {verdict:'pass'} }`, input);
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
    'adapters/ops/templates/check.json': JSON.stringify({ version: 1, resourceType: 'node', binding: 'ops',
      id: 'inspect', carrier: 'http', effect: 'read', reads: [{ id: 'job', operation: 'inspect', path: '/node' }] }),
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

it('stages scripts with mode 0400 inside the Lab read-only skill tree', async () => {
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
  expect(mode).toBe(0o400);
  expect(content).toBe('echo pinned');
});

it('evaluates declarative hub/policies rules alongside checks and only tightens', async () => {
  const rules = [
    {
      id: 'prod-guard',
      environments: ['prod'],
      minApprovers: 2,
      requiredApprovers: ['a', 'b'],
      delegation: 'deny' as const,
      allowedPaths: ['charts/**'],
      blockedPaths: ['charts/secrets.yaml'],
      timeWindows: [{ days: [5], startHourUtc: 12, endHourUtc: 20, effect: 'refuse' as const, reason: 'FRIDAY_FREEZE' }],
    },
    { id: 'wrap-window', timeWindows: [{ startHourUtc: 22, endHourUtc: 6, effect: 'require' as const, minApprovers: 3 }] },
  ];
  // Friday freeze window refuses
  expect(evaluateDeclarativePolicy(rules, {
    operation: 'deploy', project: 'svc', environment: 'prod', timestampIso: '2026-03-06T14:00:00Z',
    changedPaths: ['charts/values.yaml'],
  }).some(v => v.verdict === 'refuse' && v.reason === 'FRIDAY_FREEZE')).toBe(true);

  // Blocked path refuses
  expect(evaluateDeclarativePolicy(rules, {
    operation: 'deploy', project: 'svc', environment: 'prod', timestampIso: '2026-03-03T10:00:00Z',
    changedPaths: ['charts/secrets.yaml'],
  }).some(v => v.verdict === 'refuse' && v.reason === 'PATH_BLOCKED:prod-guard')).toBe(true);

  // Disallowed path refuses
  expect(evaluateDeclarativePolicy(rules, {
    operation: 'deploy', project: 'svc', environment: 'prod', timestampIso: '2026-03-03T10:00:00Z',
    changedPaths: ['src/app.ts'],
  }).some(v => v.verdict === 'refuse' && v.reason === 'PATH_NOT_ALLOWED:prod-guard')).toBe(true);

  // Combined governance enforces both declarative wrap-around rule and scripted check
  const res = await evaluateHubGovernance({
    rules,
    checks: [{ scope: 'svc', source: "export default () => ({ verdict: 'require', requiredApprovers: ['a', 'b', 'c'] })" }],
    matchScopes: ['svc'],
    evalInput: {
      operation: 'deploy', project: 'svc', environment: 'prod', timestampIso: '2026-03-03T23:00:00Z',
      changedPaths: ['charts/values.yaml'],
    },
    base: { eligibleApprovers: ['a', 'b', 'c'], minDistinctApprovers: 1 },
  });
  expect(res).toEqual({ allowed: false, reason: 'INSUFFICIENT_ELIGIBLE_APPROVERS', verdicts: expect.any(Array) });

  const allowed = await evaluateHubGovernance({
    rules: [rules[0]],
    checks: [{ scope: 'svc', source: "export default () => ({ verdict: 'pass' })" }],
    matchScopes: ['svc'],
    evalInput: {
      operation: 'deploy', project: 'svc', environment: 'prod', timestampIso: '2026-03-03T10:00:00Z',
      changedPaths: ['charts/values.yaml'],
    },
    base: { eligibleApprovers: ['a', 'b', 'c'], minDistinctApprovers: 1 },
  });
  expect(allowed).toMatchObject({ allowed: true, minApprovers: 2, eligibleApprovers: ['a', 'b'], requiresHuman: true });
});
