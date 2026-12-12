import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readBaselineSha, readReleaseFacts } from '../../policy/gitlab-facts.js';
import { loadPolicy } from '../../policy/release.js';
import { stringify } from 'yaml';
import { GitLab, sha256 } from '../src/gitlab.js';
import { createBot } from '../src/server.js';
import { DeliveryTools } from '../src/tools/index.js';
import { Lessons } from '../src/lessons.js';
import { Inbox } from '../src/queue.js';
import type { Binding, Job } from '../src/auth.js';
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

it('launches with typed API inputs and recovers a lost receipt by API source and pipeline name', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const endpoint = new URL(String(input));
    const token = new Headers(init?.headers).get('private-token');
    if (endpoint.pathname === '/api/v4/projects/1/pipeline') {
      expect(init?.method).toBe('POST');
      expect(token).toBe('pipeline-fixture');
      const response = await f.transport(input, init);
      expect(response.status).toBe(201);
      throw Error('lost receipt');
    }
    expect(token).toBe(init?.method === 'GET' ? 'read-fixture' : 'fixture');
    if (endpoint.pathname.endsWith('/pipelines') && endpoint.searchParams.has('name')) {
      const [pipeline] = f.pipelines;
      expect(endpoint.searchParams.get('source')).toBe('api');
      expect(endpoint.searchParams.get('name')).toBe('detent-delivery-1-320-' + pipeline.inputs.manifest_sha256);
      return Response.json([pipeline]);
    }
    return f.transport(input, init);
  });
  try {
    const withoutToken = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', transport, 'read-fixture');
    await expect(withoutToken.launchPipeline(1, 'main', {})).rejects.toThrow('pipeline launch token unavailable');
    expect(transport).not.toHaveBeenCalled();
    const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', transport, 'read-fixture', 'pipeline-fixture');
    const tools = new DeliveryTools(db, gl, root, 1);
    const { manifest_sha256 } = await tools.call(alice, 'propose_release', release);
    await expect(tools.approve(alice, manifest_sha256)).rejects.toThrow('lost receipt');
    const read = () => tools.call(alice, 'read_issue_context', { include_linked_mrs: false });
    expect((await read()).active_proposal.pipeline_id).toBeNull();
    expect(await tools.approve(alice, manifest_sha256)).toBe(f.pipelines[0].id);
    expect((await read()).active_proposal.pipeline_id).toBe(f.pipelines[0].id);
    expect(f.pipelines).toHaveLength(1);
    const launch = transport.mock.calls.find(([input]) => new URL(String(input)).pathname.endsWith('/pipeline'))!;
    expect(JSON.parse(String(launch[1]?.body))).toEqual({
      ref: 'main', inputs: { purpose: 'delivery', project_id: 1, issue_iid: 320, manifest_sha256,
        proposal_note_id: tools.active(alice)!.note, service: 'orders', target_env: 'dev' },
    });
    await tools.settle(alice, 'detent-1-320-' + manifest_sha256.slice(0, 24), 'success');
    expect((await read()).active_proposal).toBeNull();
  } finally {
    db.close();
  }
});

it.each([
  [400, '{"message":"invalid inputs","error":"fallback"}', 'invalid inputs'],
  [400, '{"message":{"base":["invalid ref"]}}', '{"base":["invalid ref"]}'],
  [403, '{"error":["insufficient_scope"]}', '["insufficient_scope"]'],
  [502, '  upstream\n  failed at /Users/operator/private using glpat-test-only', 'upstream failed at [host-path] using [redacted]'],
  [500, 'glpat-' + 'x'.repeat(220) + ' ' + '😀'.repeat(210), '[redacted] ' + '😀'.repeat(189)],
  [503, '', ''],
] as const)('extracts safe GitLab HTTP %i details (%#)', async (status, raw, detail) => {
  const gl = new GitLab(new URL(url), 'fixture', 99, 'mr-fixture', async () => new Response(raw, { status }));
  await expect(gl.api('/projects/1')).rejects.toMatchObject({
    status, message: 'GitLab HTTP ' + status + (detail ? ': ' + detail : ''),
  });
});

it.each(['propose_sop_change', 'record_lesson'] as const)(
  '%s reports the created MR and redacted gate failure, then reuses the MR on retry', async (name) => {
    const f = new Fixture();
    let gateUnavailable = true;
    const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/pipeline') && gateUnavailable)
        return Response.json({ message: { base: ['rejected glpat-test-only'] } }, { status: 400 });
      if (init?.method === 'POST' && (path.endsWith('/merge_requests') || path.endsWith('/repository/commits')))
        expect(new Headers(init.headers).get('private-token')).toBe('mr-fixture');
      return f.transport(input, init);
    }, 'read-fixture', 'pipeline-fixture');
    const skill = name === 'record_lesson';
    const evidence_urls = [url + '/-/jobs/7'];
    const actor: Binding = skill ? {
      ...alice, speakerId: 0, eventKind: 'verification_result', triggerEventId: 'execution:7',
    } : alice;
    const path = 'sop/services/orders.sop.yml';
    const args = skill ? {
      execution_id: '7', service: 'orders', env: 'dev', task_type: 'release',
      conclusion: 'Verified', applicability: 'orders', evidence_urls,
      skill_proposal: { target_path: 'skills/orders/SKILL.md', title: 'Review', rationale: 'Verified', content: 'Rule' },
    } : { target_sop_path: path, yaml_content: readFileSync(resolve(root, path), 'utf8'),
      rationale: 'Review', rollout_mode: 'scoped' };
    const blocked = vi.fn();
    const inbox = new Inbox(':memory:', async () => {
      const call = () => tools.call(actor, name, args);
      const mr = url + '/-/merge_requests/40';
      const prefix = skill ? 'skill candidate MR ' : 'candidate MR ';
      await expect(call()).rejects.toMatchObject({
        message: prefix + mr + ' created, but launching protected gate pipeline failed: ' +
          'GitLab HTTP 400: {"base":["rejected [redacted]"]}',
      });
      expect(f.proposals.map((proposal) => proposal.web_url)).toEqual([mr]);
      if (skill) {
        const found = await tools.call(alice, 'find_lessons', {});
        expect(found.lessons).toMatchObject([{ verification_level: 'execution', conclusion: 'Verified' }]);
        expect(f.notes.get(320)?.[0].body).not.toContain(mr);
      }
      gateUnavailable = false;
      expect(await call()).toMatchObject(skill ? { skill_mr_url: mr } : { sop_mr_url: mr });
      if (skill) {
        const gate = vi.spyOn(gl, 'ensureCandidateGate');
        expect(await call()).toMatchObject({ status: 'already_recorded', skill_mr_url: mr });
        expect(gate).not.toHaveBeenCalled();
        expect(f.notes.get(320)).toHaveLength(1);
        expect(f.notes.get(320)?.[0].body).toContain('[知识契约候选 MR](' + mr + ')');
      }
    }, blocked);
    const tools = new DeliveryTools(inbox.db, gl, root, 1);
    try {
      inbox.put({ actor, event: { evidence_urls } });
      inbox.start();
      await inbox.idle();
      expect(blocked.mock.calls).toEqual([]);
      expect(f.proposals).toHaveLength(1);
      expect(f.pipelines).toHaveLength(1);
      expect(f.pipelines[0].inputs.mr_iid).toBe(f.proposals[0].iid);
    } finally {
      await inbox.close();
    }
  },
);

it('invalidates superseded and expired cards in place and rejects approval of the old hash', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture(),
      tools = new DeliveryTools(db, f.gl, resolve(import.meta.dirname, '../..'), 1);
    const p = release;
    const first = await tools.call(alice, 'propose_release', p);
    const next = await tools.call(alice, 'propose_release', { ...p, target_env: 'staging' });
    expect(next.manifest_sha256).not.toBe(first.manifest_sha256);
    const card = tools.active(alice)!;
    const manifest = JSON.parse(card.manifest);
    const read = () => tools.call(alice, 'read_issue_context', { include_linked_mrs: false });
    expect((await read()).active_proposal).toEqual({
      manifest_sha256: next.manifest_sha256,
      proposal_note_id: card.note, proposal_url: next.proposal_comment_url, pipeline_id: null,
      service: 'orders', target_env: 'staging', git_sha: sha, image_digest: digest,
      target_tier: 'pre_prod', target_baseline_sha: sha, rollback_sha: sha,
      expected_prod_base_sha: next.expected_prod_base_sha, evidence_expires_at: next.evidence_expires_at,
      risk_tier: next.risk_tier, escalation_flags: next.escalation_flags,
      required_roles: next.required_approvers_summary, min_approvals: 0, rollout: manifest.rollout,
    });
    expect(f.notes.get(320)?.filter((n) => n.body.startsWith('**已作废 · superseded'))).toHaveLength(1);
    await expect(tools.approve(alice, first.manifest_sha256)).rejects.toThrow('inactive');
    db.prepare(
      "UPDATE proposals SET manifest=json_set(manifest,'$.evidence_expires_at',?) WHERE state='active'",
    ).run(new Date(0).toISOString());
    await tools.refreshAll();
    expect(tools.active(alice)).toBeUndefined();
    expect((await read()).active_proposal).toBeNull();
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

it('rejects collapsed migration diffs on either side of an in-scope rename only', async () => {
  const f = new Fixture();
  const policy = loadPolicy(root);
  policy.environments.services.orders.sources = [{ project_id: 1, path_prefixes: ['apps/orders'] }];
  const read = (old_path: string, new_path: string, collapsed?: boolean) => {
    f.reads.set('/projects/1/repository/compare', {
      diffs: [{ old_path, new_path, collapsed, too_large: false, diff: '' }],
    });
    return readReleaseFacts(f.gl, { ...release, projectId: 1, issueIid: 320, speakerId: 1, target_env: 'prod' },
      false, { policy });
  };
  const migration = 'apps/orders/db/migrations/001.ts';
  const lock = 'apps/orders/package-lock.json';
  await expect(read(migration, lock, true)).rejects.toThrow('incomplete_git_diff');
  await expect(read(lock, 'apps/orders/002.sql', true)).rejects.toThrow('incomplete_git_diff');
  expect((await read(lock, lock, true)).changed_paths).toEqual([lock]);
  expect((await read('apps/billing/002.sql', lock, true)).changed_paths).toEqual([lock]);
  expect((await read(migration, migration)).changed_paths).toEqual([migration]);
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

it('validates normalized SOPs, cited evidence and rejected candidates without GitLab writes', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  const candidate = {
    apiVersion: 'detent.sop/v1', extends: 'sop/blueprints/standard-cd.sop.yml', mode: 'scoped',
  };
  const validate = (yaml_content: string, extra: object = {}) => tools.call(alice, 'propose_sop_change', {
    target_sop_path: 'sop/services/orders.sop.yml', rationale: 'Review', rollout_mode: 'scoped',
    dry_run: true, yaml_content, ...extra,
  });
  try {
    const yaml = stringify(candidate);
    expect(await validate(yaml, { cited_evidence_urls: [url + '/-/jobs/7'] })).toMatchObject({
      status: 'validated', effective_rollout: { mode: 'scoped', scope: ['orders'] },
      preflight: { l0_ok: true, shadow_replay: { passed: 7, total: 7, all_passed: true } },
    });
    expect(f.requests).toContain('GET /projects/1/jobs/7');
    await expect(validate(yaml, { cited_evidence_urls: [url + '/-/jobs/999'] })).rejects.toThrow('404');
    await expect(validate(yaml, { rollout_mode: 'shadow' })).rejects.toThrow('rollout mode mismatch');
    await expect(validate(yaml, { target_sop_path: 'sop/blueprints/custom.sop.yml' }))
      .rejects.toThrow('scoped rollout requires a named service');
    for (const invalid of ['[', 'scalar', '[]', 'stages: *missing', yaml + 'mode: scoped\n'])
      expect(await validate(invalid, { dry_run: false })).toMatchObject({
        status: 'rejected', reason: 'constitution_violation', ok: false,
      });
    const impossible = stringify({ ...candidate, overrides: { prod_gate: { min_approvals: 8 } } });
    expect(await validate(impossible)).toMatchObject({
      status: 'rejected', reason: 'shadow_replay_failed', effective_rollout: { mode: 'scoped', scope: ['orders'] },
      preflight: { l0_ok: true, shadow_replay: { all_passed: false, total: 7 } },
    });
    await expect(validate(impossible, { dry_run: false })).rejects.toThrow('shadow replay failed');
    f.denied.add('1:1');
    await expect(validate(yaml)).rejects.toThrow('access_denied');
    expect(f.requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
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

it('advertises the optional parameter contracts and carries verified reads through MCP', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  const server = tools.mcp(alice, vi.fn(), { readVerified: true });
  const client = new Client({ name: 'fixture', version: '1' });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(receiver);
    await client.connect(caller);
    const { tools: advertised } = await client.listTools();
    expect(advertised.map((tool) => tool.name)).toEqual([
      'read_issue_context', 'find_lessons', 'propose_release', 'record_lesson', 'propose_sop_change', 'propose_skill_change',
    ]);
    for (const [name, field, type] of [
      ['read_issue_context', 'skill_paths', 'array'],
      ['record_lesson', 'verification_level', 'string'],
      ['record_lesson', 'resolution_evidence_urls', 'array'],
      ['propose_skill_change', 'cited_lesson_ids', 'array'],
      ['propose_skill_change', 'dry_run', 'boolean'],
      ['read_issue_context', 'service', 'string'],
      ['read_issue_context', 'rule_paths', 'array'],
      ['find_lessons', 'service', 'string'],
      ['find_lessons', 'cursor', 'string'],
      ['propose_release', 'checks', 'array'],
      ['propose_sop_change', 'cited_evidence_urls', 'array'],
      ['propose_sop_change', 'dry_run', 'boolean'],
    ]) {
      const schema = advertised.find((tool) => tool.name === name)!.inputSchema;
      expect(schema.properties?.[field]).toMatchObject({ type });
      expect(schema.required ?? []).not.toContain(field);
    }
    const permitted = vi.spyOn(f.gl, 'actorPermitted');
    const result = await client.callTool({ name: 'read_issue_context', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining(url + '/-/issues/320') })]);
    expect(permitted).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
    db.close();
  }
});

it('reuses verified reads and checks every direct call and every proposal', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  const permitted = vi.spyOn(f.gl, 'actorPermitted').mockResolvedValue(false);
  try {
    for (const name of ['read_issue_context', 'find_lessons'] as const) {
      await tools.call(alice, name, {}, { readVerified: true });
      expect(permitted).not.toHaveBeenCalled();
      await expect(tools.call(alice, name, { readVerified: true })).rejects.toThrow('access_denied');
      expect(permitted.mock.calls).toEqual([[alice, false]]);
      permitted.mockClear();
    }
    const system = { ...alice, speakerId: 0, eventKind: 'verification_result' as const };
    for (const name of ['record_lesson', 'propose_skill_change'] as const) {
      permitted.mockClear();
      await expect(tools.call(system, name, {})).rejects.toThrow('access_denied');
      expect(permitted.mock.calls).toEqual([[system, false]]);
    }
    for (const name of ['propose_release', 'propose_sop_change', 'record_lesson', 'propose_skill_change'] as const) {
      permitted.mockClear();
      await expect(tools.call(alice, name, {}, { readVerified: true })).rejects.toThrow('access_denied');
      await expect(tools.call(alice, name, {})).rejects.toThrow('access_denied');
      expect(permitted.mock.calls).toEqual([[alice, true], [alice, true]]);
    }
  } finally {
    db.close();
  }
});

it('attributes the latest 20 notes in chronological order and folds only generated card details', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, root, 1);
  try {
    f.note(321, 1, 'outside the latest 20 !91');
    for (let i = 0; i < 16; i++) f.note(321, 1, 'note ' + i);
    const human = f.note(321, 1, '检查 !1\n```mermaid\nflowchart LR\n```');
    const created_at = '2026-01-10T01:00:00Z';
    Object.assign(human, { created_at, author: { id: 1, username: 'alice' } });
    const hash = 'e'.repeat(64);
    const summary = `manifest_sha256 ${hash}\napprove ${hash}\n验收复盘 !92\n${url}/-/jobs/8`;
    const card = f.note(321, f.gl.botId, [
      summary,
      '<details><summary>冻结清单 JSON</summary>\n<pre>' + 'x'.repeat(8000) + '</pre>\n</details>',
      '```mermaid\nflowchart LR\n```',
      '历史回放 7/7',
      '<!-- detent:card -->',
    ].join('\n\n'));
    f.note(321, 98, '### Before\n```mermaid\nflowchart LR\n```\n\n<!-- detent-sop-review:1:2:abc -->');
    const progress = '已受理，正在处理本次工单。';
    await f.gl.putNote({ projectId: 1, issueIid: 321 }, 'turn:older', progress);
    f.note(321, 1, 'system !93').system = true;
    f.note(321, f.gl.botId, progress + '\n\n<!-- detent:' + sha256('turn:' + alice.triggerEventId) + ' -->');
    const context = await tools.call({ ...alice, issueIid: 321 }, 'read_issue_context', {});
    const timeline = context.issue.timeline;
    expect(timeline).toHaveLength(20);
    expect(timeline[0].body).toBe('note 0');
    expect(timeline.slice(-4)).toEqual([
      { id: human.id, author_role: 'human', author_id: 1, author_username: 'alice', created_at,
        url: url + '/-/issues/321#note_' + human.id, body: human.body },
      { id: card.id, author_role: 'bot', author_id: 99, url: url + '/-/issues/321#note_' + card.id,
        body: summary + '\n\n[冻结清单 JSON 已折叠]\n\n[Mermaid 流程图已折叠]\n\n历史回放 7/7' },
      expect.objectContaining({ body: '### Before\n[Mermaid 流程图已折叠]' }),
      expect.objectContaining({ body: progress }),
    ]);
    expect(context.linked_items).toEqual([expect.objectContaining({ url: url + '/-/merge_requests/1' })]);
    expect(context.active_proposal).toBeNull();
  } finally {
    db.close();
  }
});

