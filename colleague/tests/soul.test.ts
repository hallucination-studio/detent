import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { apply, formatScopeContext } from '../soul.ts';

it('keeps the scope small while retaining snapshots, commitments, binding counts and distinct authorized names', () => {
  const scope = {
    channel: 'gitlab', permissionDomain: 'ops', projectId: 'svc', speakerId: 'user', audience: 'internal',
    revision: 'a'.repeat(40), revisions: { repo: 'b'.repeat(40) }, labImage: 'lab',
    repoSnapshots: [{ alias: 'repo', path: '/lab/repo' }], commitments: ['check the build'],
    expiresAt: new Date(60000).toISOString(),
  };
  const raw = JSON.stringify({ ...scope, time: new Date(0).toISOString(), repoSnapshotFailures: [], capabilities: {
    http: [{ name: 'health', maxStalenessSeconds: 60, paths: ['/health'] }], git: true, watch: true,
    repos: ['repo'], limits: { maxRows: 100 },
    adapters: Array.from({ length: 63 }, (_, i) => ({ binding: i < 40 ? 'ci' : 'fleet', adapterId: 'adapter-' + i,
      resourceKey: i < 40 ? 'svc.ci' : 'fleet', description: 'x'.repeat(310) })),
    operations: Array.from({ length: 38 }, (_, i) => ({ operation: i < 30 ? 'svc.ci.build' : 'fleet.update',
      input: { fields: 'y'.repeat(280) } })),
  } });
  expect(Buffer.byteLength(raw)).toBeGreaterThan(33000);
  const formatted = formatScopeContext(raw);
  expect(Buffer.byteLength(formatted)).toBeLessThan(2048);
  expect(JSON.parse(formatted)).toEqual({ ...scope, capabilitySummary: {
    http: [{ name: 'health', paths: ['/health'], maxStalenessSeconds: 60 }], git: true, repos: ['repo'], watch: true,
    bindings: { ci: { read: 40, write: 30 }, fleet: { read: 23, write: 8 } },
    operations: ['svc.ci.build', 'fleet.update'], resources: ['svc.ci', 'fleet'],
    adapterCount: 63, operationCount: 38, limits: { maxRows: 100 },
  } });
});

it('omits empty name lists and caps each list at 64 distinct names without changing totals', () => {
  const summary = (capabilities: object) => JSON.parse(formatScopeContext(JSON.stringify({ capabilities }))).capabilitySummary;
  const empty = summary({ adapters: [{ binding: 'ci' }, { binding: 'ci', resourceKey: '' }] });
  expect(empty).not.toHaveProperty('resources');
  expect(empty).not.toHaveProperty('operations');
  const keys = Array.from({ length: 65 }, (_, i) => 'item-' + i);
  const names = [keys[0], ...keys];
  expect(summary({
    adapters: names.map(resourceKey => ({ binding: 'ci', resourceKey })),
    operations: names.map(operation => ({ operation })),
  })).toMatchObject({ resources: keys.slice(0, 64), operations: keys.slice(0, 64), adapterCount: 66, operationCount: 66 });
});

it('trims and bounds malformed scope text', () => {
  expect(formatScopeContext('  bad json\n')).toBe('bad json');
  expect(formatScopeContext('  ' + 'x'.repeat(6000))).toBe('x'.repeat(4096));
});

it('picks up changed commitments between steps in the same prompt context', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-scope-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context.json');
  vi.stubEnv('DETENT_CONTEXT_FILE', path);
  const context = vi.fn();
  apply({ systemPrompt: { section: vi.fn(), context } } as unknown as Parameters<typeof apply>[0]);
  const { text } = context.mock.calls[0][0];
  writeFileSync(path, JSON.stringify({ commitments: ['first'] }));
  const first = text();
  expect(first).toContain('first');
  expect(text()).toBe(first);
  writeFileSync(path, JSON.stringify({ commitments: ['second'] }));
  expect(text()).toContain('second');
});
