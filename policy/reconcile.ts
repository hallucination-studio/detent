import { DatabaseSync } from 'node:sqlite';
import type { Manifest } from './release.js';
import { canonicalJson, manifestSha256 } from './release.js';

type Terminal = 'SUCCEEDED' | 'FAILED' | 'ROLLED_BACK';
type State = Terminal | 'PENDING_RECONCILE';
interface Entry {
  key: string;
  target: string;
  execution_id: string;
  hash: string;
  manifest: string;
  action: string;
  receipt: string | null;
  status: State;
}
export interface Snapshot {
  sha: string;
  image_digest: string;
  ready: boolean;
  restarts: number;
  error_rate: number;
  p99_ms: number;
}
export interface Transport {
  submit(manifest: Manifest, key: string, action: string): Promise<string>;
  lookup(
    manifest: Manifest,
    key: string,
    action: string,
    receipt: string | null,
  ): Promise<'running' | 'success' | 'failed' | 'unknown'>;
  observe(manifest: Manifest): Promise<Snapshot>;
}
interface Callbacks {
  rollbackAlert(manifest: Manifest): Promise<void>;
  verifyBaseline(manifest: Manifest): Promise<void>;
}
function lockDomainOf(m: Manifest) {
  return m.lock_domain || m.service + '/' + m.target_env;
}
function isProdManifest(m: Manifest) {
  return m.target_tier ? m.target_tier === 'prod' : m.target_env === 'prod';
}