it('keeps ancestor evidence on its MR and accepts only evidence for the protected default head', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  const ancestor = 'd'.repeat(40);
  const oldDigest = 'sha256:' + 'f'.repeat(64);
  const pipelines: string[] = [];
  const job = (id: number) => url + '/-/jobs/' + id;
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'fixture', async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname.endsWith('/merge_requests/1'))
      return Response.json({ ...(await (await f.transport(input, init)).json()), merge_commit_sha: ancestor });
    if (pathname.endsWith('/merge_base')) return Response.json({ id: searchParams.get('refs[]') });
    if (pathname.endsWith('/pipelines')) {
      const commit = searchParams.get('sha')!;
      pipelines.push(commit);
      return Response.json([{ id: commit === ancestor ? 20 : 21, sha: commit, ref: 'main', source: 'push' }]);
    }
    if (pathname.endsWith('/jobs')) {
      const old = pathname.endsWith('/20/jobs');
      return Response.json((old ? [9, 10] : [11, 12]).map((id) => ({
        id, name: id % 2 ? 'build_and_attest' : 'staging_verify', ref: 'main', status: 'success',
        web_url: job(id), finished_at: f.finished, commit: { id: old ? ancestor : sha }, pipeline: { id: old ? 20 : 21 },
      })));
    }
    if (/\/jobs\/(9|10)\/artifacts/.test(pathname))
      return Response.json({ service: 'orders', git_sha: ancestor, image_digest: oldDigest, green: true, environment: 'staging' });
    return f.transport(input, init);
  });
  try {
    const tools = new DeliveryTools(db, gl, root, 1);
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(pipelines.sort()).toEqual([sha, ancestor]);
    expect(context.linked_items.filter((item: { kind: string }) => item.kind === 'mr')).toMatchObject([
      { git_sha: ancestor, included_in_default_head: true, matches_default_head: false,
        image_digest: oldDigest, build_url: job(9), staging_url: job(10) },
      { git_sha: sha, included_in_default_head: true, matches_default_head: true,
        image_digest: digest, build_url: job(11), staging_url: job(12) },
    ]);
    expect(context.pre_env_evidence).toEqual([expect.objectContaining({ sha, job_id: 12, url: job(12) })]);
    expect(context.release_candidate).toEqual({
      git_sha: sha, image_digest: digest, build_url: job(11), staging_url: job(12),
      accepted_pre_env_evidence: [job(11), job(12)],
    });
    await expect(tools.call(alice, 'propose_release', { ...release, pre_env_evidence: [job(11), job(10)] }))
      .rejects.toThrow(`unverified staging evidence: ${job(10)} does not match candidate ${sha} evidence (${job(11)}, ${job(12)})`);
    expect(tools.active(alice)).toBeUndefined();

    pipelines.length = 0;
    f.note(321, 1, '!1');
    const historical = await tools.call({ ...alice, issueIid: 321 }, 'read_issue_context', {});
    expect(pipelines).toEqual([ancestor]);
    expect(historical.release_candidate).toBeNull();
    expect(historical.pre_env_evidence).toEqual([]);
    pipelines.length = 0;
    expect((await tools.call(alice, 'read_issue_context', { include_linked_mrs: false })).release_candidate).toBeNull();
    expect(pipelines).toEqual([]);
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
    expect(context.service_context).toMatchObject({
      service: 'orders', available_services: expect.arrayContaining(['orders']),
      available_rule_paths: expect.arrayContaining(paths),
    });
    expect(context.service_context.policy_context).toEqual({
      ...policy.environments.services.orders,
      approvers: { roles: policy.approvers.roles, environments: policy.approvers.environments },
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
    expect(expanded.rules).toEqual(Object.fromEntries(context.service_context.available_rule_paths.map((path: string) => [path, readFileSync(join(root, path), 'utf8')])));
  } finally {
    db.close();
  }
});

