import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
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

type CliRequest = Extract<GatewayActionRequest, { carrier: 'cli' }>;

export function validateCliRequest(s: Service<'cli'>, req: CliRequest) {
  if (!isAbsolute(s.binary) || s.binary.includes('\0') || req.args.some(a => a.includes('\0')) ||
      req.stdin?.includes('\0') || req.cwd !== undefined && req.cwd !== s.cwd) throw Error('INVALID_CLI_REQUEST');
  for (const [k, v] of Object.entries(req.env ?? {})) {
    if (k.includes('\0') || v.includes('\0') || Object.hasOwn(s.envSecrets, k)) throw Error('ENV_DENIED');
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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); }
      catch { child.kill('SIGKILL'); }
    }, timeoutMs);
    timer.unref();
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
    child.on('error', err => { clearTimeout(timer); reject(Error(err.message)); });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      const out = stdout(), err = stderr();
      const code = !timedOut && !signal && typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : -1;
      resolve({
        exitCode: code,
        stdout: out.text,
        stderr: err.text,
        truncated: out.truncated || err.truncated,
        ...(timedOut && { timedOut: true }),
        ...(signal && { signal }),
      });
    });
  });

export async function executeCli(s: Service<'cli'>, req: CliRequest, beforeSend?: () => Promise<void>,
  options: { readOnlyFs?: boolean } = {}) {
  validateCliRequest(s, req);
  const env = { ...(!s.containerImage && { PATH: DEFAULT_PATH }), ...s.staticEnv, ...req.env, ...s.envSecrets };
  if (Object.entries(env).some(([k, v]) => k.includes('\0') || v.includes('\0'))) throw Error('ENV_DENIED');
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
  } catch (error) {
    throw Error(redactSecretsOnly(error instanceof Error ? error.message : 'CLI_FAILED', s.allSecrets));
  } finally {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  }
  const timedOut = Boolean(result.timedOut);
  const exitCode = !timedOut && !result.signal && Number.isInteger(result.exitCode) ? result.exitCode : -1;
  let left = maxOutputBytes;
  function bounded(text: string) {
    const bytes = Buffer.from(redactSecretsOnly(text, s.allSecrets));
    const clean = bytes.subarray(0, Math.max(left, 0));
    left -= bytes.length;
    return clean.toString().replace(/\ufffd$/, '');
  }
  return { exitCode, stdout: bounded(result.stdout), stderr: bounded(result.stderr),
    truncated: result.truncated || left < 0, ...(timedOut && { timedOut: true }) };
}
