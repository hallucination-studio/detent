import { createHmac } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { requireSop } from '../../constitution/verify-sop-dag.js';
import { compileSop } from '../compile-sop.js';
import { runProtectedBlock } from '../deploy-verify.js';
import { verifyPromotionReceipt } from '../evidence.js';
import { externalKey, ReconcileLedger } from '../reconcile.js';
import { trustedUrl } from '../gitlab-client.js';
import { createReleaseManifest, loadPolicy, manifestSha256 } from '../release.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const root = process.cwd(),
  sopPath = 'sop/services/orders.sop.yml';

it('requires an explicit opt-in for private HTTP endpoints', () => {
  for (const setting of [undefined, 'false', 'TRUE']) {
    vi.stubEnv('DETENT_ALLOW_PRIVATE_HTTP', setting);
    expect(() => trustedUrl('http://192.168.242.116:18080')).toThrow('invalid protected endpoint');
    expect(trustedUrl('https://example.com').hostname).toBe('example.com');
  }
});

it('limits opted-in HTTP to internal hosts and rejects credentials and fragments on either transport', () => {
  vi.stubEnv('DETENT_ALLOW_PRIVATE_HTTP', 'true');
  for (const host of ['192.168.242.116:18080', 'jms-core:8080', 'localhost', '127.0.0.2', '10.0.0.1', '172.16.0.1', '172.31.255.255'])
    expect(trustedUrl('http://' + host).host).toBe(host);
  for (const host of ['example.com', '8.8.8.8', '172.15.255.255', '172.32.0.0', '192.169.0.1', '[::1]', 'invalid_host', '-host', 'host-'])
    expect(() => trustedUrl('http://' + host)).toThrow('invalid protected endpoint');
  for (const url of ['https://user@localhost', 'http://:pass@localhost', 'http://localhost/#frag', 'https://localhost/#frag', 'ftp://localhost'])
    expect(() => trustedUrl(url)).toThrow('invalid protected endpoint');
});

const sha = 'a'.repeat(40),
  base = 'b'.repeat(40),
  image = 'sha256:' + 'c'.repeat(64);
const jobId = '1420',
  jmsJob = '874aa756-d9ca-4af8-bc44-14ddadd170af',
  asset = '04767eb7-1891-4cdf-ae19-25a76531956d',
  receipt = 'b174d253-01d2-4430-959d-8ee3598df50f';
const req = {
  projectId: 23,
  issueIid: 320,
  speakerId: 7,
  service: 'orders',
  target_env: 'dev' as const,
  git_sha: sha,
  image_digest: image,
  linked_issues: ['#301'],
};

