import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readBaselineSha, readReleaseFacts } from '../../policy/gitlab-facts.js';
import { loadPolicy } from '../../policy/release.js';
import { stringify } from 'yaml';
import { GitLab } from '../src/gitlab.js';
import { DeliveryTools } from '../src/tools/index.js';
import { Lessons } from '../src/lessons.js';
import type { Binding } from '../src/auth.js';
import { Fixture, url, sha, digest } from './gitlab-fixture.js';

const alice: Binding = {
  projectId: 1,
  issueIid: 320,
  speakerId: 1,
  speakerUsername: 'alice',
  triggerEventId: 'release',
  eventKind: 'issue_comment',
};
const root = resolve(import.meta.dirname, '../..');
const release = {
  service: 'orders',
  target_env: 'dev' as const,
  git_sha: sha,
  image_digest: digest,
  linked_issues: [],
  pre_env_evidence: [],
  analysis_summary: 'analysis',
  rollback_plan: 'rollback',
  checks: [],
};
it('invalidates superseded and expired cards in place and rejects approval of the old hash', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture(),
      tools = new DeliveryTools(db, f.gl, resolve(import.meta.dirname, '../..'), 1);
    const p = release;
    const first = await tools.call(alice, 'propose_release', p);
    const next = await tools.call(alice, 'propose_release', { ...p, target_env: 'staging' });
    expect(next.manifest_sha256).not.toBe(first.manifest_sha256);
    expect(f.notes.get(320)?.filter((n) => n.body.startsWith('**已作废 · superseded'))).toHaveLength(1);
    await expect(tools.approve(alice, first.manifest_sha256)).rejects.toThrow('inactive');
    db.prepare(
      "UPDATE proposals SET manifest=json_set(manifest,'$.evidence_expires_at',?) WHERE state='active'",
    ).run(new Date(0).toISOString());
    await tools.refreshAll();
    expect(tools.active(alice)).toBeUndefined();
    expect(f.notes.get(320)?.filter((n) => n.body.startsWith('**已作废 · expired'))).toHaveLength(1);
    expect(f.labels.get(320)).toEqual(['bot::blocked']);
  } finally {
    db.close();
  }
});

it.each(['dev', 'staging'] as const)('preserves a cold-start %s card until its baseline moves', async (target_env) => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  f.deployments.clear();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  const propose = () => tools.call(alice, 'propose_release', { ...release, target_env });
  try {
    await expect(tools.call(alice, 'propose_release', { ...release, target_env: 'prod' }))
      .rejects.toThrow('unverified_baseline');
    const first = await propose();
    const manifest = JSON.parse(tools.active(alice)!.manifest);
    expect(manifest).toMatchObject({ expected_prod_base_sha: sha, rollback_sha: sha });
    await tools.refresh(alice);
    expect(tools.active(alice)?.hash).toBe(first.manifest_sha256);

    const installed = 'e'.repeat(40);
    f.deployments.set('orders/' + target_env, installed);
    await tools.refresh(alice);
    expect(tools.active(alice)).toBeUndefined();
    const second = await propose();
    expect(JSON.parse(tools.active(alice)!.manifest).expected_prod_base_sha).toBe(installed);
    await tools.refresh(alice);
    expect(tools.active(alice)?.hash).toBe(second.manifest_sha256);
    f.deployments.set('orders/prod', 'd'.repeat(40));
    await tools.refresh(alice);
    expect(tools.active(alice)).toBeUndefined();
    expect(f.notes.get(320)?.at(-1)?.body).toContain('drifted');
  } finally {
    db.close();
  }
});

it('rejects an invalid production anchor and checks the target environment before using a cold-start SHA', async () => {
  const f = new Fixture();
  const api = vi.spyOn(f.gl, 'api');
  const row = { status: 'success', ref: 'main', environment: { name: 'orders/prod' }, sha };
  const baseline = () => readBaselineSha(f.gl, 1, 'main', 'orders', 'dev', sha);
  for (const invalid of [{ status: 'failed' }, { ref: 'topic' }, { environment: { name: 'other/prod' } }]) {
    api.mockResolvedValueOnce([{ ...row, ...invalid }]);
    await expect(baseline()).rejects.toThrow('unverified_baseline');
  }
  for (const env of ['dev', 'staging'] as const) {
    for (const invalid of [{ environment: row.environment }, { status: 'failed' }, { ref: 'topic' }]) {
      api.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...row, environment: { name: 'orders/' + env }, ...invalid }]);
      await expect(readBaselineSha(f.gl, 1, 'main', 'orders', env, sha)).rejects.toThrow('unverified_baseline');
    }
  }
  api.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  expect(await baseline()).toBe(sha);
  api.mockRejectedValueOnce(Error('read unavailable'));
  await expect(baseline()).rejects.toThrow('read unavailable');
});