it('binds one of several services explicitly and reads only allowlisted rules', async () => {
  const db = new DatabaseSync(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'detent-services-'));
  try {
    for (const path of ['policy', 'constitution', 'sop'])
      cpSync(join(root, path), join(dir, path), { recursive: true });
    const config = loadPolicy(dir).environments;
    config.services = { orders: config.services.orders, billing: structuredClone(config.services.orders) };
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(config));
    const f = new Fixture();
    f.note(320, alice.speakerId, 'billing-report 引用了 preorders。');
    const tools = new DeliveryTools(db, f.gl, dir, 1);
    const read = (input: object) => tools.call(alice, 'read_issue_context', input);
    const { service_context: context } = await read({});
    expect(context).toMatchObject({ service: null, sop_path: null, available_services: ['billing', 'orders'] });
    expect(context).not.toHaveProperty('policy_context');
    const path = 'constitution/articles.yml';
    expect(context.available_rule_paths).toContain(path);
    const selected = await read({ service: 'orders', rule_paths: [path] });
    expect(selected.service_context).toMatchObject({
      service: 'orders', sop_path: 'sop/services/orders.sop.yml',
      available_services: context.available_services, available_rule_paths: context.available_rule_paths,
      policy_context: config.services.orders,
    });
    expect(selected.rules).toEqual({ [path]: readFileSync(join(dir, path), 'utf8') });
    const expanded = await read({ include_rules: true, rule_paths: [path] });
    expect(Object.keys(expanded.rules)).toEqual(context.available_rule_paths);
    await expect(read({ service: 'nonexistent' })).rejects.toThrow('unknown_service');
    for (const include_rules of [false, true])
      await expect(read({ include_rules, rule_paths: [path, 'policy/mr-gate.ts'] })).rejects.toThrow('unknown_rule_path');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('confines rule discovery without a service, including symlinked files and directories', async () => {
  const db = new DatabaseSync(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'detent-rules-'));
  try {
    cpSync(join(root, 'policy'), join(dir, 'policy'), { recursive: true });
    const config = loadPolicy(dir).environments;
    config.services = { orders: config.services.orders, billing: structuredClone(config.services.orders) };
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
    expect(context.release_candidate).toBeNull();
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

it('isolates the same pipeline ID across projects and across context reads', async () => {
  const db = new DatabaseSync(':memory:');
  const f = new Fixture();
  f.mrPipeline = { id: 100, status: 'failed' };
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'fixture', async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/issues/321/related_merge_requests'))
      return Response.json([{ project_id: 2, iid: 1 }, { project_id: 2, iid: 6 }]);
    return f.transport(input, init);
  }, 'read-fixture');
  const jobs = vi.spyOn(gl, 'failedJobs');
  const tools = new DeliveryTools(db, gl, root, 1);
  const read = () => tools.call({ ...alice, issueIid: 321 }, 'read_issue_context', {});
  try {
    const remote = await read();
    expect(remote.linked_items).toHaveLength(2);
    expect(remote.linked_items[0]).toMatchObject({ project_id: 2, matches_default_head: true, image_digest: digest });
    expect(remote.release_candidate).toBeNull();
    expect(remote.pre_env_evidence).toEqual([]);
    expect(jobs.mock.calls).toEqual([[2, 100]]);

    f.note(321, 1, '!1 !6');
    jobs.mockRejectedValueOnce(Error('jobs unavailable'));
    const mixed = await read();
    expect(jobs.mock.calls).toEqual([[2, 100], [1, 100], [2, 100]]);
    expect(mixed.linked_items.map((mr: { failed_jobs: unknown[] }) => mr.failed_jobs.length)).toEqual([0, 0, 5, 5]);
    expect(mixed.release_candidate.git_sha).toBe(sha);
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
    expect(f.requests.filter((r) => r.endsWith('/pipelines/100/jobs'))).toHaveLength(1);
    expect(f.requests.filter((r) => r.endsWith('/trace'))).toEqual(
      [51, 53, 55].map((id) => 'GET /projects/1/jobs/' + id + '/trace'),
    );
  } finally {
    db.close();
  }
});
it('browses active lessons by project and row, paging only across authorized results', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture();
    const index = new Lessons(db, f.gl, 1);
    const record = async (projectId: number, execution_id: string, service = 'orders') => {
      const evidence_urls = [url + '/-/jobs/7'];
      const result = await index.record({
        ...alice, projectId, speakerId: 0, eventKind: 'verification_result', triggerEventId: 'execution:' + execution_id,
      }, {
        execution_id, service, env: 'dev', task_type: 'release', conclusion: execution_id,
        applicability: '后续发布', evidence_urls,
      }, evidence_urls);
      return result.lesson_id;
    };
    await record(3, 'hidden-old');
    const local = await record(1, 'local');
    const recent = await record(1, 'local-new');
    const cross = await record(2, 'cross');
    await record(3, 'hidden');
    const billing = await record(2, 'billing', 'billing');
    await record(3, 'hidden-new');
    const newest = await record(2, 'cross-new');
    const reader = { ...alice, issueIid: 321 };
    f.denied.add('3:1');
    const permits = vi.spyOn(f.gl, 'permits');
    const first = await index.find(reader, { limit: 2 });
    expect(first.next_cursor).toBe('1:2');
    const second = await index.find(reader, { limit: 2, cursor: first.next_cursor! });
    expect(second.next_cursor).toBe('0:6');
    const third = await index.find(reader, { limit: 2, cursor: second.next_cursor! });
    expect(third.next_cursor).toBeNull();
    expect([first, second, third].flatMap((page) => page.lessons.map((l) => l.lesson_id)))
      .toEqual([recent, local, newest, billing, cross]);
    expect(first.lessons[0]).toEqual({
      lesson_id: recent, source_issue_url: url + '/-/issues/320',
      issue_comment_url: expect.stringContaining('/issues/320#note_'), updated_at: expect.any(String),
      service: 'orders', env: 'dev', task_type: 'release', conclusion: 'local-new',
      verification_level: 'execution', applicability: '后续发布', evidence_urls: [url + '/-/jobs/7'],
    });

    permits.mockClear();
    const orders = await index.find(reader, { service: 'orders', limit: 4 });
    expect(orders.lessons.map((l) => l.lesson_id)).toEqual([recent, local, newest, cross]);
    expect(orders.next_cursor).toBeNull();
    expect(permits.mock.calls).toEqual([[1, 1], [1, 2], [1, 3]]);
    expect((await index.find(reader, { service: 'order' })).lessons).toEqual([]);
    f.denied.add('2:1');
    expect(await index.find(reader, { cursor: first.next_cursor! })).toEqual({ lessons: [], next_cursor: null });

    const outsider = { ...reader, projectId: 4, speakerId: 4, speakerUsername: 'outsider' };
    for (const project of [1, 2, 3]) f.denied.add(project + ':4');
    expect(await index.find(outsider, {})).toEqual({ lessons: [], next_cursor: null });
    permits.mockClear();
    const system = await index.find({ ...reader, speakerId: 0, eventKind: 'pipeline_event' }, {});
    expect(system.lessons.map((l) => l.lesson_id)).toEqual([recent, local]);
    expect(system.next_cursor).toBeNull();
    expect(permits).not.toHaveBeenCalled();
    for (const cursor of ['bad', '2:1', '1:0', '0:01', '1:-2', '0:1.5'])
      await expect(index.find(reader, { cursor })).rejects.toThrow('invalid_cursor');
  } finally {
    db.close();
  }
});

it('drops a pre-existing lesson_search virtual table at initialization', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE lesson_search USING fts5(x)');
    new Lessons(db, new Fixture().gl, 1);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='lesson_search'").get()).toBeUndefined();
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

it('keeps unregistered projects readable while rejecting another tenant’s release and SOP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-unregistered-'));
  const db = new DatabaseSync(':memory:');
  try {
    for (const path of ['policy', 'constitution', 'sop'])
      cpSync(join(root, path), join(dir, path), { recursive: true });
    const config = loadPolicy(dir).environments;
    config.services = { orders: config.services.orders };
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(config));
    const f = new Fixture();
    const project = await f.gl.project(1);
    const tools = new DeliveryTools(db, f.gl, dir, 1);
    const proposal = await tools.call(alice, 'propose_release', release);
    vi.spyOn(f.gl, 'project').mockResolvedValue({ ...project, path_with_namespace: 'team/payments' });
    const start = f.requests.length;
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(context.service_context).toMatchObject({ service: null, available_services: [], sop_path: null });
    expect(context.release_candidate).toBeNull();
    expect(await tools.call(alice, 'find_lessons', {})).toEqual({ lessons: [], next_cursor: null });
    await expect(tools.call(alice, 'read_issue_context', { service: 'orders' }))
      .rejects.toThrow('service_project_denied');
    await expect(tools.call(alice, 'propose_release', release)).rejects.toThrow('service_project_denied');
    await expect(tools.approve(alice, proposal.manifest_sha256)).rejects.toThrow('service_project_denied');
    for (const service of [undefined, 'orders']) {
      await expect(tools.call(alice, 'propose_sop_change', {
        target_sop_path: service ? 'sop/blueprints/special.sop.yml' : 'sop/services/orders.sop.yml',
        yaml_content: stringify({ apiVersion: 'detent.sop/v1', extends: 'sop/blueprints/standard-cd.sop.yml', service }),
        rationale: 'review', rollout_mode: 'default',
      })).rejects.toThrow('service_project_denied');
    }
    const blueprint = 'sop/blueprints/standard-cd.sop.yml';
    for (const dry_run of [true, false])
      await expect(tools.call(alice, 'propose_sop_change', {
        target_sop_path: blueprint, yaml_content: readFileSync(join(dir, blueprint), 'utf8'),
        rationale: 'review', rollout_mode: 'default', dry_run,
      })).rejects.toThrow('service_project_denied');
    expect(f.proposals).toEqual([]);
    expect(f.requests.slice(start).filter((r) => !r.startsWith('GET '))).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('checks every service in a shared SOP scope before validation or MR creation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-scope-'));
  const db = new DatabaseSync(':memory:');
  try {
    for (const path of ['policy', 'constitution', 'sop'])
      cpSync(join(root, path), join(dir, path), { recursive: true });
    const config = loadPolicy(dir).environments;
    config.services = {
      orders: config.services.orders,
      billing: { ...structuredClone(config.services.orders), projects: ['team/billing'] },
    };
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(config));
    const f = new Fixture();
    const project = await f.gl.project(1);
    vi.spyOn(f.gl, 'project').mockResolvedValue({ ...project, path_with_namespace: 'team/billing' });
    const tools = new DeliveryTools(db, f.gl, dir, 1);
    const change = (scope: string[], dry_run: boolean) => tools.call(alice, 'propose_sop_change', {
      target_sop_path: 'sop/custom.sop.yml',
      yaml_content: stringify({ apiVersion: 'detent.sop/v1', extends: 'sop/blueprints/standard-cd.sop.yml', scope }),
      rationale: 'review', rollout_mode: 'scoped', dry_run,
    });
    expect(await change(['billing'], true)).toMatchObject({ status: 'validated' });
    for (const dry_run of [true, false]) {
      await expect(change(['orders'], dry_run)).rejects.toThrow('service_project_denied');
      await expect(change(['billing', 'orders'], dry_run)).rejects.toThrow('service_project_denied');
    }
    expect(f.proposals).toEqual([]);
    expect(f.requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['binding', 'service'])('invalidates an active card when its %s is removed', async (removed) => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-revoked-'));
  const db = new DatabaseSync(':memory:');
  try {
    for (const path of ['policy', 'constitution', 'sop'])
      cpSync(join(root, path), join(dir, path), { recursive: true });
    const f = new Fixture();
    const tools = new DeliveryTools(db, f.gl, dir, 1);
    const proposal = await tools.call(alice, 'propose_release', release);
    expect(tools.active(alice)?.hash).toBe(proposal.manifest_sha256);
    const config = loadPolicy(dir).environments;
    if (removed === 'service') delete config.services.orders;
    else config.services.orders.projects = ['team/other'];
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(config));
    await tools.refresh(alice);
    expect(tools.active(alice)).toBeUndefined();
    expect(f.notes.get(320)?.at(-1)?.body).toContain('drifted');
    expect(f.labels.get(320)).toEqual(['bot::blocked']);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['prod', 'staging'])('invalidates a staging card when only the %s deployment moves', async (env) => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture();
    const target = 'e'.repeat(40);
    f.deployments.set('orders/staging', target);
    const tools = new DeliveryTools(db, f.gl, root, 1);
    await tools.call(alice, 'propose_release', { ...release, target_env: 'staging' });
    await tools.refresh(alice);
    const card = tools.active(alice)!;
    expect(JSON.parse(card.manifest)).toMatchObject({
      expected_prod_base_sha: f.deployments.get('orders/prod'), target_baseline_sha: target, rollback_sha: target,
    });
    expect(card.body).toContain('生产基线');
    expect(card.body).toContain('目标基线与回退锚点');
    f.deployments.set('orders/' + env, 'f'.repeat(40));
    await tools.refresh(alice);
    expect(tools.active(alice)).toBeUndefined();
    expect(f.notes.get(320)?.at(-1)?.body).toContain('drifted');
  } finally {
    db.close();
  }
});

function regionalReceipts(f: Fixture) {
  const ci = 'https://gitlab.example/team/detent';
  const probes: string[] = [];
  const jobs = [
    { id: 123, target_env: 'pre', tier: 'pre_prod' },
    { id: 124, target_env: 'prod-cn', tier: 'prod' },
  ].map((j) => ({ ...j, web_url: ci + '/-/jobs/' + j.id, ref: 'main', status: 'success' }));
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', async (input, init) => {
    const u = new URL(String(input));
    const path = u.pathname.replace('/api/v4', '');
    if (path === '/projects/2')
      return Response.json({ id: 2, default_branch: 'main', web_url: ci, path_with_namespace: 'team/detent' });
    if (path === '/projects/2/deployments') {
      const name = u.searchParams.get('environment')!;
      probes.push(name);
      const job = jobs.find((j) => 'orders/' + j.target_env === name);
      return Response.json(job ? [{ status: 'success', ref: 'main', environment: { name }, deployable: job }] : []);
    }
    for (const job of jobs) {
      const endpoint = '/projects/2/jobs/' + job.id;
      if (path === endpoint) return Response.json(job);
      if (path === endpoint + '/artifacts/detent-evidence/receipt.json')
        return Response.json({
          version: 1, service: 'orders', source_project_id: 1, ci_project_id: 2, pipeline_id: 101, job_id: job.id,
          build_job_id: 7, target_env: job.target_env, tier: job.tier, git_sha: sha, artifact_digest: digest,
          manifest_sha256: '1'.repeat(64), outcome: 'SUCCEEDED', signature: '2'.repeat(64),
          verified_at: f.finished, expires_at: new Date(Date.now() + 3600000).toISOString(),
        });
    }
    return f.transport(input, init);
  });
  return { gl, ci, jobs, probes };
}

