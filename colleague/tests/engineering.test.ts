import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
import { apply as applyContext, FieldMap } from '../engineering/context.ts';
import { Review } from '../engineering/completion.ts';
import { fold } from '../engineering/evidence.ts';
import { Experiences } from '../engineering/learning.ts';
import { installProfile } from '../profile.ts';
import { answer } from '../../channels/colleague.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

const fact = (status: string, overrides: object = {}) => JSON.stringify({
  status, source: 'A', connector: 'http', observedAt: new Date(0).toISOString(), coverage: 'expired', summary: 'unit', ...overrides,
});

it('keeps facts without a declared expiry, retains conflicts and distinguishes denied and unconfigured sources', () => {
  const map = new FieldMap();
  expect(map.record(fact('ok'), 'public')).not.toHaveProperty('validWindowMs');
  expect(map.current(60_000)[0]).toMatchObject({ status: 'verified_available', audience: 'public' });
  map.record(fact('conflicting_evidence'), 'public');
  expect(map.current(60_000).map(f => f.status)).toEqual(['conflicting_evidence', 'verified_available']);
  expect(map.record(fact('unauthorized'), 'public')?.status).toBe('exists_no_access');
  expect(map.record(fact('unconfigured'), 'public')?.status).toBe('unconfigured');
});

it('uses declared freshness windows without synthesizing capability probes', () => {
  const map = new FieldMap();
  map.record(fact('ok', { connector: 'observe', source: 'capabilities', data: {
    http: [{ name: 'A', maxStalenessSeconds: 5 }], adapters: [{ adapterId: 'B', maxStalenessSeconds: 7 }],
    git: true, plans: [], watch: true, bindings: {},
  } }), 'public');
  expect(map.current().map(f => f.key)).toEqual(['observe/capabilities']);
  for (const [overrides, windowMs] of [
    [{ source: 'A/health' }, 5000],
    [{ connector: 'adapter', source: 'B' }, 7000],
    [{ data: { maxStalenessSeconds: 3 } }, 3000],
    [{ maxStalenessSeconds: 2, data: { maxStalenessSeconds: 3 } }, 2000],
    [{ maxStalenessSeconds: 100_000 }, 86_400_000],
  ] as const) {
    const entry = map.record(fact('ok', overrides), 'public')!;
    const current = (now: number) => map.current(now).find(f => f.key === entry.key);
    expect(current(windowMs - 1)?.status).toBe('verified_available');
    expect(current(windowMs)).toMatchObject({ status: 'discovered_unverified', gap: '证据已过期' });
  }
});

it('adds only conflicts and active gaps to the workspace hints', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'field-map-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context.json');
  writeFileSync(path, JSON.stringify({ audience: 'public' }));
  vi.stubEnv('DETENT_CONTEXT_FILE', path);
  const on = vi.fn(), context = vi.fn();
  applyContext({ on, tools: { guard: vi.fn() }, systemPrompt: { context } } as unknown as Parameters<typeof applyContext>[0]);
  const hooks = Object.fromEntries(on.mock.calls);
  const session = {};
  const prompt = () => context.mock.calls[0][0].text({ session });
  const observe = async (raw: string) => {
    const exec = { name: 'mcp__observe__observe_http', token: {}, agent: { session } };
    await hooks['tools/pre-execute'](exec, () => {});
    hooks['tools/result'](exec, { content: [{ type: 'text', text: raw }] });
  };
  const hints = prompt();
  expect(hints).toContain('workspace');
  expect(hints).toContain('$TMPDIR');
  expect(hints).not.toContain('[');
  await observe(fact('ok'));
  expect(prompt()).toBe(hints);
  await observe(fact('ok', { source: 'B', stale: true }));
  await observe(fact('conflicting_evidence', { source: 'C' }));
  expect(prompt()).toContain('expired');
  expect(prompt()).toContain('conflicting_evidence');
  expect(prompt()).not.toContain('http/A');
  for (const source of ['B', 'C']) await observe(fact('ok', { source }));
  expect(prompt()).toBe(hints);
});

it('steers once per new gap, respects a hard limit and never retries an unavailable layer', () => {
  const review = new Review();
  const observe = (status: string, stale = false) => review.record('mcp__observe__observe_http', {}, {}, fact(status, { stale }));
  for (const status of ['unauthorized', 'unconfigured']) { observe(status); expect(review.next()).toBeUndefined(); }
  observe('ok', true);
  expect(review.next()).toContain('expired');
  expect(review.next()).toBeUndefined();
  observe('conflicting_evidence');
  expect(review.next()).toContain('证据矛盾');
  review.record('write', {}, {}, '');
  expect(review.next()).toBeUndefined();
});

