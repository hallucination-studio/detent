import { parseDocument, visit } from 'yaml';
import { z } from 'zod';
import { evidence } from '../connectors/target.ts';
import { runIsolatedModule } from './isolate.ts';
import { assertSafeJsonValue, evaluateExpr, getJsonPointer, parseSafeJson, type EvalContext } from './json-safety.ts';
import { adapterManifest, hookRef, secretExtractSpec, type OperationAdapterManifest, type InterpretSpec,
  type ReconcileSpec } from './schema.ts';

function checkSecrets(node: unknown, path: string[] = []) {
  if (!node || typeof node !== 'object') return;
  for (const [key, v] of Object.entries(node)) {
    if (/(?:token|password|secret|api_?key|authorization)$/i.test(key)) {
      const step = path.length === 2 && path[0] === 'render' || path.length === 3 && path[0] === 'pipeline';
      if (step && path.at(-1) === 'secretOutput' && secretExtractSpec.safeParse(v).success) continue;
      if (step && path.at(-1) === 'secretInjections' && typeof v === 'string' && /^[\w.-]+$/.test(v)) continue;
      throw Error('INLINE_SECRET');
    }
    checkSecrets(v, [...path, key]);
  }
}

export function parseAdapterManifest(raw: string, file: string): OperationAdapterManifest {
  if (Buffer.byteLength(raw) > 262144) throw Error('MANIFEST_LIMIT');
  let doc: unknown;
  const yaml = parseDocument(raw, { uniqueKeys: true, prettyErrors: false });
  if (yaml.errors.length || yaml.warnings.length) throw Error('INVALID_YAML');
  if (file.endsWith('.json')) doc = parseSafeJson(raw);
  else {
    visit(yaml, { Node(_, node) { if (node.tag) throw Error('INVALID_YAML_TAG'); } });
    doc = yaml.toJS({ maxAliasCount: 0 });
    assertSafeJsonValue(doc);
  }
  checkSecrets(doc);
  return adapterManifest.parse(doc);
}

export function computeAdapterUnits(manifest: OperationAdapterManifest, resourceSlots: Record<string, unknown>): number {
  if (typeof manifest.units === 'number') return manifest.units;
  const items = resourceSlots[manifest.units.countResource];
  if (!Array.isArray(items) || !items.length || new Set(items).size !== items.length) throw Error('INVALID_UNITS');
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
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  maxModuleBytes?: number;
}

export async function runAdapterHook(moduleSource: string | undefined, hookName: string, input: unknown,
  limits?: number | AdapterHookLimits, maxInputBytes?: number, maxOutputBytes?: number, maxModuleBytes?: number) {
  if (!moduleSource) throw Error('MISSING_ADAPTER_MODULE');
  const options = typeof limits === 'number' || limits === undefined
    ? { timeoutMs: limits, maxInputBytes, maxOutputBytes, maxModuleBytes }
    : limits;
  return await runIsolatedModule(moduleSource, hookName, input, options) as Record<string, unknown>;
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
export async function runInterpret(spec: InterpretSpec | ReconcileSpec | undefined, moduleSource: string | undefined,
  response: unknown, ctx: EvalContext) {
  let raw: unknown;
  if (spec && 'hook' in spec && spec.hook) raw = await runAdapterHook(moduleSource, spec.hook, { ...ctx, response });
  else {
    const rules = spec as Exclude<InterpretSpec, { hook: string }> | undefined;
    const phase = getJsonPointer(response, rules?.phasePath ?? '/state');
    const state = rules?.map ? Object.hasOwn(rules.map, String(phase)) && rules.map[String(phase)] : phase;
    raw = { state, extracted: extractFields(response, rules?.extract),
      output: rules?.output && extractFields(response, rules.output),
      taskId: rules?.taskIdPath && getJsonPointer(response, rules.taskIdPath) };
  }
  const { state, phase, output, verifiedOutput, taskId, ...rest } = interpreted.parse(raw);
  return { ...rest, state: normalizePhase(state ?? phase), output: output ?? verifiedOutput,
    taskId: taskId === undefined ? undefined : String(taskId) };
}

export async function runVerify(spec: unknown, moduleSource: string | undefined, ctx: EvalContext): Promise<boolean> {
  if (spec && typeof spec === 'object' && Object.hasOwn(spec, 'hook')) {
    const { hook } = hookRef.parse(spec);
    return Boolean((await runAdapterHook(moduleSource, hook, ctx)).passed);
  }
  return Boolean(evaluateExpr(spec, ctx));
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
