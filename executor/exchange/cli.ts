import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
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
const MAX_TIMEOUT_MS = 300_000;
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

export function validateCliRequest(s: Service<'cli'>, req: CliRequest) {
  if (!isAbsolute(s.binary) || s.binary.includes('\0') || req.args.some(a => a.includes('\0')) ||
      req.stdin?.includes('\0') || req.cwd !== undefined && req.cwd !== s.cwd) throw Error('INVALID_CLI_REQUEST');
  const command = req.args.find(arg => !arg.startsWith('-'));
  if (s.allowedSubcommands && (!command || !s.allowedSubcommands.includes(command))) throw Error('SUBCOMMAND_DENIED');
  for (const [k, v] of Object.entries(req.env ?? {})) {
    if (isForbiddenEnvKey(k, false) || /[\0\r\n]/.test(v) || Object.hasOwn(s.envSecrets, k) ||
        Object.hasOwn(s.staticEnv ?? {}, k)) throw Error('ENV_DENIED');
  }
  return command;
}

const runCli: CliRunner = ({ binary, args, env, cwd, stdin, timeoutMs, maxOutputBytes, tailPadding = 0 }) =>
  new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], { shell: false, detached: true, cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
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

export async function executeCli(s: Service<'cli'>, req: CliRequest, beforeSend?: () => Promise<void>) {
  validateCliRequest(s, req);
  const env = { PATH: DEFAULT_PATH, ...s.staticEnv, ...s.envSecrets, ...req.env };
  if (Object.entries(env).some(([k, v]) => isForbiddenEnvKey(k, true) || v.includes('\0'))) throw Error('ENV_DENIED');
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, s.defaultTimeoutMs);
  const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, s.maxOutputBytes);
  await beforeSend?.();
  const result = await (s.cliRunner ?? runCli)({ binary: s.binary, cwd: s.cwd, env, args: req.args, stdin: req.stdin,
    timeoutMs, maxOutputBytes, tailPadding: Math.max(65536, ...s.allSecrets.map(v => Buffer.byteLength(v))) });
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
