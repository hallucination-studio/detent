import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import type { RealE2EStackState } from './stack.js';

const assets = fileURLToPath(new URL('.', import.meta.url));
const composeFile = 'docker-compose.e2e.yml';
const sshOptions = ['ControlMaster=auto', 'ControlPersist=10m', 'ControlPath=/tmp/detent-e2e-ssh-%C',
  'BatchMode=yes', 'ConnectTimeout=10', 'ServerAliveInterval=30'].flatMap(value => ['-o', value]);

export interface InfraTarget {
  mode: 'remote' | 'local';
  remote?: { ssh: string; host: string; dir: string };
  host: string;
  bindHost: string;
  localPort: number;
  gitlabPort: number;
  jumpserverPort: number;
  mysqlPort: number;
  detentPublicUrl: string;
}

function host(value: string) {
  assert.ok(isIP(value) === 4 || /^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(value), 'Invalid infrastructure hostname');
  return value;
}
function port(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  assert.ok(/^\d+$/.test(value) && n > 0 && n <= 65535, 'Invalid port');
  return n;
}
async function routeAddress(remote: string) {
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(22, remote, resolve);
    });
    return socket.address().address;
  } finally { socket.close(); }
}
export function workspaceEnv() {
  const path = fileURLToPath(new URL('../../.env', import.meta.url));
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
}

export async function resolveInfraTarget(env = process.env, cliArgs: string[] = [], fileEnv = workspaceEnv()): Promise<InfraTarget> {
  const keys: Record<string, string> = { remote: 'E2E_REMOTE_SSH', host: 'E2E_REMOTE_HOST', port: 'E2E_LOCAL_PORT',
    'public-url': 'E2E_DETENT_PUBLIC_URL', 'remote-dir': 'E2E_REMOTE_DIR', 'bind-host': 'E2E_BIND_HOST',
    'gitlab-port': 'E2E_GITLAB_PORT', 'jumpserver-port': 'E2E_JUMPSERVER_PORT', 'mysql-port': 'E2E_MYSQL_PORT' };
  env = { ...fileEnv, ...env };
  for (const arg of cliArgs) {
    const index = arg.indexOf('=');
    const option = arg.slice(2, index);
    const key = arg.startsWith('--') && index > 2 && Object.hasOwn(keys, option) && keys[option];
    assert.ok(key, 'Unknown infrastructure option');
    env[key] = arg.slice(index + 1);
  }
  const ssh = env.E2E_REMOTE_SSH?.trim();
  let remote: InfraTarget['remote'];
  if (ssh) {
    assert.ok(/^[a-z\d_][a-z\d_@.-]*$/i.test(ssh), 'Invalid SSH destination');
    const hostname = env.E2E_REMOTE_HOST || (await promisify(execFile)('ssh', [...sshOptions, '-G', '--', ssh]))
      .stdout.match(/^hostname\s+(\S+)$/im)?.[1];
    assert.ok(hostname, 'ssh -G did not return a hostname');
    const dir = env.E2E_REMOTE_DIR || '~/.cache/detent-e2e';
    assert.ok((dir.startsWith('/') || dir.startsWith('~/')) && !/[\r\n\0]/.test(dir), 'Invalid remote directory');
    remote = { ssh, host: host(hostname), dir };
  }
  const localPort = port(env.E2E_LOCAL_PORT, 3000);
  const publicUrl = new URL(env.E2E_DETENT_PUBLIC_URL ||
    'http://' + (remote ? await routeAddress(remote.host) : 'host.docker.internal') + ':' + localPort);
  assert.ok(['http:', 'https:'].includes(publicUrl.protocol) && !publicUrl.username && !publicUrl.password &&
    !publicUrl.search && !publicUrl.hash, 'Invalid Detent public URL');
  return { mode: remote ? 'remote' : 'local', remote, host: remote?.host ?? '127.0.0.1',
    bindHost: host(env.E2E_BIND_HOST || (remote ? '0.0.0.0' : '127.0.0.1')), localPort,
    detentPublicUrl: publicUrl.href.replace(/\/+$/, '').replace(/\/webhooks\/gitlab$/, ''),
    gitlabPort: port(env.E2E_GITLAB_PORT, 18080), jumpserverPort: port(env.E2E_JUMPSERVER_PORT, 18088),
    mysqlPort: port(env.E2E_MYSQL_PORT, 13306) };
}

export function shellQuote(value: string) { return "'" + value.replaceAll("'", "'\\''") + "'"; }
type Options = { input?: string; timeout?: number; stream?: boolean; signal?: AbortSignal };
type ExecOptions = Options & { user?: string; env?: Record<string, string>; interactive?: boolean };
export type InfraRunner = ReturnType<typeof createInfraRunner>;

