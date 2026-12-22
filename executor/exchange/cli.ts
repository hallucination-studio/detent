import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { getJsonPointer, parseSafeJson } from '../adapters/json-safety.ts';
import { redactSecretsOnly } from '../connectors/types.ts';
import { admitCliRequest, type PinnedCliConnectionEnvelope, type ResolvedConnection, type ResourceSlot } from './envelope.ts';
import { scrub } from './http.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore, EphemeralSecretValue } from './secrets.ts';

export type CliRunner = (args: {
  binary: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  stdin?: string | Uint8Array;
  timeoutMs: number;
  maxOutputBytes: number;
  tailPadding?: number;
  responseMode?: 'json' | 'text' | 'tail' | 'lines';
  signal?: AbortSignal;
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

export interface CliExchangeRequest {
  authFromStep?: EphemeralSecretHandle;
  secretFileOverrides?: Readonly<Record<string, keyof EphemeralSecretValue>>;
  cwdOverride?: string;
  operationId: string;
  effect: 'read' | 'write';
  resourceType: string;
  resourceSlots: ResourceSlot;
  templateParams?: ResourceSlot;
  args: readonly unknown[];
  env?: Record<string, string>;
  stdin?: string | Uint8Array;
  definitiveExitCodes?: readonly number[];
  responseMode?: 'json' | 'text' | 'tail' | 'lines';
  stripSecretFields?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface CliExchangeResult {
  exitCode: number;
  ok: boolean;
  definitive: boolean;
  stdout: string;
  stderr: string;
  data?: unknown;
  truncated: boolean;
  timedOut?: boolean;
}

const DEFAULT_PATH = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_HOST_ENV_KEYS = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'IFS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE',
  'PYTHONSTARTUP', 'PYTHONPATH', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_EXEC_PATH', 'GIT_SSH', 'GIT_SSH_COMMAND',
]);
const FORBIDDEN_STEP_ENV_KEYS = new Set([...FORBIDDEN_HOST_ENV_KEYS, 'PATH', 'HOME', 'SHELL', 'TMPDIR']);

function isForbiddenEnvKey(key: string, allowPathAndHome: boolean): boolean {
  if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(key)) return true;
  if (key.startsWith('LD_') || key.startsWith('DYLD_')) return true;
  return allowPathAndHome ? FORBIDDEN_HOST_ENV_KEYS.has(key) : FORBIDDEN_STEP_ENV_KEYS.has(key);
}

function scalarArg(value: unknown): string {
  if (typeof value === 'string') {
    if (!value.length || value.includes('\0')) throw Error('INVALID_CLI_ARG');
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) {
    return String(value);
  }
  if (typeof value === 'boolean') return String(value);
  throw Error('INVALID_CLI_ARG');
}