it.each([
  ['dev', 'protected environment', null],
  ['dev', 'expanded JumpServer job', null],
  ['dev', 'callback retry', null],
  ['dev', 'wrong tenant', 'service_project_denied'],
  ['prod', 'protected environment', null],
  ['prod', 'alert unavailable', null],
  ['prod', 'EE unprotected', 'unprotected_environment'],
  ['prod', 'CE Maintainer', null],
  ['prod', 'CE Developer push', 'unprotected_environment'],
  ['prod', 'EE hidden collection', 'unprotected_environment'],
  ['prod', 'collection forbidden', 'GitLab HTTP 403'],
  ['prod', 'unavailable', 'GitLab HTTP 503'],
] as const)(
  'executes signed %s jobs with %s through the real protected entry point',
  async (target, protection, gateError) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-10T04:00:00Z'));
    const dir = mkdtempSync(join(tmpdir(), 'detent-protected-')),
      db = join(dir, 'ledger.sqlite');
    writeFileSync(db, '');
    const when = new Date();
    const proof = {
      sha,
      digest: image,
      green: true as const,
      finished_at: when.toISOString(),
      job_id: 17,
      url: 'https://gitlab.example/orders/-/jobs/17',
    };
    const m = createReleaseManifest(
      requireSop(sopPath),
      loadPolicy(),
      { ...req, target_env: target },
      {
        build: proof,
        staging: target === 'prod' ? { ...proof, job_id: 18, url: proof.url.replace('17', '18') } : null,
        protected_sha: sha,
        expected_prod_base_sha: base,
        changed_paths: [],
        gitlab_freeze: false,
      },
      when,
    );
    const hash = manifestSha256(m),
      input = { projectId: 23, issueIid: 320, proposalNoteId: 100, manifest_sha256: hash };
    const retry = protection === 'callback retry';
    const ciProject = retry ? 24 : 23;
    const pipeline = parse(compileSop(sopPath, { target, input }));
    if (retry) expect(pipeline.detent_dev_smoke.environment).toMatchObject({ name: 'orders/dev', action: 'start' });
    for (const [key, val] of Object.entries({
      ...pipeline.variables,
      CI_COMMIT_REF_PROTECTED: 'true',
      CI_COMMIT_REF_NAME: 'main',
      CI_DEFAULT_BRANCH: 'main',
      CI_PIPELINE_SOURCE: 'parent_pipeline',
      CI_API_V4_URL: 'https://gitlab.example/api/v4',
      DETENT_GITLAB_TOKEN: 'only-ci',
      DETENT_PROJECT_IDS: '23',
      DETENT_BOT_ID: '9',
      CI_JOB_URL: 'https://gitlab.example/orders/-/jobs/' + jobId,
      CI_JOB_ID: jobId,
      CI_PROJECT_ID: String(ciProject),
      CI_COMMIT_SHA: 'd'.repeat(40),
      CI_PIPELINE_ID: '32',
      DETENT_RECONCILE_DB: db,
      DETENT_ATTESTATION_KEY: 'attestation',
      JMS_URL: 'https://jms.example',
      JMS_TOKEN: 'only-jms',
      JMS_JOB_ID: jmsJob,
      DETENT_PROBE_URL: 'https://monitor.example/health',
      DETENT_PROBE_TOKEN: 'only-probe',
      DETENT_CALLBACK_URL: 'https://bot.example/callbacks/verification',
      DETENT_CALLBACK_SECRET: 'only-callback',
    }))
      vi.stubEnv(key, String(val));
    const proposal = {
      id: 100,
      body:
        '### 发布确认\n<details><summary>冻结清单 JSON</summary><pre>' +
        JSON.stringify(m) +
        '</pre></details>',
      author: { id: 9 },
      system: false,
    };
    let sent = 0,
      observed = false;
    let parameters: Record<string, string> = {};
    const callbacks: Record<string, unknown>[] = [];
    const issues: string[] = [];
    const writes: string[] = [];
    let installed = base;
    let callbackAttempts = 0;
    const readReceipt = () => JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, options: RequestInit) => {
        const u = new URL(url),
          path = u.pathname,
          body = options.body ? JSON.parse(String(options.body)) : undefined;
        const ok = (value: unknown) =>
          new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
        if (u.hostname === 'bot.example') {
          expect(new Headers(options.headers).get('X-Detent-Signature')).toBe(
            createHmac('sha256', 'only-callback').update(String(options.body)).digest('hex'),
          );
          if (body.type === 'verification_result') {
            const signed = readReceipt();
            expect(signed.outcome).toBe(body.status);
            expect(JSON.parse(readFileSync(join(dir, process.env.DETENT_STAGE + '.json'), 'utf8')).status)
              .toBe(body.status);
            if (retry && callbackAttempts++ === 0) return new Response(null, { status: 503 });
          }
          callbacks.push(body);
          if (body.type === 'rollback_alert' && protection === 'alert unavailable')
            return new Response(null, { status: 503 });
          return ok({});
        }
        if (u.hostname === 'monitor.example') {
          observed = true;
          return ok({
            sha: target === 'prod' ? base : sha,
            image_digest: image,
            ready: true,
            restarts: 0,
            error_rate: 0,
            p99_ms: target === 'prod' && sent === 1 ? 1000 : 80,
            observed_at: new Date().toISOString(),
            service: 'orders',
            environment: target,
          });
        }
        if (u.hostname === 'jms.example') {
          expect(new Headers(options.headers).get('Authorization')).toBe('Bearer only-jms');
          if (path === '/api/v1/ops/jobs/' + jmsJob + '/')
            return ok({ type: 'playbook', assets: [asset], nodes: [] });
          if (path === '/api/v1/assets/assets/' + asset + '/') return ok({ name: 'orders-' + target });
          if (path === '/api/v1/ops/job-executions/' && options.method === 'POST') {
            sent++;
            parameters = body.parameters;
            return ok({ id: receipt });
          }
          if (path.endsWith('/' + receipt + '/')) {
            const job = protection === 'expanded JumpServer job' ? { id: jmsJob, name: 'orders-dev' } : jmsJob;
            return ok({ id: receipt, job, is_finished: true, is_success: true, parameters });
          }
        }
        if (u.hostname === 'gitlab.example') {
          expect(new Headers(options.headers).get('PRIVATE-TOKEN')).toBe('only-ci');
          const suffix = path.replace(/^\/api\/v4\/projects\/23/, '');
          if (path === '/api/v4/user') return ok({ id: 9 });
          if (suffix === '') return ok({
            id: 23, path_with_namespace: protection === 'wrong tenant' ? 'team/other' : 'team/orders',
            default_branch: 'main',
          });
          if (path === '/api/v4/projects/24/deployments') {
            if (options.method === 'POST') writes.push('ci');
            return ok([]);
          }
          if (suffix === '/issues/320' && options.method === 'PUT') {
            writes.push(body.add_labels);
            return ok({});
          }
          if (suffix === '/issues/320')
            return ok({ labels: [], web_url: 'https://gitlab.example/orders/-/issues/320' });
          if (suffix === '/issues/320/notes/222' && options.method === 'PUT') {
            issues[issues.length - 1] = body.body;
            return ok({ id: 222 });
          }
          if (suffix === '/issues/320/notes') {
            if (options.method === 'POST') {
              issues.push(body.body);
              return ok({ id: 222 });
            }
            return ok([proposal, { id: 101, body: 'approve ' + hash, author: { id: 61 }, system: false },
              ...issues.map((body) => ({ id: 222, body, author: { id: 9 }, system: false }))]);
          }
          if (path === '/api/v4/projects/' + ciProject + '/jobs/' + jobId)
            return ok({
              name: 'detent_' + process.env.DETENT_STAGE,
              ref: 'main',
              pipeline: { id: 32, sha: 'd'.repeat(40) },
              user: { id: 61 },
            });
          if (path === '/api/v4/users/61')
            return ok({ id: 61, username: 'orders-lead', state: 'active', bot: false });
          if (suffix === '/members/all/61') return ok({ id: 61, state: 'active', access_level: 40 });
          if (suffix === '/protected_environments/orders%2Fprod') {
            if (protection === 'protected environment' || protection === 'alert unavailable')
              return ok({ name: 'orders/prod' });
            return new Response(null, { status: protection === 'unavailable' ? 503 : 404 });
          }
          if (suffix === '/protected_environments') {
            if (protection === 'EE unprotected') return ok([]);
            return new Response(null, { status: protection === 'collection forbidden' ? 403 : 404 });
          }
          if (path === '/api/v4/metadata') return ok({ enterprise: protection === 'EE hidden collection' });
          if (suffix === '/protected_branches/main')
            return ok({
              allow_force_push: false,
              merge_access_levels: [{ access_level: 40 }],
              push_access_levels: [{ access_level: protection === 'CE Developer push' ? 30 : 40 }],
            });
          if (suffix === '/repository/branches/main') return ok({ protected: true, commit: { id: sha } });
          if (suffix === '/repository/merge_base') return ok({ id: sha });
          if (suffix === '/pipelines') return ok([{ id: 52, sha, ref: 'main', source: 'push' }]);
          if (suffix === '/pipelines/52/jobs')
            return ok([
              {
                id: 17,
                name: 'build_and_attest',
                ref: 'main',
                status: 'success',
                web_url: proof.url,
                finished_at: proof.finished_at,
                commit: { id: sha },
                pipeline: { id: 52 },
              },
              {
                id: 18,
                name: 'staging_verify',
                ref: 'main',
                status: 'success',
                web_url: proof.url.replace('17', '18'),
                finished_at: proof.finished_at,
                commit: { id: sha },
                pipeline: { id: 52 },
              },
            ]);
          if (suffix === '/jobs/18/artifacts/detent/staging.json')
            return ok({
              service: 'orders',
              git_sha: sha,
              image_digest: image,
              green: true,
              environment: 'staging',
            });
          if (suffix === '/jobs/17/artifacts/detent/build.json')
            return ok({ service: 'orders', git_sha: sha, image_digest: image });
          if (suffix === '/freeze_periods') return ok([]);
          if (suffix === '/deployments') {
            if (u.searchParams.get('environment') === 'orders/staging') return ok([]);
            if (options.method === 'POST') {
              expect(body).toEqual({ environment: 'orders/dev', sha, ref: 'main', tag: false, status: 'success' });
              installed = body.sha;
              writes.push('source');
              return ok({ id: 3 });
            }
            return ok([
              {
                sha: installed,
                ref: 'main',
                status: 'success',
                environment: { name: u.searchParams.get('environment') },
              },
            ]);
          }
          if (suffix === '/repository/compare') return ok({ diffs: [], compare_timeout: false });
          if (suffix === '/repository/tree' || suffix.endsWith('/merge_requests')) return ok([]);
          if (suffix === '/jobs/17') return ok({ user: { id: 60 } });
        }
        throw Error('unexpected fixture endpoint ' + path);
      }),
    );
    try {
      vi.stubEnv('DETENT_STAGE', 'build');
      if (protection === 'wrong tenant') {
        await expect(runProtectedBlock('build_and_attest', dir)).rejects.toThrow('service_project_denied');
        expect(sent).toBe(0);
        expect(issues).toEqual([]);
        return;
      }
      if (protection === 'CE Maintainer') {
        for (const path of ['policy', 'constitution', 'sop']) cpSync(join(root, path), join(dir, path), { recursive: true });
        mkdirSync(join(dir, 'sop/experiments'), { recursive: true });
        writeFileSync(join(dir, 'sop/experiments/twin.sop.yml'),
          'apiVersion: detent.sop/v1\nmode: shadow\nextends: ' + sopPath);
        vi.spyOn(process, 'cwd').mockReturnValue(dir);
      }
      await runProtectedBlock('build_and_attest', dir);
      if (protection === 'CE Maintainer') {
        expect(JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'))).toMatchObject({
          manifest_sha256: hash,
          shadow_experiments: expect.arrayContaining([{ path: 'sop/experiments/twin.sop.yml', verdict: 'equivalent' }]),
        });
      }
      const proofPath = join(dir, 'build-attestation.json');
      const signed = readFileSync(proofPath, 'utf8');
      vi.stubEnv('DETENT_STAGE', 'dev_smoke');
      writeFileSync(proofPath, signed.replace('"signature":"', '"signature":"0'));
      await expect(runProtectedBlock('deploy_and_smoke', dir)).rejects.toThrow();
      expect(sent).toBe(0);
      writeFileSync(proofPath, signed);
      const before = { issues: issues.length, writes: writes.length };
      if (retry) {
        await expect(runProtectedBlock('deploy_and_smoke', dir)).rejects.toThrow('callback_delivery_failed');
        expect(sent).toBe(1);
        expect(callbacks).toEqual([]);
        expect(issues.slice(before.issues)).toEqual([expect.stringContaining('### 发布验收 · SUCCEEDED')]);
        expect(writes.slice(before.writes)).toEqual(['source']);
        const ledger = new ReconcileLedger(db);
        try {
          expect(ledger.entry(externalKey(m))?.status).toBe('SUCCEEDED');
        } finally {
          ledger.close();
        }
        expect(verifyPromotionReceipt(readReceipt(), {
          sourceProjectId: req.projectId, service: req.service, targetEnv: target, tier: 'dev',
          gitSha: sha, artifactDigest: image, ciProjectId: ciProject, jobId: Number(jobId),
        }, { key: 'attestation', now: when })).toMatchObject({
          manifest_sha256: hash, build_job_id: 17, pipeline_id: 32,
          expires_at: new Date(when.getTime() + 86400000).toISOString(),
        });
      }
      await runProtectedBlock('deploy_and_smoke', dir);
      if (target === 'prod') {
        for (const [stage, block] of [
          ['staging_verify', 'deploy_and_smoke'],
          ['scan', 'blast_radius_scan'],
          ['prod_gate', 'human_approval_gate'],
        ]) {
          vi.stubEnv('DETENT_STAGE', stage);
          if (stage === 'prod_gate' && gateError) {
            await expect(runProtectedBlock(block!, dir)).rejects.toThrow(gateError);
            expect(sent).toBe(0);
            return;
          }
          await runProtectedBlock(block!, dir);
        }
        vi.stubEnv('DETENT_STAGE', 'prod_canary');
        await expect(runProtectedBlock('progressive_canary', dir)).rejects.toThrow('ROLLED_BACK');
        expect(sent).toBe(2);
        expect(parameters.action).toBe('rollback');
        expect(callbacks.map((c) => c.type)).toEqual(['rollback_alert', 'verification_result']);
        expect(callbacks[1]!.status).toBe('ROLLED_BACK');
        expect(readReceipt().outcome).toBe('ROLLED_BACK');
        expect(writes.at(-1)).toBe('bot::blocked');
        return;
      }
      expect(sent).toBe(1);
      expect(observed).toBe(true);
      expect(writes.slice(before.writes)).toEqual(['source']);
      expect(writes).not.toContain('ci');
      expect(issues.slice(before.issues)).toHaveLength(1);
      if (retry) expect(callbackAttempts).toBe(2);
      expect(callbacks).toEqual([
        expect.objectContaining({
          type: 'verification_result',
          status: 'SUCCEEDED',
          projectId: 23,
          issueIid: 320,
        }),
      ]);
      expect(issues.at(-1)).toContain(sha);
      expect(JSON.parse(readFileSync(join(dir, 'dev_smoke.json'), 'utf8')).status).toBe('SUCCEEDED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