it('checks old and new release paths and refuses incomplete or out-of-scope candidate comparisons', async () => {
  const f = new Fixture();
  let comparison: Record<string, unknown> = {
    diffs: [{ old_path: 'migrations/old.sql', new_path: 'src/new.ts' }],
  };
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', async (url, init) =>
    new URL(String(url)).pathname.endsWith('/repository/compare')
      ? Response.json(comparison) : f.transport(url, init));
  const facts = () => readReleaseFacts(gl, { ...release, projectId: 1, issueIid: 320, speakerId: 1 });
  expect((await facts()).changed_paths).toEqual(['migrations/old.sql', 'src/new.ts']);
  const path = 'skills/orders/SKILL.md';
  const candidate = () => gl.candidate(1, url + '/-/issues/320', path, 'candidate', 'review', 'skills');
  const diff = { old_path: path, new_path: path, b_mode: '100644' };
  for (comparison of [{ diffs: Array(1000).fill(diff) }, { diffs: [{ ...diff, too_large: true }] },
    { diffs: [], commits: [{ id: sha }] }]) {
    await expect(facts()).rejects.toThrow('incomplete_git_diff');
  }
  comparison = { diffs: Array(999).fill(diff) };
  expect((await facts()).changed_paths).toEqual([path]);
  comparison = { diffs: [], commits: [{ id: sha }], compare_same_ref: true };
  expect((await facts()).changed_paths).toEqual([]);
  for (comparison of [{ compare_timeout: true, diffs: [diff] }, { overflow: true, diffs: [diff] }, {}]) {
    await expect(facts()).rejects.toThrow('incomplete_git_diff');
    await expect(candidate()).rejects.toThrow('candidate changes exceed allowed path');
  }
  for (const diffs of [[], [diff, diff], [{ ...diff, old_path: 'policy/old.md' }],
    [{ ...diff, b_mode: '120000' }], [{ ...diff, deleted_file: true }]]) {
    comparison = { diffs };
    await expect(candidate()).rejects.toThrow('candidate changes exceed allowed path');
  }
  expect(f.proposals).toHaveLength(0);
  comparison = { diffs: [{ ...diff, old_path: '', new_file: true }] };
  expect(await candidate()).toMatchObject({ state: 'opened' });
});

it('accepts a SOP proposal from a Developer comment and rejects system and unauthorized turns', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  const path = 'sop/services/orders.sop.yml';
  const proposal = {
    target_sop_path: path,
    yaml_content: readFileSync(resolve(root, path), 'utf8'),
    rationale: '限定为本服务',
    rollout_mode: 'scoped',
  };
  try {
    for (const eventKind of ['pipeline_event', 'verification_result', 'rollback_alert'] as const) {
      await expect(tools.call({ ...alice, speakerId: 0, eventKind }, 'propose_sop_change', proposal))
        .rejects.toThrow('access_denied');
    }
    await expect(tools.call({ ...alice, eventKind: 'approval_event' }, 'propose_sop_change', proposal))
      .rejects.toThrow('human turn required');
    expect(f.proposals).toHaveLength(0);
    expect(await tools.call(alice, 'propose_sop_change', proposal)).toMatchObject({ status: 'mr_created' });
    f.denied.add('1:1');
    await expect(tools.call(alice, 'propose_sop_change', proposal)).rejects.toThrow('access_denied');
    expect(f.proposals).toHaveLength(1);
  } finally {
    db.close();
  }
});

it('reads a UTF-8 trace tail across chunks and cancels an oversized stream', async () => {
  const f = new Fixture();
  const bytes = Buffer.from('错'.repeat(24000) + '\n构建失败');
  const chunks = [bytes.subarray(0, 1), bytes.subarray(1, 22001), bytes.subarray(22001)];
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(65536)); },
    cancel,
  });
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(stream))
    .mockResolvedValueOnce(new Response('glpat-' + 'x'.repeat(48000) + '\nfailure at probe'))
    .mockResolvedValueOnce(new Response(oversized));
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', transport);
  const tail = await gl.text('/projects/1/jobs/1/trace');
  expect(Buffer.byteLength(tail)).toBeGreaterThanOrEqual(32768 - 3);
  expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(32768);
  expect(bytes.toString('utf8').endsWith(tail)).toBe(true);
  expect(await gl.text('/projects/1/jobs/1/trace')).toBe('[redacted]\nfailure at probe');
  expect(await gl.text('/projects/1/jobs/2/trace')).toBe('[trace truncated]');
  expect(cancel).toHaveBeenCalledOnce();
});