function lookupPath(doc: unknown, path: string): unknown {
  if (path.startsWith('/')) return getJsonPointer(doc, path);
  let cur: unknown = doc;
  for (const part of path.split('.')) {
    if (['__proto__', 'constructor', 'prototype'].includes(part)) throw Error('FORBIDDEN_KEY');
    if (cur && typeof cur === 'object' && Object.hasOwn(cur, part)) cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}

export function expandCliArgs(rawArgs: readonly string[], resourceSlots: ResourceSlot,
  combined: Record<string, unknown> = {}): string[] {
  return rawArgs.map(item => {
    const expanded = item.replace(/\{(resource|input|param|read|step|task|meta)\.([\w.-]+)\}/g, (_, scope: string, key: string) => {
      if (scope === 'resource') {
        if (!Object.hasOwn(resourceSlots, key)) throw Error('MISSING_RESOURCE_SLOT');
        return scalarArg(resourceSlots[key]);
      }
      const group = Object.hasOwn(combined, scope) ? combined[scope]
        : Object.hasOwn(combined, scope + 's') ? combined[scope + 's'] : undefined;
      const value = group !== undefined ? lookupPath(group, key) : undefined;
      if (value === undefined || value === null) throw Error('MISSING_PARAMETER');
      return scalarArg(value);
    });
    if (!expanded.length || expanded.includes('\0')) throw Error('INVALID_CLI_ARG');
    return expanded;
  });
}

class BoundedCollector {
  private readonly chunks: Buffer[] = [];
  private readonly tailRing: Buffer | undefined;
  private totalBytes = 0;
  private cursor = 0;
  truncated = false;

  constructor(private readonly maxBytes: number, private readonly tail: boolean, tailPadding = 0) {
    if (tail) this.tailRing = Buffer.allocUnsafe(maxBytes + tailPadding);
  }

  push(chunk: Buffer) {
    this.totalBytes += chunk.length;
    if (this.tail && this.tailRing) {
      const size = this.tailRing.length;
      if (this.totalBytes > size) this.truncated = true;
      const slice = chunk.subarray(-size);
      const first = Math.min(slice.length, size - this.cursor);
      this.tailRing.set(slice.subarray(0, first), this.cursor);
      this.tailRing.set(slice.subarray(first), 0);
      this.cursor = (this.cursor + slice.length) % size;
      return;
    }
    if (this.totalBytes > this.maxBytes) {
      this.truncated = true;
      const kept = this.maxBytes - (this.totalBytes - chunk.length);
      if (kept > 0) this.chunks.push(Buffer.from(chunk.subarray(0, kept)));
      return;
    }
    this.chunks.push(Buffer.from(chunk));
  }

  text(): string {
    if (this.tail && this.tailRing) {
      const size = this.tailRing.length;
      if (this.totalBytes > this.maxBytes) this.truncated = true;
      const out = this.totalBytes < size
        ? this.tailRing.subarray(0, this.cursor)
        : Buffer.concat([this.tailRing.subarray(this.cursor), this.tailRing.subarray(0, this.cursor)]);
      return out.toString('utf8').replace(/^\ufffd+/, '');
    }
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

const defaultCliRunner: CliRunner = ({ binary, args, env, cwd, stdin, timeoutMs, maxOutputBytes, tailPadding = 0, responseMode, signal }) =>
  new Promise((resolve, reject) => {
    const tail = responseMode === 'tail';
    // Keep enough overlap to redact a credential spanning the output boundary.
    const collect = () => new BoundedCollector(tail ? maxOutputBytes : maxOutputBytes + tailPadding, tail, tailPadding);
    const stdout = collect();
    const stderr = collect();
    let settled = false;
    let timedOut = false;

    const child = spawn(binary, [...args], {
      shell: false,
      detached: true,
      cwd,
      env,
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }

    const killGroup = () => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); return; }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
        }
      }
      try { child.kill('SIGKILL'); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return;
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      timedOut = true;
      killGroup();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdoutText = stdout.text();
      const stderrText = stderr.text();
      resolve({
        exitCode: code ?? -1,
        stdout: stdoutText,
        stderr: stderrText,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
        signal: exitSignal,
      });
    });
  });

