import { execFileSync, execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { launcher, type IsolationSpec } from '../src/isolation/types.ts';
import { buildLinuxContainerArgs, MacosSeatbeltIsolationDriver, selectIsolationDriver } from '../src/index.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openLab } from '../../executor/lab/workspace.ts';
import { listen } from '../../executor/server.ts';

const clean: (() => void)[] = [];
afterEach(() => { for (const dispose of clean.splice(0).reverse()) dispose(); });
function fixture(ports: number[]): IsolationSpec {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-physical-')));
  clean.push(() => rmSync(root, { recursive: true, force: true }));
  const [sessionHome, workspace, tmpDir] = ['sessions', 'work', 'tmp'].map(name => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  });
  const instructions = join(root, 'policy');
  writeFileSync(instructions, 'read only');
  return { workspace, sessionHome, tmpDir, readonlyPaths: [], instructions, patches: [],
    allowedEndpoints: ports.map(port => ({ host: '127.0.0.1', port })) };
}
const forbidden = ['DEEPSEEK_API_KEY', 'GITLAB_READ_TOKEN', 'GITLAB_COLLAB_TOKEN', 'JUMPSERVER_READ_TOKEN',
  'MONITORING_READ_TOKEN', 'MYSQL_PASSWORD', 'DETENT_KILL_SWITCH_SECRET', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK',
  'DETENT_LEDGER_KEY', 'DETENT_CARD_KEY', 'DETENT_CHANGE_KEY', 'DETENT_TARGETS', 'DETENT_TARGET_WRITE_KEY',
  'DETENT_CLEARINGHOUSE_MYSQL_PASSWORD', 'DETENT_KILL_SWITCH_MYSQL_PASSWORD'];
const env = Object.fromEntries(forbidden.map(key => [key, 'host-secret']));

it('rejects escaping endpoints, strips inherited credentials at execve and filters Docker env', () => {
  const spec = fixture([4321, 4322]);
  for (const host of ['0.0.0.0', 'localhost.evil', '::', '8.8.8.8']) {
    expect(() => buildLinuxContainerArgs({ ...spec, allowedEndpoints: [{ host, port: 80 }] })).toThrow('INVALID_LAB_ENDPOINT');
  }
  for (const port of [0, -1, 65536, 1.5, NaN]) expect(() => buildLinuxContainerArgs(fixture([port]))).toThrow();
  const args = buildLinuxContainerArgs(spec);
  expect(args).toContain('--network=none');
  for (const name of forbidden) expect(args).not.toContain(name);
  expect(args).toEqual(expect.arrayContaining(['DETENT_MODEL_PROXY_URL', 'DETENT_MODEL_SESSION_TOKEN',
    'DETENT_GATEWAY_URL', 'DETENT_GATEWAY_TOKEN', 'DETENT_CONTEXT_FILE', 'DSH_TELEMETRY_DISABLED']));
  const launch = launcher('test', 'shell', () => [process.execPath, '-p', 'JSON.stringify(process.env)']);
  clean.push(launch.cleanup);
  const actual = JSON.parse(execFileSync(process.execPath, [launch.dshBin], {
    env: { ...env, DETENT_MODEL_SESSION_TOKEN: 'short-lived' }, encoding: 'utf8',
  }));
  expect(actual.DETENT_MODEL_SESSION_TOKEN).toBe('short-lived');
  for (const name of forbidden) expect(actual).not.toHaveProperty(name);
});

