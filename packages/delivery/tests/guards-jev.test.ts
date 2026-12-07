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
    expect((await validateShellCommands(commands, decision)).ok).toBe(allowed);
    expect(decide).toHaveBeenCalledExactlyOnceWith({ surface: 'remote_jumpserver_readonly_inspect', commands }, expect.anything());
  }
});
