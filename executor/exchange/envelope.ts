import { z } from 'zod';
import { assertSafeJsonValue, expandPathTemplate } from '../adapters/json-safety.ts';
import { httpStepSpec, type HttpStepSpec } from '../adapters/schema.ts';
import { classification, isPermittedServiceOrigin, queryString } from '../connectors/types.ts';
import type { CliRunner } from './cli.ts';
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
  z.strictObject({ kind: z.literal('oauth2-client-credentials'), tokenUrl: z.string().refine(isPermittedServiceOrigin),
    clientIdEnv: envName, clientSecretEnv: envName, scope: z.string().optional() }),
  z.strictObject({ kind: z.literal('sigv4'), accessKeyIdEnv: envName, secretAccessKeyEnv: envName,
    sessionTokenEnv: envName.optional(), region: label, service: label }),
  z.strictObject({ kind: z.literal('mtls'), certEnv: envName, keyEnv: envName, caEnv: envName.optional() }),
  z.strictObject({ kind: z.literal('static-ssh'), privateKeyEnv: envName, passphraseEnv: envName.optional() }),
  z.strictObject({ kind: z.literal('http-signature-hmac-sha256'), keyIdEnv: envName, secretEnv: envName,
    headers: names.nonempty().default(['(request-target)', 'accept', 'date']), accept: z.string().default('application/json'),
    staticHeaders: z.record(header, z.string()).optional(), headerName: header.default('Authorization'),
    format: z.string().default('Signature keyId="{keyId}",algorithm="hmac-sha256",headers="{headers}",signature="{signature}"') }),
]);
export type AuthRecipe = z.infer<typeof authRecipe>;

const sshAuthSpec = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ephemeral') }),
  z.strictObject({ kind: z.literal('static-key'), privateKeyEnv: envName,
    passphraseEnv: envName.optional(), usernameEnv: envName.optional() }),
]);

const httpOperationEnvelope = z.strictObject({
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
const sshOperationEnvelope = z.strictObject({
  id: label, resourceType: label, effect: z.enum(['read', 'write']),
  allowedCommands: names.optional(), allowedCommandPrefixes: names.optional(),
});
const pinnedCliOperationEnvelope = z.strictObject({
  id: label, resourceType: label, effect: z.enum(['read', 'write']),
  argsTemplate: z.array(z.string().min(1).max(4096)).max(64).default([]),
  envInjections: z.record(envName, label).optional(),
});
const httpConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('http'), origin: z.string().min(1),
  read: authRecipe.optional(), write: authRecipe.optional(),
  operations: z.array(httpOperationEnvelope).nonempty(), secrets: z.record(label, envName).optional(),
});
const sshConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('ssh'), host: z.string().min(1), port: z.int().min(1).max(65535).default(22),
  hostKey: z.string().optional(), requireHostKey: z.boolean().default(true), usernamePattern: z.string().optional(),
  auth: sshAuthSpec.optional(), issuerBindings: names.optional(),
  operations: z.array(sshOperationEnvelope).nonempty(),
}).superRefine((envelope, ctx) => {
  if ((!envelope.auth || envelope.auth.kind === 'ephemeral') && !envelope.issuerBindings?.length) {
    ctx.addIssue({ code: 'custom', message: 'ISSUER_BINDINGS_REQUIRED', path: ['issuerBindings'] });
  }
});
const pinnedCliConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('pinned-cli'),
  binary: z.string().regex(/^\/[^\x00-\x1f\x7f\s]+$/),
  allowedSubcommands: z.array(z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/)).nonempty().optional(),
  allowedArgs: z.array(z.string().min(1).max(256)).nonempty().optional(),
  envSecrets: z.record(label, envName).optional(),
  staticEnv: z.record(envName, z.string().refine(v => !/[\0\r\n]/.test(v))).optional(),
  cwd: z.string().regex(/^\/[^\x00-\x1f\x7f]*$/).optional(),
  defaultTimeoutMs: z.int().positive().max(300000).default(30000),
  maxOutputBytes: z.int().positive().max(2 * 1024 * 1024).default(2 * 1024 * 1024),
  operations: z.array(pinnedCliOperationEnvelope).nonempty(),
});
export const connectionEnvelope = z.discriminatedUnion('carrier', [
  httpConnectionEnvelope, sshConnectionEnvelope, pinnedCliConnectionEnvelope,
]);
export type ConnectionEnvelope = z.infer<typeof connectionEnvelope>;
export type HttpConnectionEnvelope = z.infer<typeof httpConnectionEnvelope>;
export type PinnedCliConnectionEnvelope = z.infer<typeof pinnedCliConnectionEnvelope>;
export type ResourceSlot = Record<string, unknown>;
export interface ResolvedConnection {
  envelope: ConnectionEnvelope;
  readAuth?: Record<string, string>;
  writeAuth?: Record<string, string>;
  secrets: Record<string, string>;
  allSecrets: string[];
  fetch?: typeof fetch;
  sshRunner?: SshRunner;
  cliRunner?: CliRunner;
}
export type ConnectionRegistry = ReadonlyMap<string, ResolvedConnection>;

