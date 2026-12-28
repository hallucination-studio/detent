import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { isValidRepoPath } from '../connectors/git.ts';
import { redactSecretsOnly } from '../connectors/types.ts';
import type { GatewayActionRequest } from '../contracts.ts';
import type { Service } from '../keyring/index.ts';

export type CliRunner = (args: {
  binary: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  stdin?: string | Uint8Array;
  timeoutMs: number;
  maxOutputBytes: number;
  tailPadding?: number;
}) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  timedOut?: boolean;
  signal?: NodeJS.Signals | null;
}>;

const DEFAULT_PATH = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_HOST_ENV_KEYS = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'IFS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE',
  'PYTHONSTARTUP', 'PYTHONPATH', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_EXEC_PATH', 'GIT_SSH', 'GIT_SSH_COMMAND',
]);
const FORBIDDEN_ENV_KEYS = new Set([...FORBIDDEN_HOST_ENV_KEYS, 'PATH', 'HOME', 'SHELL', 'TMPDIR']);

function isForbiddenEnvKey(key: string, allowPathAndHome: boolean): boolean {
  if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(key)) return true;
  if (key.startsWith('LD_') || key.startsWith('DYLD_')) return true;
  return allowPathAndHome ? FORBIDDEN_HOST_ENV_KEYS.has(key) : FORBIDDEN_ENV_KEYS.has(key);
}

type CliRequest = Extract<GatewayActionRequest, { carrier: 'cli' }>;

function resolveCliSubcommand(s: Pick<Service<'cli'>, 'globalBooleanFlags' | 'globalValueFlags'>,
  args: readonly string[]) {
  const options: ParseArgsOptionsConfig = Object.create(null);
  for (const [type, flags] of [['boolean', s.globalBooleanFlags], ['string', s.globalValueFlags]] as const) {
    for (const flag of flags) {
      if (flag.startsWith('--')) options[flag.slice(2)] = { type };
      else if (flag.length === 2) options[flag] = { type, short: flag[1] };
    }
  }
  // The subcommand owns its remaining options. Validate exact spellings only up to that boundary.
  const { tokens } = parseArgs({ args: [...args], options, strict: false, allowPositionals: true, tokens: true });
  const globals: string[] = [];
  for (const token of tokens) {
    if (token.kind === 'option-terminator') return;
    if (token.kind === 'positional') return { command: token.value, policyArgs: [...globals, ...args.slice(token.index)] };
    const option = options[token.name];
    if (!option || token.rawName !== (option.short ? '-' + option.short : '--' + token.name)) return;
    if (option.type === 'string' && (!token.value || !token.inlineValue && token.value.startsWith('-')))
      throw Error('INVALID_CLI_REQUEST');
    if (option.type === 'boolean' && token.value !== undefined) throw Error('INVALID_CLI_REQUEST');
    // Keep option values visible to safety checks without interpreting -nprod as a bundle of flags.
    globals.push(token.value === undefined ? token.rawName : token.rawName + '=' + token.value);
  }
}

export function validateCliRequest(s: Service<'cli'>, req: CliRequest) {
  if (!isAbsolute(s.binary) || s.binary.includes('\0') || req.args.some(a => a.includes('\0')) ||
      req.stdin?.includes('\0') || req.cwd !== undefined && req.cwd !== s.cwd) throw Error('INVALID_CLI_REQUEST');
  const resolved = resolveCliSubcommand(s, req.args);
  if (s.allowedSubcommands && (!resolved || !s.allowedSubcommands.includes(resolved.command))) throw Error('SUBCOMMAND_DENIED');
  if (s.containerImage && Object.hasOwn(s.envSecrets, 'PATH')) throw Error('ENV_DENIED');
  for (const [k, v] of Object.entries(req.env ?? {})) {
    if (isForbiddenEnvKey(k, false) || /[\0\r\n]/.test(v) || Object.hasOwn(s.envSecrets, k) ||
        s.containerImage && /^(?:DOCKER_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/.test(k) ||
        Object.hasOwn(s.staticEnv ?? {}, k)) throw Error('ENV_DENIED');
  }
  if (req.bundle !== undefined) {
    if (!s.allowBundle) throw Error('BUNDLE_DENIED');
    if (!req.bundle.length || req.bundle.length > 256) throw Error('INVALID_BUNDLE');
    const paths = new Set(req.bundle.map(entry => entry.path));
    if (paths.size !== req.bundle.length) throw Error('INVALID_BUNDLE');
    let total = 0;
    for (const entry of req.bundle) {
      if (!isValidRepoPath(entry.path)) throw Error('INVALID_BUNDLE');
      for (let i = entry.path.indexOf('/'); i !== -1; i = entry.path.indexOf('/', i + 1)) {
        if (paths.has(entry.path.slice(0, i))) throw Error('INVALID_BUNDLE');
      }
      const bytes = Buffer.from(entry.content, entry.encoding);
      total += bytes.length;
      if (bytes.length > 4 * 1024 * 1024 || total > 16 * 1024 * 1024 ||
          entry.encoding === 'base64' && bytes.toString('base64') !== entry.content)
        throw Error('INVALID_BUNDLE');
    }
  }
  return resolved;
}

function materialize(workDir: string, bundle: CliRequest['bundle']) {
  mkdirSync(workDir, { mode: 0o700 });
  for (const entry of bundle ?? []) {
    let dir = workDir;
    const parts = entry.path.split('/');
    for (const segment of parts.slice(0, -1)) {
      dir = join(dir, segment);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) mkdirSync(dir, { mode: 0o700 });
      else if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('INVALID_BUNDLE');
    }
    writeFileSync(join(workDir, entry.path), Buffer.from(entry.content, entry.encoding), {
      flag: 'wx', mode: entry.mode === '100755' ? 0o500 : 0o400,
    });
  }
}

