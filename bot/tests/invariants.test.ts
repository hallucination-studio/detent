import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { type Binding, type Job, signTurn, verifyTurn, verifyCallback } from '../src/auth.js';
import { clarification, labelChange, labels, plain, redact } from '../src/issue-ux.js';
import { Inbox } from '../src/queue.js';
import { issueRunner } from '../src/runner.js';
import { runIssue } from '../src/worker.js';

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
it('coalesces queued comments within speaker and event boundaries using the latest binding', async () => {
  const consume = vi.fn(async (_job: Job) => {});
  const blocked = vi.fn(async () => {});
  const q = new Inbox(':memory:', consume, blocked);
  try {
    const put = (id: string, speakerId: number, message: string, eventKind = actor.eventKind, execution?: string) =>
      q.put({ actor: { ...actor, speakerId, speakerUsername: 'user' + speakerId, triggerEventId: id, eventKind },
        event: { message, id } }, execution);
    put('a', 1, 'first');
    put('b', 1, 'second');
    put('c', 1, 'first');
    put('d', 1, '  ');
    put('e', 2, 'other speaker');
    put('f', 2, 'approval', 'approval_event');
    put('g', 2, 'comment');
    put('h', 2, 'verification', 'verification_result', 'verify');
    put('i', 2, 'before execution');
    put('j', 2, 'execution', 'issue_comment', 'other');
    put('k', 2, 'after execution');
    q.start();
    await q.idle();
    expect(blocked).not.toHaveBeenCalled();
    expect(consume.mock.calls.map(([job]) => [job.actor.triggerEventId, job.actor.speakerId, job.event.id, job.event.message]))
      .toEqual([
        ['d', 1, 'd', 'first\n\nsecond'], ['e', 2, 'e', 'other speaker'], ['f', 2, 'f', 'approval'],
        ['g', 2, 'g', 'comment'], ['h', 2, 'h', 'verification'], ['i', 2, 'i', 'before execution'],
        ['j', 2, 'j', 'execution'], ['k', 2, 'k', 'after execution'],
      ]);
    expect(q.db.prepare("SELECT count(*) AS n FROM inbox WHERE phase='done' AND payload='{}'").get()?.n).toBe(11);
  } finally {
    await q.close();
  }
});

it('orders queued notes by GitLab ID before coalescing without crossing non-note, execution or interrupted rows', async () => {
  const turns: [string, unknown][] = [];
  const q = new Inbox(
    ':memory:',
    async (job) => { turns.push([job.actor.triggerEventId, job.event.message]); },
    async (job, reason) => { turns.push([job.actor.triggerEventId, reason]); },
  );
  try {
    const put = (noteId: number | undefined, speakerId: number, message: string, execution?: string) =>
      q.put({
        actor: { ...actor, speakerId, speakerUsername: 'user' + speakerId, triggerEventId: 'event-' + (noteId ?? 'open') },
        event: { message },
        noteId,
      }, execution);
    put(10, 1, 'first');
    put(12, 2, 'lead');
    put(11, 1, 'second');
    put(undefined, 1, 'opened');
    put(9, 2, 'before execution');
    put(8, 2, 'execution', 'run');
    put(7, 2, 'before interruption');
    put(6, 2, 'interrupted');
    put(5, 2, 'after interruption');
    q.db.exec("UPDATE inbox SET phase='interrupted' WHERE event_id='event-6'");
    q.start();
    await q.idle();
    expect(turns).toEqual([
      ['event-11', 'first\n\nsecond'],
      ['event-12', 'lead'],
      ['event-open', 'opened'],
      ['event-9', 'before execution'],
      ['event-8', 'execution'],
      ['event-7', 'before interruption'],
      ['event-6', 'worker interrupted'],
      ['event-5', 'after interruption'],
    ]);
  } finally {
    await q.close();
  }
});

it('recovers every running comment separately if a coalesced turn cannot report its failure', async () => {
  const statuses: string[][] = [];
  const consume = vi.fn(async () => {
    statuses.push(q.db.prepare('SELECT phase FROM inbox ORDER BY seq').all().map((row) => String(row.phase)));
    throw Error('turn failed');
  });
  const blocked = vi.fn(async (_job: Job, reason: string) => {
    if (reason === 'turn failed') throw Error('note unavailable');
  });
  const q = new Inbox(':memory:', consume, blocked);
  try {
    for (const id of ['one', 'two'])
      q.put({ actor: { ...actor, triggerEventId: id }, event: { message: id } });
    q.start();
    await q.idle();
    expect(statuses).toEqual([['running', 'running']]);
    expect(blocked.mock.calls.map(([job, reason]) => [job.actor.triggerEventId, job.event.message, reason])).toEqual([
      ['two', 'one\n\ntwo', 'turn failed'],
      ['one', 'one', 'worker interrupted'],
      ['two', 'two', 'worker interrupted'],
    ]);
    expect(q.db.prepare("SELECT count(*) AS n FROM inbox WHERE phase='done' AND payload='{}'").get()?.n).toBe(2);
  } finally {
    await q.close();
  }
});

it.each([
  ['BOT_REASONING_EFFORT', 'unknown'], ['BOT_MAX_TOKENS', 'many'], ['BOT_MAX_TOKENS', '-1'], ['BOT_MAX_TOKENS', '1.5'],
  ['BOT_THINKING_BUDGET_FIELD', 'unknown'], ['BOT_MAX_TOKENS_FIELD', 'unknown'],
])('rejects invalid %s=%s before booting DSH', async (key, value) => {
  const root = await mkdtemp(join(tmpdir(), 'detent-worker-options-'));
  try {
    vi.stubEnv(key, value);
    await expect(runIssue({ cwd: root, home: root, patch: 'dsh/ops.patch.yml',
      sessionId: 'invalid', job: { actor, event: {} }, timeoutMs: 1000 })).rejects.toThrow(key);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
it.each([
  ['.git directory', '.git', true], ['.git file', '.git', false],
] as const)('rejects a data root under %s at startup', async (_case, marker, directory) => {
  const root = await mkdtemp(join(tmpdir(), 'detent-ancestor-'));
  const error = 'BOT_DATA_ROOT must be outside any Git repository';
  const runner = (dataRoot: string) => issueRunner({
    dataRoot, patch: 'dsh/ops.patch.yml', mcpUrl: 'http://unused', timeoutMs: 1000, env: {},
  });
  try {
    const marked = join(root, 'marked');
    const nested = join(marked, 'subdir');
    const alias = join(root, 'alias');
    const safe = join(root, 'safe');
    await mkdir(nested, { recursive: true });
    await mkdir(safe);
    await symlink(nested, alias);
    await symlink(safe, join(marked, 'outside'));
    const missing = join(alias, 'future/data');
    if (directory) await mkdir(join(marked, marker));
    else await writeFile(join(marked, marker), 'fixture');
    for (const path of [marked, join(nested, 'data'), missing, join(marked, 'outside/data')])
      expect(() => runner(path)).toThrow(error);
    await expect(lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects a worker credential override before launching DSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-isolation-'));
  try {
    const dir = join(root, 'issues/1-320/session-home');
    const cwd = join(root, 'issues/1-320/worktree');
    await mkdir(dir, { recursive: true });
    await mkdir(cwd);
    await writeFile(join(root, 'AGENTS.md'), 'parent instructions');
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
    expect(await readFile(instructions, 'utf8')).toContain('Issue 工作契约');
    for (const path of [join(root, 'issues'), join(root, 'issues/1-320'), cwd, dir])
      expect((await lstat(path)).mode & 0o777).toBe(0o700);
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
