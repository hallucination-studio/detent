import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { fixtureDir, readFixtureFiles, seedFixture } from '../../../scripts/e2e/fixtures.js';
import { liveGitLab } from '../../../scripts/e2e/live-gitlab.js';
import { healthCheck, seedHealthCheck } from '../../../scripts/e2e/repository-check.js';

const head = 'a'.repeat(40);
// git hash-object --stdin for the UTF-8 string below, including its newline.
const values = { file_path: 'values.yaml', content: '副本🍅\n' };
const existingValues = { type: 'blob', path: values.file_path, id: 'eee60e89f333ad0e550f045dfd14e33aed0789c8' };
const readme = { type: 'blob', path: 'README.md', id: '48cdce85287243a96a9e7d47855104acbcb79837' };

function repository(pages: (typeof readme)[][] = [[]], intercept?: (route: string) => Response | undefined) {
  const requests: string[] = [];
  const commits: unknown[] = [];
  vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
    const url = new URL(input);
    const route = init.method + ' ' + url.pathname.replace('/api/v4/projects/7/repository/', '') +
      (url.searchParams.has('page') ? ' ' + url.searchParams.get('page') : '');
    requests.push(route);
    if (url.pathname.endsWith('/tree')) {
      expect(Object.fromEntries(url.searchParams)).toEqual({ ref: head, per_page: '100', recursive: 'true', page: expect.any(String) });
    }
    const override = intercept?.(route);
    if (override) return override;
    if (route === 'GET branches/main') return Response.json({ commit: { id: head } });
    if (route === 'POST commits') {
      commits.push(JSON.parse(String(init.body)));
      return Response.json({ id: 'b'.repeat(40) }, { status: 201 });
    }
    const page = Number(url.searchParams.get('page'));
    if (route === 'GET tree ' + page && pages[page - 1]) {
      return Response.json(pages[page - 1], { headers: { 'x-next-page': page < pages.length ? String(page + 1) : '' } });
    }
    throw Error('Unexpected request ' + route);
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return { gl: liveGitLab('https://gitlab.test', 'fixture', { caseId: 'c2', infra: { compose: vi.fn() } }), requests, commits };
}

it.each([false, true])('reconciles a paginated snapshot in one sorted commit (delayed visibility: %s)', async delayed => {
  const attempted = new Set<string>();
  const { gl, requests, commits } = repository([[readme], [existingValues]], route => {
    if (!delayed || attempted.has(route)) return;
    attempted.add(route);
    return new Response(null, { status: 404 });
  });
  await gl.seedFiles(7, [
    { file_path: 'templates\\deployment.yaml', content: 'manifest' }, values,
    { file_path: 'README.md', content: 'fixture docs' }, { file_path: 'Chart.yaml', content: 'chart' },
  ]);
  const routes = ['GET branches/main', 'GET tree 1', 'GET tree 2', 'POST commits'];
  expect(requests).toEqual(delayed ? routes.flatMap(route => [route, route]) : routes);
  expect(commits).toEqual([{ branch: 'main', commit_message: 'Import existing service configuration', actions: [
    { action: 'create', file_path: 'Chart.yaml', content: 'chart' },
    { action: 'update', file_path: 'README.md', content: 'fixture docs' },
    { action: 'create', file_path: 'templates/deployment.yaml', content: 'manifest' },
  ] }]);
});