const runCli: CliRunner = ({ binary, args, env, cwd, stdin, timeoutMs, maxOutputBytes, tailPadding = 0 }) =>
  new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      shell: false, detached: true, cwd, env: { PATH: DEFAULT_PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    function collect(stream: NodeJS.ReadableStream) {
      let size = 0;
      const parts: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => {
        const left = maxOutputBytes + tailPadding - size;
        if (left > 0) parts.push(chunk.subarray(0, left));
        size += chunk.length;
      });
      return () => ({ text: Buffer.concat(parts).toString('utf8'), truncated: size > maxOutputBytes });
    }
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const timer = setTimeout(() => {
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); }
      catch { child.kill('SIGKILL'); }
      reject(Error('CLI_TIMEOUT'));
    }, timeoutMs);
    timer.unref();
    child.stdin.on('error', () => reject(Error('CLI_UNCERTAIN')));
    child.stdin.end(stdin);
    child.on('error', () => { clearTimeout(timer); reject(Error('CLI_FAILED')); });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (exitCode === null || signal) return reject(Error('CLI_UNCERTAIN'));
      const out = stdout(), err = stderr();
      resolve({ exitCode, stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated });
    });
  });

export async function executeCli(s: Service<'cli'>, req: CliRequest, beforeSend?: () => Promise<void>,
  options: { readOnlyFs?: boolean } = {}) {
  validateCliRequest(s, req);
  const env = { ...(!s.containerImage && { PATH: DEFAULT_PATH }), ...s.staticEnv, ...s.envSecrets, ...req.env };
  if (Object.entries(env).some(([k, v]) => isForbiddenEnvKey(k, true) || v.includes('\0'))) throw Error('ENV_DENIED');
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, s.defaultTimeoutMs);
  const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, s.maxOutputBytes);
  const tempRoot = req.bundle ? mkdtempSync(join(tmpdir(), 'detent-cli-')) : undefined;
  let result: Awaited<ReturnType<CliRunner>>;
  try {
    const workDir = tempRoot && join(tempRoot, 'work');
    if (workDir) materialize(workDir, req.bundle);
    const containerWorkdir = s.cwd ?? (workDir ? '/workspace' : undefined);
    const invocation = s.containerImage ? {
      binary: s.dockerBin ?? '/usr/bin/docker', cwd: undefined,
      args: ['run', '--rm', '-i', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
        ...(s.containerReadOnly || req.readOnly === true || options.readOnlyFs ? ['--read-only'] : []),
        '--network=' + (s.containerNetwork ?? 'bridge'),
        ...(workDir ? ['--mount', 'type=bind,src=' + realpathSync(workDir) + ',dst=/workspace,bind-recursive=disabled,readonly'] : []),
        ...(containerWorkdir ? ['--workdir', containerWorkdir] : []),
        ...Object.keys(env).flatMap(k => ['--env', k]), '--entrypoint', s.binary, s.containerImage, ...req.args],
    } : { binary: s.binary, cwd: s.cwd ?? workDir, args: req.args };
    await beforeSend?.();
    result = await (s.cliRunner ?? runCli)({ ...invocation, env, stdin: req.stdin,
      timeoutMs, maxOutputBytes, tailPadding: Math.max(65536, ...s.allSecrets.map(v => Buffer.byteLength(v))) });
  } finally {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  }
  if (result.timedOut || result.signal || !Number.isInteger(result.exitCode)) throw Error('CLI_UNCERTAIN');
  let left = maxOutputBytes;
  function bounded(text: string) {
    const bytes = Buffer.from(redactSecretsOnly(text, s.allSecrets));
    const clean = bytes.subarray(0, Math.max(left, 0));
    left -= bytes.length;
    return clean.toString().replace(/\ufffd$/, '');
  }
  return { exitCode: result.exitCode, stdout: bounded(result.stdout), stderr: bounded(result.stderr),
    truncated: result.truncated || left < 0 };
}