function buildMinimalEnv(envelope: PinnedCliConnectionEnvelope, connection: ResolvedConnection,
  envInjections: Record<string, string> | undefined, extraEnv: Record<string, string> | undefined,
  isolatedDirs: { homeDir: string; tmpDir: string }): Record<string, string> {
  const result: Record<string, string> = {
    PATH: DEFAULT_PATH,
    HOME: isolatedDirs.homeDir,
    TMPDIR: isolatedDirs.tmpDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
  for (const [k, v] of Object.entries(envelope.staticEnv ?? {})) {
    if (k === 'HOME' || k === 'TMPDIR' || isForbiddenEnvKey(k, true) || /[\0\r\n]/.test(v)) throw Error('ENV_DENIED');
    result[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv ?? {})) {
    if (isForbiddenEnvKey(k, false) || /[\0\r\n]/.test(v) ||
        Object.hasOwn(envelope.staticEnv ?? {}, k) || Object.hasOwn(envInjections ?? {}, k)) {
      throw Error('ENV_DENIED');
    }
    result[k] = v;
  }
  for (const [targetEnv, secretName] of Object.entries(envInjections ?? {})) {
    if (isForbiddenEnvKey(targetEnv, false)) throw Error('ENV_DENIED');
    if (!Object.hasOwn(connection.secrets, secretName) || !connection.secrets[secretName]) throw Error('MISSING_SECRET');
    const secretVal = connection.secrets[secretName];
    if (secretVal.includes('\0')) throw Error('INVALID_SECRET');
    result[targetEnv] = secretVal;
  }
  return result;
}

export function cliTimeout(connection: ResolvedConnection, limit: number) {
  if (connection.envelope.carrier !== 'pinned-cli') throw Error('WRONG_CARRIER');
  return Math.min(MAX_TIMEOUT_MS, Math.max(limit, connection.envelope.defaultTimeoutMs));
}

interface CliRuntime {
  beforeSend?: () => Promise<void>; extraSecrets?: readonly string[]; proofIds?: readonly string[];
  secrets?: EphemeralSecretStore; targetId?: string;
}

const slots = new Map<string, { active: number; waiting: (() => void)[] }>();

export async function executePinnedCli(connection: ResolvedConnection, req: CliExchangeRequest,
  runtime: CliRuntime = {}): Promise<CliExchangeResult> {
  const { envelope } = connection;
  if (envelope.carrier !== 'pinned-cli') throw Error('WRONG_CARRIER');
  const { binding, maxConcurrent } = envelope;
  if (!maxConcurrent) return runPinnedCli(envelope, connection, req, runtime);
  const queue = slots.get(binding) ?? { active: 0, waiting: [] };
  slots.set(binding, queue);
  if (queue.active >= maxConcurrent) await new Promise<void>(resolve => queue.waiting.push(resolve));
  else queue.active++;
  try {
    if (req.signal?.aborted) throw Error('CLI_TIMEOUT');
    return await runPinnedCli(envelope, connection, req, runtime);
  } finally {
    // Hand the slot directly to the oldest waiter before admitting another caller.
    const next = queue.waiting.shift();
    if (next) next();
    else if (--queue.active === 0) slots.delete(binding);
  }
}

async function runPinnedCli(envelope: PinnedCliConnectionEnvelope, connection: ResolvedConnection,
  req: CliExchangeRequest, runtime: CliRuntime): Promise<CliExchangeResult> {
  const prefixLength = envelope.operations.find(o => o.id === req.operationId)?.argsTemplate.length ?? 0;
  const stringArgs = req.args.map((arg, i) => {
    if (i >= prefixLength && typeof arg !== 'string') throw Error('ARG_DENIED');
    return scalarArg(arg);
  });
  const { op, args } = admitCliRequest(envelope, {
    operationId: req.operationId,
    effect: req.effect,
    resourceType: req.resourceType,
    resourceSlots: req.resourceSlots,
    templateParams: req.templateParams,
    args: stringArgs,
  });
  if (req.cwdOverride !== undefined) {
    if (!isAbsolute(req.cwdOverride) || req.cwdOverride.includes('\0')) throw Error('INVALID_CLI_CWD');
    if (op.allowRepoSnapshot !== true) throw Error('REPO_SNAPSHOT_DENIED');
  }
  if (req.stdin !== undefined) {
    const stdinBytes = typeof req.stdin === 'string' ? Buffer.byteLength(req.stdin) : req.stdin.byteLength;
    if (stdinBytes > MAX_OUTPUT_BYTES) throw Error('INVALID_CLI_STDIN');
  }
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'detent-cli-'));
  const homeDir = join(isolatedRoot, 'home');
  const tmpDir = join(isolatedRoot, 'tmp');
  try {
    chmodSync(isolatedRoot, 0o700);
    mkdirSync(homeDir, { mode: 0o700 });
    mkdirSync(tmpDir, { mode: 0o700 });
    const env = buildMinimalEnv(envelope, connection, op.envInjections, req.env, { homeDir, tmpDir });
    const secrets = [...connection.allSecrets, ...Object.values(connection.secrets), ...runtime.extraSecrets ?? []];
    const files = Object.entries(op.secretFiles ?? {});
    const overrides = new Map<string, string>();
    if (req.secretFileOverrides && !req.authFromStep) throw Error('SECRET_BINDING_MISMATCH');
    if (req.authFromStep) {
      const injections = Object.entries(op.ephemeralEnv ?? {});
      if (!runtime.secrets || !runtime.targetId || !files.length && !injections.length) throw Error('MISSING_SECRET');
      for (const [key] of injections) {
        if (isForbiddenEnvKey(key, false) || Object.hasOwn(env, key) || Object.hasOwn(op.secretFiles ?? {}, key))
          throw Error('ENV_DENIED');
      }
      const mapping = Object.entries(req.secretFileOverrides ?? {});
      if (req.secretFileOverrides ? !mapping.length : files.length > 1) throw Error('SECRET_BINDING_MISMATCH');
      if (mapping.some(([k, field]) => !Object.hasOwn(op.secretFiles ?? {}, k) || !['username', 'password', 'token'].includes(field)))
        throw Error('ENV_DENIED');
      const ephemeral = runtime.secrets.consume(req.authFromStep, { consumerBinding: envelope.binding,
        targetId: runtime.targetId, purpose: 'http-auth', operationId: req.operationId });
      for (const v of Object.values(ephemeral)) if (v) secrets.push(v, JSON.stringify(v).slice(1, -1));
      // A username may also be a prefix of the issued credential.
      secrets.sort((a, b) => b.length - a.length);
      for (const [key, field] of injections) {
        const value = ephemeral[field];
        if (!value) throw Error('MISSING_SECRET');
        if (value.includes('\0')) throw Error('INVALID_SECRET');
        env[key] = value;
      }
      if (files.length && !mapping.length) overrides.set(files[0][0], ephemeral.token ?? ephemeral.password ?? '');
      for (const [key, field] of mapping) overrides.set(key, ephemeral[field] ?? '');
    }
    for (const [key, name] of files) {
      if (isForbiddenEnvKey(key, false) || Object.hasOwn(env, key)) throw Error('ENV_DENIED');
      const value = overrides.get(key) ?? connection.secrets[name];
      if (!value) throw Error('MISSING_SECRET');
      const path = join(isolatedRoot, key);
      writeFileSync(path, value, { mode: 0o400, flag: 'wx' });
      env[key] = path;
      secrets.push(value, JSON.stringify(value).slice(1, -1), value.trim(), path);
    }
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, req.timeoutMs ?? envelope.defaultTimeoutMs));
    const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, envelope.maxOutputBytes, Math.max(1, req.maxOutputBytes ?? envelope.maxOutputBytes));
    const tailPadding = Math.max(65536, ...secrets.map(s => Buffer.byteLength(s)));
    const responseMode = req.responseMode ?? 'json';
    const read = req.effect === 'read';
    await runtime.beforeSend?.();
    try {
      const run = connection.cliRunner ?? defaultCliRunner;
      const raw = await run({
        binary: envelope.binary,
        args,
        env,
        cwd: req.cwdOverride ?? envelope.cwd,
        stdin: req.stdin,
        timeoutMs,
        maxOutputBytes,
        tailPadding,
        responseMode,
        signal: req.signal,
      });
      const clean = (text: string) => {
        const redacted = Buffer.from(redactSecretsOnly(text, secrets), 'utf8');
        if (responseMode !== 'tail') return {
          text: redacted.subarray(0, maxOutputBytes).toString('utf8').replace(/\ufffd$/, ''),
          clipped: redacted.length > maxOutputBytes || Buffer.byteLength(text) > maxOutputBytes,
        };
        return {
          text: redacted.subarray(-maxOutputBytes).toString('utf8').replace(/^\ufffd+/, ''),
          clipped: redacted.length > maxOutputBytes,
        };
      };
      const stdoutClean = clean(raw.stdout);
      const stderrClean = clean(raw.stderr);
      const cleanStdout = stdoutClean.text;
      const cleanStderr = stderrClean.text;
      const stdoutTruncated = (raw.stdoutTruncated ?? raw.truncated) || stdoutClean.clipped;
      const truncated = raw.truncated || stdoutClean.clipped || stderrClean.clipped;
      if (raw.timedOut || raw.signal) {
        throw Error(read ? 'CLI_TIMEOUT' : 'SEND_UNCERTAIN');
      }
      const ok = raw.exitCode === 0;
      const definitive = !read && !ok && Boolean(req.definitiveExitCodes?.includes(raw.exitCode));
      let data: unknown;
      if (responseMode === 'json' && raw.stdout.trim() && !stdoutTruncated) {
        try {
          data = scrub(parseSafeJson(raw.stdout, { maxBytes: maxOutputBytes }), secrets,
            req.stripSecretFields !== false, runtime.proofIds);
        } catch {
          if (ok) throw Error('INVALID_CLI_JSON');
          data = cleanStdout;
        }
      } else if (responseMode === 'lines' && cleanStdout.length) {
        data = cleanStdout.split(/\r?\n/).filter(line => line.length > 0);
      } else if (responseMode === 'tail' || responseMode === 'text' || stdoutTruncated) {
        data = cleanStdout;
      }
      return {
        exitCode: raw.exitCode,
        ok,
        definitive,
        stdout: cleanStdout,
        stderr: cleanStderr,
        data,
        truncated,
        timedOut: raw.timedOut,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const message = err instanceof Error ? err.message : '';
      if (message === 'SEND_UNCERTAIN' || message === 'INVALID_CLI_JSON' || message === 'CLI_TIMEOUT') {
        throw err;
      }
      if (code === 'ENOENT' || code === 'EACCES') throw Error('CLI_NOT_EXECUTABLE');
      throw Error(read ? 'CLI_FAILED' : 'SEND_UNCERTAIN');
    }
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
}
