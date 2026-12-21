import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseSafeJson } from './json-safety.ts';

const runner = `
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
const [name, input, allowArray, mode, files] = JSON.parse(readFileSync(0, 'utf8'));
const root = new URL('./', import.meta.url).href;
const modUrl = new URL('./mod.mjs', root).href;
const staged = new Set([modUrl, ...files.map(file => new URL(file, root).href)]);
const allowed = staged.has.bind(staged);
const resolveUrl = URL.parse.bind(URL);
const starts = Function.call.bind(String.prototype.startsWith);
const stringify = JSON.stringify, freeze = Object.freeze, isArray = Array.isArray;
const proto = Object.getPrototypeOf, base = Object.prototype, finite = Number.isFinite;
const keys = Reflect.ownKeys, descriptor = Object.getOwnPropertyDescriptor;
function protect(value) {
  if (value && typeof value === 'object') {
    if (!isArray(value) && proto(value) !== base && proto(value) !== null) throw Error('INVALID_OBJECT');
    for (const key of keys(value)) {
      if (isArray(value) && key === 'length') continue;
      const field = descriptor(value, key);
      if (typeof key !== 'string' || !field.enumerable || !('value' in field)) throw Error('INVALID_FIELD');
      protect(field.value);
    }
    freeze(value);
  } else if (typeof value === 'function' || typeof value === 'symbol' || value === undefined)
    throw Error('INVALID_EXPORT');
}
protect(input);
delete globalThis.fetch;
delete globalThis.WebSocket;
delete globalThis.EventSource;
delete globalThis.console;
delete globalThis.process;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === modUrl) return next(modUrl, context);
    if (!starts(specifier, './') && !starts(specifier, '../') && !starts(specifier, 'file:'))
      throw Error('IMPORT_DENIED');
    const url = resolveUrl(specifier, context.parentURL)?.href;
    if (!url || !starts(url, root) || !allowed(url)) throw Error('IMPORT_DENIED');
    return next(url, context);
  }
});
const mod = await import(modUrl);
const output = mode === 'describe' ? {
  ...(mod.meta === undefined ? {} : { meta: mod.meta }),
  exports: keys(mod).filter(key => typeof key === 'string' && typeof mod[key] === 'function'),
} : mode === 'export' ? mod[name] : await mod[name](input);
if (!output || typeof output !== 'object' || (isArray(output) ? !allowArray : proto(output) !== base && proto(output) !== null))
  throw Error('INVALID_RESULT');
if (mode !== 'call') protect(output);
writeFileSync(1, stringify(output, (_key, value) => {
  if (typeof value === 'number' && !finite(value)) throw Error('INVALID_NUMBER');
  if (value && typeof value === 'object' && !isArray(value) && proto(value) !== base && proto(value) !== null)
    throw Error('INVALID_OBJECT');
  return value;
}));
`;

interface IsolateOptions {
  allowArray?: boolean; timeoutMs?: number; maxInputBytes?: number; maxOutputBytes?: number; maxModuleBytes?: number;
  extraFiles?: Readonly<Record<string, string>>;
  mode?: 'call' | 'export' | 'describe';
}

function prepare(moduleSource: string, exportName: string, input: unknown, options: IsolateOptions) {
  const { timeoutMs = 2000, maxInputBytes = 262144, maxOutputBytes = 2 * 1024 * 1024,
    maxModuleBytes = 65536, mode = 'call', extraFiles = {} } = options;
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(exportName) || !['call', 'export', 'describe'].includes(mode) ||
      ![timeoutMs, maxInputBytes, maxOutputBytes, maxModuleBytes].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error('INVALID_OPTIONS');
  const data = JSON.stringify(mode === 'call' ? input : null);
  const safeInput = parseSafeJson(data, { maxBytes: maxInputBytes });
  const entries = Object.entries(extraFiles);
  let bytes = Buffer.byteLength(moduleSource);
  for (const [file, source] of entries) {
    if (typeof source !== 'string' || !file.endsWith('.mjs') || file.split('/').some(part =>
      !/^[\w.-]+$/.test(part) || part === '.' || part === '..' || part.toLowerCase() === '.git'))
      throw Error('INVALID_MODULE_PATH');
    bytes += Buffer.byteLength(file) + Buffer.byteLength(source);
  }
  if (bytes > maxModuleBytes) throw Error('MODULE_LIMIT');
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'detent-iso-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    chmodSync(dir, 0o700);
    for (const [file, source] of [['runner.mjs', runner], ['mod.mjs', moduleSource], ...entries]) {
      const path = join(dir, file);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, source, { mode: 0o400, flag: 'wx' });
    }
    const args = ['--permission', '--allow-fs-read=' + dir, '--disallow-code-generation-from-strings',
      '--max-old-space-size=64', join(dir, 'runner.mjs')];
    const config = { cwd: dir, env: {}, timeout: Math.min(5000, timeoutMs),
      killSignal: 'SIGKILL' as const, maxBuffer: maxOutputBytes, encoding: 'utf8' as const };
    const stdin = JSON.stringify([exportName, safeInput, !!options.allowArray, mode, entries.map(([file]) => file)]);
    return { args, config, stdin, cleanup };
  } catch (err) { cleanup(); throw err; }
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

export async function runIsolatedModule(moduleSource: string, exportName: string, input: unknown,
  options: IsolateOptions = {}): Promise<unknown> {
  try {
    const { args, config, stdin, cleanup } = prepare(moduleSource, exportName, input, options);
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const child = execFile(process.execPath, args, config, (error, stdout) => error ? reject(error) : resolve(stdout));
        child.stdin!.on('error', reject);
        child.stdin!.end(stdin);
      });
      return result(raw, options);
    } finally { cleanup(); }
  } catch { throw Error('ISOLATE_FAILED'); }
}

export function runIsolatedModuleSync(moduleSource: string, exportName: string, input: unknown,
  options: IsolateOptions = {}): unknown {
  try {
    const { args, config, stdin, cleanup } = prepare(moduleSource, exportName, input, options);
    try {
      return result(execFileSync(process.execPath, args, { ...config, stdio: 'pipe', input: stdin }), options);
    } finally { cleanup(); }
  } catch { throw Error('ISOLATE_FAILED'); }
}
