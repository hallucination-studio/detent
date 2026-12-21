import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc';
import { expect, it, vi } from 'vitest';
import { Review } from '../engineering/completion.ts';
import { apply as context } from '../engineering/context.ts';
import { apply as observePtc } from '../engineering/observe-ptc.ts';
import { projectPublicActivity } from '../../runtime/src/runtime/bridge.ts';
import { openLab } from '../../executor/lab/workspace.ts';
import { identity, outputs, upstream, using } from '../../executor/tests/fixture.ts';

it.each(['register_watch', 'register_watches', 'mcp__observe__register_watch', 'mcp__observe__register_watches'])(
  'suppresses a pending nudge after %s succeeds', name => {
    const review = new Review();
    review.record('edit', {}, {}, '');
    review.record(name, {}, {}, '');
    expect(review.next()).toBeUndefined();
    const failed = new Review();
    failed.record('edit', {}, {}, '');
    failed.record(name, {}, {}, '', true);
    expect(failed.next()).toBeDefined();
  });

it('only nudges for a failed evidence recording, without implying execution or affecting Q&A', () => {
  const review = new Review();
  expect(review.next()).toBeUndefined();
  review.record('mcp__observe__record_delivery_evidence', {}, {}, '', true);
  expect(review.next()).toContain('交付证据');
  expect(review.next()).toBeUndefined();
  review.record('record_delivery_evidence', {}, {}, '');
  expect(review.next()).toBeUndefined();
  expect(review.evidence()).toEqual([]);
});

it('blocks prepare on resume until a fresh source sample arrives', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'context-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context.json');
  writeFileSync(path, JSON.stringify({ audience: 'internal' }));
  vi.stubEnv('DETENT_CONTEXT_FILE', path);
  const on = vi.fn(), guard = vi.fn(), agent = { session: {} }, signal = new AbortController().signal;
  const sample = (source: string) => ({ content: [{ type: 'text', text: JSON.stringify({
    connector: 'observe', status: 'ok', observedAt: new Date().toISOString(), summary: 'ok', coverage: 'unit', source,
  }) }] });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ result: sample('capabilities') }));
  context({ on, tools: { guard }, systemPrompt: { context: vi.fn() }, goals: { disarm: vi.fn() } } as unknown as Parameters<typeof context>[0]);
  const hooks = Object.fromEntries(on.mock.calls);
  hooks['agent/created']({ agent, source: 'resume' });
  await hooks['agent/pre-step']({ agent, messages: [], signal }, vi.fn());
  const prepare = { name: 'mcp__observe__prepare', agent, signal, token: {} };
  await hooks['tools/pre-execute'](prepare, vi.fn());
  const check = guard.mock.calls[0][0];
  expect(check(prepare)).toContain('重新观测');
  const read = { ...prepare, name: 'mcp__observe__observe_http', token: {} };
  await hooks['tools/pre-execute'](read, vi.fn());
  expect(check(read)).toBeUndefined();
  hooks['tools/result'](read, sample('service'));
  expect(check(prepare)).toBeUndefined();
});

it('projects native and MCP tool names consistently after editing', () => {
  const phases = { inspecting: ['observe_capabilities', 'observe_http', 'observe_git_read', 'observe_resource', 'observe_db', 'observe_deploy'],
    'awaiting-approval': ['prepare'], 'awaiting-event': ['register_watch', 'register_watches'],
    reconciling: ['delivery_status', 'receipt_status'], verifying: ['record_delivery_evidence'] };
  for (const [phase, names] of Object.entries(phases)) for (const name of names) for (const prefix of ['', 'mcp__observe__']) {
    expect(projectPublicActivity([{ type: 'tool/call', name: 'edit' }, { type: 'tool/call', name: prefix + name }], 0, 10))
      .toMatchObject({ phase, total: 2, elapsedMs: 10 });
  }
});

it('registers only the native PTC entry and filters both scoped discovery and lookup, including late arrivals', () => {
  const names = ['bash', 'read', 'write', 'edit', 'workflow', 'subagent', 'skill', 'prepare_workspace',
    ...['prepare', 'register_watch', 'register_watches', 'cancel_watch', 'record_delivery_evidence',
      'observe_http', 'list_watches', 'delivery_status', 'receipt_status'].map(name => 'mcp__observe__' + name)];
  const native = names.map(name => ({ name }));
  const tools = { register: vi.fn(), setRoot: vi.fn(), getAll: vi.fn(() => native),
    get: vi.fn((name: string) => native.find(item => item.name === name)) };
  const get = vi.fn(), section = vi.fn();
  const ctx = { get, tools, on: vi.fn(), effect: vi.fn(), systemPrompt: { section } } as unknown as Parameters<typeof observePtc>[0];
  observePtc(ctx);
  expect(tools.register).not.toHaveBeenCalled();
  const include = vi.spyOn(PtcToolRegistry.prototype, 'include');
  get.mockReturnValue({ language: 'typescript', timeout: { defaultMs: 1000, maxMs: 3000 } });
  observePtc(ctx);
  expect(tools.setRoot).not.toHaveBeenCalled();
  expect(tools.register).toHaveBeenCalledOnce();
  const registry = include.mock.contexts[0] as PtcToolRegistry;
  expect(tools.register.mock.calls[0][0]).toBe(registry.get('run_observe_code'));
  expect(section).toHaveBeenCalledOnce();
  const scope = {};
  native.push({ name: 'mcp__observe__observe_resource' });
  const allowed = native.slice(-5);
  expect(registry.bindings(scope)).toEqual(allowed);
  expect(tools.getAll).toHaveBeenCalledWith(scope);
  const source = include.mock.calls[0][0];
  for (const tool of native) expect(source.get(tool.name, scope)).toBe(allowed.includes(tool) ? tool : undefined);
  expect(tools.get).toHaveBeenCalledWith('mcp__observe__observe_resource', scope);
  expect(native.map(t => t.name)).toEqual([...names, 'mcp__observe__observe_resource']);
});

it('executes a read via the installed non-root registry while native tools remain callable', async () => {
  const model = await upstream(req => outputs(req).length ? 'done' : {
    name: 'run_observe_code', input: { description: 'Check read bindings',
      code: 'inspect(await tools.mcp__observe__observe_capabilities({}))' },
  });
  const lab = using(await openLab(model.config, identity, async () => true));
  await lab.run('检查可用的观测范围');
  expect(model.failures).toEqual([]);
  expect(model.requests[0].tools.map(t => t.name)).toEqual(expect.arrayContaining([
    'bash', 'read', 'write', 'edit', 'run_observe_code', 'mcp__observe__observe_capabilities',
  ]));
  expect(outputs(model.requests.at(-1)!).join('')).toContain('capabilities');
  expect(model.requests.at(-1)!.messages.flatMap(m => m.content).some(b => b.is_error)).toBe(false);
});
