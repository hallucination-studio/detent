import { z } from 'zod';
import { commit, isValidRepoPath, refName } from '../connectors/git.ts';
import { classification } from '../connectors/types.ts';
import { assertSafeJsonValue } from './json-safety.ts';

const fieldType = z.enum(['string', 'number', 'integer', 'boolean', 'git-commit', 'git-ref', 'repo-path',
  'identifier', 'object', 'string-array', 'file-map']);
export const fieldSpec = z.union([fieldType, z.strictObject({
  type: fieldType, required: z.boolean().optional(),
  enum: z.array(z.union([z.string(), z.number(), z.boolean()])).nonempty().optional(),
  min: z.number().optional(), max: z.number().optional(), maxLength: z.int().positive().max(262144).optional(),
  maxItems: z.int().positive().max(256).optional(), default: z.unknown().optional(),
})]);
export type FieldSpec = z.infer<typeof fieldSpec>;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function invalid(): never { throw Error('INVALID_ADAPTER_INPUT'); }

export function validateFieldValue(spec: FieldSpec, value: unknown): unknown {
  const s = typeof spec === 'string' ? { type: spec } : spec;
  if (value === undefined) value = s.default;
  if (value === undefined && s.required === false) return;
  try { assertSafeJsonValue(value); } catch { invalid(); }
  if (s.enum && !s.enum.some(v => v === value) ||
      typeof value === 'number' && (value < (s.min ?? -Infinity) || value > (s.max ?? Infinity)) ||
      typeof value === 'string' && value.length > (s.maxLength ?? 262144) ||
      s.maxItems && record(value) && Object.keys(value).length > s.maxItems) invalid();
  const valid = {
    string: () => typeof value === 'string',
    number: () => typeof value === 'number' && Number.isFinite(value),
    integer: () => Number.isSafeInteger(value),
    boolean: () => typeof value === 'boolean',
    'git-commit': () => commit.safeParse(value).success,
    'git-ref': () => refName.safeParse(value).success,
    'repo-path': () => typeof value === 'string' && isValidRepoPath(value),
    identifier: () => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value),
    object: () => record(value),
    'string-array': () => Array.isArray(value) && value.length <= (s.maxItems ?? 256) &&
      value.every(v => typeof v === 'string' && v.length <= (s.maxLength ?? 262144)),
    'file-map': () => record(value) && Object.entries(value).every(([path, v]) =>
      isValidRepoPath(path) && (v === null || typeof v === 'string' && Buffer.byteLength(v) <= (s.maxLength ?? 262144))),
  };
  if (!Object.hasOwn(valid, s.type) || !valid[s.type]()) invalid();
  return value;
}

export function validateFieldMap(schema: Record<string, FieldSpec>, input: unknown): Record<string, unknown> {
  try { assertSafeJsonValue(schema); assertSafeJsonValue(input); } catch { invalid(); }
  if (!record(input) || Object.keys(input).some(k => !Object.hasOwn(schema, k))) invalid();
  const values: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(schema)) {
    const value = validateFieldValue(spec, Object.hasOwn(input, key) ? input[key] : undefined);
    if (value !== undefined) values[key] = value;
  }
  return values;
}

