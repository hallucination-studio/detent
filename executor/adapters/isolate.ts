import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseSafeJson } from './json-safety.ts';

const runner = `
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { isProxy, isPromise } from 'node:util/types';
const [name, input, allowArray, mode, files, entryPath] = JSON.parse(readFileSync(0, 'utf8'));
const root = new URL('./', import.meta.url).href;
const modUrl = new URL(entryPath, root).href;
const staged = new Set([modUrl, ...files.map(file => new URL(file, root).href)]);
const allowed = staged.has.bind(staged);
const resolveUrl = URL.parse.bind(URL);
const starts = Function.call.bind(String.prototype.startsWith);
const stringify = JSON.stringify, freeze = Object.freeze, isArray = Array.isArray;
const proto = Object.getPrototypeOf, base = Object.prototype, finite = Number.isFinite;
const arrayBase = Array.prototype, create = Object.create, setProto = Object.setPrototypeOf;
const hasOwn = Object.hasOwn, filter = Function.call.bind(Array.prototype.filter);
const keys = Reflect.ownKeys, descriptor = Object.getOwnPropertyDescriptor;
const exit = process.exit.bind(process);
function fail(code) {
  writeFileSync(2, code);
  exit(1);
}
function freezeInput(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freezeInput(item);
    freeze(value);
  }
}
// Copy only data descriptors. Neither inherited serialization hooks nor adapter
// replacements for the intrinsics above can participate in JSON serialization.
function protect(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || finite(value)) return value;
  if (typeof value !== 'object' || isProxy(value)) fail('ISOLATE_FAILED');
  const array = isArray(value);
  if (array ? proto(value) !== arrayBase : proto(value) !== base && proto(value) !== null) fail('ISOLATE_FAILED');
  const copy = array ? setProto([], null) : create(null);
  const names = keys(value);
  for (let i = 0; i < names.length; i++) {
    const key = names[i];
    if (array && key === 'length') continue;
    const field = descriptor(value, key);
    if (typeof key !== 'string' || !field.enumerable || !hasOwn(field, 'value')) fail('ISOLATE_FAILED');
    if (mode === 'call' && field.value === undefined) continue;
    copy[key] = protect(field.value);
  }
  if (array) copy.length = value.length;
  return freeze(copy);
}
freezeInput(input);
delete globalThis.fetch;
delete globalThis.WebSocket;
delete globalThis.EventSource;
delete globalThis.console;
delete globalThis.process;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === modUrl) return next(modUrl, context);
    if (!starts(specifier, './') && !starts(specifier, '../') && !starts(specifier, 'file:'))
      fail('IMPORT_DENIED');
    const url = resolveUrl(specifier, context.parentURL)?.href;
    if (!url || !starts(url, root) || !allowed(url)) fail('IMPORT_DENIED');
    return next(url, context);
  }
});
try {
  const mod = await import(modUrl);
  const returned = mode === 'describe' ? {
    ...(mod.meta === undefined ? {} : { meta: mod.meta }),
    exports: filter(keys(mod), key => typeof key === 'string' && typeof mod[key] === 'function'),
  } : mode === 'export' ? mod[name] : mod[name](input);
  const output = mode === 'call' && isPromise(returned) ? await returned : returned;
  if (!output || typeof output !== 'object' || isArray(output) && !allowArray) fail('INVALID_RESULT');
  writeFileSync(1, stringify(protect(output)));
} catch {
  fail('ISOLATE_FAILED');
}
`;

interface IsolateOptions {
  allowArray?: boolean; timeoutMs?: number; maxInputBytes?: number; maxOutputBytes?: number; maxModuleBytes?: number;
  entryPath?: string;
  extraFiles?: Readonly<Record<string, string>>;
  mode?: 'call' | 'export' | 'describe';
}

function checkModulePath(file: string) {
  if (typeof file !== 'string' || !file.endsWith('.mjs') || /^runner\.mjs(?:\/|$)/i.test(file) ||
      file.split('/').some(part => !/^[\w.-]+$/.test(part) || part === '.' || part === '..' || part.toLowerCase() === '.git'))
    throw Error('INVALID_MODULE_PATH');
}