it('skips matching blobs and an empty batch', async () => {
  const empty = { file_path: 'empty', content: '' };
  const { gl, requests } = repository([[existingValues, { type: 'blob', path: 'empty', id: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' }]]);
  await gl.seedFiles(7, []);
  expect(requests).toEqual([]);
  await gl.seedFiles(7, [values, empty]);
  expect(requests).toEqual(['GET branches/main', 'GET tree 1']);
});

it.each([401, 403, 500].flatMap(status => ['GET branches/main', 'GET tree 2'].map(route => ({ status, route }))))
('fails immediately on $route returning $status', async ({ status, route }) => {
  const { gl, requests } = repository([[], []], current => current === route ? new Response(null, { status }) : undefined);
  await expect(gl.seedFiles(7, [values])).rejects.toThrow('HTTP ' + status);
  expect(requests).toEqual(route === 'GET branches/main' ? [route] : ['GET branches/main', 'GET tree 1', route]);
});

it('fails without writing when the final tree page stays invisible past the deadline', async () => {
  const clock = vi.spyOn(Date, 'now');
  onTestFinished(() => clock.mockRestore());
  let attempts = 0;
  const { gl, requests } = repository([[], []], route => {
    if (route !== 'GET tree 2') return;
    if (++attempts === 2) clock.mockReturnValueOnce(Date.now() + 16000);
    return new Response(null, { status: 404 });
  });
  await expect(gl.seedFiles(7, [values])).rejects.toThrow(/tree.*HTTP 404/);
  expect(requests).toEqual(['GET branches/main', 'GET tree 1', 'GET tree 2', 'GET tree 2']);
});

it('requires a commit ID before reading the tree', async () => {
  const { gl, requests } = repository([], () => Response.json({ commit: {} }));
  await expect(gl.seedFiles(7, [values])).rejects.toThrow('Missing commit ID');
  expect(requests).toEqual(['GET branches/main']);
});

it.each([
  { paths: ['a', 'a'], error: 'Duplicate' }, { paths: ['a/b', 'a\\b'], error: 'Duplicate' },
  { paths: ['a/b/c', 'a'], error: 'is a parent' },
  ...['', '.', './x', '../x', 'x/../y', '/abs', 'end/', 'a//b', '.git/config', 'x\\.git\\y'].map(path => ({
    paths: [path], error: 'Invalid fixture path',
  })),
])('rejects $paths before reading or writing the repository', async ({ paths, error }) => {
  const { gl, requests } = repository();
  await expect(gl.seedFiles(7, paths.map(file_path => ({ file_path, content: '' })))).rejects.toThrow(error);
  expect(requests).toEqual([]);
});

it.each([
  { type: 'tree', path: 'src', file: 'src', error: 'overwrite directory: src' },
  { type: 'blob', path: 'src/nested/file', file: 'src', error: 'overwrite directory: src' },
  { type: 'blob', path: 'src', file: 'src/nested/file', error: 'under existing file src' },
])('rejects $file colliding with existing $type $path before writing', async ({ type, path, file, error }) => {
  const { gl, requests } = repository([[{ type, path, id: head }]]);
  await expect(gl.seedFiles(7, [{ file_path: 'a', content: '' }, { file_path: file, content: '' }])).rejects.toThrow(error);
  expect(requests).toEqual(['GET branches/main', 'GET tree 1']);
});

it.each(['', '..', '../helm-charts', '/helm-charts', 'a/', 'a/./b', 'a//b', 'a\\b'])('rejects fixture directory %j', name => {
  expect(() => fixtureDir(name)).toThrow('Invalid fixture directory');
});

it('reads sorted UTF-8 paths and excludes Git metadata, dotenv files and Finder metadata at any depth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-fixture-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await Promise.all(['sub/.git', 'sub/.env.d'].map(path => mkdir(join(dir, path), { recursive: true })));
  const paths = ['a', '.gitlab-ci.yml', 'Z', 'sub/值', '.DS_Store', 'sub/.DS_Store', 'sub/.git/HEAD', '.env', 'sub/.env.local', 'sub/.env.d/token'];
  await Promise.all(paths.map(path => writeFile(join(dir, path), path)));
  expect(await readFixtureFiles(dir)).toEqual(['.gitlab-ci.yml', 'Z', 'a', 'sub/值'].map(file_path => ({ file_path, content: file_path })));
});

it.each([
  { name: 'helm-charts', paths: ['README.md', 'templates/deployment.yaml'] },
  { name: 'ansible-infra', paths: ['legacy/cleanup_logs.yml'] },
])('loads and seeds the $name fixture', async ({ name, paths }) => {
  const files = await readFixtureFiles(fixtureDir(name));
  expect(files.map(file => file.file_path)).toEqual(expect.arrayContaining(paths));
  const seedFiles = vi.fn().mockResolvedValue(undefined);
  await seedFixture({ seedFiles }, 7, name);
  expect(seedFiles).toHaveBeenCalledExactlyOnceWith(7, files);
});

it('seeds the health check and its CI and README in a single commit', async () => {
  const { gl, commits } = repository([[readme]]);
  await seedHealthCheck(gl, 7, '# Service');
  expect(commits).toEqual([{ branch: 'main', commit_message: 'Seed repository check fixture', actions: [
    { action: 'create', file_path: '.gitlab-ci.yml', content: 'repository-check:\n  script:\n    - sh check.sh\n' },
    { action: 'update', file_path: 'README.md', content: '# Service\n\nGitLab CI runs the repository check on every branch. Check the pipeline for the proposed commit before review.\n' },
    { action: 'create', file_path: 'check.sh', content: healthCheck },
    { action: 'create', file_path: 'health.txt', content: 'healthy\n' },
  ] }]);
});
