import { expect, it, vi } from 'vitest';
import { signPromotionReceipt, verifyPromotionReceipt, type PromotionReceipt } from '../evidence.js';
import { readCommitEvidence, readDependencyReceipts, readPromotionReceipt, readReleaseFacts } from '../gitlab-facts.js';
import { createReleaseManifest, dependencyReceipt, loadPolicy, resolveEffectiveSop } from '../release.js';

const key = 'fixture-attestation';
const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const digest = 'sha256:' + 'c'.repeat(64);
const now = new Date('2026-01-10T04:00:00Z');
const expected = {
  sourceProjectId: 7, sourceDefaultBranch: 'main', service: 'orders', targetEnv: 'staging',
  tier: 'pre_prod' as const, gitSha: sha, artifactDigest: digest, ciProjectId: 8, jobId: 14,
};
const lookup = { ...expected, attestationKey: key, now };
const receipt = signPromotionReceipt({
  version: 1, source_project_id: 7, service: 'orders', target_env: 'staging', tier: 'pre_prod',
  git_sha: sha, artifact_digest: digest, build_job_id: 11, ci_project_id: 8, pipeline_id: 31,
  job_id: 14, manifest_sha256: 'e'.repeat(64), outcome: 'SUCCEEDED',
  verified_at: now.toISOString(), expires_at: '2026-01-10T07:00:00.000Z',
}, key);
const url = 'https://gitlab.example/team/detent/-/jobs/14';
const job = { id: 14, status: 'success', ref: 'stable', web_url: url };
const ciDeployment = { status: 'success', environment: { name: 'orders/staging' }, ref: 'stable', deployable: job };
const request = {
  projectId: 7, service: 'orders', issueIid: 12, speakerId: 2, git_sha: sha, image_digest: digest,
  target_env: 'prod', linked_issues: [],
};
function fixture(options: {
  source?: string | null; protected?: boolean; ci?: object | null; receipt?: PromotionReceipt | null; legacy?: boolean;
  newerStatus?: string; ciHistory?: 'malformed' | 'unavailable';
} = {}) {
  const api = vi.fn().mockImplementation(async (path: string) => {
    const u = new URL(path, 'https://gitlab.example');
    const name = u.searchParams.get('environment');
    if (path === '/projects/7') return { id: 7, default_branch: 'main', path_with_namespace: 'team/orders' };
    if (path === '/projects/8') return { id: 8, default_branch: 'stable' };
    if (path === '/projects/7/repository/branches/main') return { protected: true, commit: { id: sha } };
    if (path === '/projects/8/repository/branches/stable') return { protected: options.protected ?? true };
    if (path.startsWith('/projects/7/repository/merge_base?')) return { id: sha };
    if (path === '/projects/7/repository/compare?from=' + base + '&to=' + sha + '&straight=true')
      return { diffs: [] };
    if (path === '/projects/7/jobs/11/artifacts/detent/build.json')
      return { service: 'orders', git_sha: sha, image_digest: digest };
    if (path === '/projects/7/jobs/12/artifacts/detent/staging.json' && options.legacy)
      return { service: 'orders', git_sha: sha, image_digest: digest, green: true, environment: 'staging' };
    if (u.pathname === '/projects/7/deployments') {
      if (name === 'orders/staging' && options.source === null) return [];
      return [{ status: 'success', ref: 'main', environment: { name },
        sha: name === 'orders/prod' ? base : options.source ?? sha }];
    }
    if (u.pathname === '/projects/8/deployments' && name === 'orders/staging') {
      if (options.ciHistory === 'malformed') return { length: 0 };
      if (options.ciHistory === 'unavailable') throw Error('GitLab HTTP 404');
      if (options.newerStatus) {
        const history = [
          { ...ciDeployment, id: 2, sha, status: options.newerStatus, deployable: { ...job, id: 15 } },
          { ...ciDeployment, id: 1, sha },
        ];
        const status = u.searchParams.get('status');
        return history.filter((d) => !status || d.status === status).slice(0, 1);
      }
      return options.ci === null ? [] : [options.ci ?? ciDeployment];
    }
    if (path === '/projects/8/jobs/14/artifacts/detent-evidence/receipt.json') {
      if (options.receipt === null) throw Error('GitLab HTTP 404');
      return options.receipt ?? receipt;
    }
    throw Error(path);
  });
  const list = vi.fn().mockImplementation(async (path: string) => {
    if (path.includes('/pipelines?')) return [{ id: 10, ref: 'main', sha, source: 'push' }];
    if (path.endsWith('/freeze_periods')) return [];
    if (!path.includes('/pipelines/10/jobs?')) throw Error(path);
    return (options.legacy ? ['build_and_attest', 'staging_verify'] : ['build_and_attest']).map((name, i) => ({
      name, id: 11 + i, ref: 'main', commit: { id: sha }, status: 'success', pipeline: { id: 10 },
      finished_at: now.toISOString(), web_url: 'https://gitlab.example/team/orders/-/jobs/' + (11 + i),
    }));
  });
  return { api, list };
}