function prepare(moduleSource: string, exportName: string, input: unknown, options: IsolateOptions) {
  const { timeoutMs = 2000, maxInputBytes = 262144, maxOutputBytes = 2 * 1024 * 1024,
    maxModuleBytes = 262144, mode = 'call', extraFiles = {}, entryPath = 'mod.mjs' } = options;
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(exportName) || !['call', 'export', 'describe'].includes(mode) ||
      ![timeoutMs, maxInputBytes, maxOutputBytes, maxModuleBytes].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error('INVALID_OPTIONS');
  const data = JSON.stringify(mode === 'call' ? input : null);
  const safeInput = parseSafeJson(data, { maxBytes: maxInputBytes });
  const entries = Object.entries(extraFiles);
  checkModulePath(entryPath);
  let bytes = Buffer.byteLength(moduleSource);
  for (const [file, source] of entries) {
    checkModulePath(file);
    if (typeof source !== 'string' || file.toLowerCase() === entryPath.toLowerCase()) throw Error('INVALID_MODULE_PATH');
    bytes += Buffer.byteLength(file) + Buffer.byteLength(source);
  }
  if (bytes > maxModuleBytes) throw Error('MODULE_LIMIT');
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'detent-iso-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    chmodSync(dir, 0o700);
    for (const [file, source] of [['runner.mjs', runner], [entryPath, moduleSource], ...entries]) {
      const path = join(dir, file);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, source, { mode: 0o400, flag: 'wx' });
    }
    const args = ['--permission', '--allow-fs-read=' + dir, '--disallow-code-generation-from-strings',
      '--max-old-space-size=64', join(dir, 'runner.mjs')];
    const config = { cwd: dir, env: {}, timeout: Math.min(5000, timeoutMs),
      killSignal: 'SIGKILL' as const, maxBuffer: Math.max(64, maxOutputBytes), encoding: 'utf8' as const };
    const stdin = JSON.stringify([exportName, safeInput, !!options.allowArray, mode, entries.map(([file]) => file), entryPath]);
    return { args, config, stdin, cleanup };
  } catch (err) {
    cleanup();
    if (['EEXIST', 'ENOTDIR', 'EISDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw Error('INVALID_MODULE_PATH');
    throw err;
  }
}

function result(raw: string, options: IsolateOptions) {
  const value = parseSafeJson(raw, { maxBytes: options.maxOutputBytes ?? 2 * 1024 * 1024 });
  if (!value || typeof value !== 'object' || !options.allowArray && Array.isArray(value)) throw Error('INVALID_RESULT');
  function freeze(item: unknown) {
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) freeze(child);
      Object.freeze(item);
    }
  }
  if (options.mode === 'export' || options.mode === 'describe') freeze(value);
  return value;
}

const diagnostics = new Set(['MODULE_LIMIT', 'INVALID_OPTIONS', 'INVALID_MODULE_PATH', 'INVALID_RESULT',
  'IMPORT_DENIED', 'JSON_LIMIT', 'UNSAFE_INTEGER']);

function safeFailure(error: unknown) {
  const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: string };
  if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || e?.code === 'ENOBUFS') return Error('JSON_LIMIT');
  if (e?.signal === 'SIGKILL' && (e.killed || e.code === 'ETIMEDOUT')) return Error('ISOLATE_TIMEOUT');
  if (e?.stderr === 'IMPORT_DENIED' || e?.stderr === 'INVALID_RESULT') return Error(e.stderr);
  return Error(diagnostics.has(e?.message) ? e.message : 'ISOLATE_FAILED');
}

export async function runIsolatedModule(moduleSource: string, exportName: string, input: unknown,
  options: IsolateOptions = {}): Promise<unknown> {
  try {
    const { args, config, stdin, cleanup } = prepare(moduleSource, exportName, input, options);
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const child = execFile(process.execPath, args, config, (error, stdout, stderr) =>
          error ? reject(Object.assign(error, { stderr })) : resolve(stdout));
        child.stdin!.on('error', reject);
        child.stdin!.end(stdin);
      });
      return result(raw, options);
    } finally { cleanup(); }
  } catch (error) { throw safeFailure(error); }
}

export function runIsolatedModuleSync(moduleSource: string, exportName: string, input: unknown,
  options: IsolateOptions = {}): unknown {
  try {
    const { args, config, stdin, cleanup } = prepare(moduleSource, exportName, input, options);
    try {
      return result(execFileSync(process.execPath, args, { ...config, stdio: 'pipe', input: stdin }), options);
    } finally { cleanup(); }
  } catch (error) { throw safeFailure(error); }
}
