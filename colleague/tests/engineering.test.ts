import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { expect, it } from 'vitest';
import { FieldMap } from '../engineering/context.ts';
import { Review } from '../engineering/completion.ts';
import { fold } from '../engineering/evidence.ts';
import { installProfile } from '../profile.ts';
import { answer } from '../../channels/colleague.ts';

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

it('preserves a completed answer and new evidence only across an internal review steer', () => {
  const prose = '配置仓中声明的镜像版本和部署清单一致。已在独立副本中渲染模板并通过校验，未改动线上配置。' +
    '目前没有权限查看目标环境中的实例，无法确认存活进程实际加载的版本，也无法据此判断线上是否已经恢复。';
  const assistant = (text: string, interrupted = false, tool = false) => ({ type: 'assistant/message',
    data: { interrupted, message: { content: [{ type: 'text', text }, ...tool ? [{ type: 'tool-call' }] : []] } } });
  const steer = { type: 'user/message', data: { source: { kind: 'colleague-check' } } };
  const run = (finalResponse: string, events: unknown[]) => answer({ finishReason: 'completed', finalResponse,
    sessionId: 'review', notifications: [], events: events as RunResult['events'] });
  const prior = assistant(prose);
  const update = '补充核查后，确认第二个环境的模板也能正常渲染。';
  expect(run('按要求到此收尾。', [prior, steer])).toBe(prose);
  expect(run('重跑完成。\n' + update, [prior, steer])).toBe(prose + '\n\n' + update);
  expect(run('已按要求重跑，' + prose, [prior, steer])).toBe(prose);
  expect(run(update, [prior, steer])).toBe(update);
  expect(run('重跑完成。', [prior])).toBe('重跑完成。');
  for (const invalid of [assistant('过渡'), assistant(prose, true), assistant(prose, false, true)])
    expect(run('重跑完成。', [invalid, steer])).toBe('重跑完成。');
});
