import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { expect, it } from 'vitest';
import { FieldMap } from '../engineering/context.ts';
import { Review } from '../engineering/completion.ts';
import { fold } from '../engineering/evidence.ts';
import { Experiences } from '../engineering/learning.ts';
import { installProfile } from '../profile.ts';
import { answer } from '../../channels/colleague.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

const fact = (status: string, stale = false) => JSON.stringify({
  status, source: 'A', connector: 'http', observedAt: new Date(0).toISOString(), coverage: 'expired', summary: 'unit', stale,
});

it('degrades expired facts, retains conflicts, and distinguishes unavailable and denied probes', () => {
  const map = new FieldMap();
  map.record(fact('ok'), 'public');
  expect(map.current(100)[0]).toMatchObject({ status: 'verified_available', audience: 'public' });
  expect(map.current(60000)[0].status).toBe('discovered_unverified');
  map.record(fact('conflicting_evidence'), 'public');
  expect(map.current(100)).toHaveLength(2);
  expect(map.record(fact('unauthorized'), 'public')?.status).toBe('exists_no_access');
  expect(map.record(fact('unconfigured'), 'public')?.status).toBe('unconfigured');
});

it('steers once per new gap, respects a hard limit and never retries an unavailable layer', () => {
  const review = new Review();
  const observe = (status: string, stale = false) => review.record('mcp__observe__observe_http', {}, {}, fact(status, stale));
  for (const status of ['unauthorized', 'unconfigured']) { observe(status); expect(review.next()).toBeUndefined(); }
  observe('ok', true);
  expect(review.next()).toContain('expired');
  expect(review.next()).toBeUndefined();
  observe('conflicting_evidence');
  expect(review.next()).toContain('证据矛盾');
  review.record('write', {}, {}, '');
  expect(review.next()).toBeUndefined();
  const experiment = new Review();
  const run = (command: string, exitCode: number) => experiment.record('bash', { command }, { exitCode }, '');
  run('node repro.js', 1);
  experiment.record('edit', {}, {}, '');
  run('ls', 0);
  expect(experiment.next()).toContain('修改');
  run('node repro.js', 0);
  expect(experiment.next()).toBeUndefined();
});

it('folds committed events without changing the previous note or losing sequence and time', () => {
  const initial = { goal: '', facts: [], hypotheses: [], acceptance: [] };
  const event = (type: string, data: object) => ({ type, data, seq: 4, time: 100 }) as SessionEvent;
  const goal = fold(initial, event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'symptom' }] }));
  const next = fold(goal, event('tool/call', { name: 'edit', arguments: '{}' }));
  expect(next.goal).toBe('symptom');
  expect(next.facts).toMatchObject([{ seq: 4, time: 100, source: 'edit' }]);
  expect(next.acceptance).toContain('对照样本不退化');
  expect(goal.facts).toEqual([]);
});