export class ReconcileLedger {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY, target TEXT NOT NULL, execution_id TEXT NOT NULL,
        hash TEXT NOT NULL, manifest TEXT NOT NULL, action TEXT NOT NULL, receipt TEXT, status TEXT NOT NULL, started_ms INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS pending_target ON receipts(target) WHERE status='PENDING_RECONCILE'`);
  }
  close() {
    this.db.close();
  }
  entry(key: string) {
    return this.db.prepare('SELECT * FROM receipts WHERE key=?').get(key) as unknown as Entry | undefined;
  }
  pending(target: string) {
    return this.db
      .prepare("SELECT * FROM receipts WHERE target=? AND status='PENDING_RECONCILE'")
      .get(target) as unknown as Entry | undefined;
  }
  overdueHotfixes(target: string, now = Date.now()): { manifest: Manifest; key: string }[] {
    const rows = this.db
      .prepare(
        "SELECT manifest,key FROM receipts WHERE target=? AND started_ms<? AND json_extract(manifest,'$.break_glass')=1",
      )
      .all(target, now - 86400000);
    return rows.map((row) => ({
      key: String(row.key),
      manifest: JSON.parse(String(row.manifest)) as Manifest,
    }));
  }
  start(manifest: Manifest, key: string, execution: string) {
    this.db
      .prepare("INSERT INTO receipts VALUES(?,?,?,?,?,'reserved',NULL,'PENDING_RECONCILE',?)")
      .run(
        key,
        lockDomainOf(manifest),
        execution,
        manifestSha256(manifest),
        canonicalJson(manifest),
        Date.now(),
      );
  }
  record(key: string, action: string, receipt: string | null) {
    if (
      this.db
        .prepare("UPDATE receipts SET action=?,receipt=? WHERE key=? AND status='PENDING_RECONCILE'")
        .run(action, receipt, key).changes !== 1
    )
      throw Error('lost_reservation');
  }
  settle(key: string, state: Terminal) {
    if (
      this.db
        .prepare("UPDATE receipts SET status=? WHERE key=? AND status='PENDING_RECONCILE'")
        .run(state, key).changes !== 1
    )
      throw Error('lost_reservation');
  }
}
function healthy(m: Manifest, s: Snapshot) {
  return (
    s.ready === true &&
    s.restarts === 0 &&
    Number.isFinite(s.error_rate) &&
    s.error_rate >= 0 &&
    s.error_rate <= m.auto_rollback_on.error_rate_gt &&
    Number.isFinite(s.p99_ms) &&
    s.p99_ms >= 0 &&
    s.p99_ms <= m.auto_rollback_on.p99_ms_gt
  );
}
export function externalKey(m: Manifest) {
  return `detent-${m.projectId}-${m.issueIid}-${manifestSha256(m).slice(0, 24)}`;
}
export async function runDeployment(
  manifest: Manifest,
  execution: string,
  ledger: ReconcileLedger,
  transport: Transport,
  callbacks: Callbacks,
  options: { sleep?: (ms: number) => Promise<void>; now?: () => number; polls?: number } = {},
): Promise<Terminal> {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const key = externalKey(manifest),
    target = lockDomainOf(manifest);
  const pending = ledger.pending(target);
  if (pending) {
    const old = JSON.parse(pending.manifest) as Manifest;
    if (externalKey(old) !== pending.key || manifestSha256(old) !== pending.hash)
      throw Error('corrupt_reconciliation');
    const remote = await transport.lookup(old, pending.key, pending.action, pending.receipt);
    const live = await transport.observe(old);
    if (
      remote === 'success' &&
      pending.action === 'rollback' &&
      live.sha === old.rollback_sha &&
      live.ready
    ) {
      ledger.settle(pending.key, 'ROLLED_BACK');
    } else if (remote === 'failed' && live.sha === old.rollback_sha && live.ready) {
      ledger.settle(pending.key, 'FAILED');
    } else if (
      remote === 'success' &&
      (pending.action === 'verified' || (!isProdManifest(old) && pending.action === 'wave-100')) &&
      live.sha === old.git_sha &&
      live.image_digest === old.image_digest &&
      healthy(old, live)
    ) {
      ledger.settle(pending.key, 'SUCCEEDED');
    } else throw Error('PENDING_RECONCILE: ' + pending.key);
  }
  const prior = ledger.entry(key);
  if (prior) {
    if (prior.hash !== manifestSha256(manifest) || prior.status === 'PENDING_RECONCILE')
      throw Error('PENDING_RECONCILE: ' + key);
    return prior.status;
  }
  await callbacks.verifyBaseline(manifest);
  ledger.start(manifest, key, execution);
  async function send(action: string, dispatched?: () => void): Promise<'success' | 'failed'> {
    ledger.record(key, action, null);
    const receipt = await transport.submit(manifest, key, action);
    ledger.record(key, action, receipt);
    dispatched?.();
    for (let attempt = 0; attempt < (options.polls ?? 120); attempt++) {
      const terminal = await transport.lookup(manifest, key, action, receipt);
      if (terminal === 'success' || terminal === 'failed') return terminal;
      await sleep(1000);
    }
    throw Error('PENDING_RECONCILE: ' + key);
  }
  async function rollback(): Promise<Terminal> {
    // The external rollback is dispatched before notification and does not wait for a model.
    let alert: Promise<void> | undefined;
    const result = await send('rollback', () => {
      // Alert delivery must not suppress the terminal rollback receipt.
      alert = callbacks.rollbackAlert(manifest).catch(() => console.warn('rollback_alert_delivery_failed'));
    });
    const observed = await transport.observe(manifest);
    if (result !== 'success' || observed.sha !== manifest.rollback_sha || !observed.ready)
      throw Error('PENDING_RECONCILE: ' + key);
    ledger.settle(key, 'ROLLED_BACK');
    await alert;
    return 'ROLLED_BACK';
  }
  for (const step of manifest.rollout) {
    if ((await send('wave-' + step)) === 'failed') return rollback();
    const deadline = now() + (isProdManifest(manifest) ? manifest.bake_minutes * 60_000 : 0);
    for (;;) {
      let sample: Snapshot;
      try {
        sample = await transport.observe(manifest);
      } catch {
        return rollback();
      }
      if (
        !healthy(manifest, sample) ||
        (step === 100 && (sample.sha !== manifest.git_sha || sample.image_digest !== manifest.image_digest))
      )
        return rollback();
      const left = deadline - now();
      if (left <= 0) break;
      await sleep(Math.min(1000, left));
    }
  }
  const entry = ledger.entry(key)!;
  ledger.record(key, 'verified', entry.receipt);
  ledger.settle(key, 'SUCCEEDED');
  return 'SUCCEEDED';
}