it('anchors optional proposal fields to protected evidence and fixed policy checks', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  try {
    const { image_digest, pre_env_evidence, checks, ...slim } = release;
    const first = await tools.call(alice, 'propose_release', slim);
    const fixed = loadPolicy(root).environments.services.orders.targets.dev.checks;
    expect(JSON.parse(tools.active(alice)!.manifest)).toMatchObject({ image_digest: digest, checks: fixed });
    const full = await tools.call(alice, 'propose_release', { ...release, checks: fixed, pre_env_evidence: [url + '/-/jobs/7'] });
    expect(full).toMatchObject({ manifest_sha256: first.manifest_sha256, status: 'already_exists' });
    for (const [extra, reason] of [
      [{ image_digest: 'sha256:' + '0'.repeat(64) }, 'build_mismatch'],
      [{ pre_env_evidence: [url + '/-/jobs/999'] }, 'unverified staging evidence'],
      [{ checks: ['unverified'] }, 'unverified release check'],
    ] as const)
      await expect(tools.call(alice, 'propose_release', { ...slim, ...extra })).rejects.toThrow(reason);
    expect(tools.active(alice)?.hash).toBe(first.manifest_sha256);
  } finally {
    db.close();
  }
});

it('serves policy and optional declarative YAML, reading shared linked commit evidence once', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  try {
    const context = await tools.call(alice, 'read_issue_context', {});
    const policy = loadPolicy(root);
    const paths = ['constitution/articles.yml', 'policy/approvers.yml', 'policy/blocks/catalog.yml',
      'policy/environments.yml', 'sop/blueprints/break-glass-hotfix.sop.yml', 'sop/blueprints/high-risk-cd.sop.yml',
      'sop/blueprints/standard-cd.sop.yml', 'sop/services/orders.sop.yml'];
    expect(context.service_context.policy_context).toEqual({
      ...policy.environments.services.orders,
      approvers: { roles: policy.approvers.roles, environments: policy.approvers.environments },
      available_rule_paths: paths,
    });
    expect(context).not.toHaveProperty('rules');
    const mrs = context.linked_items.filter((x: { kind: string }) => x.kind === 'mr');
    expect(mrs).toHaveLength(2);
    for (const mr of mrs)
      expect(mr).toMatchObject({ image_digest: digest, build_url: url + '/-/jobs/7', staging_url: url + '/-/jobs/8' });
    expect(context.pre_env_evidence).toEqual([expect.objectContaining({ job_id: 8 })]);
    for (const path of ['pipelines', 'pipelines/12/jobs', 'jobs/7/artifacts/detent/build.json',
      'jobs/8/artifacts/detent/staging.json', 'repository/branches/main', 'repository/merge_base', 'freeze_periods'])
      expect(f.requests.filter((r) => r === 'GET /projects/1/' + path)).toHaveLength(1);
    const expanded = await tools.call(alice, 'read_issue_context', { include_rules: true });
    expect(expanded.rules).toEqual(Object.fromEntries(paths.map((path) => [path, readFileSync(join(root, path), 'utf8')])));
  } finally {
    db.close();
  }
});