it('exposes tier approvers and probes each prerequisite once across pre → prod-cn → prod-eu', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-regions-'));
  const db = new DatabaseSync(':memory:');
  try {
    for (const path of ['policy', 'constitution', 'sop'])
      cpSync(join(root, path), join(dir, path), { recursive: true });
    const { environments, approvers } = loadPolicy(dir);
    const { staging, prod } = environments.services.orders.targets;
    environments.services.orders.targets = {
      'prod-eu': { ...prod, requires: ['prod-cn'] },
      'prod-cn': { ...structuredClone(prod), requires: ['pre'] },
      pre: { ...staging, requires: [] },
    };
    const tiers = { pre_prod: [], prod: ['prod_approver'] };
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(environments));
    writeFileSync(join(dir, 'policy/approvers.yml'), stringify({ ...approvers, tiers }));
    const f = new Fixture();
    f.deployments.set('orders/pre', sha);
    f.deployments.set('orders/prod-cn', sha);
    const { gl, jobs: [pre, cn], probes } = regionalReceipts(f);
    const tools = new DeliveryTools(db, gl, dir, 2);
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(probes).toEqual(['orders/pre', 'orders/prod-cn']);
    expect(context.service_context.policy_context.approvers.tiers).toEqual(tiers);
    expect(context.release_candidate.staging_url).toBe(pre.web_url);
    expect(context.release_candidate.accepted_pre_env_evidence).toEqual([url + '/-/jobs/7', pre.web_url, cn.web_url]);
    expect(context.pre_env_evidence).toEqual([
      expect.objectContaining({ url: pre.web_url }), expect.objectContaining({ url: cn.web_url }),
    ]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('surfaces a custom pre-production receipt and restricts cross-project citations to Detent jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-pre-'));
  const db = new DatabaseSync(':memory:');
  try {
    for (const path of ['policy', 'constitution', 'sop'])
      cpSync(join(root, path), join(dir, path), { recursive: true });
    const config = loadPolicy(dir).environments;
    const { staging, prod } = config.services.orders.targets;
    config.services = { orders: { ...config.services.orders, targets: {
      pre: { ...staging, requires: [] }, 'prod-eu': { ...prod, requires: ['pre'] },
    } } };
    writeFileSync(join(dir, 'policy/environments.yml'), stringify(config));
    rmSync(join(dir, 'sop/services/orders.sop.yml'));
    const f = new Fixture();
    f.deployments.set('orders/pre', sha);
    f.deployments.set('orders/prod-eu', 'b'.repeat(40));
    const { gl, ci, jobs: [job] } = regionalReceipts(f);
    const tools = new DeliveryTools(db, gl, dir, 2);
    const context = await tools.call(alice, 'read_issue_context', {});
    expect(context.service_context).toMatchObject({
      service: 'orders', sop: { service: 'orders' }, sop_path: 'sop/blueprints/standard-cd.sop.yml',
      current_prod_sha: 'b'.repeat(40),
    });
    expect(context.release_candidate.accepted_pre_env_evidence).toEqual([url + '/-/jobs/7', job.web_url]);
    expect(context.pre_env_evidence).toEqual([expect.objectContaining({ url: job.web_url })]);
    await tools.call(alice, 'propose_release', {
      ...release, target_env: 'prod-eu', pre_env_evidence: [job.web_url],
    });
    expect(tools.active(alice)?.body).toContain('[pre 绿灯](' + job.web_url + ')');
    await expect(gl.evidence(alice, job.web_url)).rejects.toThrow('unverifiable evidence');
    await expect(gl.evidence(alice, job.web_url, 124, 2)).rejects.toThrow('execution mismatch');
    await expect(gl.evidence(alice, ci + '/-/pipelines/1', undefined, 2)).rejects.toThrow('unverifiable evidence');
    const lesson = await tools.lessons.record({
      ...alice, speakerId: 0, eventKind: 'verification_result', triggerEventId: 'execution:123',
    }, {
      execution_id: '123', service: 'orders', env: 'pre', task_type: 'release', conclusion: 'verified',
      applicability: 'future releases', evidence_urls: [job.web_url],
    }, [job.web_url]);
    expect(lesson.status).toBe('recorded');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const ci = 'https://gitlab.example/team/detent';
const unrelated = 'd'.repeat(40);
const failure = url + '/-/jobs/81';
const recovered = url + '/-/jobs/82';
const problem = {
  verification_level: 'incident' as const, service: 'orders', env: 'dev', task_type: 'diagnosis',
  conclusion: '探针超时', applicability: '连接池预热期间', evidence_urls: [failure],
};
const postmortem = {
  ...problem, verification_level: 'postmortem' as const, resolution_evidence_urls: [recovered],
};
const callback: Binding = { ...alice, speakerId: 0, eventKind: 'verification_result', triggerEventId: 'execution:42' };

function problemFixture(repo = 2, dir = root) {
  const f = new Fixture();
  const inbox = new Inbox(':memory:', vi.fn(), vi.fn());
  onTestFinished(() => inbox.close());
  const { db } = inbox;
  const tools = new DeliveryTools(db, f.gl, dir, repo);
  f.reads.set('/projects/2', { id: 2, web_url: ci, default_branch: 'main', path_with_namespace: 'team/detent' });
  f.reads.set('/users/98', { id: 98, state: 'active', bot: true, username: 'protected-ci' });
  function run(project: number, status: string, id: number, pipelineId?: number, commit = sha) {
    const path = (pipelineId ? '/jobs/' : '/pipelines/') + id;
    const web_url = (project === 1 ? url : ci) + '/-' + path;
    f.reads.set('/projects/' + project + path, {
      id, project_id: project, status, web_url, sha: commit,
      ...(pipelineId && { pipeline: { id: pipelineId, sha: commit, project_id: project } }),
    });
    return web_url;
  }
  run(1, 'failed', 81, 71);
  run(1, 'success', 82, 72);
  run(1, 'canceled', 71);
  run(1, 'success', 72);
  for (const id of [sha, unrelated])
    f.reads.set('/projects/1/repository/commits/' + id, { id, web_url: url + '/-/commit/' + id });
  function running(actor: Binding, event: Record<string, unknown>) {
    inbox.put({ actor, event });
    db.prepare("UPDATE inbox SET phase='running' WHERE event_id=?").run(actor.triggerEventId);
  }
  function proposal(pipeline: number, git_sha = sha, issue = 320) {
    const hash = sha256(JSON.stringify([issue, pipeline, git_sha]));
    db.prepare("INSERT INTO proposals(project,issue,hash,manifest,body,state,pipeline) VALUES(1,?,?,?,'','superseded',?)")
      .run(issue, hash, JSON.stringify({ git_sha }), pipeline);
    return hash;
  }
  let nextPipeline = 400;
  function receipt(status: string, iid = 320, jobStatus = status === 'SUCCEEDED' ? 'success' : 'failed') {
    const parent = nextPipeline++;
    const hash = proposal(parent, sha, iid);
    const child = parent + 100;
    f.bridges.set(parent, [{ downstream_pipeline: { id: child, project_id: repo } }]);
    const job = run(repo, jobStatus, parent + 200, child);
    const note = f.note(iid, 98, [
      '### 发布验收 · ' + status, '实测版本 ' + sha,
      `[受保护作业](${job}) · [来源工单](${url}/-/issues/${iid})`,
      `<!-- detent-verification:${hash.slice(0, 24)}:dev_smoke:${status} -->`,
    ].join('\n\n'));
    return url + '/-/issues/' + iid + '#note_' + note.id;
  }
  const record = (data: object, actor = alice) => tools.call(actor, 'record_lesson', data);
  const execution = (id: string) => db.prepare('SELECT execution FROM lessons WHERE id=?').get(id)?.execution;
  const writes = () => f.requests.filter((r) => !r.startsWith('GET '));
  return { f, db, tools, run, running, receipt, proposal, record, execution, writes };
}

it('binds incidents to verified business failures and sorted anchors, ignoring model execution IDs', async () => {
  const { record, execution, receipt, f, tools } = problemFixture();
  const pipeline = url + '/-/pipelines/71';
  const a = await record({ ...problem, execution_id: 'untrusted' });
  expect(execution(a.lesson_id)).toBe('ci:1:71:81');
  expect(await record(problem)).toMatchObject({ status: 'already_recorded', lesson_id: a.lesson_id });
  const b = await record({ ...problem, evidence_urls: [pipeline, failure, failure] });
  expect(execution(b.lesson_id)).toBe('ci:1:71+ci:1:71:81');
  expect(await record({ ...problem, evidence_urls: [failure, pipeline] })).toMatchObject({ lesson_id: b.lesson_id });
  const failed = receipt('FAILED');
  const note = await record({ ...problem, evidence_urls: [failed] });
  expect(execution(note.lesson_id)).toBe('note:1:320:' + failed.split('_').at(-1));
  const urls = ['ROLLED_BACK', 'CANCELED', 'PENDING_RECONCILE', 'BLOCKED', 'FAILED', 'FAILED', 'FAILED']
    .map((status) => receipt(status));
  const combined = await record({ ...problem, evidence_urls: urls });
  const anchors = urls.map((link) => 'note:1:320:' + link.split('_').at(-1)).sort();
  expect(execution(combined.lesson_id)).toBe('incident:' + sha256(anchors.join('\n')).slice(0, 32));
  expect((await tools.call(alice, 'find_lessons', {})).lessons[0]).toMatchObject({ verification_level: 'incident' });
  expect(f.notes.get(320)?.at(-1)?.body).toContain('[故障证据 1](' + urls[0] + ')');
});

it.each(['mr_pipeline', 'delivery_parent', 'delivery_child'])('binds system incident to running %s', async (origin) => {
  const { record, execution, running, run, db } = problemFixture();
  const actor: Binding = { ...alice, speakerId: 0, eventKind: 'pipeline_event', triggerEventId: 'failure' };
  const project = origin === 'mr_pipeline' ? 1 : 2;
  const evidence = run(project, 'canceled', 85, 201, unrelated);
  const data = { ...problem, evidence_urls: [evidence] };
  await expect(record(data, actor)).rejects.toThrow('access_denied');
  running(actor, { pipeline_id: 201, origin, failed_jobs: [{ id: 85, web_url: evidence }] });
  const saved = await record(data, actor);
  expect(execution(saved.lesson_id)).toBe(project === 1 ? 'ci:1:201:85' : 'gate:2:85');
  await expect(record({ ...data, evidence_urls: [run(project, 'failed', 87, 202, unrelated)] }, actor))
    .rejects.toThrow('unverifiable evidence');
  await expect(record(postmortem, actor)).rejects.toThrow('access_denied');
  db.exec("UPDATE inbox SET phase='done'");
  await expect(record(data, actor)).rejects.toThrow('access_denied');
});

it.each([1, 2])('recognizes settled delivery proposals and their own bridges in project %i', async (repo) => {
  const { record, execution, proposal, run, f } = problemFixture(repo);
  proposal(90);
  proposal(91, unrelated, 321);
  f.bridges.set(90, [
    { downstream_pipeline: { id: 92, project_id: repo } }, { downstream_pipeline: { id: 93, project_id: 3 } },
  ]);
  const parent = run(repo, 'failed', 90);
  const child = run(repo, 'failed', 90, 92);
  const pipelineLesson = await record({ ...problem, evidence_urls: [parent] });
  const jobLesson = await record({ ...problem, evidence_urls: [child] });
  expect(execution(pipelineLesson.lesson_id)).toBe(`gate:${repo}:pipeline:90`);
  expect(execution(jobLesson.lesson_id)).toBe(`gate:${repo}:90`);
  expect(jobLesson.lesson_id).not.toBe(pipelineLesson.lesson_id);
  const saved = await record({ ...problem, evidence_urls: [parent, child] });
  expect(execution(saved.lesson_id)).toBe(`gate:${repo}:90+gate:${repo}:pipeline:90`);
  const green = run(repo, 'success', 182, 92);
  expect(await record({ ...postmortem, evidence_urls: [child], resolution_evidence_urls: [green] }))
    .toMatchObject({ status: 'recorded' });
  for (const pipeline of [91, 93])
    await expect(record({ ...problem, evidence_urls: [run(repo, 'failed', pipeline, undefined, unrelated)] }))
      .rejects.toThrow('unverifiable evidence');
});

it('skips missing discussion references while requiring the current Issue and all explicit evidence', async () => {
  const { f, db } = problemFixture();
  f.note(320, 2, 'Earlier discussion mentioned #9999 and !9999');
  const missingIssue = '/projects/1/issues/9999/related_merge_requests';
  const missingMr = '/projects/1/merge_requests/9999';
  const errors = new Map([[missingIssue, 404], [missingMr, 404]]);
  const lookedUp: string[] = [];
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v4', '');
    lookedUp.push(path);
    if (errors.has(path)) return new Response(null, { status: errors.get(path) });
    return f.transport(input, init);
  });
  const tools = new DeliveryTools(db, gl, root, 2);
  const record = (data: object) => tools.call(alice, 'record_lesson', data);
  expect(await record(problem)).toMatchObject({ status: 'recorded' });
  expect(lookedUp).toEqual(expect.arrayContaining([missingIssue, missingMr]));
  expect(await record(postmortem)).toMatchObject({ status: 'recorded' });
  await expect(record({ ...postmortem, resolution_evidence_urls: [url + '/-/merge_requests/9999'] }))
    .rejects.toThrow('unverifiable evidence');
  for (const [path, status] of [
    ['/projects/1/issues/320/related_merge_requests', 404], ['/projects/1/jobs/81', 404],
    [missingIssue, 403], [missingMr, 503],
  ] as const) {
    const previous = errors.get(path);
    lookedUp.length = 0;
    errors.set(path, status);
    await expect(record(problem)).rejects.toThrow('unverifiable evidence');
    expect(lookedUp).toContain(path);
    if (previous === undefined) errors.delete(path);
    else errors.set(path, previous);
  }
});