it('authenticates the exact identity, canonical payload, terminal outcome and half-open validity window', () => {
  const verify = (raw: unknown) => verifyPromotionReceipt(raw, expected, { key, now });
  expect(verify(receipt)).toEqual(receipt);
  expect(() => verify({ ...receipt, extra: 1 })).toThrow();
  expect(() => verify({ ...receipt, pipeline_id: 99 })).toThrow('receipt_signature_mismatch');
  for (const outcome of ['ROLLED_BACK', 'FAILED'] as const) {
    const { signature, ...payload } = receipt;
    expect(() => verify(signPromotionReceipt({ ...payload, outcome }, key))).toThrow('receipt_not_succeeded');
  }
  for (const change of [{ source_project_id: 1 }, { service: 'other' }, { target_env: 'qa' }, { tier: 'dev' },
    { git_sha: base }, { artifact_digest: 'sha256:' + '0'.repeat(64) }, { ci_project_id: 1 }, { job_id: 2 }])
    expect(() => verify({ ...receipt, ...change })).toThrow('receipt_mismatch');
  for (const time of [now.getTime() - 1, Date.parse(receipt.expires_at)])
    expect(() => verifyPromotionReceipt(receipt, expected, { now: new Date(time) })).toThrow('receipt_expired');
});

it('accepts protected Detent verification without a source smoke job and prefers it when both exist', async () => {
  const policy = loadPolicy();
  for (const legacy of [false, true]) {
    const gl = fixture({ legacy });
    const evidence = await readPromotionReceipt(gl, lookup);
    expect(evidence).toEqual({
      sha, digest, green: true, job_id: 14, url, finished_at: receipt.verified_at, expires_at: receipt.expires_at,
    });
    expect(gl.api.mock.calls.map(([path]) => path)).toEqual([
      '/projects/8/deployments?environment=orders%2Fstaging&order_by=id&sort=desc&per_page=1',
      '/projects/8',
      '/projects/8/repository/branches/stable',
      '/projects/8/jobs/14/artifacts/detent-evidence/receipt.json',
      '/projects/7/deployments?environment=orders%2Fstaging&status=success&order_by=id&sort=desc&per_page=1',
    ]);
    const facts = await readReleaseFacts(gl, request, false, { policy, ciProjectId: 8, attestationKey: key, now });
    expect(facts).toMatchObject({ staging: evidence, pre_env_evidence: { staging: evidence } });
    const m = createReleaseManifest(resolveEffectiveSop(process.cwd(), 'orders').sop, policy, request, facts, now);
    expect(m).toMatchObject({ staging: evidence, pre_env_evidence: { staging: evidence }, evidence_expires_at: receipt.expires_at });
    expect(gl.api).not.toHaveBeenCalledWith('/projects/7/jobs/12/artifacts/detent/staging.json');
  }
});

it('keeps invalid evidence out of the manifest even when the source has a green legacy job', async () => {
  const policy = loadPolicy();
  const { sop } = resolveEffectiveSop(process.cwd(), 'orders');
  const { signature, ...payload } = receipt;
  const invalid = [
    { ciHistory: 'malformed' as const }, { ciHistory: 'unavailable' as const },
    { receipt: signPromotionReceipt({ ...payload, outcome: 'ROLLED_BACK' }, key) },
    { receipt: signPromotionReceipt({ ...payload, outcome: 'FAILED' }, key) },
    { receipt: { ...receipt, signature: '0'.repeat(64) } },
    { receipt: { ...receipt, expires_at: now.toISOString() } },
    { receipt: { ...receipt, source_project_id: 8 } },
    { receipt: null }, { source: base }, { protected: false },
    ...[{ ref: 'topic' }, { status: 'failed' }, { environment: { name: 'other/staging' } },
      { deployable: null }, { deployable: { ...job, status: 'failed' } }, { deployable: { ...job, ref: 'topic' } },
      { deployable: { ...job, web_url: 'bad' } }].map((d) => ({ ci: { ...ciDeployment, ...d } })),
  ];
  for (const options of invalid) {
    const gl = fixture({ ...options, legacy: true });
    expect(await readPromotionReceipt(gl, lookup)).toBeNull();
    const facts = await readReleaseFacts(gl, request, false, { policy, ciProjectId: 8, attestationKey: key, now });
    expect(facts.staging).toBeNull();
    expect(facts.pre_env_evidence).toBeUndefined();
    expect(() => createReleaseManifest(sop, policy, request, facts, now)).toThrow('missing_staging_evidence');
  }
});

