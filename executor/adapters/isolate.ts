import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSafeJson } from './json-safety.ts';

const runner = `
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
const [name, input, allowArray] = JSON.parse(readFileSync(0, 'utf8'));
const modUrl = new URL('./mod.mjs', import.meta.url).href;
const stringify = JSON.stringify, freeze = Object.freeze, isArray = Array.isArray;
const proto = Object.getPrototypeOf, base = Object.prototype, finite = Number.isFinite;
function protect(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) protect(v);
    freeze(value);
  }
}
protect(input);
delete globalThis.fetch;
delete globalThis.WebSocket;
delete globalThis.EventSource;
delete globalThis.console;
delete globalThis.process;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== modUrl) throw Error('IMPORT_DENIED');
    return next(specifier, context);
  }
});
const mod = await import(modUrl);
const output = await mod[name](input);
if (!output || typeof output !== 'object' || (isArray(output) ? !allowArray : proto(output) !== base && proto(output) !== null))
  throw Error('INVALID_RESULT');
writeFileSync(1, stringify(output, (_key, value) => {
  if (typeof value === 'number' && !finite(value)) throw Error('INVALID_NUMBER');
  if (value && typeof value === 'object' && !isArray(value) && proto(value) !== base && proto(value) !== null)
    throw Error('INVALID_OBJECT');
  return value;
}));
`;

export async function runIsolatedModule(moduleSource: string, exportName: string, input: unknown, options: {
  allowArray?: boolean; timeoutMs?: number; maxInputBytes?: number; maxOutputBytes?: number; maxModuleBytes?: number;
} = {}): Promise<unknown> {
  const { timeoutMs = 300, maxInputBytes = 262144, maxOutputBytes = 2 * 1024 * 1024, maxModuleBytes = 65536 } = options;
  try {
    if (!/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(exportName) || Buffer.byteLength(moduleSource) > maxModuleBytes ||
        ![timeoutMs, maxInputBytes, maxOutputBytes, maxModuleBytes].every(n => Number.isSafeInteger(n) && n > 0))
      throw Error('INVALID_OPTIONS');
    const data = JSON.stringify(input);
    parseSafeJson(data, { maxBytes: maxInputBytes });
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'detent-iso-'));
    try {
      chmodSync(dir, 0o700);
      const main = join(dir, 'runner.mjs');
      writeFileSync(main, runner, { mode: 0o400 });
      writeFileSync(join(dir, 'mod.mjs'), moduleSource, { mode: 0o400 });
      const args = ['--permission', '--allow-fs-read=' + dir, '--disallow-code-generation-from-strings',
        '--max-old-space-size=64', main];
      const raw = await new Promise<string>((resolve, reject) => {
        const child = execFile(process.execPath, args, { cwd: dir, env: {}, timeout: Math.min(5000, timeoutMs),
          killSignal: 'SIGKILL', maxBuffer: maxOutputBytes }, (error, stdout) => error ? reject(error) : resolve(stdout));
        child.stdin!.on('error', reject);
        child.stdin!.end('[' + JSON.stringify(exportName) + ',' + data + ',' + !!options.allowArray + ']');
      });
      const value = parseSafeJson(raw, { maxBytes: maxOutputBytes });
      if (!value || typeof value !== 'object' || !options.allowArray && Array.isArray(value)) throw Error('INVALID_RESULT');
      return value;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } catch { throw Error('ISOLATE_FAILED'); }
}