it('verifies each failure against linked or closing MRs, including explicit references and proposal SHAs', async () => {
  const { f, run, proposal, record } = problemFixture();
  const actor = { ...alice, issueIid: 321 };
  const input = { ...problem, evidence_urls: [run(1, 'failed', 333, 777, unrelated)] };
  await expect(record(input, actor)).rejects.toThrow('unverifiable evidence');
  f.reads.set('/projects/1/repository/commits/' + unrelated + '/merge_requests', [{ project_id: 1, iid: 17 }]);
  f.reads.set('/projects/1/merge_requests/17/closes_issues', [{ project_id: 2, iid: 321 }]);
  await expect(record(input, actor)).rejects.toThrow('unverifiable evidence');
  f.reads.set('/projects/1/merge_requests/17/closes_issues', [{ project_id: 1, iid: 321 }]);
  expect(await record(input, actor)).toMatchObject({ status: 'recorded' });
  f.reads.set('/projects/1/merge_requests/17/closes_issues', []);
  f.note(321, 2, 'See !17 and ' + url + '/-/merge_requests/19');
  expect(await record(input, actor)).toMatchObject({ status: 'already_recorded' });
  f.reads.set('/projects/1/merge_requests/19', { project_id: 1, iid: 19, head_pipeline: { id: 778 } });
  expect(await record({ ...problem, evidence_urls: [run(1, 'failed', 778, undefined, 'f'.repeat(40))] }, actor))
    .toMatchObject({ status: 'recorded' });
  proposal(19, 'e'.repeat(40), 321);
  expect(await record({ ...problem, evidence_urls: [run(1, 'failed', 779, undefined, 'e'.repeat(40))] }, actor))
    .toMatchObject({ status: 'recorded' });
});

it('refuses mixed, forged, unrelated or non-failing evidence and disallowed recording turns without writing', async () => {
  const { f, record, receipt, run, writes } = problemFixture();
  const fake = f.note(320, 1, '### 发布验收 · FAILED\n\nno marker');
  const system = receipt('FAILED');
  f.notes.get(320)!.at(-1)!.system = true;
  const misdirected = run(1, 'failed', 92, 71);
  f.reads.set('/projects/1/jobs/92', { web_url: failure, id: 92, status: 'failed', pipeline: { id: 71, sha } });
  for (const invalid of [
    recovered, failure + '?fake', failure.replace('gitlab.example', 'example.org'), url + '/-/jobs/999',
    run(1, 'failed', 91, 151, unrelated), run(1, 'failed', 151, undefined, unrelated), run(2, 'failed', 88, 71),
    receipt('FAILED', 321), receipt('SUCCEEDED'), receipt('FAILED_EXTRA'), url + '/-/issues/320#note_' + fake.id,
    system, misdirected, url + '/-/commit/' + sha, url + '/-/merge_requests/1',
  ]) await expect(record({ ...problem, evidence_urls: [failure, invalid] })).rejects.toThrow('unverifiable evidence');
  await expect(record({ ...problem, resolution_evidence_urls: [recovered] })).rejects.toThrow('postmortem required');
  for (const actor of [callback, { ...alice, eventKind: 'approval_event' as const }]) {
    await expect(record(problem, actor)).rejects.toThrow('access_denied');
    await expect(record(postmortem, actor)).rejects.toThrow('access_denied');
  }
  f.reads.set('/projects/1/members/all/1', { state: 'active', access_level: 20 });
  await expect(record(problem)).rejects.toThrow('access_denied');
  await expect(record(postmortem)).rejects.toThrow('access_denied');
  expect(writes()).toEqual([]);
});

it.each([1, 2])('binds the full receipt execution ID to its own proposal and protected job in repo %i', async (repo) => {
  const { record, receipt, f, db } = problemFixture(repo);
  const proof = receipt('FAILED');
  const note = f.notes.get(320)!.at(-1)!;
  note.body = note.body.replace('detent-verification:', 'detent-verification:detent-1-320-');
  const input = { ...problem, evidence_urls: [proof] };
  expect(await record(input)).toMatchObject({ status: 'recorded' });
  db.exec('UPDATE proposals SET pipeline=0');
  await expect(record(input)).rejects.toThrow('unverifiable evidence');
});

it('accepts an active CE CI Maintainer on the experience repo and rechecks membership on retry', async () => {
  const { f, receipt, record } = problemFixture();
  const membership = '/projects/2/members/all/98';
  f.reads.set('/users/98', { id: 98, state: 'active', bot: false });
  f.reads.set(membership, { id: 98, state: 'active', access_level: 40 });
  const input = {
    ...postmortem, evidence_urls: [receipt('FAILED'), receipt('CANCELED', 320, 'canceled')],
    resolution_evidence_urls: [receipt('SUCCEEDED')],
  };
  expect(await record(input)).toMatchObject({ status: 'recorded' });
  expect(f.requests.filter((r) => r === 'GET ' + membership)).toHaveLength(1);
  expect(f.requests).not.toContain('GET /projects/1/members/all/98');
  f.reads.set(membership, { id: 98, state: 'active', access_level: 30 });
  await expect(record(input)).rejects.toThrow('unverifiable evidence');
});

it.each([
  ['Developer', {}, { access_level: 30 }],
  ['blocked Maintainer membership', {}, { state: 'blocked' }],
  ['blocked Maintainer account', { state: 'blocked' }, {}],
  ['blocked CI bot', { bot: true, state: 'blocked' }, {}],
  ['mismatched membership', {}, { id: 97 }],
  ['missing membership identity', {}, { id: undefined }],
] as const)('rejects receipt author with %s', async (_case, user, member) => {
  const { f, receipt, record, writes } = problemFixture();
  f.reads.set('/users/98', { id: 98, state: 'active', bot: false, ...user });
  f.reads.set('/projects/2/members/all/98', { id: 98, state: 'active', access_level: 40, ...member });
  await expect(record({ ...problem, evidence_urls: [receipt('FAILED')] })).rejects.toThrow('unverifiable evidence');
  await expect(record({ ...postmortem, resolution_evidence_urls: [receipt('SUCCEEDED')] }))
    .rejects.toThrow('unverifiable evidence');
  expect(writes()).toEqual([]);
});

it.each([
  ['SUCCEEDED', 'failed'], ['SUCCEEDED', 'canceled'], ['FAILED', 'success'], ['BLOCKED', 'running'],
])('rejects a %s receipt linked to a %s protected job', async (status, jobStatus) => {
  const { receipt, record, writes } = problemFixture();
  const proof = receipt(status, 320, jobStatus);
  const input = status === 'SUCCEEDED' ? { ...postmortem, resolution_evidence_urls: [proof] } :
    { ...problem, evidence_urls: [proof] };
  await expect(record(input)).rejects.toThrow('unverifiable evidence');
  expect(writes()).toEqual([]);
});

it('rejects copied receipts from the speaker, a Developer and the collaboration bot', async () => {
  const { f, receipt, record, writes } = problemFixture();
  f.reads.set('/projects/2/members/all/1', { id: alice.speakerId, state: 'active', access_level: 40 });
  for (const status of ['FAILED', 'SUCCEEDED']) {
    receipt(status);
    const valid = f.notes.get(320)!.at(-1)!;
    for (const author of [alice.speakerId, 2, f.gl.botId]) {
      const copy = f.note(320, author, valid.body);
      const proof = url + '/-/issues/320#note_' + copy.id;
      const input = status === 'FAILED' ? { ...problem, evidence_urls: [proof] } :
        { ...postmortem, resolution_evidence_urls: [proof] };
      await expect(record(input)).rejects.toThrow('unverifiable evidence');
    }
  }
  expect(writes()).toEqual([]);
});

it('rejects mismatched receipt statuses, proposal identifiers and unowned or substituted job links', async () => {
  const { f, receipt, record, run, writes } = problemFixture();
  const proof = receipt('FAILED');
  const note = f.notes.get(320)!.at(-1)!;
  const original = note.body;
  const recovery = receipt('SUCCEEDED');
  const success = f.notes.get(320)!.at(-1)!;
  success.body = success.body.replace(':SUCCEEDED -->', ':FAILED -->');
  await expect(record({ ...postmortem, resolution_evidence_urls: [recovery] })).rejects.toThrow('unverifiable evidence');
  const job = ci + '/-/jobs/600';
  const otherJob = run(2, 'failed', 800, 850);
  receipt('FAILED'); // Same status, different proposal on this Issue.
  for (const body of [
    original.replace(':FAILED -->', ':ROLLED_BACK -->'),
    original.replace(':FAILED -->', ':SUCCEEDED -->'),
    original.replace(/verification:[a-f0-9]+:/, 'verification:' + 'a'.repeat(24) + ':'),
    original.replace('verification:', 'verification:detent-1-321-'),
    original.replace('[受保护作业]', '[其他作业]'),
    original.replace(job, url + '/-/jobs/600'),
    original.replace(job, ci + '/-/jobs/999'),
    original.replace(job, otherJob),
    original.replace(job, ci + '/-/jobs/602'),
  ]) {
    note.body = body;
    await expect(record({ ...problem, evidence_urls: [proof] })).rejects.toThrow('unverifiable evidence');
  }
  note.body = original;
  f.reads.set('/projects/2/jobs/600', { id: 600, web_url: otherJob, pipeline: { id: 500 } });
  await expect(record({ ...problem, evidence_urls: [proof] })).rejects.toThrow('unverifiable evidence');
  expect(writes()).toEqual([]);
});

it('grounds recovery in protected commits, merged fixes, green runs and signed-format success notes', async () => {
  const { execution, receipt, tools, f, record } = problemFixture();
  const resolution_evidence_urls = [
    url + '/-/merge_requests/1', url + '/-/commit/' + sha, recovered, url + '/-/pipelines/72', receipt('SUCCEEDED'),
  ];
  const data = { ...postmortem, resolution_evidence_urls };
  const saved = await record(data);
  expect(execution(saved.lesson_id)).toBe('postmortem:' + sha256('ci:1:71:81'));
  expect(await record({ ...data, execution_id: 'ignored' })).toMatchObject({ status: 'already_recorded' });
  expect((await tools.call(alice, 'find_lessons', {})).lessons).toMatchObject([data]);
  const body = f.notes.get(320)?.at(-1)?.body;
  for (const text of ['### 验收复盘', 'postmortem', '[故障证据 1](' + failure + ')',
    ...resolution_evidence_urls.map((u, i) => `[恢复证据 ${i + 1}](${u})`)]) expect(body).toContain(text);
});

it('requires every recovery proof to be successful, reachable and owned by this Issue', async () => {
  const { f, record, writes, receipt, run } = problemFixture();
  await expect(record({ ...problem, verification_level: 'postmortem' })).rejects.toThrow('resolution_evidence_urls');
  await expect(record({ ...postmortem, resolution_evidence_urls: [] })).rejects.toThrow();
  await expect(record({ ...postmortem, evidence_urls: [failure, recovered] })).rejects.toThrow('unverifiable evidence');
  const fix = url + '/-/merge_requests/1';
  f.reads.set('/projects/1/merge_requests/1', { iid: 1, project_id: 1, web_url: fix, state: 'opened', sha });
  const reject = (proof: string) => expect(record({ ...postmortem, resolution_evidence_urls: [recovered, proof] }))
    .rejects.toThrow('unverifiable evidence');
  for (const invalid of [failure, fix, receipt('FAILED'), receipt('SUCCEEDED', 321), url + '/-/merge_requests/77',
    run(1, 'success', 96, 160, unrelated), url + '/-/commit/' + unrelated]) await reject(invalid);
  f.reads.set('/projects/1/repository/merge_base', { id: unrelated });
  await reject(url + '/-/commit/' + sha);
  f.reads.set('/projects/1/repository/branches/main', { protected: false, commit: { id: sha } });
  await reject(url + '/-/merge_requests/6');
  expect(writes()).toEqual([]);
});

it.each([problem, postmortem])('revises a $verification_level in the same Issue idempotently', async (data) => {
  const { record, tools, execution } = problemFixture();
  const old = await record(data);
  const input = { ...data, supersedes_lesson_id: old.lesson_id, conclusion: '修正' };
  await expect(record({ ...input, service: 'other' })).rejects.toThrow('supersedes domain mismatch');
  const next = await record(input);
  expect(execution(next.lesson_id)).toBe(execution(old.lesson_id) + ':rev:' + sha256(old.lesson_id).slice(0, 16));
  expect(await record(input)).toMatchObject({ status: 'already_recorded', lesson_id: next.lesson_id });
  expect((await tools.call(alice, 'find_lessons', {})).lessons).toMatchObject([{ lesson_id: next.lesson_id }]);
  await expect(tools.lessons.citation(alice, old.lesson_id)).rejects.toThrow('access_denied');
});

