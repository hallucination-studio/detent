import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createInfraRunner, resolveInfraTarget as resolveTarget, shellQuote } from '../../../scripts/e2e/infra.js';
import { publishedPort, renderE2EEnv, type RealE2EStackState } from '../../../scripts/e2e/stack.js';
import { liveGitLab } from '../../../scripts/e2e/live-gitlab.js';

function resolveInfraTarget(env: NodeJS.ProcessEnv, cliArgs: string[] = []) {
  return resolveTarget(env, cliArgs, {});
}

it('defaults to local compose and lets CLI override environment values, including an empty SSH alias', async () => {
  const target = await resolveTarget({ E2E_REMOTE_SSH: 'unused', E2E_LOCAL_PORT: '8888', E2E_MYSQL_PORT: '13307' },
    ['--remote=', '--port=3001'], { E2E_LOCAL_PORT: '8887', E2E_MYSQL_PORT: '13305', E2E_JUMPSERVER_PORT: '18089' });
  expect(target).toMatchObject({ mode: 'local', host: '127.0.0.1', bindHost: '127.0.0.1',
    gitlabPort: 18080, jumpserverPort: 18089, mysqlPort: 13307, detentPublicUrl: 'http://host.docker.internal:3001' });
});

it.each(['--port=0', '--mysql-port=65536', '--gitlab-port=3.5', '--public-url=file:///tmp/x', '--public-url=http://user@host'])
('rejects invalid infrastructure option %s', async option => {
  await expect(resolveInfraTarget({}, [option])).rejects.toThrow();
});

it('derives the public host via ssh -G and quotes remote directories and individual arguments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-fake-ssh-'));
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'ssh'), '#!' + process.execPath + '\nconst args=process.argv.slice(2);\n' +
    'console.log(args.includes("-G") ? "host fixture\\nhostname 192.0.2.5" : JSON.stringify(args));', { mode: 0o700 });
  vi.stubEnv('PATH', dir + ':' + process.env.PATH);
  const remoteDir = "~/spaces ' and $HOME";
  const target = await resolveInfraTarget({ E2E_REMOTE_DIR: remoteDir }, ['--remote=fixture', '--public-url=http://client:3000/webhooks/gitlab/']);
  expect(target).toMatchObject({ mode: 'remote', remote: { ssh: 'fixture', host: '192.0.2.5', dir: remoteDir },
    bindHost: '0.0.0.0', detentPublicUrl: 'http://client:3000' });
  const runner = createInfraRunner(target);
  const args: string[] = JSON.parse(runner.composeSync(['logs', "a'b;$HOME"]));
  expect(args).toEqual(expect.arrayContaining(['ControlMaster=auto', 'ControlPersist=10m', 'ControlPath=/tmp/detent-e2e-ssh-%C',
    'BatchMode=yes', 'ConnectTimeout=10', 'ServerAliveInterval=30', '--', 'fixture']));
  expect(shellQuote("a'b;$HOME")).toBe("'a'\\''b;$HOME'");
  expect(args.at(-1)).toBe('cd "$HOME"/' + shellQuote(remoteDir.slice(2)) + ' && ' +
    ['docker', 'compose', '-f', 'docker-compose.e2e.yml', '-p', 'detent-e2e', 'logs', "a'b;$HOME"].map(shellQuote).join(' '));
});

it.each([['127.0.0.1:18080', '127.0.0.1'], ['0.0.0.0:18080', '0.0.0.0'],
  ['[::]:18080\n0.0.0.0:18080', '0.0.0.0']])('parses published binding %s', async (binding, expectedHost) => {
  const infra = createInfraRunner(await resolveInfraTarget({}));
  vi.spyOn(infra, 'composeSync').mockReturnValue(binding);
  expect(publishedPort(infra, 'gitlab', 80, expectedHost)).toBe(18080);
  expect(() => publishedPort(infra, 'gitlab', 80, '192.0.2.1')).toThrow('port binding');
});

