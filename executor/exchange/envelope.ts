import { z } from 'zod';
import { assertSafeJsonValue, expandPathTemplate } from '../adapters/json-safety.ts';
import { httpStepSpec, type HttpStepSpec } from '../adapters/schema.ts';
import { classification, isPermittedServiceOrigin, queryString } from '../connectors/types.ts';
import type { SshRunner } from './ssh.ts';

const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const header = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/);
const label = z.string().regex(/^[\w.-]{1,128}$/);
const names = z.array(z.string().min(1));
export const authRecipe = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('bearer'), tokenEnv: envName }),
  z.strictObject({ kind: z.literal('header'), headerName: header, valueEnv: envName }),
  z.strictObject({ kind: z.literal('basic'), usernameEnv: envName, passwordEnv: envName }),
  z.strictObject({ kind: z.literal('http-signature-hmac-sha256'), keyIdEnv: envName, secretEnv: envName,
    headers: names.nonempty().default(['(request-target)', 'accept', 'date']), accept: z.string().default('application/json'),
    staticHeaders: z.record(header, z.string()).optional(), headerName: header.default('Authorization'),
    format: z.string().default('Signature keyId="{keyId}",algorithm="hmac-sha256",headers="{headers}",signature="{signature}"') }),
]);
export type AuthRecipe = z.infer<typeof authRecipe>;

export const httpOperationEnvelope = z.strictObject({
  id: label, resourceType: label, effect: z.enum(['read', 'write', 'credential-issue']),
  credentialClass: z.enum(['read', 'write']).optional(),
  method: httpStepSpec.shape.method, pathTemplate: z.string().startsWith('/'),
  allowedQuery: names.optional(), allowAnyQuery: z.boolean().optional(), allowedSecretInjections: names.optional(),
  allowedSecretOutput: z.strictObject({
    usernamePaths: names.optional(), passwordPaths: names.optional(), tokenPaths: names.optional(),
    usernamePrefix: z.string().optional(), maxTtlSeconds: z.int().positive().max(300).optional(),
    allowedConsumers: names.optional(),
  }).optional(),
});
export const sshOperationEnvelope = z.strictObject({
  id: label, resourceType: label, effect: z.enum(['read', 'write']),
  allowedCommands: names.optional(), allowedCommandPrefixes: names.optional(),
});
export const operationEnvelope = z.union([httpOperationEnvelope, sshOperationEnvelope]);
export const httpConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('http'), origin: z.string().min(1),
  read: authRecipe.optional(), write: authRecipe.optional(),
  operations: z.array(httpOperationEnvelope).nonempty(), secrets: z.record(label, envName).optional(),
});
export const sshConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('ssh'), host: z.string().min(1), port: z.int().min(1).max(65535).default(22),
  hostKey: z.string().optional(), requireHostKey: z.boolean().default(true), usernamePattern: z.string().optional(),
  issuerBindings: names.nonempty(), operations: z.array(sshOperationEnvelope).nonempty(),
});
export const connectionEnvelope = z.discriminatedUnion('carrier', [httpConnectionEnvelope, sshConnectionEnvelope]);
export type ConnectionEnvelope = z.infer<typeof connectionEnvelope>;
export type HttpConnectionEnvelope = z.infer<typeof httpConnectionEnvelope>;
export type SshConnectionEnvelope = z.infer<typeof sshConnectionEnvelope>;
export type OperationEnvelope = z.infer<typeof operationEnvelope>;
export type ResourceSlot = Record<string, unknown>;
export interface ResolvedConnection {
  envelope: ConnectionEnvelope;
  readAuth?: Record<string, string>;
  writeAuth?: Record<string, string>;
  secrets: Record<string, string>;
  allSecrets: string[];
  fetch?: typeof fetch;
  sshRunner?: SshRunner;
}
export type ConnectionRegistry = ReadonlyMap<string, ResolvedConnection>;

export const FORBIDDEN_REQUEST_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'host',
  'content-length', 'transfer-encoding', 'connection', 'te', 'trailer', 'upgrade',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']);

export function resolveConnection(raw: z.input<typeof connectionEnvelope>, env: Readonly<Record<string, string | undefined>>,
  hooks: Pick<ResolvedConnection, 'fetch' | 'sshRunner'> = {}): ResolvedConnection {
  assertSafeJsonValue(raw);
  const envelope = connectionEnvelope.parse(raw);
  if (new Set(envelope.operations.map(op => op.id)).size !== envelope.operations.length) throw Error('AMBIGUOUS_OPERATION');
  const resolved: ResolvedConnection = { ...hooks, envelope, allSecrets: [], secrets: Object.create(null) };
  if (envelope.carrier === 'http') {
    function resolve(recipe?: AuthRecipe) {
      if (!recipe) return;
      const values: Record<string, string> = {};
      for (const [key, variable] of Object.entries(recipe)) if (key.endsWith('Env')) {
        const v = env[String(variable)];
        if (!v?.trim()) return;
        values[key.slice(0, -3)] = v;
        if (key !== 'keyIdEnv' && key !== 'usernameEnv') resolved.allSecrets.push(v);
      }
      return values;
    }
    resolved.readAuth = resolve(envelope.read);
    resolved.writeAuth = resolve(envelope.write);
    const credentials = (values?: Record<string, string>) => Object.entries(values ?? {})
      .filter(([k]) => k !== 'keyId' && k !== 'username').map(([, v]) => v);
    const read = credentials(resolved.readAuth);
    if (credentials(resolved.writeAuth).some(v => read.includes(v))) throw Error('CREDENTIAL_REUSE');
    for (const [name, variable] of Object.entries(envelope.secrets ?? {})) {
      const v = env[variable];
      if (v) { resolved.secrets[name] = v; resolved.allSecrets.push(v); }
    }
  }
  return resolved;
}

