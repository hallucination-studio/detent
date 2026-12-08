import { spawnSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import type { DecisionClient } from '@detent/core';
import { matchAssets } from '../src/jumpserver/tools.js';
import { buildBatchShellScript, validateShellCommands } from '../src/jumpserver/guards.js';

it('rejects malformed batches before contacting Jev', async () => {
  const decide = vi.fn<DecisionClient['decide']>();
  const decision = { provider: 'custom' as const, decide };
  for (const batch of [[], Array(11).fill('date'), [' '], ['a'.repeat(513)], ['ok', 'a\nb'], ['a\rb'], ['a\0b']])
    expect((await validateShellCommands(batch, decision)).ok).toBe(false);
  expect(decide).not.toHaveBeenCalled();
});

it('quotes batch headers literally and reports each exit status and continues collecting after a failure', () => {
  const quoted = "printf '%s\\n' 'space  and %s'";
  expect(buildBatchShellScript([quoted])).toBe(quoted);
  const script = buildBatchShellScript([quoted, 'false', 'true']);
  expect(script).toMatch(/^set \+e\n/);
  expect(script).toContain("printf '=== [%d/%d] %s ===\\n' 1 3 'printf '\\''%s");
  const run = spawnSync('sh', ['-c', script], { encoding: 'utf8' });
  expect(run.stderr).toBe('');
  expect(run.status).toBe(1);
  expect(run.stdout.split('\n')).toEqual([
    `=== [1/3] ${quoted} ===`, 'space  and %s', '[rc=0]', '=== [2/3] false ===', '[rc=1]', '=== [3/3] true ===', '[rc=0]', '',
  ]);
});

it('matches blocked identifiers, whole labels and node subtrees case-insensitively', () => {
  const host = {
    id: 'asset-01', name: 'DB-01', address: '10.20.0.1',
    nodes: ['/DEFAULT/prod/db/primary'], labels: ['tier:Core', 'env:prod'],
  };
  for (const rule of [' ASSET-01 ', 'db-01', host.address, '/default/PROD/db', '/default/prod/db/PRIMARY', 'LABEL:TIER:CORE'])
    expect(matchAssets([host, 'other'], [rule]), rule).toEqual([host.id]);
  expect(matchAssets([host], ['/default/prod/d', '/default/prod/db/prim', 'label:tier:co', 'env:prod', 'db'])).toEqual([]);
  expect(matchAssets(['Web', 'api'], [' web '])).toEqual(['Web']);
});

it('requires an individual passing verdict for every command in a single Jev request', async () => {
  const commands = ['uptime', 'date'];
  const decide = vi.fn<DecisionClient['decide']>();
  const decision = { provider: 'custom' as const, decide };
  const verdict = {
    effect_0: { type: 'choice', choice: 'pure_readonly' }, zero_side_effect_0: { type: 'noul', noul: 1 }, impact_0: { type: 'score', score: 0 },
    effect_1: { type: 'choice', choice: 'pure_readonly' }, zero_side_effect_1: { type: 'noul', noul: 1 }, impact_1: { type: 'score', score: 0 },
  } as const;
  for (const [answers, allowed] of [[verdict, true], [{ ...verdict, impact_1: { type: 'score', score: 2 } }, false],
    [{ ...verdict, effect_1: { type: 'choice', choice: 'ambiguous' } }, false], [{}, false]] as const) {
    decide.mockClear().mockResolvedValue(answers);
    expect((await validateShellCommands(commands, decision, { chunkSize: 5 })).ok).toBe(allowed);
    expect(decide).toHaveBeenCalledExactlyOnceWith({ surface: 'remote_jumpserver_readonly_inspect', commands }, expect.anything(), expect.any(AbortSignal));
  }
});

const approved = { effect: { type: 'choice', choice: 'pure_readonly' }, zero_side_effect: { type: 'noul', noul: 1 },
  impact: { type: 'score', score: 0 } } as const;

it.each([6, 10])('bounds the question count and concurrency for %i commands', async count => {
  const commands = Array.from({ length: count }, (_, i) => 'date ' + i);
  for (const options of [undefined, { chunkSize: 5, concurrency: 2 }]) {
    let active = 0, peak = 0;
    const decide = vi.fn<DecisionClient['decide']>(async (_state, questions) => {
      peak = Math.max(peak, ++active);
      const keys = Object.keys(questions);
      expect(keys.length).toBeLessThanOrEqual(16);
      await Promise.resolve();
      active--;
      return Object.fromEntries(keys.map(key => [key, approved[key.replace(/_\d+$/, '') as keyof typeof approved]]));
    });
    expect(await validateShellCommands(commands, { provider: 'custom', decide }, options)).toEqual({ ok: true, commands });
    expect(decide).toHaveBeenCalledTimes(Math.ceil(count / (options?.chunkSize ?? 1)));
    expect(peak).toBe(options?.concurrency ?? 3);
  }
});

it.each(['denial', 'exception'])('stops dispatch on %s, aborts higher indices and waits for earlier verdicts', async failure => {
  let finishFirst!: (answers: Awaited<ReturnType<DecisionClient['decide']>>) => void;
  const first = new Promise<Awaited<ReturnType<DecisionClient['decide']>>>(resolve => { finishFirst = resolve; });
  const signals: AbortSignal[] = [];
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const decide = vi.fn<DecisionClient['decide']>(async (_state, _questions, signal) => {
    signals.push(signal!);
    if (signals.length === 1) return first;
    if (signals.length === 2) {
      if (failure === 'exception') throw Error('upstream unavailable');
      return { ...approved, impact: { type: 'score', score: 2 } };
    }
    return new Promise(() => {}); // An uncooperative, higher-index provider must not delay the result.
  });
  try {
    const pending = validateShellCommands(['first-command-secret', 'date', 'uptime', 'uname'], { provider: 'custom', decide });
    await vi.waitFor(() => expect(signals.map(signal => signal.aborted)).toEqual([false, false, true]));
    finishFirst({ ...approved, zero_side_effect: { type: 'noul', noul: 0.52 } });
    await expect(pending).resolves.toEqual({ ok: false, reason: '第 1 条命令未通过只读巡检风控' });
    expect(decide).toHaveBeenCalledTimes(3);
    const lines = logs.mock.calls.flat().join(' ');
    for (const field of ['"command":1','"batchSize":4','"chunkSize":1','"effect":"pure_readonly"','"noul":0.52','"impact":0'])
      expect(lines).toContain(field);
    expect(lines).not.toContain('first-command-secret');
  } finally { logs.mockRestore(); }
});

it('aborts every in-flight shard on caller cancellation', async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const decide = vi.fn<DecisionClient['decide']>(async (_state, _questions, signal) => {
    signals.push(signal!);
    return new Promise(() => {});
  });
  const pending = validateShellCommands(Array(6).fill('date'), { provider: 'custom', decide }, { signal: controller.signal });
  controller.abort();
  expect((await pending).ok).toBe(false);
  expect(signals.map(signal => signal.aborted)).toEqual([true, true, true]);
});
