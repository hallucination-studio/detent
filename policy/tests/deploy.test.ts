import { describe, it, expect, vi } from 'vitest';
import { requireSop, stageTier } from '../../constitution/verify-sop-dag.js';
import {
  createReleaseManifest,
  loadPolicy,
  manifestSha256,
  verifyRelease,
  type Approval,
  type ReleaseFacts,
} from '../release.js';
import { runDeployment, ReconcileLedger, externalKey, type Transport } from '../reconcile.js';
import { detectIrreversibleDdl } from '../gitlab-facts.js';
import { verifyTrack, verifySkill } from '../mr-gate.js';

const sop = requireSop('sop/services/orders.sop.yml'),
  policy = loadPolicy();
const now = new Date('2026-01-10T04:00:00Z'),
  sha = 'a'.repeat(40),
  base = 'b'.repeat(40),
  digest = 'sha256:' + '1'.repeat(64);
const req = {
  projectId: 10,
  issueIid: 320,
  speakerId: 100,
  git_sha: sha,
  image_digest: digest,
  service: 'orders',
  target_env: 'prod' as const,
  linked_issues: ['#301', '#306'],
};
const proof = {
  sha,
  digest,
  green: true as const,
  url: 'https://gitlab.example/orders/-/jobs/14',
  finished_at: now.toISOString(),
  job_id: 14,
};
const facts: ReleaseFacts = {
  protected_sha: sha,
  build: proof,
  staging: proof,
  expected_prod_base_sha: base,
  changed_paths: ['src/orders.ts'],
  gitlab_freeze: false,
};
const m = createReleaseManifest(sop, policy, req, facts, now),
  hash = manifestSha256(m);
const approval: Approval = {
  userId: 1,
  username: 'orders-lead',
  active: true,
  bot: false,
  manifest_sha256: hash,
};

