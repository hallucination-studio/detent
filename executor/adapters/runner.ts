import { z } from 'zod';
import { evidence } from '../connectors/target.ts';
import { digest } from '../seal.ts';
import { runIsolatedModule, runIsolatedModuleSync } from './isolate.ts';
import { getJsonPointer } from './json-safety.ts';
import { adapterMeta, type AdapterMeta, type AdapterModule } from './schema.ts';

type Files = AdapterModule['extraFiles'];
export function loadAdapterModuleMeta(moduleSource: string, extraFiles?: Files, entryPath?: string) {
  return adapterMeta.parse(runIsolatedModuleSync(moduleSource, 'meta', null, { mode: 'export', extraFiles, entryPath }));
}

const description = z.strictObject({ meta: adapterMeta.optional(), exports: z.array(z.string()) });
const descriptions = new Map<string, z.infer<typeof description>>();
export function inspectAdapterModuleSync(moduleSource: string, extraFiles?: Files, entryPath = 'mod.mjs') {
  // The same source can resolve different dependencies from different directories.
  const key = digest(entryPath === 'mod.mjs' ? [moduleSource, extraFiles ?? {}] : [moduleSource, extraFiles ?? {}, entryPath]);
  const cached = descriptions.get(key);
  if (cached) return structuredClone(cached);
  const parsed = description.parse(runIsolatedModuleSync(moduleSource, 'meta', null, { mode: 'describe', extraFiles, entryPath }));
  if (descriptions.size >= 512) descriptions.delete(descriptions.keys().next().value!);
  descriptions.set(key, parsed);
  return structuredClone(parsed);
}

export function loadAdapterModule(moduleSource: string, extraFiles?: Files, entryPath?: string): AdapterModule {
  const { meta, exports } = inspectAdapterModuleSync(moduleSource, extraFiles, entryPath);
  if (!meta) throw Error('MISSING_ADAPTER_META');
  return { meta, exports, moduleSource, extraFiles, entryPath };
}

export function computeAdapterUnits(meta: AdapterMeta, resourceSlots: Record<string, unknown>): number {
  if (typeof meta.units === 'number') return meta.units;
  const items = resourceSlots[meta.units.countResource];
  if (!Array.isArray(items) || !items.length || items.some(item => !(typeof item === 'string' && item || Number.isSafeInteger(item))) ||
      new Set(items.map(String)).size !== items.length) throw Error('INVALID_UNITS');
  return items.length;
}

function normalizePhase(raw: unknown) {
  switch (raw) {
    case 'pending': return 'accepted' as const;
    case 'failed': return 'rejected' as const;
    case 'accepted': case 'applied': case 'rejected': case 'stale': return raw;
    default: return 'unknown' as const;
  }
}

export interface AdapterHookLimits {
  entryPath?: string;
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  maxModuleBytes?: number;
}

export function runAdapterHook(moduleSource: string, extraFiles: Files, exportName: string, input: unknown,
  limits: AdapterHookLimits & { allowArray?: boolean } = {}) {
  return runIsolatedModule(moduleSource, exportName, input, { ...limits, extraFiles });
}

export function callAdapter(adapter: AdapterModule, name: string, ctx: unknown, allowArray = false) {
  return runAdapterHook(adapter.moduleSource, adapter.extraFiles, name, ctx,
    { entryPath: adapter.entryPath, allowArray, maxInputBytes: 2 << 20 });
}

export function extractFields(doc: unknown, paths?: Record<string, string>) {
  return Object.fromEntries(Object.entries(paths ?? {}).map(([k, ptr]) => [k, getJsonPointer(doc, ptr)])
    .filter(([, v]) => v !== undefined));
}

const interpreted = z.object({
  state: z.unknown().optional(), phase: z.unknown().optional(),
  extracted: z.record(z.string(), z.unknown()).default({}), output: evidence.shape.verifiedOutput,
  verifiedOutput: evidence.shape.verifiedOutput, taskId: z.union([z.string(), z.int()]).optional(),
  applied: evidence.shape.applied.optional(), detail: evidence.shape.detail, perTarget: evidence.shape.perTarget,
});
export async function runInterpret(adapter: AdapterModule, name: 'interpret' | 'reconcile',
  response: unknown, ctx: object) {
  const raw = adapter.exports.includes(name) ? await callAdapter(adapter, name, { ...ctx, response }) : {};
  const { state, phase, output, verifiedOutput, taskId, ...rest } = interpreted.parse(raw);
  return { ...rest, state: normalizePhase(state ?? phase), output: output ?? verifiedOutput,
    taskId: taskId === undefined ? undefined : String(taskId) };
}

export async function runVerify(adapter: AdapterModule, ctx: object, name: 'verify' | 'healthy' = 'verify') {
  return z.object({ passed: z.boolean() }).parse(await callAdapter(adapter, name, ctx)).passed;
}

export function renderCommandTemplate(template: string, values: Record<string, unknown>): string {
  const command = template.replace(/\{\{([\w.-]+)\}\}|\{([\w.-]+)\}/g, (_, a, b) => {
    const key = a ?? b;
    const v = Object.hasOwn(values, key) ? values[key] : undefined;
    if (typeof v !== 'string' && !Number.isSafeInteger(v) || !/^[a-zA-Z0-9._:/=-]{1,200}$/.test(String(v)))
      throw Error('UNSAFE_COMMAND_VALUE');
    return String(v);
  });
  if (!command.trim() || /[;&|\x60$><\r\n\0{}]/.test(command)) throw Error('UNSAFE_COMMAND');
  return command;
}
