import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openLab } from '../index.ts';
import { materializeReadOnlySnapshot, inspectGit } from '../connectors/git.ts';
import { bounds } from '../connectors/types.ts';
import { bash, identity, outputs, upstream, using } from './fixture.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-case-')));
  using({ close: () => rmSync(root, { recursive: true, force: true }) });
  const repo = join(root, 'source');
  mkdirSync(repo);
  git(repo, 'init', '--quiet', '--template=', '-b', 'main');
  const filename = 'limit-' + crypto.randomUUID().slice(0, 8) + '.mjs';
  const limit = 10 + Math.floor(Math.random() * 50);
  const files = {
    [filename]: 'export const fits = n => n < ' + limit + ';\n',
    'probe.mjs': "import { fits } from './" + filename + "';\n" +
      'const n = Number(process.argv[2]); console.log(n, fits(n)); if (!fits(n)) process.exitCode=1;\n',
  };
  // Seed an entirely new fixture from an import stream. The checkout under test is never a Git command target.
  const stream = ['commit refs/heads/main', 'committer Fixture <fixture@example.org> 1000000000 +0000',
    'data 4', 'seed', ...Object.entries(files).flatMap(([name, content]) =>
      ['M 100644 inline ' + name, 'data ' + Buffer.byteLength(content), content]), '', 'done', ''].join('\n');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: stream });
  git(repo, 'checkout', '-q', 'main', '--', '.');
  return { root, repo, filename, limit };
}

it('checks out a pinned snapshot without any upstream path or push URL', () => {
  const { root, repo, filename } = fixture();
  const copy = join(root, 'copy');
  mkdirSync(copy);
  const head = materializeReadOnlySnapshot(repo, copy);
  expect(git(copy, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(copy, 'remote', 'get-url', '--push', 'origin')).toBe('DISABLED');
  expect(readFileSync(join(copy, '.git/config'), 'utf8')).not.toContain(repo);
  for (const op of ['status', 'tree', 'log', 'file', 'diff'] as const)
    expect(inspectGit(repo, op, filename, bounds.parse({}))).toMatchObject({ status: 'ok', source: head.slice(0, 12) });
  expect(inspectGit(repo, 'file', '../.git/config', bounds.parse({})).status).toBe('unavailable');
});

it('reproduces an unknown boundary, rejects a broader failure, steers a premature finish and replays the patch independently', async () => {
  const { root, repo, filename, limit } = fixture();
  const before = git(repo, 'rev-parse', 'HEAD');
  const indexTime = statSync(join(repo, '.git/index')).mtimeMs;
  const model = await upstream(req => {
    const seen = outputs(req);
    if (!seen.length) return bash('git ls-files && cat probe.mjs');
    const path = seen[0].match(/limit-[a-f0-9]+\.mjs/)![0];
    if (seen.length === 1) return { name: 'read', input: { file_path: path } };
    const n = Number(seen[1].match(/n < (\d+)/)![1]);
    const probe = (value: number) => bash('node probe.mjs ' + value);
    if (seen.length === 2) return probe(n);
    if (seen.length === 3) return probe(n - 1);
    if (seen.length === 4 && seen[2].includes(n + ' false') && seen[3].includes(n - 1 + ' true'))
      return { name: 'edit', input: { file_path: path, old_string: 'n < ', new_string: 'n <= ' } };
    if (!JSON.stringify(req.messages).includes('最后一次修改后尚未验证')) return '已经改了。';
    if (seen.length === 5) return probe(n);
    if (seen.length === 6) return probe(n - 1);
    return seen[5].includes(n + ' true') && seen[6].includes(n - 1 + ' true') ? '边界与对照都通过了。' : '未验证';
  });
  const lab = using(await openLab({ ...model.config, sources: { git: { repo, level: 'internal' } } }, identity, async () => true));
  for (const dir of [lab.workspace, lab.sessionHome, lab.tmpDir]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  const result = await lab.run('正好达到上限的输入被拒绝了，应该能通过。');
  expect(model.failures).toEqual([]);
  expect(result.events.some(e => e.type === 'user/message' && e.data.source.kind === 'colleague-check')).toBe(true);
  expect(result.finalResponse).toBe('边界与对照都通过了。');
  expect(result.events.filter(e => e.type === 'tool/call').map(e => e.data.name))
    .toEqual(['bash', 'read', 'bash', 'bash', 'edit', 'bash', 'bash']);
  const replay = join(root, 'replay');
  mkdirSync(replay);
  materializeReadOnlySnapshot(repo, replay);
  const check = (n: number) => spawnSync(process.execPath, ['probe.mjs', String(n)], { cwd: replay }).status;
  expect([check(limit), check(limit - 1)]).toEqual([1, 0]);
  const patch = git(lab.workspace, 'diff', '--', filename) + '\n';
  execFileSync('git', ['apply', '-'], { cwd: replay, input: patch });
  expect([check(limit), check(limit - 1)]).toEqual([0, 0]);
  expect(statSync(join(repo, '.git/index')).mtimeMs).toBe(indexTime);
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  expect(git(repo, '--no-optional-locks', 'status', '--porcelain')).toBe('');
});