describe('protected authorization', () => {
  it('rederives every frozen field and permits a valid distinct approver', () => {
    expect(() => verifyRelease(sop, policy, m, hash, facts, [approval], now)).not.toThrow();
    expect(manifestSha256({ b: 1, a: { x: 2 } })).toBe(manifestSha256({ a: { x: 2 }, b: 1 }));
  });
  it.each(
    [
      [],
      [{ ...approval, bot: true }],
      [{ ...approval, active: false }],
      [{ ...approval, userId: 100 }],
      [{ ...approval, username: 'unauthorized' }],
      [{ ...approval, manifest_sha256: 'x' }],
    ].map((records) => ({ records })),
  )('rejects invalid approvals', ({ records }) => {
    expect(() => verifyRelease(sop, policy, m, hash, facts, records, now)).toThrow('approval_required');
  });
  it('rejects tampering, absent and expired staging, mismatched artifacts and drift', () => {
    for (const newFacts of [
      { ...facts, build: { ...proof, digest: 'sha256:' + '2'.repeat(64) } },
      { ...facts, staging: null },
      { ...facts, staging: { ...proof, finished_at: '2025-01-01T00:00:00Z' } },
      { ...facts, expected_prod_base_sha: sha },
    ]) {
      expect(() => verifyRelease(sop, policy, m, hash, newFacts, [approval], now)).toThrow();
    }
    expect(() => verifyRelease(sop, policy, { ...m, rollout: [100] }, hash, facts, [approval], now)).toThrow(
      'manifest_sha256_mismatch',
    );
    expect(() => createReleaseManifest(sop, policy, req, facts, new Date(now.getTime() + 86400000))).toThrow(
      'evidence_expired',
    );
  });
  it('binds the strictest approval and staging TTL along the production dependency chain', () => {
    const candidate = structuredClone(sop);
    const gate = candidate.stages.find((stage) => stage.uses === 'block/human_approval_gate')!;
    const stage = candidate.stages.find((stage) => stageTier(stage) === 'pre_prod')!;
    candidate.stages.push(
      { ...stage, id: 'fresh_smoke', needs: [stage.id], with: { ...stage.with, evidence_ttl: '1h' } },
      { ...gate, id: 'second_review', needs: [gate.id], with: { ...gate.with, min_approvals: 2 } },
    );
    candidate.stages.find((stage) => stage.id === 'scan')!.needs = ['fresh_smoke'];
    candidate.stages.find((stage) => stageTier(stage) === 'prod')!.needs = ['second_review'];
    const manifest = createReleaseManifest(candidate, policy, req, facts, now);
    expect(manifest.min_approvals).toBe(2);
    expect(Date.parse(manifest.evidence_expires_at)).toBe(now.getTime() + 3_600_000);
    const hash = manifestSha256(manifest);
    expect(() =>
      verifyRelease(candidate, policy, manifest, hash, facts, [{ ...approval, manifest_sha256: hash }], now),
    ).toThrow('approval_required');
  });
  it.each([
    [[5, 30, 100], [5, 25, 100]],
    [[1, 10, 50, 100], [1, 5, 10, 25, 50, 100]],
  ])('only tightens rollout, roles, approvals, bake and thresholds from %j', (steps, expected) => {
    const candidate = structuredClone(sop);
    const gate = candidate.stages.find((s) => s.id === 'prod_gate')!;
    gate.with.min_approvals = 4;
    const canary = candidate.stages.find((s) => stageTier(s) === 'prod')!;
    canary.with = { steps, bake_minutes: 45, auto_rollback_on: { error_rate_gt: 0.001, p99_ms_gt: 400 } };
    const rule = candidate.risk_escalation[0];
    rule.min_approvals = 3;
    rule.override_bake_minutes = 20;
    rule.override_auto_rollback_on = { error_rate_gt: 0.02, p99_ms_gt: 500 };
    const create = () => createReleaseManifest(candidate, policy, req,
      { ...facts, changed_paths: ['migrations/new.sql', 'apps/foo/src/billing/tax.ts'] }, now);
    expect(create()).toMatchObject({
      rollout: expected, min_approvals: 4, bake_minutes: 45,
      required_roles: expect.arrayContaining(['prod_approver', 'dba', 'tech-lead']),
      escalation_flags: expect.arrayContaining(['ddl', 'core', 'sop_path']),
      auto_rollback_on: { error_rate_gt: 0.001, p99_ms_gt: 400 },
    });
    rule.min_approvals = 5;
    rule.override_bake_minutes = 50;
    rule.override_auto_rollback_on = { error_rate_gt: 0.0005, p99_ms_gt: 350 };
    expect(create()).toMatchObject({ min_approvals: 5, bake_minutes: 50,
      auto_rollback_on: { error_rate_gt: 0.0005, p99_ms_gt: 350 } });
    const nested = createReleaseManifest(candidate, policy, req,
      { ...facts, changed_paths: ['apps/foo/db/migrations/index.ts'] }, now);
    expect(nested.escalation_flags).toContain('ddl');
  });
  it('escalates DDL mechanically and counts distinct live identities', () => {
    const f = { ...facts, changed_paths: ['migrations/new.sql'] },
      high = createReleaseManifest(sop, policy, req, f, now),
      h = manifestSha256(high);
    const lead = { ...approval, manifest_sha256: h };
    expect(high.min_approvals).toBe(2);
    expect(() => verifyRelease(sop, policy, high, h, f, [lead, lead], now)).toThrow('approval_required');
    expect(() =>
      verifyRelease(sop, policy, high, h, f, [lead, { ...lead, userId: 2, username: 'orders-dba' }], now),
    ).not.toThrow();
  });
  it('enforces inventory deny lists and freeze windows', () => {
    const config = structuredClone(policy);
    config.environments.services.orders!.deny_assets.push('orders-prod');
    expect(() => createReleaseManifest(sop, config, req, facts, now)).toThrow('asset_denied');
    const f = { ...facts, gitlab_freeze: true };
    const frozen = createReleaseManifest(sop, policy, req, f, now),
      h = manifestSha256(frozen);
    expect(() =>
      verifyRelease(
        sop,
        policy,
        frozen,
        h,
        f,
        [
          { ...approval, manifest_sha256: h },
          { ...approval, userId: 2, username: 'orders-release', manifest_sha256: h },
        ],
        now,
      ),
    ).toThrow('deployment_frozen');
  });
});
describe('serialized JumpServer boundary', () => {
  const snapshot = { sha, image_digest: digest, ready: true, restarts: 0, error_rate: 0, p99_ms: 120 };
  function setup() {
    let clock = 0;
    const ledger = new ReconcileLedger(':memory:');
    const transport = {
      observe: vi.fn(async () => snapshot),
      submit: vi.fn(async () => 'receipt'),
      lookup: vi.fn<Transport['lookup']>(async () => 'success'),
    };
    const callbacks = { verifyBaseline: vi.fn(async () => {}), rollbackAlert: vi.fn(async () => {}) };
    const time = {
      now: () => clock,
      sleep: async () => {
        clock += 3600000;
      },
      polls: 2,
    };
    return {
      ledger,
      transport,
      callbacks,
      time,
      run: () => runDeployment(m, 'exec', ledger, transport, callbacks, time),
    };
  }
  it('never resubmits a lost receipt, even for a new manifest on the same target', async () => {
    const t = setup();
    try {
      t.transport.submit.mockRejectedValueOnce(Error('connection lost'));
      await expect(t.run()).rejects.toThrow('connection lost');
      expect(t.ledger.entry(externalKey(m))).toMatchObject({
        status: 'PENDING_RECONCILE',
        action: 'wave-' + m.rollout[0],
        receipt: null,
      });
      t.transport.lookup.mockResolvedValue('unknown');
      await expect(t.run()).rejects.toThrow('PENDING_RECONCILE');
      await expect(
        runDeployment({ ...m, issueIid: 321 }, 'next', t.ledger, t.transport, t.callbacks, t.time),
      ).rejects.toThrow('PENDING_RECONCILE');
      expect(t.transport.submit).toHaveBeenCalledTimes(1);
    } finally {
      t.ledger.close();
    }
  });
  it('recovers a lost nonproduction receipt using the final wave and healthy deployed digest', async () => {
    const t = setup();
    const dev = createReleaseManifest(sop, policy, { ...req, target_env: 'dev' }, facts, now);
    const run = () => runDeployment(dev, 'exec', t.ledger, t.transport, t.callbacks, t.time);
    try {
      t.transport.submit.mockRejectedValueOnce(Error('connection lost'));
      await expect(run()).rejects.toThrow('connection lost');
      t.transport.observe.mockResolvedValueOnce({ ...snapshot, sha: base });
      await expect(run()).rejects.toThrow('PENDING_RECONCILE');
      expect(await run()).toBe('SUCCEEDED');
      expect(t.transport.submit).toHaveBeenCalledTimes(1);
    } finally {
      t.ledger.close();
    }
  });
  it('keeps the reservation after bounded polling and reconciles definitive failure', async () => {
    const t = setup();
    try {
      t.transport.lookup.mockResolvedValue('running');
      await expect(t.run()).rejects.toThrow('PENDING_RECONCILE');
      expect(t.transport.lookup).toHaveBeenCalledTimes(2);
      t.transport.lookup.mockResolvedValue('failed');
      t.transport.observe.mockResolvedValue({ ...snapshot, sha: base });
      expect(await t.run()).toBe('FAILED');
      expect(t.transport.submit).toHaveBeenCalledTimes(1);
    } finally {
      t.ledger.close();
    }
  });
  it('rolls back on the first breached sample and emits the rollback callback', async () => {
    const t = setup();
    try {
      t.transport.observe
        .mockResolvedValueOnce({ ...snapshot, p99_ms: 900 })
        .mockResolvedValueOnce({ ...snapshot, sha: base });
      expect(await t.run()).toBe('ROLLED_BACK');
      expect(t.transport.submit.mock.calls).toEqual([
        [m, externalKey(m), 'wave-' + m.rollout[0]],
        [m, externalKey(m), 'rollback'],
      ]);
      expect(t.callbacks.rollbackAlert).toHaveBeenCalledOnce();
    } finally {
      t.ledger.close();
    }
  });
  it('replays completed delivery without sending again', async () => {
    const t = setup();
    try {
      expect(await t.run()).toBe('SUCCEEDED');
      expect(await t.run()).toBe('SUCCEEDED');
      expect(t.transport.submit).toHaveBeenCalledTimes(m.rollout.length);
    } finally {
      t.ledger.close();
    }
  });
});
describe('independent candidate gates', () => {
  it('denies traversals and mixed-track changes', () => {
    expect(() => verifyTrack('sop', ['sop/services/a.sop.yml', '.gitlab-ci.yml'])).toThrow();
    expect(() => verifyTrack('skills', ['skills/../policy/file.md'])).toThrow();
    expect(() => verifyTrack('skills', ['skills/release/SKILL.md'])).not.toThrow();
  });
  it('rejects recipe skills and invalid frontmatter', () => {
    expect(() => verifySkill('not a skill')).toThrow();
    expect(() => verifySkill('---\nname: foo\ndescription: release\n---\n1. Run deployment')).toThrow();
  });
  const header = '---\nname: release\ndescription: 发布约束\n---\n';
  it('accepts numbered domain constraints and declarative fenced examples', () => {
    expect(() => verifySkill(header + '```yaml\nfreeze_windows: []\n```')).not.toThrow();
    expect(() => verifySkill(header + '~~~~text\n~~~\n~~~~')).not.toThrow();
    expect(() => verifySkill(header + '> ~~~yaml\n> freeze_windows: []\n> ~~~')).not.toThrow();
    for (const lang of ['yaml', 'yml', 'json', 'mermaid', 'text']) {
      expect(() => verifySkill(header + '1. 数据库迁移须保持新旧版本双读兼容。\n```' + lang + '\n{}\n```'))
        .not.toThrow();
    }
  });
  it.each([
    '~~~bash\nrm -rf "$HOME"\n~~~', '```\nrm -rf /tmp/x\n```', '~~~python\npass\n~~~',
    '```yaml\nx: 1', '```yaml\nx: 1\n~~~', '~~~~text\nexample\n~~~',
    '> ```yaml\n```python\npass\n```', '```text\nexample\n- ```',
    '1. Call the deployment tool.', '2、执行发布', '第三步：核对版本', 'Step 2: inspect',
    '先调用工具', 'call deploy()', '```bash\necho ok\n```', 'Run curl https://example.invalid',
    'npm exec worker', 'kubectl get pods', 'glpat-example', 'glrt-example', 'gldt-example', 'sk-example',
    '-----BEGIN PRIVATE KEY-----', '10.0.1.2', '192.168.1.2', '172.31.1.2',
  ])('rejects procedural or sensitive skill content %#', (body) => {
    expect(() => verifySkill(header + body)).toThrow('anti-script or secret check failed');
  });
});