it('ignores all pre-edit shell results, including failed reproductions and tool errors', () => {
  const review = new Review();
  for (const command of ['set -e', 'mkdir /tmp', 'node repro.js', 'git diff --quiet', 'grep test README']) {
    review.record('bash', { command }, { exitCode: 1 }, '');
    review.record('bash', { command }, {}, '', true);
  }
  review.record('bash', { command: 'npm test' }, { exitCode: 0 }, '');
  expect(review.evidence()).toEqual([]);
  expect(review.next()).toBeUndefined();
});

it.each(['write', 'edit', 'apply_patch', 'str_replace_editor'])('requires a non-trivial success after %s', name => {
  const review = new Review();
  review.record(name, {}, {}, '');
  for (const command of ['ls', 'git show HEAD:tests/template.yaml'])
    review.record('bash', { command }, { exitCode: 0 }, '');
  review.record('bash', { command: 'node repro.js' }, { exitCode: 1 }, '');
  review.record('bash', { command: 'npm test' }, { exitCode: 0 }, '', true);
  review.record('bash', { command: 'npm test' }, {}, '');
  expect(review.evidence()).toEqual([]);
  expect(review.next()).toContain('最后一次修改后尚未验证');

  const command = 'node example.mjs';
  const checkId = createHash('sha256').update(command).digest('hex').slice(0, 16);
  review.record('bash', { command }, { exitCode: 0 }, '');
  review.record('bash', { command: 'pytest' }, { exitCode: 1 }, '');
  expect(review.evidence()).toEqual([{
    candidateDigest: 'workspace-r1', checkId, executionSpecDigest: checkId,
    environmentDigest: 'lab', result: 'pass', evidenceRef: 'tool:bash',
  }]);
  review.record('mcp__observe__observe_http', {}, {}, fact('ok', { stale: true }));
  const gap = review.next();
  expect(gap).toContain('expired');
  expect(gap).not.toContain('尚未验证');
});

it('folds committed events without changing the previous note or losing sequence and time', () => {
  const initial = { goal: '', facts: [], hypotheses: [], acceptance: [] };
  const event = (type: string, data: object) => ({ type, data, seq: 4, time: 100 }) as SessionEvent;
  const goal = fold(initial, event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'symptom' }] }));
  const next = fold(goal, event('tool/call', { name: 'edit', arguments: '{}' }));
  expect(next.goal).toBe('symptom');
  expect(next.facts).toMatchObject([{ seq: 4, time: 100, source: 'edit' }]);
  expect(next.acceptance).toContain('对照样本不退化');
  expect(fold(next, event('assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } }))).toBe(next);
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
    expect(patch).toMatch(/^- id: permission\n  disabled: true$/m);
    for (const line of readFileSync('docs/COLLEAGUE.md', 'utf8').split('\n').filter(l => l.startsWith('> ')))
      expect(readFileSync('colleague/soul.ts', 'utf8')).toContain(line.slice(2));
    await harness.start();
  } finally { await harness.close(); rmSync(home, { recursive: true, force: true }); }
});

it('steers on the latest explicit evidence for each full check ID after verification', () => {
  const review = new Review();
  review.record('edit', {}, {}, '');
  const check = { candidateDigest: review.currentCandidateDigest(), checkId: 'smoke-health',
    executionSpecDigest: 's1', environmentDigest: 'lab', evidenceRef: 'ci:1' };
  const other = { ...check, checkId: 'smoke-headers', label: 'headers' };
  review.recordEvidence({ ...check, result: 'fail' });
  review.recordEvidence({ ...other, result: 'unknown' });
  review.record('bash', { command: 'node example.mjs' }, { exitCode: 0 }, '');
  const gap = review.next();
  expect(gap).toContain('smoke-health:fail');
  expect(gap).toContain('headers (smoke-he):unknown');
  review.recordEvidence({ ...check, result: 'pass', evidenceRef: 'ci:2' });
  const remaining = review.next();
  expect(remaining).toContain('headers (smoke-he):unknown');
  expect(remaining).not.toContain('smoke-health');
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

it.each(['prepare_workspace', 'mcp__observe__prepare'])('keeps edits dirty and tracks observation gaps from %s', name => {
  const review = new Review();
  review.record('edit', {}, {}, '');
  review.record(name, {}, {}, '{"status":"ok","preview":"ready"}');
  review.record(name, {}, {}, fact('ok', { stale: true }), true);
  const gap = review.next();
  expect(gap).toContain('尚未验证');
  expect(gap).toContain('expired');
  review.record('bash', { command: 'helm lint .' }, { exitCode: 0 }, '');
  review.record(name, {}, {}, fact('ok'));
  expect(review.next()).toBeUndefined();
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

it('resolves an explicit failure with a matching pass', () => {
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
});

it('ranks relevant shared experiences and stages nested hub skill files', () => {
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