const id = z.string().regex(/^[\w-]{1,64}$/);
const binding = z.string().regex(/^[\w.-]{1,80}$/);
const operation = z.string().regex(/^[a-z][a-z0-9_.-]{1,127}$/);
const pointer = z.string().startsWith('/');
const fallback = z.array(pointer).max(4).optional();
const fields = z.record(z.string(), z.unknown());
const responseMode = z.enum(['json', 'text', 'tail']).default('json');
const when = z.unknown().optional();
export const secretExtractSpec = z.strictObject({ path: pointer, fallbackPaths: fallback, prefix: z.string().max(32).optional() });
const httpReadStepSpec = z.strictObject({
  carrier: z.literal('http').optional(),
  id, binding: binding.optional(), resourceType: binding.optional(), stripSecretFields: z.boolean().optional(),
  operation, method: z.enum(['GET', 'HEAD']).default('GET'), path: pointer,
  params: fields.optional(), forEachInput: z.array(id).nonempty().optional(), select: z.record(id, pointer).optional(),
  query: fields.optional(), headers: fields.optional(), optional: z.boolean().optional(), responseMode,
  paginate: z.strictObject({
    mode: z.enum(['page', 'cursor', 'link']).default('page'),
    maxPages: z.int().min(1).max(10).default(5), pageParam: z.string().default('page'),
    perPageParam: z.string().default('per_page'), perPage: z.int().min(1).max(100).default(100),
    nextHeader: z.string().default('x-next-page'),
    itemsPath: pointer.optional(),
    nextCursorPath: pointer.optional(),
    cursorParam: z.string().min(1).max(64).optional(),
    linkRel: z.string().min(1).max(32).default('next'),
    stopWhen: z.unknown().optional(),
  }).optional(), when, resourceOverride: z.record(z.string(), z.string()).optional(),
});
const cliReadStepSpec = z.strictObject({
  carrier: z.literal('pinned-cli'),
  id, binding: binding.optional(), resourceType: binding.optional(), stripSecretFields: z.boolean().optional(),
  operation, args: z.array(z.unknown()).max(64).default([]), env: fields.optional(),
  params: fields.optional(), forEachInput: z.array(id).nonempty().optional(), select: z.record(id, pointer).optional(),
  optional: z.boolean().optional(), responseMode, when, resourceOverride: z.record(z.string(), z.string()).optional(),
});
const readStepSpec = z.union([httpReadStepSpec, cliReadStepSpec]);

const short = z.string().min(1).max(64);
const multipartPartSpec = z.union([z.strictObject({ name: short, value: z.unknown() }), z.strictObject({
  name: short, filename: z.string().min(1).max(128), contentType: z.string().min(1).max(128),
  archive: z.strictObject({
    resourceType: binding.optional(), query: fields.optional(),
    repoSlot: short.optional(), binding: z.string().optional(), operation: z.string().optional(), path: z.string().optional(),
    commitSha: z.unknown(), stripRoot: z.boolean().optional(), prefix: z.string().optional(),
    paths: z.array(z.string()).optional(), requireFiles: z.array(z.unknown()).optional(),
    resourceOverride: z.record(z.string(), z.string()).optional(),
    copyTopLevelDirsToParentOf: z.unknown().optional(),
    generatedFiles: z.unknown().optional(), generatedAtRoot: z.boolean().optional(),
  }),
})]);

