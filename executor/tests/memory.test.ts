import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { copyThreadSessions, memoryPartition, sessionPlanActive, threadHistoryPartition } from '../lab/memory.ts';

it('keeps personal memory separate and hands off only native thread logs with session tokens removed', async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const identity = { channel: 'gitlab', projectId: 1, permissionDomain: 'team', internal: true,
    audience: 'internal' as const, speakerId: 'alice', topic: 'issue/42', threadScope: 'main' };
  const bob = { ...identity, speakerId: 'bob' };
  expect(memoryPartition(root, identity).history).not.toBe(memoryPartition(root, bob).history);
  const shared = threadHistoryPartition(root, identity);
  expect(threadHistoryPartition(root, bob).history).toBe(shared.history);
  expect(threadHistoryPartition(root, { ...identity, audience: 'public' }).history).not.toBe(shared.history);
  const source = join(root, 'lab');
  mkdirSync(join(source, 'sessions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, 'sessions/turn.jsonl'), '{"text":"model-cap gateway-cap"}\n');
  writeFileSync(join(source, 'sessions/debug.log'), 'private');
  copyThreadSessions(source, shared.history, ['model-cap', 'gateway-cap']);
  const transientHardlink = join(source, 'sessions/.turn.jsonl.publish');
  linkSync(join(source, 'sessions/turn.jsonl'), transientHardlink);
  await expect(sessionPlanActive(source, 'turn')).resolves.toBe(false);
  expect(() => copyThreadSessions(source, shared.history, ['model-cap', 'gateway-cap'])).toThrow('UNSAFE_HISTORY');
  unlinkSync(transientHardlink);
  expect(readFileSync(join(shared.history, 'sessions/turn.jsonl'), 'utf8')).toBe('{"text":"[redacted] [redacted]"}\n');
  expect(existsSync(join(shared.history, 'sessions/debug.log'))).toBe(false);
  symlinkSync('turn.jsonl', join(source, 'sessions/link.jsonl'));
  expect(() => copyThreadSessions(source, shared.history, ['model-cap', 'gateway-cap'])).toThrow('UNSAFE_HISTORY');
});

it('keeps planning locked for oversized or malformed native history', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-history-')));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sessions'));
  const path = join(root, 'sessions/current.jsonl');
  const off = '{"type":"plan/mode","data":{"active":false}}';
  const recover = () => sessionPlanActive(root, 'current');
  writeFileSync(path, JSON.stringify({ message: '审'.repeat(50_000) }) + '\n' + off);
  expect(await recover()).toBe(false);
  writeFileSync(path, JSON.stringify({ message: 'x'.repeat(4 * 1024 * 1024) }) + '\n' + off);
  expect(await recover()).toBe(true);
  writeFileSync(path, 'invalid\n' + off);
  expect(await recover()).toBe(true);
  writeFileSync(path, off + '\n');
  const line = JSON.stringify({ message: 'x'.repeat(1024 * 1024) }) + '\n';
  for (let i = 0; i < 32; i++) appendFileSync(path, line);
  expect(await recover()).toBe(true);
});