const releasePath = 'skills/release/SKILL.md';
const skillHeader = '---\r\nname: release\r\ndescription: 发布复核\r\n---\r\n';
const baseline = skillHeader + 'Protected evidence, rollback, permission, lesson.\r\n旧条款 <a> & b\r\n';
const skillInput = {
  target_path: releasePath, base_content_sha256: sha256(baseline),
  content: baseline.replace('旧条款 <a> & b', '新条款\r\n```text\r\n<a> & b\r\n```'),
  title: '发布知识约束', rationale: '补充预热证据', cited_evidence_urls: [recovered],
};
function skillFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'detent-raw-skill-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['policy', 'constitution', 'sop']) cpSync(join(root, name), join(dir, name), { recursive: true });
  mkdirSync(join(dir, 'skills/release'), { recursive: true });
  writeFileSync(join(dir, releasePath), baseline);
  const fixture = problemFixture(1, dir);
  const read = (skill_paths?: string[]) =>
    fixture.tools.call(alice, 'read_issue_context', { skill_paths, include_linked_mrs: false });
  const propose = (input: object, actor = alice) => fixture.tools.call(actor, 'propose_skill_change', input);
  return { ...fixture, dir, read, propose };
}

it('lists published skill paths without exposing sources by default', async () => {
  const { tools } = problemFixture();
  const context = await tools.call(alice, 'read_issue_context', {});
  expect(context.service_context.available_skill_paths).toEqual(expect.arrayContaining([releasePath]));
  expect(context.skill_sources).toBeUndefined();
});

it('round-trips exact UTF-8 sources and hashes, rejecting unlisted, unsafe and sensitive paths', async () => {
  const { dir, read, propose, writes } = skillFixture();
  const write = (path: string, content: string | Buffer) => writeFileSync(join(dir, 'skills', path), content);
  write('bad.name.md', 'ignored');
  write('regular', 'file');
  write('nested.md', baseline);
  write('large.md', '字'.repeat(11000));
  write('secret.md', 'token=hidden');
  write('escaped.md', 'C:\ntext');
  write('invalid.md', Buffer.from([0xff, 0xfe]));
  symlinkSync(join(dir, releasePath), join(dir, 'skills/link.md'));
  symlinkSync(join(dir, 'skills/release'), join(dir, 'skills/alias'));
  symlinkSync(join(dir, 'policy'), join(dir, 'skills/out'));
  expect((await read([])).service_context.available_skill_paths).toEqual([
    'skills/escaped.md', 'skills/invalid.md', 'skills/large.md', 'skills/nested.md', releasePath, 'skills/secret.md',
  ]);
  expect((await read([])).skill_sources).toBeUndefined();
  const sources = (await read([releasePath, releasePath])).skill_sources;
  expect(sources).toEqual([{ path: releasePath, content_utf8: baseline, content_sha256: sha256(baseline) }]);
  for (const path of ['skills/unknown.md', 'skills/../AGENTS.md', 'skills/alias/SKILL.md', 'skills/link.md',
    'skills/out/OPERATIONS.md', 'skills/bad.name.md'])
    await expect(read([releasePath, path])).rejects.toThrow('unknown_skill_path');
  for (const target_path of ['skills/link.md', 'skills/alias/new.md', 'skills/out/new.md', 'skills/regular/new.md'])
    await expect(propose({ ...skillInput, target_path, base_content_sha256: null })).rejects.toThrow('unknown_skill_path');
  await expect(read(['skills/large.md'])).rejects.toThrow('skill_file_too_large');
  await expect(read(['skills/secret.md'])).rejects.toThrow('sensitive_skill_content');
  await expect(read(['skills/escaped.md'])).rejects.toThrow('sensitive_skill_content');
  await expect(read(['skills/invalid.md'])).rejects.toThrow();
  await expect(read(Array(9).fill(releasePath))).rejects.toThrow();
  expect(writes()).toEqual([]);
});

it('enforces admission, grounding, live Developer authority and turn kind on skills', async () => {
  const { propose, f, writes } = skillFixture();
  await expect(propose({ ...skillInput, cited_evidence_urls: [] })).rejects.toThrow('at least one cited lesson');
  await expect(propose({ ...skillInput, cited_evidence_urls: [recovered, url + '/-/jobs/999'] })).rejects.toThrow();
  await expect(propose({ ...skillInput, cited_lesson_ids: ['absent'] })).rejects.toThrow('access_denied');
  await expect(propose({ ...skillInput, target_path: 'policy/other.md' })).rejects.toThrow();
  await expect(propose({ ...skillInput, content: '中'.repeat(11000) })).rejects.toThrow('32768 bytes');
  for (const eventKind of ['pipeline_event', 'rollback_alert'] as const)
    await expect(propose(skillInput, { ...callback, eventKind })).rejects.toThrow('human or verification turn required');
  await expect(propose(skillInput, { ...alice, eventKind: 'approval_event' })).rejects.toThrow('human or verification turn required');
  f.reads.set('/projects/1/members/all/1', { state: 'active', access_level: 20 });
  await expect(propose(skillInput)).rejects.toThrow('access_denied');
  f.reads.delete('/projects/1/members/all/1');
  f.reads.set('/projects/1', { id: 1, path_with_namespace: 'other/team' });
  await expect(propose(skillInput)).rejects.toThrow('service_project_denied');
  expect(writes()).toEqual([]);
});

it('keeps skill CAS conflicts, preflight failures and validation free of GitLab writes', async () => {
  const { propose, writes } = skillFixture();
  for (const expected_base_sha256 of [null, 'f'.repeat(64)])
    expect(await propose({ ...skillInput, base_content_sha256: expected_base_sha256 })).toEqual({
      status: 'base_changed', target_path: releasePath, expected_base_sha256, actual_base_sha256: sha256(baseline),
    });
  expect(await propose({ ...skillInput, target_path: 'skills/new.md' })).toMatchObject({
    status: 'base_changed', expected_base_sha256: sha256(baseline), actual_base_sha256: null,
  });
  for (const [override, reason] of [
    [{ content: baseline }, 'no_changes'], [{ content: 'invalid' }, 'invalid_skill_document'],
    [{ content: skillHeader + 'other' }, 'contract_regression'],
    [{ content: baseline + '1. Run deployment' }, 'anti_script_or_secret'],
    [{ content: baseline + 'glpat-test' }, 'anti_script_or_secret'],
    [{ title: 'token=hidden' }, 'anti_script_or_secret'], [{ rationale: 'Bearer private' }, 'anti_script_or_secret'],
    [{ content: baseline + 'Probe C:\ntext' }, 'anti_script_or_secret'],
    [{ title: 'C:\ntext' }, 'anti_script_or_secret'], [{ rationale: 'C:\ntext' }, 'anti_script_or_secret'],
  ] as const)
    expect(await propose({ ...skillInput, ...override })).toMatchObject({ status: 'rejected', reason });
  expect(await propose({ ...skillInput, dry_run: true })).toMatchObject({
    status: 'validated', target_path: releasePath, base_content_sha256: sha256(baseline),
    content_sha256: sha256(skillInput.content), contract_coverage: 'covered',
    preflight: { ok: true, contracts: { passed: 5, total: 5 }, diff: { removed_clauses: ['旧条款 <a> & b'] } },
  });
  expect(writes()).toEqual([]);
});

it('publishes one grounded MR and escaped proposal card, then folds its diff in the Issue timeline', async () => {
  const { f, record, propose, read } = skillFixture();
  const lesson = await record(postmortem);
  const input = { ...skillInput, cited_lesson_ids: [lesson.lesson_id] };
  const result = await propose(input);
  expect(result).toMatchObject({
    status: 'mr_created', target_path: releasePath, contract_coverage: 'covered',
    skill_mr_url: f.proposals[0].web_url, pipeline_url: f.pipelines[0].web_url, content_sha256: sha256(input.content),
  });
  expect(await propose(input)).toEqual({ ...result, status: 'already_exists' });
  expect(f.proposals).toHaveLength(1);
  const [mr] = f.proposals;
  expect(mr.title).toBe(input.title);
  expect(mr.description).toContain(input.rationale);
  expect(f.pipelines).toMatchObject([{ ref: 'main', inputs: { purpose: 'skills', mr_iid: mr.iid, head_sha: mr.sha } }]);
  expect(f.labels.get(320)).toEqual(['bot::waiting-approval']);
  const notes = f.notes.get(320)!.filter((note) => note.body.startsWith('### 知识契约提案'));
  expect(notes).toHaveLength(1);
  expect(result.issue_comment_url).toBe(url + '/-/issues/320#note_' + notes[0].id);
  for (const part of [input.title, input.rationale, releasePath, lesson.issue_comment_url, recovered, '删改的既有条款',
    '旧条款 &lt;a&gt; &amp; b', '冻结契约回归通过 5/5', '[候选 MR](' + mr.web_url + ')',
    '<details><summary>知识契约 Diff</summary>', '<pre>--- before', '+```text', '+&lt;a&gt; &amp; b'])
    expect(notes[0].body).toContain(part);
  const body = (await read()).issue.timeline.at(-1).body;
  expect(body).toContain('[知识契约 Diff 已折叠]');
  expect(body).not.toContain('--- before');
});

it('limits verification turns to attested URLs and local lessons, with live read checks for human citations', async () => {
  const { tools, f, running, record, propose, run, writes } = skillFixture();
  const local = await record(problem);
  const evidence_urls = [run(2, 'success', 84, 77)];
  const cross = await tools.lessons.record({ ...callback, projectId: 2 }, {
    ...problem, verification_level: 'execution', execution_id: '42', evidence_urls,
  }, evidence_urls);
  const input = {
    ...skillInput, target_path: 'skills/diagnosis/SKILL.md', base_content_sha256: null,
    cited_lesson_ids: [cross.lesson_id], cited_evidence_urls: [], dry_run: true,
  };
  const prior = writes();
  expect(await propose(input)).toMatchObject({ status: 'validated', contract_coverage: 'new_unfrozen' });
  f.denied.add('2:1');
  await expect(propose(input)).rejects.toThrow('access_denied');
  f.denied.clear();
  await expect(propose(input, callback)).rejects.toThrow('verification callback required');
  running(callback, { evidence_urls: [recovered] });
  const permissions = vi.spyOn(f.gl, 'permits');
  await expect(propose(input, callback)).rejects.toThrow('access_denied');
  await expect(propose({ ...skillInput, cited_evidence_urls: [failure] }, callback))
    .rejects.toThrow('evidence not attested for execution');
  await expect(tools.call(callback, 'record_lesson', { ...problem, verification_level: 'execution', execution_id: '42' }))
    .rejects.toThrow('evidence not attested for execution');
  expect(writes()).toEqual(prior);
  const result = await propose({
    ...input, dry_run: false, cited_lesson_ids: [local.lesson_id], cited_evidence_urls: [recovered],
  }, callback);
  expect(result).toMatchObject({ status: 'mr_created', contract_coverage: 'new_unfrozen' });
  expect(permissions).not.toHaveBeenCalled();
  expect(f.notes.get(320)?.at(-1)?.body).toContain('无既有冻结契约（new_unfrozen），请人工 Maintainer 重点审核新增约束');
});

it('reuses the skill candidate after a redacted launch failure', async () => {
  const { propose, f } = skillFixture();
  vi.spyOn(f.gl, 'launchPipeline').mockRejectedValueOnce(Error('failed glpat-sample'));
  await expect(propose(skillInput)).rejects.toThrow(
    'skill candidate MR ' + url + '/-/merge_requests/40 created, but launching protected gate pipeline failed: failed [redacted]',
  );
  expect(f.notes.size).toBe(0);
  expect(f.labels.size).toBe(0);
  expect(await propose(skillInput)).toMatchObject({ status: 'already_exists' });
  expect(f.proposals).toHaveLength(1);
  expect(f.pipelines).toHaveLength(1);
});

const legacySkill = { title: '知识审查', rationale: '复核', target_path: releasePath, content: baseline };
const pipelineActor: Binding = { ...alice, speakerId: 0, eventKind: 'pipeline_event', triggerEventId: 'failure' };
const pipelineEvent = { pipeline_id: 71, origin: 'mr_pipeline', failed_jobs: [{ id: 81, web_url: failure }] };

it('denies a pipeline incident with a legacy skill proposal before any SQLite or GitLab write', async () => {
  const { db, record, running, writes } = problemFixture();
  running(pipelineActor, pipelineEvent);
  const changes = db.prepare('SELECT total_changes() AS count');
  const before = changes.get();
  await expect(record({ ...problem, skill_proposal: legacySkill }, pipelineActor)).rejects.toThrow('access_denied');
  expect(changes.get()).toEqual(before);
  expect(writes()).toEqual([]);
  expect(await record(problem, pipelineActor)).toMatchObject({ status: 'recorded' });
});

