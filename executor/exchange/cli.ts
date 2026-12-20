import { spawn } from 'node:child_process';
import { evaluateExpr, getJsonPointer, parseSafeJson, type EvalContext } from '../adapters/json-safety.ts';
import { redactSecretsOnly } from '../connectors/types.ts';
import { admitCliRequest, type PinnedCliConnectionEnvelope, type ResolvedConnection, type ResourceSlot } from './envelope.ts';
import { scrub } from './http.ts';

export type CliRunner = (args: {
  binary: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  tailPadding?: number;
  responseMode?: 'json' | 'text' | 'tail';
  signal?: AbortSignal;
}) => Promise<{ exitCode: number; stdout: string; stderr: string; truncated: boolean; timedOut?: boolean; signal?: NodeJS.Signals | null }>;

export interface CliExchangeRequest {
  operationId: string;
  effect: 'read' | 'write';
  resourceType: string;
  resourceSlots: ResourceSlot;
  templateParams?: ResourceSlot;
  args: readonly unknown[];
  env?: Record<string, string>;
  responseMode?: 'json' | 'text' | 'tail';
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

export function expandCliArgs(rawArgs: readonly unknown[], resourceSlots: ResourceSlot, ctx: EvalContext = {},
  templateParams: Record<string, unknown> = {}): string[] {
  const combined: Record<string, unknown> = { ...ctx, ...templateParams };
  return rawArgs.map(item => {
    const evaluated = evaluateExpr(item, ctx);
    if (typeof evaluated !== 'string') return scalarArg(evaluated);
    const expanded = evaluated.replace(/\{(resource|input|param|read|step|task|meta)\.([\w.-]+)\}/g, (_, scope: string, key: string) => {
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

const defaultCliRunner: CliRunner = ({ binary, args, env, cwd, timeoutMs, maxOutputBytes, tailPadding = 0, responseMode, signal }) =>
  new Promise((resolve, reject) => {
    const tail = responseMode === 'tail';
    const stdout = new BoundedCollector(maxOutputBytes, tail, tailPadding);
    const stderr = new BoundedCollector(maxOutputBytes, tail, tailPadding);
    let settled = false;
    let timedOut = false;

    const child = spawn(binary, [...args], {
      shell: false,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      timedOut = true;
      child.kill('SIGKILL');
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
      resolve({
        exitCode: code ?? -1,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
        signal: exitSignal,
      });
    });
  });

function buildMinimalEnv(envelope: PinnedCliConnectionEnvelope, connection: ResolvedConnection,
  envInjections: Record<string, string> | undefined, extraEnv: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {
    PATH: DEFAULT_PATH,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
  for (const [k, v] of Object.entries(envelope.staticEnv ?? {})) {
    if (isForbiddenEnvKey(k, true) || /[\0\r\n]/.test(v)) throw Error('ENV_DENIED');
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

export async function executePinnedCli(connection: ResolvedConnection, req: CliExchangeRequest,
  runtime: { beforeSend?: () => Promise<void>; extraSecrets?: readonly string[]; proofIds?: readonly string[] } = {}): Promise<CliExchangeResult> {
  const { envelope } = connection;
  if (envelope.carrier !== 'pinned-cli') throw Error('WRONG_CARRIER');
  const stringArgs = req.args.map(scalarArg);
  const { op, args } = admitCliRequest(envelope, {
    operationId: req.operationId,
    effect: req.effect,
    resourceType: req.resourceType,
    resourceSlots: req.resourceSlots,
    templateParams: req.templateParams,
    args: stringArgs,
  });
  const env = buildMinimalEnv(envelope, connection, op.envInjections, req.env);
  const secrets = [...connection.allSecrets, ...Object.values(connection.secrets), ...runtime.extraSecrets ?? []];
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, req.timeoutMs ?? envelope.defaultTimeoutMs));
  const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, Math.max(1, req.maxOutputBytes ?? envelope.maxOutputBytes));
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
      cwd: envelope.cwd,
      timeoutMs,
      maxOutputBytes,
      tailPadding,
      responseMode,
      signal: req.signal,
    });
    const trimTail = (text: string) => {
      const redacted = Buffer.from(redactSecretsOnly(text, secrets), 'utf8');
      if (responseMode !== 'tail') return { text: redacted.toString('utf8'), clipped: false };
      return {
        text: redacted.subarray(-maxOutputBytes).toString('utf8').replace(/^\ufffd+/, ''),
        clipped: redacted.length > maxOutputBytes,
      };
    };
    const stdoutClean = trimTail(raw.stdout);
    const stderrClean = trimTail(raw.stderr);
    const cleanStdout = stdoutClean.text;
    const cleanStderr = stderrClean.text;
    const truncated = raw.truncated || stdoutClean.clipped || stderrClean.clipped;
    if (raw.timedOut || raw.signal) {
      throw Error(read ? 'CLI_TIMEOUT' : 'SEND_UNCERTAIN');
    }
    const ok = raw.exitCode === 0;
    let data: unknown;
    if (responseMode === 'json' && raw.stdout.trim() && !truncated) {
      try {
        data = scrub(parseSafeJson(raw.stdout, { maxBytes: maxOutputBytes }), secrets,
          req.stripSecretFields !== false, runtime.proofIds);
      } catch {
        if (ok) throw Error('INVALID_CLI_JSON');
        data = cleanStdout;
      }
    } else if (responseMode === 'tail' || responseMode === 'text' || truncated) {
      data = cleanStdout;
    }
    return {
      exitCode: raw.exitCode,
      ok,
      definitive: false,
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
}