const FORBIDDEN_REQUEST_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'host',
  'content-length', 'transfer-encoding', 'connection', 'te', 'trailer', 'upgrade',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']);

const PUBLIC_RECIPE_KEYS = new Set(['keyIdEnv', 'usernameEnv', 'clientIdEnv']);
const PUBLIC_VALUE_KEYS = new Set(['keyId', 'username', 'clientId']);

export function resolveConnection(raw: z.input<typeof connectionEnvelope>, env: Readonly<Record<string, string | undefined>>,
  hooks: Pick<ResolvedConnection, 'fetch' | 'sshRunner' | 'cliRunner'> = {}): ResolvedConnection {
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
        if (!PUBLIC_RECIPE_KEYS.has(key)) resolved.allSecrets.push(v);
      }
      return values;
    }
    resolved.readAuth = resolve(envelope.read);
    resolved.writeAuth = resolve(envelope.write);
    const credentials = (values?: Record<string, string>) => Object.entries(values ?? {})
      .filter(([k]) => !PUBLIC_VALUE_KEYS.has(k)).map(([, v]) => v);
    const read = credentials(resolved.readAuth);
    if (credentials(resolved.writeAuth).some(v => read.includes(v))) throw Error('CREDENTIAL_REUSE');
    for (const [name, variable] of Object.entries(envelope.secrets ?? {})) {
      const v = env[variable];
      if (v) { resolved.secrets[name] = v; resolved.allSecrets.push(v); }
    }
  } else if (envelope.carrier === 'ssh' && envelope.auth?.kind === 'static-key') {
    const privateKey = env[envelope.auth.privateKeyEnv];
    if (privateKey?.trim()) {
      const values: Record<string, string> = { privateKey };
      resolved.allSecrets.push(privateKey);
      if (envelope.auth.passphraseEnv) {
        const passphrase = env[envelope.auth.passphraseEnv];
        if (passphrase?.trim()) {
          values.passphrase = passphrase;
          resolved.allSecrets.push(passphrase);
        }
      }
      if (envelope.auth.usernameEnv) {
        const username = env[envelope.auth.usernameEnv];
        if (username?.trim()) values.username = username;
      }
      resolved.readAuth = values;
    }
  } else if (envelope.carrier === 'pinned-cli') {
    for (const [name, variable] of Object.entries(envelope.envSecrets ?? {})) {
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
  operationId: string; effect: 'read' | 'write'; resourceType: string; command: string; issuerBinding?: string;
}) {
  if (envelope.carrier !== 'ssh') throw Error('WRONG_CARRIER');
  const isStaticKey = envelope.auth?.kind === 'static-key';
  if (!isStaticKey && (!params.issuerBinding || !envelope.issuerBindings?.includes(params.issuerBinding))) {
    throw Error('ISSUER_DENIED');
  }
  const op = envelope.operations.find(o => o.id === params.operationId);
  const { command, resourceType, effect } = params;
  if (!op || op.resourceType !== resourceType || op.effect !== effect || !command.trim() || command.length > 8192 ||
      /[;&|\x60$><\r\n\0]/.test(command)) throw Error('SSH_DENIED');
  if ((effect === 'read' || op.allowedCommands || op.allowedCommandPrefixes) && !op.allowedCommands?.includes(command) &&
      !op.allowedCommandPrefixes?.some(prefix => command === prefix || command.startsWith(prefix + ' ')))
    throw Error('COMMAND_DENIED');
  return op;
}