it('keeps the retrospective searchable when the configured tenant policy denies a legacy skill MR', async () => {
  const { dir, tools, record, running, f, writes } = skillFixture();
  const policy = loadPolicy(dir).environments;
  policy.services = { orders: { ...policy.services.orders, projects: ['team/payments'] } };
  writeFileSync(join(dir, 'policy/environments.yml'), stringify(policy));
  const candidate = vi.spyOn(f.gl, 'skillCandidate');
  await expect(record({ ...problem, skill_proposal: legacySkill })).rejects.toThrow('service_project_denied');
  const { lessons } = await tools.call(alice, 'find_lessons', {});
  expect(lessons).toMatchObject([{ conclusion: problem.conclusion, verification_level: 'incident' }]);
  expect(f.notes.get(320)?.[0].body).toContain('### 验收复盘');
  expect(writes()).toEqual(['POST /projects/1/issues/320/notes']);
  expect(f.proposals).toEqual([]);
  expect(candidate).not.toHaveBeenCalled();

  // Re-admitting the tenant does not authorize a pipeline event to retry a stored human proposal.
  policy.services.orders.projects = ['team/orders'];
  writeFileSync(join(dir, 'policy/environments.yml'), stringify(policy));
  running(pipelineActor, pipelineEvent);
  expect(await record(problem, pipelineActor)).toMatchObject({ status: 'already_recorded', lesson_id: lessons[0].lesson_id });
  expect(candidate).not.toHaveBeenCalled();
  expect(writes()).toEqual(['POST /projects/1/issues/320/notes']);
  expect(await record(problem)).toMatchObject({ status: 'already_recorded', skill_mr_url: expect.any(String) });
  expect(candidate).toHaveBeenCalledTimes(1);
});

it('settles a replacement before optional MR creation and reuses the stored proposal on retry', async () => {
  const { tools, record, f, db } = problemFixture(1);
  const old = await record(problem);
  const input = {
    ...problem, supersedes_lesson_id: old.lesson_id, conclusion: '修订',
    skill_proposal: legacySkill,
  };
  vi.spyOn(f.gl, 'candidate').mockRejectedValueOnce(Error('candidate failed glpat-test'));
  await expect(record(input)).rejects.toThrow('candidate failed [redacted]');
  const found = await tools.call(alice, 'find_lessons', {});
  expect(found.lessons).toMatchObject([{ conclusion: '修订', verification_level: 'incident' }]);
  expect(f.proposals).toEqual([]);
  const saved = await record({ ...input, skill_proposal: undefined });
  expect(saved).toMatchObject({
    status: 'already_recorded', lesson_id: found.lessons[0].lesson_id, issue_comment_url: found.lessons[0].issue_comment_url,
    skill_mr_url: f.proposals[0].web_url,
  });
  const restarted = new DeliveryTools(db, f.gl, root, 1);
  const gate = vi.spyOn(f.gl, 'ensureCandidateGate');
  expect(await restarted.call(alice, 'record_lesson', input)).toEqual(saved);
  expect(gate).not.toHaveBeenCalled();
  expect(f.notes.get(320)).toHaveLength(2);
});

it('requires explicit true if human review policy is present and supports older protected rules', () => {
  const { dir } = skillFixture();
  const path = join(dir, 'policy/approvers.yml');
  const policy = loadPolicy(dir).approvers;
  expect(policy.skills.require_human_review).toBe(true);
  delete policy.skills.require_human_review;
  writeFileSync(path, stringify(policy));
  expect(loadPolicy(dir).approvers.skills.require_human_review).toBeUndefined();
  writeFileSync(path, stringify({ ...policy, skills: { ...policy.skills, require_human_review: false } }));
  expect(() => loadPolicy(dir)).toThrow();
});

it('round-trips raw skills, both problem origins and a grounded proposal through the MCP SDK', async () => {
  const { tools } = skillFixture();
  const server = tools.mcp(alice, vi.fn(), { readVerified: true });
  const client = new Client({ name: 'issue-mcp', version: '1' });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(receiver);
    await client.connect(caller);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      const [content] = result.content as { text: string }[];
      return JSON.parse(content.text);
    };
    const context = await call('read_issue_context', { skill_paths: [releasePath] });
    expect(context.skill_sources[0].content_utf8).toBe(baseline);
    const incident = await call('record_lesson', problem);
    const fixed = await call('record_lesson', postmortem);
    const cited_lesson_ids = [incident.lesson_id, fixed.lesson_id];
    expect(await call('propose_skill_change', { ...skillInput, cited_lesson_ids })).toMatchObject({
      status: 'mr_created', contract_coverage: 'covered',
    });
  } finally {
    await client.close();
    await server.close();
  }
});

const gap = {
  kind: 'missing_block', capability_id: 'block/check_data', service: 'orders', target_env: 'prod',
  objective: '比较 <订单> & 库存', observed_gap: '缺少只读校验积木',
  requirements: ['校验数量'], acceptance_cases: ['一致时通过', '/close'],
};
const gapId = sha256(JSON.stringify([1, 320, gap.kind, gap.capability_id, 'orders', 'prod'])).slice(0, 24);
const marker = '<!-- detent-capability-gap:v1:' + gapId + ' -->';
function gapBot() {
  const dir = mkdtempSync(join(tmpdir(), 'detent-gap-'));
  const f = new Fixture();
  let reply = JSON.stringify({ capability_gap: gap });
  const turns: Job[] = [];
  const during: string[][] = [];
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, async (job) => {
    turns.push(job);
    during.push(f.labels.get(320)!);
    if (reply === 'fail') throw Error('worker unavailable');
    return reply;
  });
  onTestFinished(async () => {
    await bot.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const human = async (body = reply) => {
    reply = body;
    bot.queue.put({ actor: { ...alice, triggerEventId: 'request-' + turns.length }, event: {} });
    bot.queue.start();
    await bot.queue.idle();
  };
  const post = async (body: object, secret = 'callback') => {
    const raw = JSON.stringify(body);
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method: 'POST', url: '/callbacks/verification',
      headers: { 'x-detent-signature': createHmac('sha256', secret).update(raw).digest('hex') },
    });
    const status = await new Promise<number>((resolve) => {
      let status = 0;
      bot.http.emit('request', req as unknown as IncomingMessage, {
        writeHead(code: number) { status = code; return this; },
        end() { resolve(status); },
      } as unknown as ServerResponse);
    });
    await bot.queue.idle();
    return status;
  };
  return { f, bot, turns, during, human, post, respond: (text: string) => { reply = text; } };
}

it('updates one trusted gap card, folds canonical details, and rejects forged, malformed and unsafe gaps', async () => {
  const { f, bot, human } = gapBot();
  await human();
  const cards = () => f.notes.get(320)!.filter((note) => note.body.startsWith('### 平台能力缺口 · missing_block'));
  expect(cards()).toHaveLength(1);
  const id = cards()[0].id;
  const updated = { ...gap, observed_gap: '尚未认证' };
  await human('```json\n' + JSON.stringify({ capability_gap: updated }) + '\n```');
  expect(cards()).toHaveLength(1);
  expect(cards()[0].id).toBe(id);
  const { body } = cards()[0];
  expect(body.endsWith('\n' + marker)).toBe(true);
  for (const text of ['Detent-Gap: 1#320:' + gapId, '比较 &lt;订单&gt; &amp; 库存', '尚未认证',
    '需求清单', '验收用例', '&#47;close', '<details><summary>能力缺口 JSON</summary>']) expect(body).toContain(text);
  expect(f.notes.get(320)!.filter((n) => n.body.includes('已记录平台能力缺口'))).toHaveLength(2);
  expect(f.notes.get(320)!.some((n) => n.body.includes('正在处理'))).toBe(false);
  expect(f.labels.get(320)).toEqual(['bot::blocked']);
  const read = () => bot.tools.call(alice, 'read_issue_context', { include_linked_mrs: false });
  const context = await read();
  expect(context.open_capability_gaps).toEqual([{ ...updated, gap_id: gapId, note_id: id, url: url + '/-/issues/320#note_' + id }]);
  expect(context.issue.timeline.find((n: { id: number }) => n.id === id).body).toContain('[能力缺口 JSON 已折叠]');
  f.note(320, 2, body);
  f.note(320, 99, body.replaceAll(gapId, 'b'.repeat(24)));
  f.note(320, 99, body.replace('<pre>', '<pre>?'));
  expect((await read()).open_capability_gaps).toEqual(context.open_capability_gaps);
  for (const value of ['curl example.org', '```sql', '~~~', 'sh -c foo', 'sudo', 'kubectl', 'glpat-abc12345678']) {
    await human(JSON.stringify({ capability_gap: { ...gap, acceptance_cases: [value] } }));
    const fallback = f.notes.get(320)!.at(-1)!.body;
    expect(fallback).toContain('capability\\_gap');
    expect(fallback).not.toContain('glpat-');
    expect(fallback).not.toContain(marker);
  }
  f.labels.set(320, ['bot::done']);
  await human(JSON.stringify({ capability_gap: gap }));
  expect(f.labels.get(320)).toEqual(['bot::done']);
});

it('excludes system notes bearing a real Bot gap card from context and publication wakeups', async () => {
  const { bot, f, human, post, turns } = gapBot();
  await human();
  const card = f.notes.get(320)!.find((note) => note.body.endsWith(marker))!;
  card.system = true;
  const context = await bot.tools.call(alice, 'read_issue_context', { include_linked_mrs: false });
  expect(context.open_capability_gaps).toEqual([]);
  expect(await post({ type: 'rules_published', revision: sha, sources: [{ projectId: 1, issueIid: 320, gapId }] }))
    .toBe(202);
  expect(turns).toHaveLength(1);
});

it('skips missing Issues in a publication batch and propagates transient note lookup failures', async () => {
  const { f, human, post, respond, turns } = gapBot();
  await human();
  respond('复验完成');
  const source = { projectId: 1, issueIid: 320, gapId };
  const missing = { ...source, issueIid: 319 };
  const cb = { type: 'rules_published', revision: sha, sources: [missing, source] };
  const notes = vi.spyOn(f.gl, 'notes');
  const failedLookup = (status: number) => new GitLab(f.gl.base, 'fixture', 99, 'fixture',
    async () => Response.json({ message: 'Issue lookup failed' }, { status })).notes(missing);
  notes.mockImplementationOnce(() => failedLookup(502));
  expect(await post(cb)).toBe(503);
  notes.mockRejectedValueOnce(new TypeError('network unavailable'));
  expect(await post(cb)).toBe(503);
  expect(turns).toHaveLength(1);
  notes.mockImplementationOnce(() => failedLookup(404));
  expect(await post(cb)).toBe(202);
  expect(turns.slice(1)).toMatchObject([{ actor: { issueIid: 320, eventKind: 'rules_published' } }]);
  expect(f.labels.get(320)).toEqual(['bot::waiting-approval']);
});

it('authenticates publication sources and resumes only once per revision and bot gap, strictly read-only', async () => {
  const { bot, f, human, turns, post, respond, during } = gapBot();
  const source = { projectId: 1, issueIid: 320, gapId };
  const cb = { type: 'rules_published', revision: sha, sources: [source] };
  expect(await post(cb, 'wrong')).toBe(403);
  expect(await post({ ...cb, extra: 1 })).toBe(400);
  expect(await post({ ...cb, sources: Array(51).fill(source) })).toBe(400);
  expect(await post(cb)).toBe(202);
  f.note(320, 2, '### 平台能力缺口 · missing_block\n\n' + marker);
  expect(await post(cb)).toBe(202);
  expect(turns).toHaveLength(0);
  await human();
  expect(await post({ ...cb, sources: [source, { ...source, projectId: 2 }] })).toBe(403);
  expect(turns).toHaveLength(1);
  await bot.tools.call(alice, 'propose_release', release);
  bot.queue.db.exec("UPDATE proposals SET manifest=json_set(manifest,'$.evidence_expires_at','2000-01-01T00:00:00Z')");
  f.labels.set(320, ['bot::blocked']);
  respond('重新核验通过，请确认。');
  expect(await post(cb)).toBe(202);
  expect(await post(cb)).toBe(202);
  expect(turns).toHaveLength(2);
  const triggerEventId = 'rules:' + sha + ':' + gapId;
  const actor: Binding = { projectId: 1, issueIid: 320, speakerId: 0, speakerUsername: 'system:rules_published',
    triggerEventId, eventKind: 'rules_published' };
  expect(turns[1]).toEqual({ actor, event: { type: cb.type, revision: sha, gap_id: gapId } });
  expect(during[1]).toEqual(['bot::working']);
  expect(f.labels.get(320)).toEqual(['bot::waiting-approval']);
  expect(bot.tools.active(alice)).toBeUndefined();
  expect(bot.queue.db.prepare('SELECT state FROM proposals').get()?.state).toBe('expired');
  expect(await f.gl.actorPermitted(actor, true)).toBe(false);
  expect((await bot.tools.call(actor, 'read_issue_context', {})).open_capability_gaps).toHaveLength(1);
  for (const tool of ['propose_release', 'propose_skill_change', 'propose_sop_change', 'record_lesson'] as const)
    await expect(bot.tools.call(actor, tool, {}, { readVerified: true })).rejects.toThrow('access_denied');
  respond(JSON.stringify({ capability_gap: gap }));
  await post({ ...cb, revision: 'b'.repeat(40) });
  expect(f.labels.get(320)).toEqual(['bot::blocked']);
  respond('fail');
  await post({ ...cb, revision: 'c'.repeat(40) });
  expect(f.labels.get(320)).toEqual(['bot::blocked']);
  f.labels.set(320, ['bot::done']);
  for (const [rev, reply] of [['d', 'verified'], ['e', JSON.stringify({ capability_gap: gap })], ['f', 'fail']]) {
    respond(reply);
    await post({ ...cb, revision: rev.repeat(40) });
    expect(during.at(-1)).toEqual(['bot::done']);
    expect(f.labels.get(320)).toEqual(['bot::done']);
  }
  expect(bot.tools.active(alice)).toBeUndefined();
  expect(f.pipelines).toEqual([]);
});