it('confines rule discovery without a service, including symlinked files and directories', async () => {
  const db = new DatabaseSync(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'detent-rules-'));
  try {
    cpSync(join(root, 'policy'), join(dir, 'policy'), { recursive: true });
    const config = loadPolicy(dir).environments;
    config.services.billing = structuredClone(config.services.orders);
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(config));
    mkdirSync(join(dir, 'sop/services'), { recursive: true });
    symlinkSync(join(root, 'sop/blueprints'), join(dir, 'sop/blueprints'));
    symlinkSync(join(root, 'sop/services/orders.sop.yml'), join(dir, 'sop/services/link.sop.yml'));
    writeFileSync(join(dir, 'sop/services/sample.sop.yml'), 'service: sample');
    writeFileSync(join(dir, 'sop/services/extra.ts'), 'source');
    const tools = new DeliveryTools(db, new Fixture().gl, dir, 1);
    const context = await tools.call({ ...alice, issueIid: 321 }, 'read_issue_context', { include_rules: true });
    expect(context.service_context.available_rule_paths).toEqual([
      'policy/approvers.yml', 'policy/blocks/catalog.yml', 'policy/environments.yml', 'sop/services/sample.sop.yml',
    ]);
    expect(Object.keys(context.rules)).toEqual(context.service_context.available_rule_paths);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['unprotected', 'unmerged', 'missing_build'])('reports unknown evidence for %s linked commits', async (failure) => {
  const f = new Fixture();
  const db = new DatabaseSync(':memory:');
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'fixture', async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (failure === 'unprotected' && path.endsWith('/branches/main'))
      return Response.json({ protected: false, commit: { id: sha } });
    if (failure === 'unmerged' && path.endsWith('/merge_base')) return Response.json({ id: 'd'.repeat(40) });
    if (failure === 'missing_build' && path.endsWith('/pipelines')) return Response.json([]);
    return f.transport(url, init);
  });
  try {
    const tools = new DeliveryTools(db, gl, root, 1);
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(context.pre_env_evidence).toEqual([]);
    const mrs = context.linked_items.filter((item: { kind: string }) => item.kind === 'mr');
    expect(mrs).toHaveLength(2);
    for (const mr of mrs) {
      expect(mr.evidence_status).toBe('unknown');
      expect(mr).not.toHaveProperty('build_url');
    }
  } finally {
    db.close();
  }
});

it('reports an empty default branch without reading a branch or commit', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const project = await f.gl.project(1);
  vi.spyOn(f.gl, 'project').mockResolvedValue({ ...project, default_branch: '' });
  const tools = new DeliveryTools(db, f.gl, root, 1);
  try {
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(context.service_context.protected_default_head).toBeNull();
    expect(f.requests.some((r) => r.includes('/repository/branches/') || r.includes('/repository/merge_base'))).toBe(false);
  } finally {
    db.close();
  }
});

it.each(['failed', 'canceled', 'manual'])('attaches bounded, redacted job traces to %s linked MR pipelines', async (status) => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  f.mrPipeline = { id: 100, status };
  const tools = new DeliveryTools(db, f.gl, root, 1);
  try {
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(context.service_context.sop_path).toBe('sop/services/orders.sop.yml');
    const mrs = context.linked_items.filter((item: { kind: string }) => item.kind === 'mr');
    expect(mrs).toHaveLength(2);
    for (const mr of mrs) {
      expect(mr.failed_jobs.map((job: { id: number }) => job.id)).toEqual([51, 52, 53, 54, 55]);
      expect(mr.failed_jobs[0]).toMatchObject({
        id: 51, name: 'verify-1', status: 'failed', stage: 'verify', failure_reason: 'script_failure',
        web_url: url + '/-/jobs/51',
      });
      const padding = '.'.repeat(4000 - 'failed glpat-example /tmp/private'.length);
      expect(mr.failed_jobs[0].log_tail).toBe(padding + 'failed [redacted] [host-path]');
      expect(mr.failed_jobs[1].log_tail).toBe('');
      expect(mr.failed_jobs[2].log_tail).toBe('');
      expect(mr.failed_jobs[4].log_tail).toBe('[redacted]\nprobe failed');
    }
    expect(f.requests.filter((r) => r.endsWith('/trace'))).toEqual(
      [51, 53, 55, 51, 53, 55].map((id) => 'GET /projects/1/jobs/' + id + '/trace'),
    );
  } finally {
    db.close();
  }
});
it('supersedes only an active lesson in the same permission and service domain', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture(),
      index = new Lessons(db, f.gl, 1);
    const data = {
      service: 'orders',
      env: 'dev',
      task_type: 'release',
      conclusion: '原结论',
      applicability: '新版本',
      evidence_urls: [url + '/-/jobs/7'],
    };
    const record = (execution_id: string, extra: object = {}) =>
      index.record(
        {
          ...alice,
          speakerId: 0,
          eventKind: 'verification_result',
          triggerEventId: 'execution:' + execution_id,
        },
        { ...data, execution_id, ...extra },
        data.evidence_urls,
      );
    const a = await record('1');
    await expect(record('2', { env: 'prod', supersedes_lesson_id: a.lesson_id })).rejects.toThrow('domain');
    const b = await record('2', { supersedes_lesson_id: a.lesson_id, conclusion: '新结论' });
    expect((await index.find(alice, {})).lessons.map((l) => l.lesson_id)).toEqual([b.lesson_id]);
    expect(f.notes.get(320)?.at(-1)?.body).toContain('取代的经验');
    f.denied.add('1:1');
    expect((await index.find(alice, {})).lessons).toEqual([]);
  } finally {
    db.close();
  }
});