export const httpStepSpec = z.strictObject({
  id: id.default('main'), resourceType: binding.optional(), carrier: z.literal('http').default('http'), binding: z.string().optional(),
  operation: z.string().optional(), effect: z.enum(['read', 'write', 'credential-issue']).optional(),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']), path: pointer,
  query: fields.optional(), headers: fields.optional(), json: z.unknown().optional(), form: fields.optional(),
  multipart: z.array(multipartPartSpec).max(16).optional(), secretInjections: z.record(z.string(), z.string()).optional(),
  secretOutput: z.strictObject({
    consumerBinding: z.string().min(1), username: secretExtractSpec.optional(), password: secretExtractSpec.optional(),
    token: secretExtractSpec.optional(), ttlSeconds: z.int().min(1).max(300).default(60),
  }).optional(), idempotencyHeader: z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/).optional(),
  ifMatchHeader: z.boolean().optional(), when,
  saveTask: z.strictObject({ idPath: pointer, fallbackIdPaths: fallback, ifPresent: z.boolean().optional() }).optional(),
  forEachResource: z.string().optional(), responseMode,
});
export const sshStepSpec = z.strictObject({
  resourceType: binding.optional(), saveTask: z.boolean().optional(),
  id: id.default('ssh'), carrier: z.literal('ssh'), binding: z.string().min(1), operation: z.string().min(1),
  authFromStep: z.string().min(1).optional(), username: z.unknown().optional(),
  command: z.union([z.string().min(1).max(8192),
    z.strictObject({ template: z.string().min(1).max(8192), fromResource: z.string().optional() }),
    z.strictObject({ fromInput: z.string().min(1) })]),
  forEachResource: z.string().optional(), when,
});
export const cliStepSpec = z.strictObject({
  resourceType: binding.optional(), saveTask: z.boolean().optional(),
  id: id.default('cli'), carrier: z.literal('pinned-cli'), binding: z.string().min(1), operation: z.string().min(1),
  args: z.array(z.unknown()).max(64).default([]),
  env: fields.optional(),
  forEachResource: z.string().optional(), when, responseMode,
});
const pipelineStepSpec = z.discriminatedUnion('carrier', [httpStepSpec, sshStepSpec, cliStepSpec]);
export const hookRef = z.strictObject({ hook: z.string().regex(/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/) });
const extract = z.record(z.string(), pointer).optional();
const interpretation = {
  phasePath: pointer.optional(), extract, output: extract,
  map: z.record(z.string(), z.enum(['accepted', 'applied', 'rejected', 'unknown', 'stale', 'pending', 'failed'])).optional(),
};
const interpretSpec = z.union([hookRef, z.strictObject({ ...interpretation, taskIdPath: pointer.optional() })]);
const reads = z.array(readStepSpec).max(12).optional();
const reconcileSpec = z.strictObject({ reads, hook: z.string().optional(), ...interpretation });
export const adapterManifest = z.strictObject({
  id: binding, version: z.literal(1), binding, carrier: z.enum(['http', 'ssh', 'pinned-cli', 'pipeline']),
  effect: z.enum(['read', 'write', 'probe']), resourceType: binding,
  module: z.string().regex(/^[a-zA-Z0-9._-]{1,64}\.mjs$/).optional(), description: z.string().max(512).optional(),
  level: classification.optional(), freshness: z.strictObject({ sampleTimePath: pointer.optional(),
    maxStalenessSeconds: z.int().nonnegative().default(120) }).optional(),
  input: z.record(z.string(), fieldSpec).default({}), output: z.record(z.string(), fieldSpec).default({}),
  perTargetAliases: z.boolean().optional(),
  units: z.union([z.int().positive(), z.strictObject({ countResource: z.string().min(1) })]).default(1),
  impact: z.string().max(512).optional(), stop: z.string().max(256).optional(), reads,
  plan: z.union([hookRef, z.strictObject({ version: z.unknown().optional(), state: fields.optional(),
    delegateReady: z.unknown().optional(), units: z.unknown().optional(), check: z.unknown().optional() })]).optional(),
  render: z.union([httpStepSpec, sshStepSpec, cliStepSpec, hookRef]).optional(),
  pipeline: z.array(pipelineStepSpec).min(1).max(8).optional(),
  interpret: interpretSpec.optional(), reconcile: reconcileSpec.optional(), verify: z.union([hookRef, z.unknown()]).optional(),
  healthy: z.strictObject({ reads: z.array(readStepSpec).max(8).optional(), hook: z.string().optional(), extract,
    verify: z.unknown().optional() }).optional(), transform: hookRef.optional(),
  poll: z.strictObject({ intervalMs: z.int().min(10).max(5000).default(100),
    maxAttempts: z.int().min(1).max(30).default(15) }).optional(),
});
export const adapterAction = z.strictObject({
  kind: z.literal('adapter'), adapterId: adapterManifest.shape.id, adapterDigest: z.string().regex(/^[a-f0-9]{64}$/),
  binding, carrier: adapterManifest.shape.carrier, effect: z.enum(['write', 'probe']),
  resourceType: adapterManifest.shape.resourceType, resourceSlots: fields, inputSchema: fields.default({}),
  units: z.int().positive().default(1),
});

export type OperationAdapterManifest = z.infer<typeof adapterManifest>;
export type ReadStepSpec = z.infer<typeof readStepSpec>;
export type HttpStepSpec = z.infer<typeof httpStepSpec>;
export type PipelineStepSpec = z.infer<typeof pipelineStepSpec>;
export type MultipartPartSpec = z.infer<typeof multipartPartSpec>;
export type InterpretSpec = z.infer<typeof interpretSpec>;
export type ReconcileSpec = z.infer<typeof reconcileSpec>;
export type SecretExtractSpec = z.infer<typeof secretExtractSpec>;