it('renders only model settings alongside stack-owned credentials without changing the source env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-model-env-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '.env'), original = 'AGENT_API_KEY="model # key"\nJEV_PROVIDER=custom\nOCR_API_KEY=\nEXTRA=x\nGITLAB_TOKEN=wrong\n';
  await writeFile(path, original);
  const saved = { localDetentUrl: 'http://127.0.0.1:4000', detentPublicUrl: 'http://client:4000', gitlabUrl: 'http://server:18080',
    botToken: 'bot', webhookSecret: 'hook', hubProjectId: 21, jumpserverAccessKeyId: 'ak', jumpserverAccessKeySecret: 'sk',
    customMcpToken: 'mcp', mysql: { host: 'server', port: 13306, password: 'db', user: 'detent', database: 'detent' } } as RealE2EStackState;
  const env = parseEnv(renderE2EEnv(Object.freeze(parseEnv(await readFile(path, 'utf8'))), saved));
  expect(env).toMatchObject({ AGENT_API_KEY: 'model # key', JEV_PROVIDER: 'custom', HOST: '0.0.0.0', PORT: '4000',
    MYSQL_HOST: 'server', MYSQL_PORT: '13306', GITLAB_TOKEN: 'bot', GITLAB_HUB_PROJECT_ID: '21', WATCHDOG_INTERVAL_MS: '15000' });
  expect(env).not.toHaveProperty('EXTRA');
  expect(env).not.toHaveProperty('OCR_API_KEY');
  expect(await readFile(path, 'utf8')).toBe(original);
});

it.each([true, false])('revokes case PATs and protects the resident group (keep=%s)', async keepGroup => {
  const gl = liveGitLab('https://gitlab.test', 'admin', { caseId: 'AUTO5', infra: { compose: vi.fn() } });
  const deletes: string[] = [], issued: string[] = [];
  const names = ['e2e-dev', 'e2e-dev2', 'e2e-sre', 'e2e-reporter', 'detent-bot'];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input), path = url.pathname.slice(7);
    if (init.method === 'DELETE') { deletes.push(path); return new Response(null, { status: 204 }); }
    if (path === '/groups') return Response.json({ id: 42 });
    if (path === '/users') return Response.json([{ id: names.indexOf(url.searchParams.get('username')!) + 1 }]);
    if (path.startsWith('/groups/42/members/')) return Response.json({ access_level: [30,30,40,20,40][Number(path.at(-1)) - 1] });
    if (path.startsWith('/users/') && path.endsWith('/personal_access_tokens')) {
      issued.push(path);
      expect(JSON.parse(String(init.body)).name).toBe(gl.groupPath);
      return Response.json({ id: issued.length, token: 'short-' + issued.length });
    }
    if (path === '/personal_access_tokens') return Response.json([{ id: 10, name: 'detent-e2e-resident' }, { id: 11, name: gl.groupPath }]);
    if (path === '/groups/42' && !keepGroup) return Response.json({ id: 42, parent_id: null, full_path: 'detent-e2e' });
    throw Error('Unexpected API request ' + path);
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  await gl.ensureUsers();
  expect(issued).toHaveLength(4);
  expect(issued).not.toContain('/users/5/personal_access_tokens');
  if (keepGroup) await gl.close({ keepGroup });
  else await expect(gl.close()).rejects.toThrow('cleanup failed');
  expect(deletes).toEqual([1,2,3,4,11].map(id => '/personal_access_tokens/' + id));
});

it.each(['local', 'remote'])('streams the fixture archive to an ops-owned extraction in %s mode', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-archive-'));
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });
  const source = join(dir, 'chart'), dest = "/tmp/chart 'staging'";
  await mkdir(join(source, 'templates'), { recursive: true });
  await writeFile(join(source, 'templates', 'values.yaml'), 'replicas: 2\n');
  const receiver = '#!' + process.execPath + '\n' +
    'const fs = require("node:fs");\n' +
    'fs.writeFileSync(process.env.ARG_FILE, JSON.stringify(process.argv.slice(2)));\n' +
    'process.stdin.pipe(fs.createWriteStream(process.env.TAR_FILE));\n';
  const binary = mode === 'local' ? 'docker' : 'ssh';
  await writeFile(join(dir, binary), receiver, { mode: 0o700 });
  vi.stubEnv('PATH', dir + ':' + process.env.PATH);
  vi.stubEnv('ARG_FILE', join(dir, 'args'));
  vi.stubEnv('TAR_FILE', join(dir, 'archive.tar'));
  const target = await resolveInfraTarget(mode === 'remote' ? { E2E_REMOTE_SSH: 'fixture', E2E_REMOTE_HOST: '192.0.2.8',
    E2E_DETENT_PUBLIC_URL: 'http://client:3000' } : {});
  await createInfraRunner(target).copyDirToContainer(source, 'target', dest);
  const args = JSON.parse(await readFile(join(dir, 'args'), 'utf8'));
  const expected = ['exec', '-i', '-u', 'ops', 'target', 'tar', '-xf', '-', '--no-same-owner', '-C', dest];
  if (mode === 'local') expect(args).toEqual(expected);
  else expect(args.at(-1)).toBe(['docker', ...expected].map(shellQuote).join(' '));
  expect(execFileSync('tar', ['-xOf', join(dir, 'archive.tar'), './templates/values.yaml'], { encoding: 'utf8' })).toBe('replicas: 2\n');
});