describe('Expand and Contract SQL', () => {
  const path = 'db/migrations/002.sql';
  it('includes SQL embedded in a migration script', () => {
    expect(detectIrreversibleDdl([{ new_path: 'migrations/step.ts', diff: "+db.execute('DROP TABLE old')" }]))
      .toEqual(['migrations/step.ts: DROP TABLE']);
  });
  it('keeps additive SQL high risk and ignores headers, comments, literals and removed statements', () => {
    const diff = [
      '+++ b/db/migrations/002.sql', '-DROP TABLE old;', '+-- DROP COLUMN test',
      '+CREATE TABLE example (id INTEGER);', '+ALTER TABLE example ADD COLUMN status TEXT NULL;',
      '+CREATE INDEX CONCURRENTLY ix ON example(id);', '+/* DROP TABLE foo;', '+TRUNCATE bar; */',
      "+INSERT INTO logs VALUES ('DROP TABLE');", '+SELECT 1;',
    ].join('\n');
    expect(detectIrreversibleDdl([{ new_path: path, diff }, { new_path: 'docs/note.md', diff: '+DROP TABLE x' }])).toEqual([]);
    const manifest = createReleaseManifest(sop, policy, req, { ...facts, changed_paths: [path] }, now);
    expect(manifest.escalation_flags).toContain('ddl');
    expect(manifest.required_roles).toEqual(expect.arrayContaining(['dba', 'tech-lead']));
    expect(manifest.min_approvals).toBeGreaterThanOrEqual(2);
    expect(manifest.rollout).toEqual([5, 25, 100]);
  });
  it('keeps constraint, index and column attribute changes eligible for DDL review', () => {
    const changes = [
      'DROP CONSTRAINT fk_a', 'DROP INDEX idx_a', 'DROP KEY k_a', 'DROP PRIMARY KEY', 'DROP FOREIGN KEY fk_a',
      'DROP UNIQUE u', 'DROP CHECK valid', 'ALTER COLUMN c DROP DEFAULT', 'ALTER COLUMN c DROP NOT NULL',
      'ALTER COLUMN c DROP EXPRESSION', 'ALTER COLUMN c DROP IDENTITY', 'RENAME CONSTRAINT a TO b',
      'RENAME INDEX a TO b',
    ];
    const diff = changes.map((change) => '+ALTER TABLE t ' + change + ';').join('\n');
    const irreversible_ddl = detectIrreversibleDdl([{ new_path: path, diff }]);
    expect(irreversible_ddl).toEqual([]);
    const live = createReleaseManifest(sop, policy, req, { ...facts, changed_paths: [path], irreversible_ddl }, now);
    expect(live.risk_tier).toBe('high');
    expect(live.escalation_flags).toContain('ddl');
  });
  it.each([
    ['DROP TABLE records;', 'DROP TABLE'], ['ALTER TABLE t\n  DROP COLUMN c;', 'DROP COLUMN'],
    ['ALTER TABLE t DROP legacy_col', 'DROP COLUMN'],
    ['ALTER TABLE t DROP IF EXISTS legacy_col', 'DROP COLUMN'],
    ['ALTER TABLE t DROP "constraint"', 'DROP COLUMN'],
    ['ALTER TABLE t RENAME legacy_col TO new_col', 'RENAME COLUMN'],
    ['ALTER TABLE t RENAME `old name` TO `new name`', 'RENAME COLUMN'],
    ['ALTER TABLE t MODIFY COLUMN col BIGINT', 'ALTER TYPE'],
    ['ALTER TABLE t MODIFY col BIGINT', 'ALTER TYPE'],
    ['ALTER TABLE t CHANGE old_col new_col BIGINT', 'ALTER TYPE'],
    ['ALTER TABLE t CHANGE COLUMN `old-col` new_col BIGINT', 'ALTER TYPE'],
    ['ALTER TABLE t ALTER COLUMN "order-id" TYPE BIGINT', 'ALTER TYPE'],
    ['ALTER TABLE t ALTER COLUMN "order id" SET DATA TYPE TEXT', 'ALTER TYPE'],
    ['ALTER TABLE t ALTER [order id] TYPE TEXT', 'ALTER TYPE'],
    ['TRUNCATE [old orders]', 'TRUNCATE'],
    ['TRUNCATE "orders";', 'TRUNCATE'], ['TRUNCATE TABLE t;', 'TRUNCATE'],
    ['ALTER TABLE t ALTER COLUMN c SET DATA TYPE int;', 'ALTER TYPE'],
    ['ALTER TABLE t ALTER c TYPE int;', 'ALTER TYPE'], ['ALTER TABLE t RENAME COLUMN c TO d;', 'RENAME COLUMN'],
    ['RENAME TABLE x TO y;', 'RENAME TABLE'], ['ALTER TABLE t RENAME TO old;', 'RENAME TABLE'],
    ['drop /* reason */\ntable old;', 'DROP TABLE'],
  ])('blocks production for %s and allows non-production verification', (sql, kind) => {
    const diff = '+' + sql.replaceAll('\n', '\n+');
    const irreversible_ddl = detectIrreversibleDdl([
      { old_path: path, new_path: 'other/script', diff }, { new_path: 'db2/other.sql', diff },
    ], ['db']);
    expect(irreversible_ddl).toEqual([path + ': ' + kind]);
    const unsafe = { ...facts, irreversible_ddl, changed_paths: [path] };
    expect(() => createReleaseManifest(sop, policy, req, unsafe, now)).toThrow('irreversible_ddl_blocked');
    expect(() => verifyRelease(sop, policy, m, hash, unsafe, [approval], now)).toThrow('irreversible_ddl_blocked');
    for (const target_env of ['dev', 'staging']) {
      const review = createReleaseManifest(sop, policy, { ...req, target_env }, unsafe, now);
      expect(review.escalation_flags).toContain('ddl');
    }
  });
});
