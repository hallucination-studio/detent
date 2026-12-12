import { describe, it, expect } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { requireSop, stageTier, verifySop } from '../verify-sop-dag.js';
import { compileSop, renderSopMermaidDiff, runShadowReplay } from '../../policy/compile-sop.js';
const standard = 'sop/blueprints/standard-cd.sop.yml',
  orders = 'sop/services/orders.sop.yml';
const ordersCandidate = {
  apiVersion: 'detent.sop/v1',
  service: 'orders',
  extends: standard,
  overrides: { prod_canary: { steps: [5, 30, 100] } },
};
const change = (fn: (doc: ReturnType<typeof parse>) => void) => {
  const doc = parse(readFileSync(standard, 'utf8'));
  fn(doc);
  return { content: stringify(doc) };
};

describe('protected graph proof', () => {
  it.each([
    standard,
    'sop/blueprints/high-risk-cd.sop.yml',
    'sop/blueprints/break-glass-hotfix.sop.yml',
    orders,
  ])('compiles and replays %s', (path) => {
    const sop = requireSop(path);
    const replay = runShadowReplay(sop);
    expect(replay.passed).toBe(true);
    expect(replay.results).toHaveLength(7);
    expect(replay.results.filter((r) => !r.pass)).toEqual([]);
    if (sop.risk === 'high')
      expect(replay.boundary_checks[0]).toEqual({
        name: 'prod_rollout_default', pass: true, detail: '5% → 25% → 100%',
      });
    const ci = parse(compileSop(path));
    expect(ci.detent_prod_gate).toMatchObject({ when: 'manual', allow_failure: false });
    expect(ci.detent_prod_canary).toMatchObject({
      resource_group: path === orders ? 'deploy-orders/prod' : 'deploy-blueprint/prod',
      needs: [{ job: 'detent_prod_gate', artifacts: true }],
    });
    expect(ci.detent_prod_canary.environment.name).toBe(path === orders ? 'orders/prod' : 'blueprint/prod');
  });
  it('normalizes legacy stages and rejects conflicting tier aliases under Article 2', () => {
    const legacy = change((doc) => {
      for (const stage of doc.stages) {
        if (stage.tier) stage.env = stage.tier === 'pre_prod' ? 'staging' : stage.tier;
        delete stage.tier;
      }
    });
    expect(requireSop(standard, legacy).stages.map(stageTier)).toEqual(
      [undefined, 'dev', 'pre_prod', undefined, undefined, 'prod'],
    );
    expect(verifySop(standard, change((doc) => { doc.stages[2].env = 'staging'; })).ok).toBe(true);
    expect(verifySop(standard, change((doc) => { doc.stages[2].env = 'dev'; })))
      .toMatchObject({ ok: false, violated_articles: [2] });
    expect(verifySop(standard, change((doc) => { doc.stages[5].autonomy = 'agent_loop'; })))
      .toMatchObject({ ok: false, violated_articles: [2] });
    expect(verifySop(standard, change((doc) => { doc.stages.splice(5); })))
      .toMatchObject({ ok: false, violated_articles: [4] });
  });
  it('identifies every missing certified block without creating a pipeline', () => {
    const options = change((s) => {
      s.stages[2].uses = 'block/chaos_inject';
      s.stages[3].uses = 'block/nonexistent';
    });
    expect(verifySop(standard, options)).toMatchObject({
      ok: false,
      reason: 'missing_block',
      missing_blocks: ['block/chaos_inject', 'block/nonexistent'],
    });
    expect(() => compileSop(standard, options)).toThrow(/missing_block/);
  });
  it.each([
    ['missing approval', (s: any): unknown => s.stages.splice(4, 1), 1],
    ['bypass at a join', (s: any): unknown => (s.stages[5].needs = ['scan', 'prod_gate']), 1],
    ['cycle', (s: any): unknown => (s.stages[0].needs = ['prod_canary']), 2],
    ['inline command', (s: any): unknown => (s.stages[0].with = { command: 'pwd' }), 2],
    ['SOP script', (s: any): unknown => (s.before_script = ['true']), 2],
    ['conditional expression', (s: any): unknown => (s.stages[5].if = '$CI_JOB_ID'), 2],
    ['jump', (s: any): unknown => (s.stages[5].goto = 'build'), 2],
    ['arbitrary threshold', (s: any): unknown => (s.stages[5].with.auto_rollback_on.error_rate_gt = 1), 2],
    ['overflow', (s: any): unknown => s.stages.push(...s.stages), 2],
    ['missing staging proof', (s: any): unknown => s.stages.splice(2, 1), 3],
    ['production-capable block in staging', (s: any): unknown => (s.stages[5].tier = 'pre_prod'), 2],
  ] as const)('rejects %s', (_name, mutate, article) => {
    expect(verifySop(standard, change(mutate))).toMatchObject({
      ok: false,
      reason: 'constitution_violation',
      violated_articles: [article],
    });
  });
  it('rejects an unapproved high-risk gate', () => {
    expect(
      verifySop(
        standard,
        change((s) => (s.risk = 'high')),
      ),
    ).toMatchObject({ ok: false, violated_articles: [1] });
  });
  it('rejects symlinked policies and missing constitution files', () => {
    const root = mkdtempSync(join(tmpdir(), 'sop-verify-'));
    try {
      cpSync('sop', join(root, 'sop'), { recursive: true });
      cpSync('constitution', join(root, 'constitution'), { recursive: true });
      symlinkSync(join(process.cwd(), 'policy'), join(root, 'policy'));
      expect(verifySop(orders, { root }).ok).toBe(false);
      rmSync(join(root, 'constitution/articles.yml'));
      expect(verifySop(orders, { root }).ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('isolates protected parents and exposes a parameter-only change on the review card', () => {
    const doc = {
      ...ordersCandidate,
      freeze_windows: [{ cron: '0 19-23 * * *', tz: 'Asia/Shanghai', allow_break_glass: false }],
    };
    const after = requireSop(orders, { content: stringify(doc) });
    const diff = renderSopMermaidDiff(requireSop(standard), after);
    expect(diff).toContain('19-23');
    expect(diff).toContain('mermaid');
    expect(runShadowReplay(after).passed).toBe(true);
    expect(
      verifySop(orders, { content: stringify({ ...doc, extends: 'sop/services/orders.sop.yml' }) }).ok,
    ).toBe(false);
    expect(
      verifySop(orders, {
        content: stringify({ ...doc, overrides: { prod_gate: { forbid_self_approve: false } } }),
      }).ok,
    ).toBe(false);
  });
  it('fails shadow replay when an existing approval can be bypassed', () => {
    const candidate = requireSop(orders);
    candidate.stages.find((s) => stageTier(s) === 'prod')!.needs = ['scan'];
    expect(runShadowReplay(candidate)).toMatchObject({
      passed: false,
      results: [{ name: 'constitution', pass: false }],
      boundary_checks: [],
    });
  });
  it('replays overlapping local windows independently, including midnight and fractional UTC offsets', () => {
    const candidate = requireSop(orders);
    candidate.freeze_windows = [
      { cron: '0 11-13 * * *', tz: 'Asia/Shanghai', allow_break_glass: false },
      { cron: '0 0-10 * * *', tz: 'Asia/Kathmandu', allow_break_glass: false },
      { cron: '0 3-4 * * *', tz: 'UTC', allow_break_glass: true },
    ];
    const replay = runShadowReplay(candidate);
    expect(replay.passed).toBe(true);
    expect(replay.results).toHaveLength(7);
    expect(replay.boundary_checks.filter((c) => c.name.startsWith('freeze_window_'))).toEqual([
      { name: 'freeze_window_1', pass: true, detail: expect.stringContaining('10:59 open → 11:00 frozen → 12:59 frozen → 13:00 open') },
      { name: 'freeze_window_2', pass: true, detail: expect.stringContaining('23:59 open → 0:00 frozen → 9:59 frozen → 10:00 open') },
      { name: 'freeze_window_3', pass: true, detail: expect.stringContaining('2:59 open → 3:00 frozen → 3:59 frozen → 4:00 open') },
    ]);
  });
  it('fails a rollout boundary independently of the seven historical results', () => {
    const candidate = requireSop(orders);
    candidate.risk_escalation.push({
      when: { diff_matches: ['src/view.ts'] },
      add_approvers: ['role:tech-lead'],
      override_rollout: [10, 100],
    });
    const replay = runShadowReplay(candidate);
    expect(replay.results.filter((r) => r.pass)).toHaveLength(7);
    expect(replay.passed).toBe(false);
    expect(replay.boundary_checks[0]).toEqual({
      name: 'prod_rollout_default', pass: false, detail: '5% → 10% → 25% → 100%',
    });
  });
  it('isolates shadow experiments and activates scoped changes only for matching services', () => {
    const root = mkdtempSync(join(tmpdir(), 'sop-rollout-'));
    try {
      for (const dir of ['sop', 'constitution', 'policy']) cpSync(dir, join(root, dir), { recursive: true });
      const steps = (path: string) =>
        requireSop(path, { root }).stages.find((s) => stageTier(s) === 'prod')!.with.steps;
      const fallback = steps(standard);
      writeFileSync(join(root, orders), stringify({ ...ordersCandidate, mode: 'shadow' }));
      expect(() => steps(orders)).toThrow('shadow mode must live under sop/experiments/');
      const experiment = 'sop/experiments/canary.sop.yml';
      mkdirSync(join(root, 'sop/experiments'), { recursive: true });
      const shadow = { ...ordersCandidate, mode: 'shadow', scope: ['orders'], baseline_sop_sha256: 'a'.repeat(64) };
      expect(verifySop(standard, { root, content: stringify(shadow) }).ok).toBe(false);
      expect(verifySop(orders, { root, content: stringify({ ...shadow, mode: 'scoped' }) }).ok).toBe(false);
      expect(verifySop(experiment, { root, content: stringify(ordersCandidate) }).ok).toBe(false);
      writeFileSync(join(root, orders), stringify(ordersCandidate));
      for (const parent of [standard, orders]) {
        writeFileSync(join(root, experiment), stringify({ ...shadow, extends: parent }));
        expect(steps(experiment)).toEqual([5, 30, 100]);
        expect(runShadowReplay(requireSop(experiment, { root }), undefined, root).passed).toBe(true);
      }
      const scoped = { ...ordersCandidate, mode: 'scoped' };
      writeFileSync(join(root, orders), stringify({ ...scoped, scope: ['orders'] }));
      expect(steps(orders)).toEqual([5, 30, 100]);
      writeFileSync(join(root, orders), stringify({ ...scoped, scope: ['other'] }));
      expect(steps(orders)).toEqual(fallback);
      rmSync(join(root, 'policy/blocks/build_and_attest.yml'));
      expect(verifySop(orders, { root }).ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('compiles a dev-only pipeline without any production-bound job', () => {
    const ci = parse(compileSop(orders, { target: 'dev' }));
    expect(ci.detent_dev_smoke.environment.name).toBe('orders/dev');
    expect(ci.detent_prod_canary).toBeUndefined();
  });
});
