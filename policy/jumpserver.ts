import { z } from 'zod';
import { trustedUrl, required } from './gitlab-client.js';
import type { Transport, Snapshot } from './reconcile.js';
import { sha, digest, type Manifest } from './release.js';

const snapshot = z.object({
  sha,
  image_digest: digest,
  ready: z.boolean(),
  restarts: z.int().nonnegative(),
  error_rate: z.number().min(0).max(1),
  p99_ms: z.number().nonnegative(),
  observed_at: z.iso.datetime({ offset: true }),
  service: z.string(),
  environment: z.string(),
});
const receipt = z.object({
  id: z.uuid(),
  job: z.union([z.uuid(), z.object({ id: z.uuid() }).transform(({ id }) => id)]),
  parameters: z.record(z.string(), z.unknown()),
  is_finished: z.boolean(),
  is_success: z.boolean().nullable(),
});
export class JumpServer implements Transport {
  private readonly base = trustedUrl(required('JMS_URL'));
  private readonly job = z.uuid().parse(required('JMS_JOB_ID'));
  private readonly monitor = trustedUrl(required('DETENT_PROBE_URL'));
  private async api(path: string, data?: unknown) {
    const r = await fetch(new URL('/api/v1/' + path, this.base), {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + required('JMS_TOKEN'), 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!r.ok) throw Error('JumpServer HTTP ' + r.status);
    return r.json();
  }
  async observe(m: Manifest): Promise<Snapshot> {
    const r = await fetch(this.monitor, {
      headers: { Authorization: 'Bearer ' + required('DETENT_PROBE_TOKEN') },
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
      cache: 'no-store',
    });
    if (!r.ok) throw Error('live_probe_unavailable');
    const observed = snapshot.parse(await r.json()),
      age = Date.now() - Date.parse(observed.observed_at);
    if (observed.service !== m.service || observed.environment !== m.target_env || age < 0 || age > 10000)
      throw Error('stale_or_wrong_probe');
    return observed;
  }
  async submit(m: Manifest, key: string, action: string): Promise<string> {
    // Only a pre-provisioned playbook is executable. Resolve its effective static inventory before each submission.
    const job = z
      .object({
        type: z.union([z.literal('playbook'), z.object({ value: z.literal('playbook') })]),
        assets: z.array(z.union([z.uuid(), z.object({ id: z.uuid() })])).min(1),
        nodes: z.array(z.unknown()).max(0),
      })
      .parse(await this.api('ops/jobs/' + this.job + '/'));
    const assets = await Promise.all(
      job.assets.map((a) =>
        this.api('assets/assets/' + (typeof a === 'string' ? a : a.id) + '/').then(
          (v) => z.object({ name: z.string() }).parse(v).name,
        ),
      ),
    );
    if (JSON.stringify([...new Set(assets)].sort()) !== JSON.stringify(m.targets))
      throw Error('jumpserver_asset_mismatch');
    const result = await this.api('ops/job-executions/', {
      job: this.job,
      parameters: {
        external_key: key,
        action,
        service: m.service,
        environment: m.target_env,
        git_sha: m.git_sha,
        image_digest: m.image_digest,
        rollback_sha: m.rollback_sha,
      },
    });
    return z.uuid().parse(result.id ?? result.task_id);
  }
  async lookup(
    _manifest: Manifest,
    key: string,
    action: string,
    id: string | null,
  ): Promise<'running' | 'success' | 'failed' | 'unknown'> {
    // JumpServer prefixes playbook variables with jms_. A lost POST response is recovered by exact key and wave.
    const matches = (raw: unknown) => {
      const r = receipt.parse(raw);
      const marker = r.parameters.jms_external_key ?? r.parameters.external_key;
      const step = r.parameters.jms_action ?? r.parameters.action;
      return r.job === this.job && marker === key && step === (action === 'verified' ? 'wave-100' : action)
        ? r
        : undefined;
    };
    let record: ReturnType<typeof matches>;
    if (id) record = matches(await this.api('ops/job-executions/' + z.uuid().parse(id) + '/'));
    else {
      for (let offset = 0; offset < 10000; offset += 100) {
        const page = z
          .object({ results: z.array(z.unknown()), next: z.string().nullable() })
          .parse(await this.api('ops/job-executions/?job=' + this.job + '&limit=100&offset=' + offset));
        for (const row of page.results) {
          const found = matches(row);
          if (!found) continue;
          if (record) return 'unknown';
          record = found;
        }
        if (!page.next) break;
        if (offset === 9900) return 'unknown';
      }
    }
    if (!record) return 'unknown';
    if (!record.is_finished) return 'running';
    return record.is_success === true ? 'success' : 'failed';
  }
}
