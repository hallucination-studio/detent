import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi, expect } from 'vitest';
import { parse } from 'yaml';
import { compileSop } from '../../policy/compile-sop.js';
import { runProtectedBlock } from '../../policy/deploy-verify.js';
import { Fixture, digest, sha, url } from './gitlab-fixture.js';

// GitLab scheduling, JumpServer and the probe are fixture services. The compiler,
// job entry points, card parser, release checks, SQLite ledger and HMAC are real.
export async function runApprovedDev(f: Fixture, dir: string, botOrigin: string) {
  const realFetch = globalThis.fetch;
  const { issue_iid, project_id, proposal_note_id, manifest_sha256 } = f.pipelines[0].inputs as {
    issue_iid: number;
    project_id: number;
    proposal_note_id: number;
    manifest_sha256: string;
  };
  const path = 'sop/services/orders.sop.yml';
  const child = parse(
    compileSop(path, {
      target: 'dev',
      input: {
        issueIid: issue_iid,
        projectId: project_id,
        proposalNoteId: proposal_note_id,
        manifest_sha256,
      },
    }),
  );
  const job = '874aa756-d9ca-4af8-bc44-14ddadd170af',
    asset = '04767eb7-1891-4cdf-ae19-25a76531956d',
    receipt = 'b174d253-01d2-4430-959d-8ee3598df50f';
  const db = join(dir, 'receipts.sqlite');
  await writeFile(db, '');
  let callback: { type: string; status: string; evidence_urls: string[]; executionId: string } | undefined;
  let params: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...child.variables,
    CI_COMMIT_REF_PROTECTED: 'true',
    CI_COMMIT_REF_NAME: 'main',
    CI_DEFAULT_BRANCH: 'main',
    CI_PIPELINE_SOURCE: 'parent_pipeline',
    CI_API_V4_URL: 'https://gitlab.example/api/v4',
    DETENT_GITLAB_TOKEN: 'ci',
    DETENT_ORDERS_PROJECT_IDS: '1',
    DETENT_BOT_ID: '99',
    CI_JOB_ID: '42',
    CI_JOB_URL: url + '/-/jobs/42',
    CI_PROJECT_ID: '1',
    CI_PIPELINE_ID: '100',
    CI_COMMIT_SHA: sha,
    DETENT_RECONCILE_DB: db,
    DETENT_ATTESTATION_KEY: 'attest',
    JMS_URL: 'https://jms.example',
    JMS_JOB_ID: job,
    JMS_TOKEN: 'jms',
    DETENT_PROBE_URL: 'https://monitor.example/metrics',
    DETENT_PROBE_TOKEN: 'probe',
    DETENT_CALLBACK_URL: 'https://bot.example/callbacks/verification',
    DETENT_CALLBACK_SECRET: 'callback',
  }))
    vi.stubEnv(key, String(value));
  const wire: typeof fetch = async (input, options) => {
    const u = new URL(String(input));
    if (u.origin === botOrigin) return realFetch(input, options);
    if (u.hostname === 'gitlab.example') return f.transport(input, options);
    if (u.hostname === 'bot.example') {
      callback = JSON.parse(String(options?.body));
      return realFetch(botOrigin + u.pathname, options);
    }
    if (u.hostname === 'monitor.example')
      return Response.json({
        service: 'orders',
        environment: 'dev',
        sha,
        image_digest: digest,
        ready: true,
        restarts: 0,
        error_rate: 0,
        p99_ms: 12,
        observed_at: new Date().toISOString(),
      });
    if (u.hostname === 'jms.example') {
      if (u.pathname.endsWith('/jobs/' + job + '/'))
        return Response.json({ type: 'playbook', assets: [asset], nodes: [] });
      if (u.pathname.endsWith('/assets/' + asset + '/')) return Response.json({ name: 'orders-dev' });
      if (options?.method === 'POST') {
        params = JSON.parse(String(options.body)).parameters;
        return Response.json({ id: receipt });
      }
      if (u.pathname.endsWith('/' + receipt + '/'))
        return Response.json({ id: receipt, job, parameters: params, is_finished: true, is_success: true });
    }
    throw Error('unexpected protected endpoint ' + u.pathname);
  };
  vi.stubGlobal('fetch', wire);
  try {
    for (const stage of ['build', 'dev_smoke']) {
      vi.stubEnv('DETENT_STAGE', stage);
      const command = child['detent_' + stage].script[0];
      expect(command).toMatch(/^node --import tsx policy\/deploy-verify.ts /);
      await runProtectedBlock(command.split(' ').at(-1), dir);
    }
    if (!callback) throw Error('missing protected callback');
    return callback;
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
