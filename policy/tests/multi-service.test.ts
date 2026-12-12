import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { compileSop, runShadowReplay } from '../compile-sop.js';
import { readBaselines, readReleaseFacts } from '../gitlab-facts.js';
import {
  allowedProjectIds, createReleaseManifest, loadPolicy, manifestSha256, prodTargetForService,
  requireServiceBinding, resolveEffectiveSop, resolveServiceBinding, servicesForProject, stageForTarget,
  verifyRelease, type ServiceSource,
} from '../release.js';
import { externalKey, ReconcileLedger, runDeployment } from '../reconcile.js';

const checks = ['version', 'readiness', 'restarts'];
const pre = { tier: 'pre_prod', assets: ['test'], checks };
const prod = { tier: 'prod', requires: ['pre'], assets: ['live'], checks, lock_domain: 'shared/db' };
const targets = { pre, 'prod-cn': prod, 'prod-eu': { ...prod, assets: ['europe'] } };
const mono = { projectId: 7, pathWithNamespace: 'Team/App' };
function source(service: string): ServiceSource {
  return {
    project: 'team/app', project_id: 7, path_prefixes: ['apps/' + service],
    build: { job: 'build-' + service, artifact_path: 'build/' + service + '.json' },
  };
}
const sha = 'a'.repeat(40), base = 'b'.repeat(40), digest = 'sha256:' + 'c'.repeat(64);
const now = new Date('2026-01-10T04:00:00Z');
const proof = {
  sha, digest, green: true as const, job_id: 77, finished_at: now.toISOString(), url: 'https://example.org/jobs/77',
};
const facts = {
  protected_sha: sha, build: proof, staging: proof, expected_prod_base_sha: base,
  changed_paths: [] as string[], gitlab_freeze: false,
};
const request = {
  service: 'cart', projectId: 7, issueIid: 1, speakerId: 8, target_env: 'prod-cn',
  git_sha: sha, image_digest: digest, linked_issues: [],
};
let root: string;
function configure(services: Record<string, unknown>) {
  writeFileSync(join(root, 'policy/environments.yml'), stringify({ version: 2, services }, { aliasDuplicateObjects: false }));
  return loadPolicy(root);
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'detent-multi-'));
  for (const dir of ['policy', 'constitution', 'sop/blueprints']) cpSync(dir, join(root, dir), { recursive: true });
  mkdirSync(join(root, 'sop/services'));
  cpSync('sop/services/orders.sop.yml', join(root, 'sop/services/orders.sop.yml'));
  configure({
    cart: { sources: [source('cart')], targets },
    tax: { sources: [source('tax')], targets },
    store: { project_ids: [9], targets: { pre, prod } },
    portal: { projects: ['team/portal'], targets: { pre, prod } },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('parses the first configured outer allowlist strictly', () => {
  const legacy = { DETENT_ORDERS_PROJECT_IDS: '9' };
  const gitlab = { ...legacy, GITLAB_PROJECT_IDS: '7,8' };
  expect(allowedProjectIds(legacy)).toEqual([9]);
  expect(allowedProjectIds(gitlab)).toEqual([7, 8]);
  expect(allowedProjectIds({ ...gitlab, DETENT_PROJECT_IDS: '1' })).toEqual([1]);
  for (const value of [undefined, '', ' ', '0', '1,', 'x', '1.0', '-2', '1e2', '9007199254740992'])
    expect(() => allowedProjectIds({ DETENT_PROJECT_IDS: value })).toThrow('missing DETENT_PROJECT_IDS');
  expect(() => allowedProjectIds({ ...gitlab, DETENT_PROJECT_IDS: 'x' })).toThrow('missing DETENT_PROJECT_IDS');
});

it('requires an explicit tenant in a monorepo and applies both source selectors', () => {
  const policy = loadPolicy(root);
  expect(servicesForProject(policy, mono)).toEqual(['cart', 'tax']);
  expect(resolveServiceBinding(policy, mono)).toBeNull();
  expect(resolveServiceBinding(policy, { projectId: 9 })?.service).toBe('store');
  expect(resolveServiceBinding(policy, { projectId: 15, pathWithNamespace: 'TEAM/PORTAL' })).toMatchObject({
    service: 'portal', build: { job: 'build_and_attest', artifact_path: 'detent/build.json' },
  });
  for (const project of [{ projectId: 7 }, { ...mono, projectId: 8 }, { ...mono, pathWithNamespace: 'foo/app' }]) {
    expect(resolveServiceBinding(policy, project)).toBeNull();
    expect(() => requireServiceBinding(policy, project, 'cart')).toThrow('service_project_denied');
  }
  expect(() => resolveServiceBinding(policy, mono, 'missing')).toThrow('unknown_service');
  expect(requireServiceBinding(policy, mono, 'cart')).toMatchObject({
    source: source('cart'), build: source('cart').build, path_prefixes: ['apps/cart'],
  });
});

it('scopes build attestations and both sides of a rename to the selected service at one SHA', async () => {
  const policy = loadPolicy(root);
  let swap = false;
  const api = vi.fn().mockImplementation(async (path: string) => {
    if (path === '/projects/7') return { id: 7, default_branch: 'main', path_with_namespace: 'team/app' };
    if (path.includes('/branches/')) return { protected: true, commit: { id: sha } };
    if (path.includes('/merge_base')) return { id: sha };
    if (path.includes('/deployments?')) return [];
    if (path.includes('/compare?')) return { diffs: [
      { old_path: 'apps/cart/src/view.ts', new_path: 'apps/tax/db/migrations/file' },
      { old_path: 'apps/cartoon/x.sql', new_path: 'apps/cart/src/payment/card.ts' },
    ] };
    const cart = path === '/projects/7/jobs/1/artifacts/build/cart.json';
    if (!cart && path !== '/projects/7/jobs/2/artifacts/build/tax.json') throw Error(path);
    return { service: cart && !swap ? 'cart' : 'tax', git_sha: sha, image_digest: cart ? digest : 'sha256:' + '1'.repeat(64) };
  });
  const list = vi.fn().mockImplementation(async (path: string) => {
    if (path.includes('/pipelines?')) return [{ id: 10, ref: 'main', sha, source: 'push' }];
    if (path.endsWith('/freeze_periods')) return [];
    return ['cart', 'tax'].map((service, i) => ({
      id: i + 1, name: source(service).build!.job, status: 'success', ref: 'main',
      web_url: 'https://example.org/jobs/' + (i + 1), commit: { id: sha },
      pipeline: { id: 10 }, finished_at: now.toISOString(),
    }));
  });
  const read = (service: string) => readReleaseFacts({ api, list },
    { ...request, service, target_env: 'pre' }, false, { policy });
  const cart = await read('cart');
  expect(cart.build.job_id).toBe(1);
  expect(cart.changed_paths).toEqual(['apps/cart/src/payment/card.ts', 'apps/cart/src/view.ts']);
  const tax = await read('tax');
  expect(tax.build.job_id).toBe(2);
  expect(tax.changed_paths).toEqual(['apps/tax/db/migrations/file']);
  expect(tax.build.digest).not.toBe(cart.build.digest);
  swap = true;
  await expect(read('cart')).rejects.toThrow('missing_build');
  await expect(read('store')).rejects.toThrow('service_project_denied');
});

it('validates bindings, tier order, graph closure and cycles before releasing any service', () => {
  const bound = { projects: ['team/app'] };
  const dev = { ...pre, tier: 'dev' };
  for (const invalid of [
    { targets }, { sources: [{ build: {} }], targets }, { ...bound, targets: {} },
    { projects: ['*'], targets }, { ...bound, sop: 'sop/../missing.sop.yml', targets },
    ...[
      { prod }, { prod: { ...prod, requires: [] } }, { dev, prod: { ...prod, requires: ['dev'] } },
      { pre: { ...pre, requires: ['pre'] } },
      { pre: { ...pre, requires: ['qa'] }, qa: { ...pre, requires: ['pre'] } },
      { pre, dev: { ...dev, requires: ['pre'] } },
      { prod, pre, qa: { ...pre, requires: ['prod'] } },
      { 'qa/stage': pre }, { pre: { ...pre, evidence_ttl: '0h' } },
      ...['../escape', 'a/b/c/d', 'team/db.main', 'A/db', 'team/1db', 'a'.repeat(64)]
        .map((lock_domain) => ({ pre: { ...pre, lock_domain } })),
    ].map((targets) => ({ ...bound, targets })),
  ]) expect(() => configure({ cart: invalid })).toThrow();
  const policy = configure({ cart: { ...bound, targets: { pre, prod, region: { ...prod, requires: ['prod'] } } } });
  expect(prodTargetForService(policy.environments.services.cart)).toBe('prod');
  const approvers = join(root, 'policy/approvers.yml');
  writeFileSync(approvers, stringify({ ...policy.approvers, environments: {} }));
  expect(() => loadPolicy(root)).toThrow();
  writeFileSync(approvers, stringify({ ...policy.approvers, environments: {}, tiers: { prod: ['tech-lead'] } }));
  expect(loadPolicy(root).approvers.tiers?.prod).toEqual(['tech-lead']);
});

it('uses the effective blueprint and fails closed on explicit or existing invalid SOPs', () => {
  const policy = loadPolicy(root);
  const resolve = () => resolveEffectiveSop(root, 'cart', policy);
  const standard = 'sop/blueprints/standard-cd.sop.yml';
  const local = 'sop/services/cart.sop.yml';
  const file = join(root, local);
  expect(resolve()).toMatchObject({ path: standard, sop: { service: 'cart' } });
  expect(runShadowReplay(resolve().sop, undefined, root).passed).toBe(true);
  const contract = policy.environments.services.cart;
  contract.sop = 'sop/blueprints/missing.sop.yml';
  expect(resolve).toThrow();
  contract.sop = 'sop/services/orders.sop.yml';
  expect(resolve).toThrow('sop_service_mismatch');
  writeFileSync(file, 'invalid');
  contract.sop = local;
  expect(resolve).toThrow();
  delete contract.sop;
  expect(resolve).toThrow();
  rmSync(file);
  symlinkSync(join(root, standard), file);
  expect(resolve).toThrow();
  rmSync(file);
  writeFileSync(file, stringify({ apiVersion: 'detent.sop/v1', extends: standard, mode: 'shadow' }));
  expect(resolve()).toMatchObject({ path: local, sop: { service: 'cart' } });
  contract.sop = 'sop/blueprints/high-risk-cd.sop.yml';
  expect(resolve()).toMatchObject({ path: contract.sop, sop: { service: 'cart', risk: 'high' } });
  expect(() => compileSop(standard, { root, input: {
    projectId: 7, issueIid: 1, proposalNoteId: 1, manifest_sha256: 'a'.repeat(64),
  } })).toThrow('service_required');
});

it('selects jobs by tier, preserves regional baselines and shares GitLab and ledger locks', async () => {
  const policy = loadPolicy(root);
  const compile = (service: string, target?: string) => parse(compileSop('', { root, service, target }));
  const pre = compile('store', 'pre');
  expect(pre.variables).toMatchObject({
    DETENT_SOP_PATH: 'sop/blueprints/standard-cd.sop.yml', TARGET_SERVICE: 'store', TARGET_ENV: 'pre',
    DETENT_LOCK_DOMAIN: 'store/pre',
  });
  expect(pre.detent_staging_verify.environment).toMatchObject({ name: 'store/pre', deployment_tier: 'staging' });
  expect(pre.detent_prod_gate).toBeUndefined();
  for (const [service, env] of [['store', 'prod'], ['cart', 'prod-cn'], ['tax', 'prod-eu']]) {
    expect(compile(service, env).detent_prod_canary).toMatchObject({
      resource_group: 'deploy-shared/db', environment: { name: service + '/' + env, deployment_tier: 'production' },
    });
  }
  expect(compile('cart').variables.TARGET_ENV).toBe('prod-cn');
  expect(() => compile('cart', 'prod')).toThrow('unknown_target');
  const { sop } = resolveEffectiveSop(root, 'cart', policy);
  expect(stageForTarget(sop, 'prod-eu', policy).id).toBe('prod_canary');
  const api = vi.fn().mockImplementation(async (path: string) => {
    const name = new URL(path, 'https://example.org').searchParams.get('environment');
    return [{ environment: { name }, ref: 'main', status: 'success', sha: name === 'cart/prod-cn' ? base : sha }];
  });
  for (const [env, installed] of [['prod-cn', base], ['prod-eu', sha]]) {
    const result = await readBaselines({ api, list: vi.fn() }, 7, 'main', 'cart', env, sha, { targetTier: 'prod' });
    expect(result).toEqual({ expected_prod_base_sha: installed, target_baseline_sha: installed });
  }
  const m = createReleaseManifest(sop, policy, request, facts, now);
  expect(m).toMatchObject({ target_tier: 'prod', lock_domain: 'shared/db', staging: proof, pre_env_evidence: { pre: proof } });
  const ledger = new ReconcileLedger(':memory:');
  const submit = vi.fn();
  try {
    ledger.start(m, externalKey(m), 'previous');
    expect(ledger.pending('shared/db')?.key).toBe(externalKey(m));
    const other = createReleaseManifest(resolveEffectiveSop(root, 'tax').sop, policy,
      { ...request, service: 'tax', target_env: 'prod-eu' }, facts, now);
    await expect(runDeployment(other, 'new', ledger, {
      submit, lookup: vi.fn().mockResolvedValue('unknown'), observe: vi.fn(),
    }, { verifyBaseline: vi.fn(), rollbackAlert: vi.fn() })).rejects.toThrow('PENDING_RECONCILE');
    expect(submit).not.toHaveBeenCalled();
  } finally {
    ledger.close();
  }
});

it('requires every proof and uses the earliest deadline from targets and receipts', () => {
  const policy = configure({ cart: { project_ids: [7], targets: {
    pre: { ...pre, evidence_ttl: '3h' }, qa: pre, prod: { ...prod, requires: ['qa', 'pre'], evidence_ttl: '4h' },
  } } });
  const { sop } = resolveEffectiveSop(root, 'cart', policy);
  const create = (proofs: Record<string, typeof proof>) => createReleaseManifest(sop, policy,
    { ...request, target_env: 'prod' }, { ...facts, pre_env_evidence: proofs }, now);
  const qa = { ...proof, job_id: 45, finished_at: '2026-01-10T03:00:00Z' };
  const fresh = { ...proof, expires_at: '2026-01-10T05:00:00Z' };
  expect(create({ pre: proof, qa }).evidence_expires_at).toBe('2026-01-10T06:00:00.000Z');
  const m = create({ pre: fresh, qa });
  expect(m.staging).toEqual(qa);
  expect(Object.keys(m.pre_env_evidence!)).toEqual(['pre', 'qa']);
  expect(m.evidence_expires_at).toBe('2026-01-10T05:00:00.000Z');
  expect(() => create({ pre: proof })).toThrow('missing_staging_evidence');
  expect(() => create({ pre: proof, qa: { ...qa, sha: base } })).toThrow('staging_mismatch');
  expect(() => create({ pre: proof, qa: { ...qa, finished_at: '2026-01-10T05:00:00Z' } })).toThrow('evidence_expired');
});

it('keeps the staging alias from filling a missing proof with another pre-production job', () => {
  const policy = configure({ cart: { project_ids: [7], targets: {
    qa: pre, staging: pre, prod: { ...prod, requires: ['qa', 'staging'] },
  } } });
  const { sop } = resolveEffectiveSop(root, 'cart', policy);
  const incomplete = { ...facts, staging: proof, pre_env_evidence: { qa: proof } };
  expect(() => createReleaseManifest(sop, policy, { ...request, target_env: 'prod' }, incomplete, now))
    .toThrow('missing_staging_evidence');
});

it('checks both anchors even for a non-production release', () => {
  const policy = loadPolicy(root);
  const { sop } = resolveEffectiveSop(root, 'cart', policy);
  const f = { ...facts, target_baseline_sha: 'e'.repeat(40) };
  const m = createReleaseManifest(sop, policy, { ...request, target_env: 'pre' }, f, now);
  expect(m).toMatchObject({ expected_prod_base_sha: base, target_baseline_sha: f.target_baseline_sha,
    rollback_sha: f.target_baseline_sha, min_approvals: 0, rollout: [100] });
  for (const key of ['expected_prod_base_sha', 'target_baseline_sha'])
    expect(() => verifyRelease(sop, policy, m, manifestSha256(m), { ...f, [key]: sha }, [], now)).toThrow('baseline_drift');
});