const PLACEHOLDER_RE = /\{(resource|input|param|read|step|task|meta)\.([\w.-]+)\}/g;

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveResourceSlotScalar(slot: string, resourceSlots: ResourceSlot, templateParams?: ResourceSlot): string {
  if (templateParams && [slot, 'resource', 'resource.' + slot].some(k => Object.hasOwn(templateParams, k))) {
    throw Error('RESOURCE_SLOT_OVERRIDE');
  }
  if (!Object.hasOwn(resourceSlots, slot)) throw Error('MISSING_RESOURCE_SLOT');
  const value = resourceSlots[slot];
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value)) && typeof value !== 'boolean') {
    throw Error('UNSAFE_SLOT_VALUE');
  }
  const rendered = String(value);
  if (!rendered.length || rendered.includes('\0')) throw Error('UNSAFE_SLOT_VALUE');
  return rendered;
}

function matchesArgTemplate(template: string, actual: string, resourceSlots: ResourceSlot, templateParams?: ResourceSlot): boolean {
  if (actual.includes('\0') || template.includes('\0')) return false;
  let hasPlaceholder = false;
  let hasDynamicPlaceholder = false;
  let regexSource = '^';
  let lastIndex = 0;
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    hasPlaceholder = true;
    const index = match.index ?? 0;
    regexSource += escapeRegexLiteral(template.slice(lastIndex, index));
    const scope = match[1];
    const key = match[2];
    if (scope === 'resource') {
      regexSource += escapeRegexLiteral(resolveResourceSlotScalar(key, resourceSlots, templateParams));
    } else {
      hasDynamicPlaceholder = true;
      regexSource += '([^\\0]+)';
    }
    lastIndex = index + match[0].length;
  }
  regexSource += escapeRegexLiteral(template.slice(lastIndex)) + '$';
  if (!hasPlaceholder) return actual === template;
  if (hasDynamicPlaceholder && template.startsWith('{') && actual.startsWith('-')) return false;
  return new RegExp(regexSource).test(actual);
}

function isArgAllowedByList(template: string, allowedArgs: readonly string[]): boolean {
  if (allowedArgs.includes(template)) return true;
  const hasPlaceholder = PLACEHOLDER_RE.test(template);
  PLACEHOLDER_RE.lastIndex = 0;
  if (!hasPlaceholder) return false;
  if (template.startsWith('-')) {
    const eq = template.indexOf('=');
    if (eq > 0) {
      const flag = template.slice(0, eq);
      return allowedArgs.includes(flag) || allowedArgs.includes(flag + '=');
    }
    return false;
  }
  // Positional value slots are authorized by the host-declared argsTemplate.
  return true;
}

export function admitCliRequest(envelope: ConnectionEnvelope, params: {
  operationId: string; effect: 'read' | 'write'; resourceType: string;
  resourceSlots: ResourceSlot; templateParams?: ResourceSlot; args: readonly string[];
}) {
  if (envelope.carrier !== 'pinned-cli') throw Error('WRONG_CARRIER');
  const op = envelope.operations.find(o => o.id === params.operationId);
  if (!op || op.resourceType !== params.resourceType || op.effect !== params.effect) {
    throw Error('OPERATION_DENIED');
  }
  if (params.args.length !== op.argsTemplate.length) throw Error('ARG_DENIED');
  const admittedArgs: string[] = [];
  for (let i = 0; i < op.argsTemplate.length; i++) {
    const template = op.argsTemplate[i];
    const actual = params.args[i];
    if (typeof actual !== 'string' || !actual.length || actual.includes('\0')) throw Error('ARG_DENIED');
    if (envelope.allowedArgs && !isArgAllowedByList(template, envelope.allowedArgs)) throw Error('ARG_DENIED');
    if (!matchesArgTemplate(template, actual, params.resourceSlots, params.templateParams)) throw Error('ARG_DENIED');
    admittedArgs.push(actual);
  }
  if (envelope.allowedSubcommands) {
    if (!admittedArgs.length || !envelope.allowedSubcommands.includes(admittedArgs[0])) {
      throw Error('SUBCOMMAND_DENIED');
    }
  }
  return { op, args: admittedArgs };
}