export function createInfraRunner(target: InfraTarget, activeSignal?: () => AbortSignal | undefined) {
  const { remote } = target;
  assert.ok((target.mode === 'remote' && remote?.ssh && remote.dir) || (target.mode === 'local' && !remote),
    'Invalid infrastructure state: run npm run e2e:up to refresh it');
  const composeEnv = { E2E_PUBLIC_HOST: target.host, E2E_BIND_HOST: target.bindHost, E2E_GITLAB_PORT: String(target.gitlabPort),
    E2E_MYSQL_PORT: String(target.mysqlPort), E2E_JUMPSERVER_PORT: String(target.jumpserverPort) };
  const env = { ...process.env, ...composeEnv };
  const dir = remote?.dir.startsWith('~/') ? '"$HOME"/' + shellQuote(remote.dir.slice(2)) : shellQuote(remote?.dir ?? '');
  function command(args: string[], inDir = false): [string, string[]] {
    if (!remote) return [args[0], args.slice(1)];
    return ['ssh', [...sshOptions, '--', remote.ssh, (inDir ? 'cd ' + dir + ' && ' : '') + args.map(shellQuote).join(' ')]];
  }
  function sync([bin, args]: [string, string[]], opts: Options) {
    activeSignal?.()?.throwIfAborted();
    const res = spawnSync(bin, args, { env, input: opts.input, timeout: opts.timeout, encoding: 'utf8',
      stdio: ['pipe', opts.stream ? 'inherit' : 'pipe', 'inherit'] });
    if (res.error) throw res.error;
    if (res.status !== 0) throw Error(bin + ' failed (' + (res.signal ?? res.status) + ')');
    return res.stdout ?? '';
  }
  async function execute([bin, args]: [string, string[]], opts: Options = {}) {
    const proc = promisify(execFile)(bin, args, { env, timeout: opts.timeout ?? 60000,
      signal: opts.signal ?? activeSignal?.(), maxBuffer: 16 * 1024 * 1024 });
    const input = opts.input === undefined ? [] : [opts.input];
    const [result] = await Promise.all([proc, pipeline(Readable.from(input), proc.child.stdin!)]);
    return result.stdout;
  }
  async function transfer(localDir: string, tarArgs: string[], destination: [string, string[]]) {
    const options = { signal: activeSignal?.(), timeout: 120000 };
    const tar = spawn('tar', [tarArgs[0], '-', '-C', localDir, '--', ...tarArgs.slice(1)], { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
    const receiver = spawn(...destination, { ...options, stdio: ['pipe', 'inherit', 'inherit'] });
    const done = (proc: typeof tar | typeof receiver) => new Promise<void>((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', code => code === 0 ? resolve() : reject(Error('Archive transfer failed (' + code + ')')));
    });
    try { await Promise.all([done(tar), done(receiver), pipeline(tar.stdout, receiver.stdin)]); }
    finally { tar.kill(); receiver.kill(); }
  }
  const composeCommand = (args: string[]) => command(['docker', 'compose', '-f', remote ? composeFile : join(assets, composeFile),
    '-p', 'detent-e2e', ...args], true);
  function execCommand(container: string, args: string[], opts: ExecOptions) {
    return command(['docker', 'exec', ...(opts.interactive || opts.input !== undefined ? ['-i'] : []),
      ...(opts.user ? ['-u', opts.user] : []), ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', k + '=' + v]), container, ...args]);
  }
  return {
    async syncAssets() {
      if (!remote) return;
      const ssh = [...sshOptions, '--', remote.ssh];
      await transfer(assets, ['-czf', composeFile, 'mysql-blackbox.sql', 'gitlab-runner', 'target-node'],
        ['ssh', [...ssh, 'mkdir -p ' + dir + ' && tar -xzf - -C ' + dir]]);
      const content = { ...composeEnv, COMPOSE_FILE: composeFile, COMPOSE_PROJECT_NAME: 'detent-e2e' };
      await execute(['ssh', [...ssh, 'cd ' + dir + ' && umask 077 && f=$(mktemp .env.XXXXXXXX) && cat > "$f" && mv -f "$f" .env']],
        { input: Object.entries(content).map(([k, v]) => k + '=' + v + '\n').join('') });
    },
    composeSync: (args: string[], opts: Options = {}) => sync(composeCommand(args), opts),
    compose: (args: string[], opts: Options = {}) => execute(composeCommand(args), opts),
    dockerExec: (container: string, args: string[], opts: ExecOptions = {}) => execute(execCommand(container, args, opts), opts),
    dockerExecSync: (container: string, args: string[], opts: ExecOptions = {}) => sync(execCommand(container, args, opts), opts),
    copyDirToContainer: (localDir: string, container: string, destDir: string) => transfer(localDir, ['-cf', '.'],
      execCommand(container, ['tar', '-xf', '-', '--no-same-owner', '-C', destDir], { interactive: true, user: 'ops' })),
    async runIsolatedBusyboxCheck(files: Record<string, string>) {
      const tmp = await mkdtemp(join(tmpdir(), 'detent-check-'));
      try {
        for (const [name, value] of Object.entries(files)) {
          assert.ok(/^[\w-][\w.-]*$/.test(name), 'Invalid check filename');
          await writeFile(join(tmp, name), value);
        }
        await transfer(tmp, ['-cf', ...Object.keys(files)], command(['docker', 'run', '--rm', '-i', '--network', 'none',
          '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=4m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--pids-limit', '32', '--memory', '64m', '--cpus', '0.5', '--user', '65534:65534', 'busybox:1.36', 'sh', '-ec',
          'tar -xf - -C /tmp && cd /tmp && env -i PATH=/bin:/usr/bin sh check.sh']));
      } finally { await rm(tmp, { recursive: true, force: true }); }
    },
    async probeWebhookFromGitLab(url: string) {
      const raw = await execute(composeCommand(['exec', '-T', 'gitlab', 'curl', '-fsS', '--max-time', '5', url + '/healthz']), { timeout: 15000 });
      assert.equal(JSON.parse(raw).ok, true, 'GitLab container could not reach Detent /healthz');
    },
  };
}

export function infraFromState(s: RealE2EStackState, activeSignal?: () => AbortSignal | undefined) {
  return createInfraRunner({ mode: s.mode, remote: s.remote, host: s.mysql.host, bindHost: s.bindHost,
    localPort: Number(new URL(s.localDetentUrl).port || 80), detentPublicUrl: s.detentPublicUrl,
    gitlabPort: Number(new URL(s.gitlabUrl).port || 80), jumpserverPort: Number(new URL(s.jumpserverUrl).port || 80), mysqlPort: s.mysql.port }, activeSignal);
}
