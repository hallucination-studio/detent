import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { copyThreadSessions, memoryPartition, threadHistoryPartition } from '../lab/memory.ts';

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
  expect(() => copyThreadSessions(source, shared.history, ['model-cap', 'gateway-cap'])).toThrow('UNSAFE_HISTORY');
  unlinkSync(transientHardlink);
  expect(readFileSync(join(shared.history, 'sessions/turn.jsonl'), 'utf8')).toBe('{"text":"[redacted] [redacted]"}\n');
  expect(existsSync(join(shared.history, 'sessions/debug.log'))).toBe(false);
  symlinkSync('turn.jsonl', join(source, 'sessions/link.jsonl'));
  expect(() => copyThreadSessions(source, shared.history, ['model-cap', 'gateway-cap'])).toThrow('UNSAFE_HISTORY');
});
