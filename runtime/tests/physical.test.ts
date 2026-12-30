import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { scrubLabProcessEnv, selectIsolationDriver } from '../src/index.ts';
import type { IsolationSpec } from '../src/isolation/types.ts';
import { openLab } from '../../executor/lab/workspace.ts';
import * as serverApi from '../../executor/server.ts';

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });
function fixture(): IsolationSpec {
  const base = join(process.cwd(), '.cache');
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, 'detent-physical-')));
  clean.push(() => rmSync(root, { recursive: true, force: true }));
  const [sessionHome, workspace, tmpDir] = ['sessions', 'work', 'tmp'].map(name => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  });
  const instructions = join(root, 'policy');
  writeFileSync(instructions, 'read only');
  const hubDir = join(root, 'hub');
  mkdirSync(hubDir);
  return { workspace, sessionHome, tmpDir, hubDir, readonlyPaths: [], instructions, patches: [], zone2: true };
}
async function defaultLab() {
  const listen = vi.spyOn(serverApi, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const lab = await openLab({ apiKey: 'unused', runtimeMode: 'inproc' }, {
    channel: 'cli', permissionDomain: 'probe', audience: 'public', speakerId: 'test',
  }, async () => true);
  listen.mockRestore();
  clean.push(lab.close);
  const root = dirname(lab.workspace);
  for (const temp of ['/tmp', tmpdir()]) expect(root.startsWith(realpathSync(temp) + sep)).toBe(false);
  const profile = join(root, 'dsh/profiles/colleague');
  const instructions = join(root, 'context.json');
  const detentCliPath = join(root, 'bin/detent');
  const marker = join(lab.hubDir, 'protected');
  writeFileSync(marker, 'read only');
  const protectedFiles = [instructions, join(profile, 'package.json'), join(profile, 'cordis.patch.yml'), marker, detentCliPath];
  for (const path of protectedFiles) expect(existsSync(path)).toBe(true);
  expect(existsSync(join(lab.sessionHome, 'profiles'))).toBe(false);
  const spec: IsolationSpec = {
    zone2: true, workspace: lab.workspace, sessionHome: lab.sessionHome, tmpDir: lab.tmpDir, hubDir: lab.hubDir,
    detentCliPath, instructions, readonlyPaths: [profile], patches: [join(root, 'isolation.patch.yml')],
  };
  return { spec, protectedFiles, marker };
}

const forbidden = ['DEEPSEEK_API_KEY', 'GITLAB_READ_TOKEN', 'GITLAB_COLLAB_TOKEN', 'JUMPSERVER_READ_TOKEN',
  'MONITORING_READ_TOKEN', 'MYSQL_PASSWORD', 'DETENT_KILL_SWITCH_SECRET', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK',
  'DETENT_LEDGER_KEY', 'DETENT_CARD_KEY', 'DETENT_CHANGE_KEY', 'DETENT_TARGETS', 'DETENT_TARGET_WRITE_KEY',
  'DETENT_CLEARINGHOUSE_MYSQL_PASSWORD', 'DETENT_KILL_SWITCH_MYSQL_PASSWORD'];
const env = Object.fromEntries(forbidden.map(key => [key, 'host-secret']));

it('scrubs child process credentials and preserves only safe proxy settings and Lab variables', async () => {
  const launch = await selectIsolationDriver().prepareLaunch(fixture());
  clean.push(launch.cleanup);
  expect(launch.dshBin).toBe(process.execPath);
  const actual = JSON.parse(execFileSync(launch.dshBin, ['-p', 'JSON.stringify(process.env)'], {
    env: scrubLabProcessEnv({ ...env, PATH: '/untrusted', NODE_OPTIONS: '--invalid', DETENT_MODEL_SESSION_TOKEN: 'short-lived', DETENT_GATEWAY_TOKEN: 'session', OTHER_SECRET: 'hidden',
      HTTP_PROXY: 'http://user:password@proxy.example', all_proxy: 'socks5://proxy.example:8080',
      https_proxy: 'https://proxy.example', no_proxy: '127.0.0.1,localhost', ALL_PROXY: 'invalid', NO_PROXY: 'user@proxy' }, '/lab/bin'),
    encoding: 'utf8',
  }));
  expect(actual).toMatchObject({ DETENT_MODEL_SESSION_TOKEN: 'short-lived', DETENT_GATEWAY_TOKEN: 'session',
    all_proxy: 'socks5://proxy.example:8080', https_proxy: 'https://proxy.example', no_proxy: '127.0.0.1,localhost' });
  expect(actual.PATH.split(':')[0]).toBe('/lab/bin');
  expect(actual.PATH).not.toContain('/untrusted');
  for (const name of [...forbidden, 'NODE_OPTIONS', 'OTHER_SECRET', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY']) expect(actual).not.toHaveProperty(name);
});

it('enforces the staged write policy in the stock filesystem and fails closed when bash confinement fails', async () => {
  const { spec, protectedFiles, marker } = await defaultLab();
  const launch = await selectIsolationDriver().prepareLaunch(spec);
  clean.push(launch.cleanup);
  const patch = parse(readFileSync(spec.patches[0], 'utf8'));
  const program = `
    import assert from 'node:assert/strict';
    import { Context } from '@deepseek-ai/cordis';
    import Files from '@deepseek-ai/dsh-fs-sandbox';
    import Shell from ${JSON.stringify(join(dirname(launch.extraPatches[0]), 'scrubbed-shell.mjs'))};
    const ctx = new Context();
    const policy = ${JSON.stringify(patch[0].config)};
    ctx.provide('sandboxPolicy');
    ctx.set('sandboxPolicy', { defaultMode: policy.mode, resolve: () => policy });
    const files = new Files(ctx, { cwd: policy.workspaceRoot, diffBasisMaxBytes: 65536 });
    const write = async path => files.writeText(await files.resolve(path), 'probe');
    for (const root of [policy.workspaceRoot, ...policy.additionalWritableRoots]) await write(root + '/probe');
    for (const file of ${JSON.stringify(protectedFiles)})
      await assert.rejects(write(file), { code: 'FS_SANDBOX_DENIED' });
    ctx.provide('sandbox');
    ctx.set('sandbox', { confine(argv, requested) {
      assert.deepEqual(requested, policy);
      assert.equal(argv[0], '/usr/bin/env');
      assert.ok(argv.includes('DETENT_MODEL_SESSION_TOKEN') && argv.includes('DETENT_MODEL_PROXY_URL'));
      assert.deepEqual(argv.slice(-3), ['bash', '-c', 'pwd']);
      throw Error('CONFINEMENT_UNAVAILABLE');
    } });
    const shell = new Shell(ctx, {});
    await assert.rejects(shell.execute({ command: 'pwd', sandboxPolicy: policy }), /CONFINEMENT_UNAVAILABLE/);
  `;
  await promisify(execFile)(launch.dshBin, ['--input-type=module', '-e', program],
    { env: scrubLabProcessEnv({ TMPDIR: spec.tmpDir, HOME: spec.sessionHome }) });
  expect(readFileSync(marker, 'utf8')).toBe('read only');
});

async function runShell(spec: IsolationSpec, command: string, mode: string) {
  const launch = await selectIsolationDriver().prepareLaunch(spec);
  clean.push(launch.cleanup);
  const policy = spec.patches.length ? parse(readFileSync(spec.patches[0], 'utf8'))[0].config : { mode };
  const daemon = { DSH_HOME: 'daemon', DETENT_HISTORY_DIR: 'history', DETENT_ROOM_STORAGE: 'rooms' };
  const script = `
    import { Context } from '@deepseek-ai/cordis';
    import Sandbox from '@deepseek-ai/dsh-sandbox-local';
    import Subprocess from '@deepseek-ai/dsh-subprocess-local';
    import Shell from ${JSON.stringify(join(dirname(launch.extraPatches[0]), 'scrubbed-shell.mjs'))};
    const ctx = new Context();
    new Sandbox(ctx, { runnerCommand: [], runnerFailureSignatures: [], probeTimeoutMs: 3000 });
    new Subprocess(ctx);
    ctx.provide('sandboxPolicy');
    ctx.set('sandboxPolicy', { defaultMode: 'workspace-write' });
    const limit = { get: () => 65536 };
    const shell = new Shell(ctx, { maxSpillBytes: limit, maxOutputBytes: limit, graceMs: { get: () => 100 } });
    const running = await shell.execute({ command: ${JSON.stringify(command)}, workdir: ${JSON.stringify(spec.workspace)},
      sandboxPolicy: ${JSON.stringify(policy)}, timeoutMs: 10000, onExpiry: 'kill', stdoutMaxBytes: 65536,
      env: ${JSON.stringify({ ...daemon, DETENT_MODEL_SESSION_TOKEN: 'model' })},
      dshEnv: ${JSON.stringify({ ...daemon, DETENT_MODEL_PROXY_URL: 'proxy' })} });
    const result = await running.result();
    process.stdout.write(JSON.stringify({ code: result.exitCode, stdout: result.stdout.text, stderr: result.stderr.text }));
  `;
  const { stdout } = await promisify(execFile)(launch.dshBin, ['--input-type=module', '-e', script], {
    env: scrubLabProcessEnv({ ...env, ...daemon, TMPDIR: spec.tmpDir, HOME: spec.sessionHome, DETENT_GATEWAY_TOKEN: 'session',
      DETENT_GATEWAY_URL: 'http://127.0.0.1:1234', DETENT_MODEL_SESSION_TOKEN: 'model', DETENT_MODEL_PROXY_URL: 'proxy' }),
  });
  return JSON.parse(stdout);
}

it('strips model access and forwards the session gateway to real bash even for an explicit unconfined spec', async () => {
  const result = await runShell(fixture(), 'env', 'danger-full-access');
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('DETENT_GATEWAY_TOKEN=session');
  expect(result.stdout).toContain('DETENT_GATEWAY_URL=http://127.0.0.1:1234');
  expect(result.stdout).not.toMatch(/DETENT_MODEL_|DSH_HOME=|DETENT_HISTORY_DIR=|DETENT_ROOM_STORAGE=|host-secret/);
});

it.runIf(process.platform === 'darwin' || process.env.DETENT_PHYSICAL_LINUX === '1')(
  'enforces stock workspace writes while permitting loopback and filesystem reads', async context => {
    if (process.platform === 'darwin') {
      const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { encoding: 'utf8' });
      if (probe.status !== 0 && probe.stderr.includes('sandbox_apply: Operation not permitted'))
        context.skip('sandbox_apply: Operation not permitted (outer Seatbelt)');
      expect(probe.status).toBe(0);
    }
    const { spec, protectedFiles, marker } = await defaultLab();
    const server = await serverApi.listen(async (_, res) => { res.end('reachable'); });
    clean.push(server.close);
    const script = join(dirname(spec.workspace), 'probe.mjs');
    writeFileSync(script, `
      import assert from 'node:assert/strict';
      import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
      assert.equal(process.env.DETENT_GATEWAY_TOKEN, 'session');
      assert.equal(process.env.DETENT_GATEWAY_URL, 'http://127.0.0.1:1234');
      assert.equal(process.env.DETENT_MODEL_SESSION_TOKEN, undefined);
      assert.equal(process.env.DETENT_MODEL_PROXY_URL, undefined);
      assert.equal(await (await fetch('${server.url}')).text(), 'reachable');
      for (const key of ['DSH_HOME', 'DETENT_HISTORY_DIR', 'DETENT_ROOM_STORAGE']) assert.equal(process.env[key], undefined);
      assert.equal(readFileSync(${JSON.stringify(marker)}, 'utf8'), 'read only');
      const denied = { code: /^(EPERM|EACCES|EROFS)$/ };
      for (const file of ${JSON.stringify(protectedFiles)}) {
        assert.throws(() => writeFileSync(file, 'changed'), denied);
        assert.throws(() => unlinkSync(file), denied);
      }
      const hub = ${JSON.stringify(spec.hubDir)};
      assert.throws(() => writeFileSync(hub + '/new-file', 'changed'), denied);
      assert.throws(() => renameSync(hub, hub + '-moved'), denied);
      writeFileSync('probe', 'workspace');
      writeFileSync(${JSON.stringify(join(spec.tmpDir, 'probe'))}, 'tmp');
    `);
    const result = await runShell(spec, JSON.stringify(process.execPath) + ' ' + JSON.stringify(script), 'workspace-write');
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(join(spec.workspace, 'probe'), 'utf8')).toBe('workspace');
    expect(readFileSync(join(spec.tmpDir, 'probe'), 'utf8')).toBe('tmp');
  });

it.each([['inproc', true], ['inproc', false], ['zone2', true]] as const)(
  'starts stock DSH in %s with interactive callback %s without inference', async (runtimeMode, interactive) => {
    const spec = fixture();
    const close = vi.fn();
    vi.spyOn(serverApi, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close });
    const base = dirname(spec.workspace);
    const storage = runtimeMode === 'zone2' ? { memoryDir: join(base, 'memory') } : { repoMirrorDir: join(base, 'mirrors') };
    const onUserQuestion = interactive ? async () => ({ cancelled: true } as const) : undefined;
    const lab = await openLab({ apiKey: 'unused', runtimeMode, onUserQuestion, ...storage }, {
      channel: 'cli', permissionDomain: 'probe', audience: 'public', speakerId: 'test',
    }, async () => true);
    try {
      expect(lab.isolation).toBe('local-workspace');
      for (const command of ['/plan', '/plan off']) {
        const result = await lab.run(command);
        expect(result.finishReason).toBe('completed');
        expect(result.finalResponse.trim()).not.toBe('');
      }
      expect(lab.usage().requests).toBe(0);
      expect(dirname(dirname(lab.workspace))).toBe(join(base, 'labs'));
      const patch = readFileSync(join(lab.workspace, '..', 'isolation.patch.yml'), 'utf8');
      expect(patch.includes('@deepseek-ai/dsh-tool-ask-user')).toBe(runtimeMode === 'inproc' && interactive);
      expect(patch).toContain('mode: workspace-write');
      expect(patch).toContain('policy: never');
      expect(parse(patch)[0].config.additionalWritableRoots).toEqual([lab.sessionHome, lab.tmpDir]);
      expect(existsSync(join(lab.sessionHome, 'profiles'))).toBe(false);
      expect(existsSync(join(lab.workspace, '../dsh/profiles/colleague/cordis.patch.yml'))).toBe(true);
    } finally { await lab.close(); }
    const { memoryDir } = storage;
    if (memoryDir) {
      // Stock DSH flushes session events on close.
      const paths = readdirSync(memoryDir, { recursive: true, encoding: 'utf8' });
      const events = paths.filter(file => file.endsWith('.jsonl')).flatMap(file =>
        readFileSync(join(memoryDir, file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
      expect(events.filter(event => event.type === 'plan/mode').map(event => event.data.active)).toEqual([true, false]);
    }
    expect(close).toHaveBeenCalledOnce();
  });

it('relays gateway requests on loopback and closes active connections with the launch', async context => {
  const spec = fixture();
  const gatewaySocket = join(dirname(spec.workspace), 'gateway.sock');
  const server = createServer((req, res) => res.end(req.headers.authorization === 'Bearer session' ? 'ok' : 'denied'));
  server.listen(gatewaySocket);
  try { await once(server, 'listening'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') context.skip('Host sandbox blocks Unix listeners');
    throw error;
  }
  clean.push(() => { server.close(); server.closeAllConnections(); });
  const launch = await selectIsolationDriver().prepareLaunch({ ...spec, gatewaySocket });
  const url = new URL(launch.envOverrides!.DETENT_GATEWAY_URL!);
  try {
    expect(url.hostname).toBe('127.0.0.1');
    expect(await (await fetch(url, { headers: { authorization: 'Bearer session' } })).text()).toBe('ok');
  } finally { launch.cleanup(); }
  await expect(fetch(url)).rejects.toThrow();
});

it('recovers the read-only restriction from a closed native DSH session', async () => {
  const base = dirname(fixture().workspace);
  const memoryDir = join(base, 'memory');
  const owner = { channel: 'cli', permissionDomain: 'probe', projectId: 'probe', speakerId: 'test',
    audience: 'public', internal: false } as const;
  vi.spyOn(serverApi, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const lab = await openLab({ apiKey: 'unused', runtimeMode: 'inproc', memoryDir }, owner, async () => true);
  try {
    expect((await lab.run('/plan')).finishReason).toBe('completed');
    expect(lab.usage().requests).toBe(0);
  } finally { await lab.close(); }
  const resumed = await openLab({ apiKey: 'unused', runtimeMode: 'inproc', memoryDir,
    sessionId: lab.sessionId }, owner, async () => true);
  try {
    expect((await resumed.run('/plan off')).finishReason).toBe('completed');
    expect(resumed.usage().requests).toBe(0);
  } finally { await resumed.close(); }
  // DSH only appends a mode event when the projected state changes.
  const modes = readdirSync(memoryDir, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.jsonl')).flatMap(file =>
      readFileSync(join(memoryDir, file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
    .filter(event => event.type === 'plan/mode');
  expect(modes.map(event => event.data.active)).toEqual([true, false]);
});