it.each(['failed', 'canceled', 'running'])(
  'vetoes older success and legacy smoke evidence when the newest same-SHA deployment is %s',
  async (newerStatus) => {
    const gl = fixture({ newerStatus, legacy: true });
    const result = await readCommitEvidence(gl, 7, 'main', 'orders', sha, true, {
      ciProjectId: 8, attestationKey: key, now,
    });
    const queries = gl.api.mock.calls.map(([path]) => new URL(path, 'https://gitlab.example'));
    const ci = queries.find((u) => u.pathname === '/projects/8/deployments')!;
    expect(ci.searchParams.get('status')).toBeNull();
    expect(Object.fromEntries(ci.searchParams)).toEqual({
      environment: 'orders/staging', order_by: 'id', sort: 'desc', per_page: '1',
    });
    expect(queries.some((u) => u.pathname === '/projects/7/deployments')).toBe(false);
    expect(gl.api).not.toHaveBeenCalledWith('/projects/8');
    expect(result.build).toMatchObject({ digest, sha, job_id: 11 });
    expect(result.staging).toBeNull();
    expect(result.pre_env_evidence).toEqual({});
    expect(gl.api).not.toHaveBeenCalledWith('/projects/8/jobs/14/artifacts/detent-evidence/receipt.json');
    expect(gl.api).not.toHaveBeenCalledWith('/projects/7/jobs/12/artifacts/detent/staging.json');
  },
);

it.each([{ ci: null, source: null }, { ci: null, source: base }, { ci: null, source: sha }])(
  'accepts legacy staging only when Detent has no deployment %j',
  async (missing) => {
    const gl = fixture({ ...missing, legacy: true });
    const result = await readCommitEvidence(gl, 7, 'main', 'orders', sha, true, { ciProjectId: 8, now });
    expect(result.staging?.job_id).toBe(12);
    expect(result.pre_env_evidence.staging).toEqual(result.staging);
    expect(gl.api.mock.calls.map(([path]) => path)).toEqual([
      '/projects/7/jobs/11/artifacts/detent/build.json',
      '/projects/8/deployments?environment=orders%2Fstaging&order_by=id&sort=desc&per_page=1',
      '/projects/7/jobs/12/artifacts/detent/staging.json',
    ]);
  },
);

it.each(['failed', 'success'])('vetoes legacy staging when Detent reports %s and the source has no deployment', async (status) => {
  const gl = fixture({ source: null, ci: { ...ciDeployment, status }, legacy: true });
  const result = await readCommitEvidence(gl, 7, 'main', 'orders', sha, true, {
    ciProjectId: 8, attestationKey: key, now,
  });
  expect(result.staging).toBeNull();
  expect(result.pre_env_evidence).toEqual({});
  expect(gl.api).not.toHaveBeenCalledWith('/projects/7/jobs/12/artifacts/detent/staging.json');
  expect(gl.api.mock.calls.some(([path]) => path.startsWith('/projects/7/deployments?'))).toBe(status === 'success');
});

it('requires the latest cross-service job, signature, authorized source, and currently installed version', async () => {
  const policy = loadPolicy();
  const dep = { service: 'orders', target_env: 'staging' };
  const read = (gl: ReturnType<typeof fixture>, ci?: number) =>
    readDependencyReceipts(gl, policy, ci, [dep, dep], { attestationKey: key, now });
  const gl = fixture();
  const proof = dependencyReceipt.parse({
    ...dep, git_sha: sha, artifact_digest: digest, job_id: 14, url,
    verified_at: receipt.verified_at, expires_at: receipt.expires_at,
  });
  expect(await read(gl, 8)).toEqual([proof]);
  expect(gl.api.mock.calls.filter(([p]) => p.startsWith('/projects/8/deployments'))).toHaveLength(1);
  await expect(read(fixture())).rejects.toThrow('dependency_unmet');
  const { signature, ...payload } = receipt;
  for (const broken of [
    { ci: null }, { receipt: null }, { newerStatus: 'failed' }, { protected: false },
    { ci: { ...ciDeployment, deployable: { ...job, ref: 'topic' } } },
    { receipt: { ...receipt, signature: '0'.repeat(64) } },
    { receipt: signPromotionReceipt({ ...payload, outcome: 'FAILED' }, key) },
    { receipt: signPromotionReceipt({ ...payload, outcome: 'ROLLED_BACK' }, key) },
    { receipt: signPromotionReceipt({ ...payload, expires_at: now.toISOString() }, key) },
  ]) await expect(read(fixture(broken), 8)).rejects.toThrow('dependency_unmet');
  for (const source of [base, null])
    await expect(read(fixture({ source }), 8)).rejects.toThrow('dependency_drifted');
  policy.environments.services.orders = { ...policy.environments.services.orders, projects: ['other/app'],
    sources: [], project_ids: [] };
  await expect(read(fixture(), 8)).rejects.toThrow('dependency_unmet');
});
