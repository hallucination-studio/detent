import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { apply as soul } from '../soul.ts';
import { apply, formatScopeContext } from '../engineering/context.ts';

it('requires failing, boundary and unaffected control verification without forcing a subagent ceremony', () => {
  const skill = readFileSync(new URL('../skills/patch-replay/SKILL.md', import.meta.url), 'utf8');
  expect(skill).toContain('原样本必须先失败');
  expect(skill).toContain('未受影响对照样本');
  expect(skill).not.toContain('subagent');
});

it('describes the team repository and gateway decisions without injecting a project playbook', () => {
  const section = vi.fn();
  soul({ systemPrompt: { section } } as unknown as Parameters<typeof soul>[0]);
  const { text } = section.mock.calls[0][0];
  for (const term of ['run_code', 'tools.*', 'Promise.all', 'inspect()', 'detent schema']) expect(text).toContain(term);
  for (const term of ['hub.path', 'lab.workspace', 'lab.tmpDir', 'detent services', 'AUTO', 'GATED', 'DENY', '同意', '拒绝']) expect(text).toContain(term);
  expect(text).not.toContain('D-XXXXXXXX');
});

it('projects only public summary fields into the prompt', () => {
  const scope = {
    speakerId: 'user', audience: 'internal',
    hub: { revision: 'a'.repeat(40), isBootstrap: false, path: '/hub', files: ['governance.yaml', 'skills/deploy/SKILL.md'] },
    services: [{ id: 'source', kind: 'git', level: 'internal', canWrite: true }],
  };
  const raw = JSON.stringify({ ...scope, token: 'hidden', hub: { ...scope.hub, rootOwners: ['private'] },
    services: [{ ...scope.services[0], readToken: 'hidden' }] });
  expect(JSON.parse(formatScopeContext(raw))).toEqual(scope);
});

it('refreshes commitments between steps in the same prompt context', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-scope-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context.json');
  vi.stubEnv('DETENT_CONTEXT_FILE', path);
  const context = vi.fn();
  apply({ systemPrompt: { context } } as unknown as Parameters<typeof apply>[0]);
  const { text } = context.mock.calls[0][0];
  writeFileSync(path, JSON.stringify({ commitments: ['first'] }));
  expect(text()).toContain('first');
  writeFileSync(path, JSON.stringify({ commitments: ['second'] }));
  expect(text()).toContain('second');
});
