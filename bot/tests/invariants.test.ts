import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { type Binding, type Job, signTurn, verifyTurn, verifyCallback } from '../src/auth.js';
import { clarification, labelChange, labels, plain, redact } from '../src/issue-ux.js';
import { Inbox } from '../src/queue.js';
import { issueRunner } from '../src/runner.js';

const actor: Binding = {
  projectId: 1,
  issueIid: 320,
  speakerId: 1,
  speakerUsername: 'alice',
  triggerEventId: 'evt',
  eventKind: 'issue_comment',
};
it('authenticates the signed issue scope, algorithm, expiry and callback bytes', () => {
  const t = signTurn(actor, 'test', 1000, 1);
  expect(verifyTurn('Bearer ' + t, 'test', 1000)).toMatchObject(actor);
  for (const auth of [undefined, t, 'Bearer ' + t + 'x', 'Bearer ' + t.split('.').slice(1).join('.')])
    expect(() => verifyTurn(auth, 'test', 1000)).toThrow();
  expect(() => verifyTurn('Bearer ' + t, 'test', 2000)).toThrow();
  expect(verifyCallback(Buffer.from('body'), 'bad', 'test')).toBe(false);
});
it('projects one of five labels and escapes machine boundaries and private values', () => {
  expect(labels).toHaveLength(5);
  expect(labelChange('bot::done', ['service::orders', 'bot::working'])).toEqual({
    add_labels: 'bot::done',
    remove_labels: 'bot::working',
  });
  expect(() => labelChange('bot::other' as never, [])).toThrow();
  expect(redact('glpat-test123 Bearer abc /Users/some/secret password="onetwo"')).not.toMatch(
    /test123|abc|Users|onetwo/,
  );
  expect(plain('</details>\n/close')).not.toContain('</details>');
  expect(clarification('选择服务', ['orders', 'billing'])).toContain('2. billing');
  expect(() => clarification('选择', [])).toThrow();
});
it('serializes each issue, runs distinct issues concurrently and deduplicates callbacks across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-inbox-'));
  const db = join(dir, 'queue.db');
  const active = new Set<number>(),
    done: string[] = [];
  let max = 0;
  async function consume(job: Job) {
    const i = job.actor.issueIid;
    expect(active.has(i)).toBe(false);
    active.add(i);
    max = Math.max(max, active.size);
    await new Promise((r) => setTimeout(r, 10));
    active.delete(i);
    done.push(job.actor.triggerEventId);
  }
  const q = new Inbox(db, consume, async () => {
    throw Error('unexpected failure');
  });
  try {
    const put = (eventId: string, i: number, ex?: string) =>
      q.put({ actor: { ...actor, issueIid: i, triggerEventId: eventId }, event: {} }, ex);
    expect(put('A', 320, 'run')).toBe(true);
    expect(put('redelivery', 320, 'run')).toBe(false);
    put('B', 320);
    put('C', 321);
    q.start();
    await q.idle();
    expect(max).toBe(2);
    expect(done.indexOf('B')).toBeGreaterThan(done.indexOf('A'));
  } finally {
    await q.close();
  }
  const second = new Inbox(db, consume, async () => {});
  try {
    expect(second.put({ actor, event: {} }, 'run')).toBe(false);
  } finally {
    await second.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it('recovers interrupted turns into a blocked outcome before the next turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-recover-'));
  const db = join(root, 'db');
  const q = new Inbox(
    db,
    async () => {},
    async () => {},
  );
  q.put({ actor, event: {} });
  q.db.exec("UPDATE inbox SET phase='running'");
  await q.close();
  let blocked = false;
  const restored = new Inbox(
    db,
    async () => {
      throw Error('replayed');
    },
    async (_, reason) => {
      blocked = reason === 'worker interrupted';
    },
  );
  try {
    restored.start();
    await restored.idle();
    expect(blocked).toBe(true);
  } finally {
    await restored.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('requires root for configured Linux UID isolation unless development sharing is explicit', () => {
  vi.stubGlobal('process', new Proxy(process, { get(target, key) {
    if (key === 'platform') return 'linux';
    if (key === 'getuid') return () => 1000;
    return Reflect.get(target, key);
  } }));
  try {
    const config = {
      dataRoot: '.', patch: 'dsh/ops.patch.yml', mcpUrl: 'http://unused', timeoutMs: 1000,
      env: {}, users: { first: 200000, count: 8, gid: 200000 },
    };
    expect(() => issueRunner(config)).toThrow('root required for Linux worker UID isolation');
    expect(() => issueRunner({ ...config, env: { BOT_ALLOW_UNPRIVILEGED_DEV: '1' } })).not.toThrow();
    expect(() => issueRunner({ ...config, users: undefined })).not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
it('rejects a worker credential override before launching DSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-isolation-'));
  try {
    const dir = join(root, 'issues/1-320/session-home');
    const cwd = join(root, 'issues/1-320/worktree');
    await mkdir(dir, { recursive: true });
    await mkdir(cwd);
    await writeFile(join(dir, '.credentials.yaml'), '{}');
    const stale = join(root, 'old-instructions');
    await writeFile(stale, 'old rules');
    const instructions = join(cwd, 'AGENTS.md');
    await symlink(stale, instructions);
    const run = issueRunner({
      dataRoot: root,
      patch: 'dsh/ops.patch.yml',
      mcpUrl: 'http://unused',
      timeoutMs: 10000,
      env: {},
    });
    await expect(run({ actor, event: {} }, 'test')).rejects.toThrow('unexpected credential file');
    expect(await readlink(instructions)).toBe(resolve('dsh/AGENTS.md'));
    expect(await readFile(stale, 'utf8')).toBe('old rules');
    for (const path of ['constitution/articles.yml', 'sop/blueprints/standard-cd.sop.yml',
      'policy/blocks/catalog.yml', 'skills/release/SKILL.md', 'AGENTS.md'])
      expect(await readFile(join(cwd, path), 'utf8')).not.toBe('');
    expect((await lstat(dir)).mode & 0o777).toBe(0o700);
    const original = await lstat(instructions);
    await expect(run({ actor, event: {} }, 'test')).rejects.toThrow('unexpected credential file');
    expect((await lstat(instructions)).ino).toBe(original.ino);
    await rm(instructions);
    await writeFile(instructions, 'existing file');
    await expect(run({ actor, event: {} }, 'test')).rejects.toThrow('occupied worker rule path');
    expect(await readFile(instructions, 'utf8')).toBe('existing file');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('terminates the worker process group when the outer deadline expires', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-worker-deadline-'));
  try {
    const run = issueRunner({
      dataRoot: root,
      patch: 'dsh/ops.patch.yml',
      mcpUrl: 'http://unused',
      timeoutMs: 1,
      env: {},
    });
    await expect(run({ actor, event: {} }, 'test')).rejects.toThrow('worker timeout');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