it('boots the installed profile in the stock SDK without credentials or network', async () => {
  const home = mkdtempSync(join(tmpdir(), 'profile-'));
  const context = join(home, 'context');
  writeFileSync(context, '{}');
  const harness = new DeepSeekHarness({ dshHome: home, profile: 'colleague', model: 'deepseek-flash',
    processCwd: home, cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, DETENT_CONTEXT_FILE: context,
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:1', DSH_TELEMETRY_DISABLED: '1' } });
  try {
    const profile = installProfile(home, join(home, 'plugins'));
    const patch = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8');
    expect(patch).not.toContain('DEEPSEEK_API_KEY');
    for (const line of readFileSync('docs/COLLEAGUE.md', 'utf8').split('\n').filter(l => l.startsWith('> ')))
      expect(readFileSync('colleague/soul.ts', 'utf8')).toContain(line.slice(2));
    await harness.start();
  } finally { await harness.close(); rmSync(home, { recursive: true, force: true }); }
});

it('ignores exploratory misses but requires clean reproduction and verification after the last edit', () => {
  const review = new Review();
  const run = (command: string, exitCode: number) => review.record('bash', { command }, { exitCode }, '');
  run('git diff --quiet', 1);
  run('grep test README', 1);
  review.record('edit', {}, {}, '');
  run('npm test', 0);
  expect(review.next()).toBeUndefined();
  run('node repro.js', 1);
  run('pytest', 1);
  review.record('write', {}, {}, '');
  run('pytest', 0);
  expect(review.next()).toContain('修改');
  run('node repro.js', 0);
  expect(review.next()).toBeUndefined();
});

it.each(['helm lint .', 'helm template demo .', 'ansible-playbook --syntax-check site.yml',
  'terraform validate', 'kubectl apply --dry-run=client -f service.yml'])('accepts successful verification with %s', command => {
  const review = new Review();
  review.record('write', {}, {}, '');
  review.record('bash', { command }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
  review.record('edit', {}, {}, '');
  review.record('bash', { command: 'git show HEAD:tests/template.yaml' }, { exitCode: 0 }, '');
  expect(review.next()).toContain('修改');
});

it.each(['prepare_workspace', 'mcp__observe__prepare'])('does not clear edits or failed checks after %s succeeds', name => {
  const review = new Review();
  review.record('edit', {}, {}, '');
  review.record('bash', { command: 'helm lint .', exitCode: 1 }, { exitCode: 1 }, '');
  review.record(name, {}, {}, '{"status":"ok","preview":"ready"}');
  expect(review.next()).toContain('尚未验证');
  review.record('bash', { command: 'helm lint .', exitCode: 0 }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
  const patchReview = new Review();
  patchReview.record('apply_patch', {}, {}, '');
  expect(patchReview.next()).toContain('尚未验证');
  const errReview = new Review();
  errReview.record(name, {}, {}, '{"status":"ok","preview":"ready"}', true);
  errReview.record('edit', {}, {}, '');
  expect(errReview.next()).toContain('尚未验证');
});

it('returns structured completion text without brittle acknowledgement regex rewriting', () => {
  const prose = '配置仓中声明的镜像版本和部署清单一致。已在独立副本中渲染模板并通过校验，未改动线上配置。';
  const assistant = (text: string, interrupted = false, tool = false) => ({ type: 'assistant/message',
    data: { interrupted, message: { content: [{ type: 'text', text }, ...tool ? [{ type: 'tool-call' }] : []] } } });
  const run = (finalResponse: string, events: unknown[]) => answer({ finishReason: 'completed', finalResponse,
    sessionId: 'review', notifications: [], events: events as RunResult['events'] });
  expect(run(prose, [])).toBe(prose);
  expect(run('', [assistant(prose)])).toBe(prose);
  expect(() => run('', [assistant(prose, true)])).toThrow('NO_ANSWER');
  expect(() => run('', [assistant(prose, false, true)])).toThrow('NO_ANSWER');
});

it('derives FieldMap TTL from maxStalenessSeconds, enforces CheckEvidence in Review, ranks relevant+shared experiences, and stages nested hub skill files', () => {
  const map = new FieldMap();
  map.record(JSON.stringify({
    status: 'ok', source: 'metrics', connector: 'http', observedAt: new Date(0).toISOString(),
    coverage: 'ok', summary: 'live', maxStalenessSeconds: 5,
  }), 'internal');
  expect(map.current(4000)[0].status).toBe('verified_available');
  expect(map.current(5000)[0].status).toBe('discovered_unverified');

  const review = new Review();
  review.recordEvidence({
    candidateDigest: 'workspace', checkId: 'smoke-health', executionSpecDigest: 's1',
    environmentDigest: 'lab', result: 'fail', evidenceRef: 'ci:1',
  });
  expect(review.next()).toContain('smoke-health:fail');
  review.recordEvidence({
    candidateDigest: 'workspace', checkId: 'smoke-health', executionSpecDigest: 's1',
    environmentDigest: 'lab', result: 'pass', evidenceRef: 'ci:2',
  });
  expect(review.next()).toBeUndefined();

  const root = mkdtempSync(join(tmpdir(), 'detent-exp-'));
  try {
    const personal = new Experiences(join(root, 'personal'));
    const teamWrite = new Experiences(join(root, 'team'));
    const at = new Date().toISOString();
    personal.record({
      id: 'dns-flap', title: 'DNS flap', pattern: 'Check CoreDNS reload', scope: 'net',
      discriminatingChecks: ['dig'], counterexamples: ['pod OOM'],
    }, { session: 's1', source: 'bash', callId: 'c1', at });
    teamWrite.record({
      id: 'helm-values', title: 'Helm values drift', pattern: 'Compare helm template against live', scope: 'deploy',
      discriminatingChecks: ['helm template'], counterexamples: ['chart missing'],
    }, { session: 's2', source: 'bash', callId: 'c2', at });
    const teamReadOnly = new Experiences(join(root, 'team'), { readOnly: true });
    expect(() => teamReadOnly.record({
      id: 'blocked', title: 'Blocked', pattern: 'no', scope: 'deploy',
      discriminatingChecks: ['x'], counterexamples: ['y'],
    }, { session: 's3', source: 'bash', callId: 'c3', at })).toThrow('READ_ONLY_STORE');
    const ctx = personal.context(Date.now(), 'helm template drift', { sharedStore: teamReadOnly, fallbackRecent: false });
    expect(ctx).toContain('helm-values');
    expect(ctx).toContain('"origin":"team"');
    expect(ctx).not.toContain('dns-flap');

    const dest = join(root, 'skills');
    expect(isSafeSkillRelPath('templates/release.md')).toBe(true);
    expect(isSafeSkillRelPath('../escape.md')).toBe(false);
    expect(isSafeSkillRelPath('.git/config')).toBe(false);
    const staged = stageHubSkills(dest, [{
      name: 'release-flow',
      markdown: '---\nname: release-flow\ndescription: Guided release\n---\nBody',
      files: {
        'templates/checklist.md': '# checklist',
        'references/topology.md': '# topology',
      },
      scripts: { 'render.sh': '#!/bin/sh\necho ok\n' },
    }]);
    expect(staged).toEqual(['release-flow']);
    expect(readFileSync(join(dest, 'release-flow/templates/checklist.md'), 'utf8')).toBe('# checklist');
    expect(readFileSync(join(dest, 'release-flow/references/topology.md'), 'utf8')).toBe('# topology');
    expect(readFileSync(join(dest, 'release-flow/scripts/render.sh'), 'utf8')).toContain('echo ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