function isolatedRules() {
  const dir = mkdtempSync(join(tmpdir(), 'detent-m3-'));
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const path of ['policy', 'constitution', 'sop/blueprints']) cpSync(join(root, path), join(dir, path), { recursive: true });
  mkdirSync(join(dir, 'sop/services'));
  const { orders } = loadPolicy(dir).environments.services;
  writeFileSync(join(dir, 'policy/environments.yml'), stringify({ version: 2, services: { orders } }));
  return { dir, db, orders };
}

it.each(['scoped', 'shadow'])('preflights a %s SOP against its scope-only service and regional approvals', async (mode) => {
  const { dir, db, orders } = isolatedRules();
  const { staging, prod } = orders.targets;
  const billing = { projects: ['team/orders'], targets: {
    pre: { ...staging, requires: [] }, 'prod-cn': { ...prod, requires: ['pre'] },
  } };
  writeFileSync(join(dir, 'policy/environments.yml'), stringify(
    { version: 2, services: { accounts: orders, billing } }, { aliasDuplicateObjects: false },
  ));
  const { approvers } = loadPolicy(dir);
  // Only the regional target has fewer eligible approvers than the candidate requires.
  approvers.environments['prod-cn'] = ['regional'];
  approvers.roles.regional = ['regional-lead'];
  writeFileSync(join(dir, 'policy/approvers.yml'), stringify(approvers));
  const tools = new DeliveryTools(db, new Fixture().gl, dir, 2);
  const validate = (service: string) => tools.call(alice, 'propose_sop_change', {
    target_sop_path: mode === 'shadow' ? 'sop/experiments/gate.sop.yml' : 'sop/gate.sop.yml',
    rationale: 'Review regional approval coverage', rollout_mode: mode, dry_run: true,
    yaml_content: stringify({
      apiVersion: 'detent.sop/v1', extends: 'sop/blueprints/standard-cd.sop.yml', scope: [service],
      overrides: { prod_gate: { min_approvals: 2 } },
    }),
  });
  expect(await validate('accounts')).toMatchObject({ status: 'validated' });
  expect(await validate('billing')).toMatchObject({ status: 'rejected', reason: 'shadow_replay_failed' });
});

it('keeps live proposal bytes unchanged through all shadow verdicts, including unexecuted waves and invalid files', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-10T04:00:00Z'));
  onTestFinished(() => { vi.useRealTimers(); });
  const { dir, db } = isolatedRules();
  const f = new Fixture();
  const tools = new DeliveryTools(db, f.gl, dir, 2);
  const parent = 'sop/services/orders.sop.yml';
  writeFileSync(join(dir, parent), stringify({
    apiVersion: 'detent.sop/v1', extends: 'sop/blueprints/standard-cd.sop.yml',
    service: 'orders', overrides: { prod_canary: { bake_minutes: 30 } },
  }));
  const propose = () => tools.call(alice, 'propose_release', { ...release, target_env: 'prod' });
  const original = await propose();
  const frozen = tools.active(alice)!;
  const base = { apiVersion: 'detent.sop/v1', extends: parent, mode: 'shadow', scope: ['orders'],
    baseline_sop_sha256: JSON.parse(frozen.manifest).sop_sha256 };
  const folder = join(dir, 'sop/experiments');
  symlinkSync(join(dir, 'sop/services'), folder);
  await propose();
  expect(tools.active(alice)!.body).toBe(frozen.body);
  rmSync(folder);
  mkdirSync(folder);
  symlinkSync(join(dir, parent), join(folder, 'link.sop.yml'));
  const add = (name: string, content: object) => writeFileSync(join(folder, name + '.sop.yml'), stringify({ ...base, ...content }));
  add('other', { scope: ['billing'] });
  add('elsewhere', { scope: undefined, service: 'billing' });
  const title = '<details><summary>Shadow SOP 旁路对账</summary>';
  const cases = [
    ['equivalent', {}],
    ['more_restrictive', { overrides: { prod_gate: { min_approvals: 2 } } }],
    ['less_restrictive', { overrides: { prod_canary: { bake_minutes: 5 } } }],
    ['not_observable', { overrides: { prod_canary: { steps: [5, 100] } } }],
    ['would_have_blocked', { freeze_windows: [{ cron: '0 4-6 * * *', tz: 'UTC', allow_break_glass: false }] }],
    ['stale_baseline', { baseline_sop_sha256: '0'.repeat(64) }],
    ['evaluation_error', { overrides: { prod_gate: { min_approvals: 0 } } }],
  ] as const;
  for (const [verdict, content] of cases) {
    add(verdict, content);
    expect((await propose()).manifest_sha256).toBe(original.manifest_sha256);
    const active = tools.active(alice)!;
    expect(active.manifest).toBe(frozen.manifest);
    expect(active.note).toBe(frozen.note);
    expect(active.body.split('\n\n' + title)[0]).toBe(frozen.body);
    expect(active.body).toContain('"verdict": "' + verdict + '"');
  }
  const body = f.notes.get(320)![0].body;
  expect(body).toContain('live waves [20,100], counterfactual waves [5,100]');
  expect(body).toContain('"rollout_observability": "not_observable"');
  expect(body.match(/"verdict":/g)).toHaveLength(cases.length);
  const ctx = await tools.call(alice, 'read_issue_context', { include_linked_mrs: false });
  expect(ctx.service_context.available_rule_paths).toContain('sop/experiments/equivalent.sop.yml');
  expect(ctx.issue.timeline[0].body).toContain('[Shadow SOP 旁路对账已折叠]');
  expect(ctx.issue.timeline[0].body).not.toContain('counterfactual');
  rmSync(folder, { recursive: true });
  await propose();
  expect(tools.active(alice)!.body).toBe(frozen.body);
});

function dependencyFixture() {
  const { dir, db, orders } = isolatedRules();
  const dep = { service: 'billing', target_env: 'pre' };
  const billing = { projects: ['team/billing'], targets: { pre: { ...orders.targets.staging, requires: [] } } };
  orders.targets.dev.dependencies = [dep];
  orders.targets.prod.dependencies = [dep];
  writeFileSync(join(dir, 'policy/environments.yml'), stringify({ version: 2, services: { orders, billing } },
    { aliasDuplicateObjects: false }));
  const f = new Fixture();
  const web_url = 'https://gitlab.example/team/detent/-/jobs/23';
  const job = { id: 23, ref: 'main', web_url, status: 'success' };
  f.reads.set('/projects/3', { id: 3, default_branch: 'main', path_with_namespace: 'team/billing' });
  f.reads.set('/projects/2/deployments', [{ ref: 'main', environment: { name: 'billing/pre' }, status: 'success', deployable: job }]);
  const receipt = {
    version: 1, ...dep, source_project_id: 3, ci_project_id: 2, pipeline_id: 27, job_id: job.id,
    build_job_id: 9, tier: 'pre_prod', git_sha: sha, artifact_digest: digest,
    manifest_sha256: 'a'.repeat(64), outcome: 'SUCCEEDED', signature: 'c'.repeat(64),
    verified_at: f.finished, expires_at: new Date(Date.now() + 3600000).toISOString(),
  };
  f.reads.set('/projects/2/jobs/23/artifacts/detent-evidence/receipt.json', receipt);
  f.deployments.set('billing/pre', sha);
  return { f, db, dir, dep, receipt, web_url };
}

it('preserves the active proposal on transient dependency errors but invalidates a missing receipt', async () => {
  const { f, db, dir, dep } = dependencyFixture();
  let failure: number | Error | undefined;
  const gl = new GitLab(f.gl.base, 'fixture', 99, 'mr-fixture', async (input, init) => {
    if (failure && new URL(String(input)).pathname.endsWith('/artifacts/detent-evidence/receipt.json')) {
      if (typeof failure === 'number') return Response.json({}, { status: failure });
      throw failure;
    }
    return f.transport(input, init);
  });
  const tools = new DeliveryTools(db, gl, dir, 2);
  await tools.call(alice, 'propose_release', release);
  const active = tools.active(alice)!;
  expect(JSON.parse(active.manifest).dependency_receipts).toHaveLength(1);
  for (failure of [502, new TypeError('fetch failed'), new DOMException('timed out', 'TimeoutError'),
    Object.assign(new Error('aborted'), { name: 'AbortError' })]) {
    if (typeof failure === 'number') await expect(tools.refresh(alice)).rejects.toMatchObject({ status: failure });
    else await expect(tools.refresh(alice)).rejects.toBe(failure);
    expect(tools.active(alice)).toEqual(active);
    expect(f.labels.get(320)).toEqual(['bot::waiting-approval']);
    expect(f.notes.get(320)!.some((note) => note.body.includes('已作废 · drifted'))).toBe(false);
    const context = await tools.call(alice, 'read_issue_context', { include_linked_mrs: false });
    expect(context.service_context.dependency_receipts).toEqual([{ ...dep, status: 'unmet' }]);
  }
  failure = undefined;
  await tools.refresh(alice);
  expect(tools.active(alice)).toEqual(active);
  failure = 404;
  await tools.refresh(alice);
  expect(tools.active(alice)).toBeUndefined();
  expect(f.labels.get(320)).toEqual(['bot::blocked']);
  expect(f.notes.get(320)![0].body).toContain('已作废 · drifted');
});

it.each([
  '/projects/2', '/projects/2/repository/branches/main',
  '/projects/2/jobs/23/artifacts/detent-evidence/receipt.json', '/projects/3',
])('invalidates the card when a successful dependency read returns null at %s', async (path) => {
  const { f, db, dir } = dependencyFixture();
  const tools = new DeliveryTools(db, f.gl, dir, 2);
  await tools.call(alice, 'propose_release', release);
  expect(tools.active(alice)).toBeDefined();
  f.reads.set(path, null);
  await tools.refresh(alice);
  expect(tools.active(alice)).toBeUndefined();
  expect(f.labels.get(320)).toEqual(['bot::blocked']);
});

it('reports each dependency once, freezes its verified job, and invalidates the card on source drift or rollback', async () => {
  const { f, db, dir, dep, receipt, web_url } = dependencyFixture();
  const tools = new DeliveryTools(db, f.gl, dir, 2);
  const context = async () => (await tools.call(alice, 'read_issue_context', { include_linked_mrs: false }))
    .service_context.dependency_receipts;
  expect(await context()).toMatchObject([{ ...dep, status: 'verified', receipt: { job_id: 23, url: web_url } }]);
  expect(f.requests.filter((r) => r === 'GET /projects/2/deployments')).toHaveLength(1);
  await tools.call(alice, 'propose_release', release);
  const active = tools.active(alice)!;
  expect(active.body).toContain('[跨服务实证 billing/pre](' + web_url + ')');
  expect(JSON.parse(active.manifest).dependency_receipts).toMatchObject([{ ...dep, git_sha: sha, artifact_digest: digest }]);
  await tools.refresh(alice);
  expect(tools.active(alice)).toBeDefined();
  f.deployments.set('billing/pre', 'b'.repeat(40));
  expect(await context()).toEqual([{ ...dep, status: 'drifted' }]);
  await tools.refreshAll(3);
  expect(tools.active(alice)).toBeUndefined();
  expect(f.notes.get(320)![0].body).toContain('已作废 · drifted');
  f.deployments.set('billing/pre', sha);
  const next = { ...alice, issueIid: 321 };
  await tools.call(next, 'propose_release', release);
  receipt.outcome = 'ROLLED_BACK';
  expect(await context()).toEqual([{ ...dep, status: 'unmet' }]);
  await tools.refresh(next);
  expect(tools.active(next)).toBeUndefined();
  await expect(tools.call(alice, 'propose_release', release)).rejects.toThrow('dependency_unmet');
});