export interface HttpAdmission {
  operationId: string; effect: 'read' | 'write' | 'credential-issue'; method: string;
  pathTemplate: string; resourceType: string; resourceSlots: ResourceSlot; templateParams?: ResourceSlot;
  query?: Record<string, string>; headers?: Record<string, string>;
  secretInjections?: HttpStepSpec['secretInjections']; secretOutput?: HttpStepSpec['secretOutput'];
}
// Parameter names can vary with the source of a value. Resource slots are part of the authority.
export function samePathTemplate(envelopeTemplate: string, requestTemplate: string): boolean {
  const valid = (s: string) => s.startsWith('/') && !/\.\.|\/\/|[?#\\\s\x00-\x1f\x7f]|\{\*\}/.test(s);
  const normalize = (s: string) => s.replace(/\{(?:input|param|read|step|task|meta)\.[\w.-]+\}/g, '{*}');
  return valid(envelopeTemplate) && valid(requestTemplate) && normalize(envelopeTemplate) === normalize(requestTemplate);
}

export function admitHttpRequest(envelope: ConnectionEnvelope, params: HttpAdmission) {
  if (envelope.carrier !== 'http') throw Error('WRONG_CARRIER');
  const op = envelope.operations.find(o => o.id === params.operationId);
  const { method, pathTemplate, effect, resourceType, resourceSlots, templateParams, query = {}, secretOutput } = params;
  if (!op || op.effect !== effect || op.method !== method || op.resourceType !== resourceType ||
      !samePathTemplate(op.pathTemplate, pathTemplate) || effect === 'read' && method !== 'GET' && method !== 'HEAD')
    throw Error('OPERATION_DENIED');
  if (!isPermittedServiceOrigin(envelope.origin)) throw Error('INVALID_ORIGIN');
  const url = new URL(envelope.origin);
  if (url.username || url.password || url.hash || url.search) throw Error('INVALID_ORIGIN');
  for (const [, key] of pathTemplate.matchAll(/\{resource\.([\w.-]+)\}/g)) {
    if (templateParams && [key, 'resource', 'resource.' + key].some(k => Object.hasOwn(templateParams, k)))
      throw Error('RESOURCE_SLOT_OVERRIDE');
  }
  url.pathname = url.pathname.replace(/\/$/, '') + expandPathTemplate(pathTemplate, resourceSlots, templateParams);
  for (const key of Object.keys(query))
    if (!(op.allowedQuery ? op.allowedQuery.includes(key) : op.allowAnyQuery === true)) throw Error('QUERY_DENIED');
  url.search = queryString(query);
  const reserved = new Set(FORBIDDEN_REQUEST_HEADERS);
  for (const recipe of [envelope.read, envelope.write])
    if (recipe && 'headerName' in recipe) reserved.add(recipe.headerName.toLowerCase());
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    if (!header.safeParse(k).success || reserved.has(k.toLowerCase()) || typeof v !== 'string' || /[\r\n\0]/.test(v))
      throw Error('HEADER_DENIED');
    reserved.add(k.toLowerCase());
  }
  for (const key of Object.keys(params.secretInjections ?? {}))
    if (effect === 'read' || !op.allowedSecretInjections?.includes(key)) throw Error('SECRET_INJECTION_DENIED');
  if (effect === 'credential-issue') {
    const allow = op.allowedSecretOutput;
    if (!secretOutput || !allow || secretOutput.ttlSeconds > (allow.maxTtlSeconds ?? 60) ||
        !Number.isInteger(secretOutput.ttlSeconds) || secretOutput.ttlSeconds < 1 ||
        allow.allowedConsumers && !allow.allowedConsumers.includes(secretOutput.consumerBinding) ||
        allow.usernamePrefix !== undefined && secretOutput.username?.prefix !== allow.usernamePrefix ||
        !secretOutput.password && !secretOutput.token) throw Error('SECRET_OUTPUT_DENIED');
    const paths = { username: allow.usernamePaths, password: allow.passwordPaths, token: allow.tokenPaths };
    for (const key of ['username', 'password', 'token'] as const) {
      const spec = secretOutput[key];
      if (spec && [spec.path, ...spec.fallbackPaths ?? []].some(p => !paths[key]?.includes(p))) throw Error('SECRET_OUTPUT_DENIED');
    }
  } else if (secretOutput) throw Error('SECRET_OUTPUT_DENIED');
  return { op, url, pathWithQuery: url.pathname + url.search, query };
}

export function admitSshRequest(envelope: ConnectionEnvelope, params: {
  operationId: string; effect: 'read' | 'write'; resourceType: string; command: string; issuerBinding: string;
}) {
  if (envelope.carrier !== 'ssh' || !envelope.issuerBindings.includes(params.issuerBinding)) throw Error('ISSUER_DENIED');
  const op = envelope.operations.find(o => o.id === params.operationId);
  const { command, resourceType, effect } = params;
  if (!op || op.resourceType !== resourceType || op.effect !== effect || !command.trim() || command.length > 8192 ||
      /[;&|\x60$><\r\n\0]/.test(command)) throw Error('SSH_DENIED');
  if ((effect === 'read' || op.allowedCommands || op.allowedCommandPrefixes) && !op.allowedCommands?.includes(command) &&
      !op.allowedCommandPrefixes?.some(prefix => command === prefix || command.startsWith(prefix + ' ')))
    throw Error('COMMAND_DENIED');
  return op;
}