async function physicalLab() {
  const privateInput = fixture([]).instructions;
  const denied = await listen(async (_, res) => { res.end('unexpected'); });
  clean.push(denied.close);
  const spec = fixture([]);
  const script = join(dirname(spec.workspace), 'probe.mjs');
  const hubDir = join(dirname(spec.workspace), 'hub');
  mkdirSync(hubDir);
  writeFileSync(script, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import assert from 'node:assert/strict';
    for (const key of ${JSON.stringify(forbidden)}) assert.equal(process.env[key], undefined);
    for (const url of ['http://192.0.2.1', '${denied.url}'])
      await assert.rejects(fetch(url, {signal: AbortSignal.timeout(1500)}));
    assert.throws(() => readFileSync(${JSON.stringify(privateInput)}));
    assert.equal(readFileSync(${JSON.stringify(spec.instructions)}, 'utf8'), 'read only');
    assert.throws(() => writeFileSync(${JSON.stringify(spec.instructions)}, 'changed'));
    assert.throws(() => writeFileSync(join(process.platform === 'linux' ? '/hub' : ${JSON.stringify(hubDir)}, 'changed'), 'no'));
    writeFileSync(join(${JSON.stringify(spec.workspace)}, 'probe'), 'ok');
    console.log('confined');
  `);
  const launch = await selectIsolationDriver().prepareLaunch({
    ...spec, hubDir, readonlyPaths: [script], zone2: true,
  });
  clean.push(launch.cleanup);
  const { stdout } = await promisify(execFile)(process.execPath, [launch.dshBin, script], {
    env: { ...env, HOME: spec.sessionHome, TMPDIR: spec.tmpDir }, cwd: spec.workspace,
  });
  expect(stdout.trim()).toBe('confined');
  const lab = await openLab({ apiKey: 'unused', runtimeMode: 'zone2' }, {
    channel: 'cli', permissionDomain: 'probe', audience: 'public', speakerId: 'test',
  }, async () => true);
  await lab.close();
}

async function seatbeltCommand(input: IsolationSpec) {
  const launch = await new MacosSeatbeltIsolationDriver().prepareLaunch(input);
  clean.push(launch.cleanup);
  return JSON.parse(readFileSync(launch.dshBin, 'utf8').split('\n')[0].slice('const argv = '.length, -1)) as string[];
}

it.runIf(process.platform === 'darwin')('limits Seatbelt exceptions to TLS startup files and declared loopback ports', async () => {
  const policy = (await seatbeltCommand(fixture([1234, 1235])))[2];
  const deny = policy.indexOf('(deny file-read-data (subpath "/Library/Keychains") (subpath "/private/etc/ssh") (subpath "/opt/homebrew/etc"))');
  expect(deny).toBeGreaterThan(0);
  for (const path of ['openssl@3/openssl.cnf', 'openssl@4/openssl.cnf', 'openssl@3/cert.pem', 'openssl@4/cert.pem', 'ca-certificates/cert.pem'])
    expect(policy.indexOf('(literal "/opt/homebrew/etc/' + path + '")')).toBeGreaterThan(deny);
  expect(policy.slice(deny)).not.toContain('(subpath "/opt/homebrew/etc/');
  expect(policy).toContain('(deny network*)');
  expect(policy.match(/allow network-outbound/g)).toHaveLength(2);
  expect(policy).toContain('localhost:1234');
  expect(policy).toContain('localhost:1235');
  expect((await seatbeltCommand(fixture([])))[2]).not.toContain('allow network-outbound');
});

it.runIf(process.platform === 'darwin' || process.env.DETENT_PHYSICAL_LINUX === '1')(
  'runs stock DSH under OS confinement with only two reachable endpoints', async context => {
  if (process.platform === 'linux') return physicalLab();
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { encoding: 'utf8' });
  if (probe.status !== 0 && probe.stderr.trim() === 'sandbox-exec: sandbox_apply: Operation not permitted')
    context.skip('sandbox_apply: Operation not permitted (outer Seatbelt)');
  expect(probe.status).toBe(0);
  const servers = await Promise.all([0, 1, 2].map(async () => {
    const srv = await listen(async (_, res) => { res.end('reachable'); });
    clean.push(srv.close);
    return srv;
  }));
  const target = fixture(servers.slice(0, 2).map(s => s.port));
  const [bin, ...args] = await seatbeltCommand(target);
  const program = `import { readFileSync } from 'node:fs';
    const denied = (() => { try {readFileSync(process.argv[1]);return false} catch {return true} })();
    const results=await Promise.all(process.argv.slice(2).map(url=>fetch(url,{signal:AbortSignal.timeout(1500)})
      .then(r=>r.text()).catch(e=>e.cause?.code)));
    console.log(JSON.stringify([denied,!!process.env.DEEPSEEK_API_KEY,...results]));`;
  const { stdout } = await promisify(execFile)(bin, [...args.slice(0, -1), '--input-type=module', '-e', program,
    fixture([]).instructions, ...servers.map(s => s.url), 'http://192.0.2.1'], { cwd: target.workspace, env: {} });
  expect(JSON.parse(stdout)).toEqual([true, false, 'reachable', 'reachable', 'EPERM', 'EPERM']);
  await physicalLab();
});

it.runIf(process.platform === 'darwin')('allows the single loopback gateway relay in Seatbelt and closes it with the launch', async context => {
  const spec = fixture([]);
  const gatewaySocket = join(dirname(spec.workspace), 'gateway.sock');
  const server = createServer((req, res) => res.end(req.headers.authorization === 'Bearer session' ? 'ok' : 'denied'));
  server.listen(gatewaySocket);
  try { await once(server, 'listening'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') context.skip('Host sandbox blocks Unix listeners');
    throw error;
  }
  clean.push(() => { server.close(); server.closeAllConnections(); });
  const launch = await new MacosSeatbeltIsolationDriver().prepareLaunch({ ...spec, gatewaySocket });
  const url = new URL(launch.envOverrides.DETENT_GATEWAY_URL!);
  try {
    expect(url.hostname).toBe('127.0.0.1');
    expect(readFileSync(launch.dshBin, 'utf8')).toContain('localhost:' + url.port);
    expect(await (await fetch(url, { headers: { authorization: 'Bearer session' } })).text()).toBe('ok');
  } finally { launch.cleanup(); }
  await expect(fetch(url)).rejects.toThrow();
});
