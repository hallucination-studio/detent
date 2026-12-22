import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { assertSafeJsonValue, expandPathTemplate } from '../adapters/json-safety.ts';
import { httpStepSpec, type HttpStepSpec } from '../adapters/schema.ts';
import { classification, isPermittedServiceOrigin, queryString } from '../connectors/types.ts';
import type { CliRunner } from './cli.ts';
import type { EphemeralSecretHandle } from './secrets.ts';
import type { SqlRunner } from './sql.ts';
import type { SshRunner } from './ssh.ts';

const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const header = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/);
const label = z.string().regex(/^[\w.-]{1,128}$/);
const names = z.array(z.string().min(1));
const FORBIDDEN_REQUEST_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'host',
  'content-length', 'transfer-encoding', 'connection', 'te', 'trailer', 'upgrade',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-http-method-override', 'x-method-override', 'x-http-method']);
export const authRecipe = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('bearer'), tokenEnv: envName }),
  z.strictObject({ kind: z.literal('header'), headerName: header, valueEnv: envName }),
  z.strictObject({ kind: z.literal('headers'), headers: z.record(header, envName).refine(map => {
    const keys = Object.keys(map).map(k => k.toLowerCase());
    return keys.length > 0 && new Set(keys).size === keys.length && !keys.some(k => FORBIDDEN_REQUEST_HEADERS.has(k));
  }) }),
  z.strictObject({ kind: z.literal('basic'), usernameEnv: envName, passwordEnv: envName }),
  z.strictObject({ kind: z.literal('oauth2-client-credentials'), tokenUrl: z.string().min(1),
    clientIdEnv: envName, clientSecretEnv: envName, scope: z.string().optional(),
    authMethod: z.enum(['post', 'basic']).default('post').optional(), audience: z.string().min(1).optional(),
    extraParams: z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), z.string().max(512)).optional() }),
  z.strictObject({ kind: z.literal('oauth2-private-key-jwt'), tokenUrl: z.string().min(1),
    issuerEnv: envName, subjectEnv: envName.optional(), audience: z.string().min(1).optional(),
    privateKeyEnv: envName, keyIdEnv: envName.optional(), algorithm: z.enum(['RS256', 'ES256']).default('RS256'),
    scope: z.string().optional() }),
  z.strictObject({ kind: z.literal('sigv4'), accessKeyIdEnv: envName, secretAccessKeyEnv: envName,
    sessionTokenEnv: envName.optional(), region: label, service: label }),
  z.strictObject({ kind: z.literal('mtls'), certEnv: envName, keyEnv: envName, caEnv: envName.optional() }),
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
  readOnlyPost: z.boolean().optional(), allowTrustedSlashEncoding: z.boolean().optional(),
  allowedQuery: names.optional(), allowAnyQuery: z.boolean().optional(), allowedSecretInjections: names.optional(),
  allowedAuthFromStepHeaders: z.array(header).optional(),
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
  ephemeralEnv: z.record(envName, z.enum(['username', 'password', 'token'])).optional(),
  allowVariableArgs: z.boolean().optional(), secretFiles: z.record(envName, label).optional(),
  allowRepoSnapshot: z.boolean().optional(),
});
const httpConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('http'), origin: z.string().min(1),
  allowInsecureHttp: z.boolean().optional(),
  caEnv: envName.optional(), allowRedirects: z.boolean().optional(),
  tls: z.strictObject({ caEnv: envName.optional(), certEnv: envName.optional(), keyEnv: envName.optional() }).optional(),
  preserveUnsafeIntegersAsStrings: z.boolean().optional(),
  allowedRedirectOrigins: names.nonempty().optional(),
  allowedInsecureHosts: z.array(z.string().min(1).max(255)).nonempty().optional(),
  read: authRecipe.optional(), write: authRecipe.optional(),
  operations: z.array(httpOperationEnvelope).nonempty(), secrets: z.record(label, envName).optional(),
}).superRefine((envelope, ctx) => {
  if (!!envelope.tls?.certEnv !== !!envelope.tls?.keyEnv)
    ctx.addIssue({ code: 'custom', message: 'MISSING_MTLS_CREDENTIALS', path: ['tls'] });
  for (const role of ['read', 'write'] as const) {
    const recipe = envelope[role];
    if (recipe && 'tokenUrl' in recipe && !isPermittedConnectionOrigin(recipe.tokenUrl, envelope))
      ctx.addIssue({ code: 'custom', message: 'INVALID_TOKEN_URL', path: [role, 'tokenUrl'] });
  }
});
const sshConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('ssh'), host: z.string().min(1), port: z.int().min(1).max(65535).default(22),
  hostKey: z.string().optional(), requireHostKey: z.boolean().default(true), usernamePattern: z.string().optional(),
  allowedHosts: z.array(z.string().min(1).max(255)).nonempty().optional(),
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
  maxConcurrent: z.int().min(1).max(32).optional(),
  maxOutputBytes: z.int().positive().max(2 * 1024 * 1024).default(2 * 1024 * 1024),
  operations: z.array(pinnedCliOperationEnvelope).nonempty(),
});
export const sqlDialect = z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/);
const sqlConnectionEnvelope = z.strictObject({
  binding: label, level: classification.optional(), carrier: z.literal('sql'), dialect: sqlDialect,
  host: z.string().min(1).max(255), port: z.int().min(1).max(65535).default(3306), database: z.string().min(1),
  readUserEnv: envName, readPasswordEnv: envName, sslCaEnv: envName.optional(), requireTls: z.boolean().optional(),
  defaultTimeoutMs: z.int().positive().max(120000).default(15000),
  maxRows: z.int().positive().max(5000).default(500), maxBytes: z.int().positive().max(2 * 1024 * 1024).default(262144),
  allowedSchemas: z.array(label).nonempty().optional(),
});
export const connectionEnvelope = z.discriminatedUnion('carrier', [
  httpConnectionEnvelope, sshConnectionEnvelope, pinnedCliConnectionEnvelope, sqlConnectionEnvelope,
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
  sqlRunner?: SqlRunner;
  ca?: string;
  tls?: { ca?: string; cert?: string; key?: string };
}
export type ConnectionRegistry = ReadonlyMap<string, ResolvedConnection>;

const PUBLIC_RECIPE_KEYS = new Set(['keyIdEnv', 'usernameEnv', 'clientIdEnv', 'caEnv', 'issuerEnv', 'subjectEnv']);
const OPTIONAL_RECIPE_KEYS = new Set(['sessionTokenEnv', 'caEnv']);

function readPemOrInline(env: Readonly<Record<string, string | undefined>>, variable: string, errorCode: string) {
  const value = env[variable];
  if (!value?.trim()) throw Error('MISSING_' + errorCode);
  if (!isAbsolute(value)) return value;
  try {
    const fd = openSync(value, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw Error();
      const pem = readFileSync(fd, 'utf8');
      if (!pem.trim()) throw Error();
      return pem;
    } finally { closeSync(fd); }
  } catch { throw Error('INVALID_' + errorCode); }
}

function isInternalHostname(host: string): boolean {
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host)) return true;
  if (/\.(?:local|internal|lan|svc|cluster\.local|home\.arpa)$/i.test(host)) return true;
  if (/^\[(?:(?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):|::1\])/i.test(host)) return true;
  return false;
}

export function isPermittedConnectionOrigin(
  rawUrl: string,
  options: { allowInsecureHttp?: boolean; allowedInsecureHosts?: readonly string[] } = {},
): boolean {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password || /[?#\\\s\u0000-\u001f\u007f]/.test(rawUrl)) return false;
  if (isPermittedServiceOrigin(rawUrl)) return true;
  if (url.protocol !== 'http:') return false;
  if (options.allowedInsecureHosts?.some(h => h === url.hostname || h === url.host)) return true;
  return options.allowInsecureHttp === true && isInternalHostname(url.hostname);
}

export function resolveConnection(raw: z.input<typeof connectionEnvelope>, env: Readonly<Record<string, string | undefined>>,
  hooks: Pick<ResolvedConnection, 'fetch' | 'sshRunner' | 'cliRunner' | 'sqlRunner'> = {}): ResolvedConnection {
  assertSafeJsonValue(raw);
  const envelope = connectionEnvelope.parse(raw);
  if (envelope.carrier !== 'sql' && new Set(envelope.operations.map(op => op.id)).size !== envelope.operations.length)
    throw Error('AMBIGUOUS_OPERATION');
  const resolved: ResolvedConnection = { ...hooks, envelope, allSecrets: [], secrets: Object.create(null) };
  if (envelope.carrier === 'http') {
    if (envelope.caEnv) resolved.ca = readPemOrInline(env, envelope.caEnv, 'CA');
    if (envelope.tls) {
      const { caEnv, certEnv, keyEnv } = envelope.tls;
      resolved.tls = { ca: caEnv ? readPemOrInline(env, caEnv, 'CA') : resolved.ca };
      if (certEnv && keyEnv) {
        resolved.tls.cert = readPemOrInline(env, certEnv, 'MTLS_CREDENTIALS');
        resolved.tls.key = readPemOrInline(env, keyEnv, 'MTLS_CREDENTIALS');
        resolved.allSecrets.push(resolved.tls.key);
      }
    }
    for (const origin of envelope.allowedRedirectOrigins ?? []) {
      if (!isPermittedConnectionOrigin(origin, envelope) || new URL(origin).pathname !== '/') throw Error('INVALID_ORIGIN');
    }
    function resolve(recipe?: AuthRecipe) {
      if (!recipe) return;
      if (recipe.kind === 'headers') {
        const entries = Object.entries(recipe.headers).map(([k, variable]) => [k, env[variable] ?? '']);
        for (const [, v] of entries) if (v) resolved.allSecrets.push(v);
        if (entries.some(([, v]) => !v.trim() || /[\r\n\0]/.test(v))) return;
        return Object.fromEntries(entries) as Record<string, string>;
      }
      const values: Record<string, string> = {};
      for (const [key, variable] of Object.entries(recipe)) if (key.endsWith('Env')) {
        let v = env[String(variable)];
        if (!v?.trim()) {
          if (OPTIONAL_RECIPE_KEYS.has(key)) continue;
          return;
        }
        if (recipe.kind === 'mtls' || key === 'privateKeyEnv')
          v = readPemOrInline(env, String(variable), key === 'caEnv' ? 'CA' : key === 'privateKeyEnv' ? 'PRIVATE_KEY' : 'MTLS_CREDENTIALS');
        values[key.slice(0, -3)] = v;
        if (!PUBLIC_RECIPE_KEYS.has(key)) resolved.allSecrets.push(v);
      }
      return values;
    }
    resolved.readAuth = resolve(envelope.read);
    resolved.writeAuth = resolve(envelope.write);
    const credentials = (recipe?: AuthRecipe, values?: Record<string, string>) => Object.entries(values ?? {})
      .filter(([k]) => recipe?.kind === 'headers' || !PUBLIC_RECIPE_KEYS.has(k + 'Env')).map(([, v]) => v);
    const read = credentials(envelope.read, resolved.readAuth);
    if (credentials(envelope.write, resolved.writeAuth).some(v => read.includes(v))) throw Error('CREDENTIAL_REUSE');
    for (const [name, variable] of Object.entries(envelope.secrets ?? {})) {
      const v = env[variable];
      if (v) { resolved.secrets[name] = v; resolved.allSecrets.push(v); }
    }
  } else if (envelope.carrier === 'sql') {
    const username = env[envelope.readUserEnv], password = env[envelope.readPasswordEnv];
    if (password) resolved.allSecrets.push(password);
    if (username?.trim() && password) resolved.readAuth = { username, password };
    if (envelope.sslCaEnv) resolved.ca = readPemOrInline(env, envelope.sslCaEnv, 'CA');
  } else if (envelope.carrier === 'ssh' && envelope.auth?.kind === 'static-key') {
    if (env[envelope.auth.privateKeyEnv]?.trim()) {
      const privateKey = readPemOrInline(env, envelope.auth.privateKeyEnv, 'PRIVATE_KEY');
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
  rawPath?: boolean | readonly string[];
  query?: Record<string, string>; headers?: Record<string, string>;
  authFromStep?: EphemeralSecretHandle; authFromStepHeader?: HttpStepSpec['authFromStepHeader'];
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
      !samePathTemplate(op.pathTemplate, pathTemplate) || effect === 'read' && method !== 'GET' && method !== 'HEAD' &&
      !(method === 'POST' && op.readOnlyPost === true))
    throw Error('OPERATION_DENIED');
  if (!isPermittedConnectionOrigin(envelope.origin, envelope)) throw Error('INVALID_ORIGIN');
  const url = new URL(envelope.origin);
  if (url.username || url.password || url.hash || url.search) throw Error('INVALID_ORIGIN');
  for (const [, key] of pathTemplate.matchAll(/\{resource\.([\w.-]+)\}/g)) {
    if (templateParams && [key, 'resource', 'resource.' + key].some(k => Object.hasOwn(templateParams, k)))
      throw Error('RESOURCE_SLOT_OVERRIDE');
  }
  url.pathname = url.pathname.replace(/\/$/, '') + expandPathTemplate(
    pathTemplate,
    resourceSlots,
    templateParams,
    { rawPath: params.rawPath, allowTrustedSlashEncoding: op.allowTrustedSlashEncoding },
  );
  for (const key of Object.keys(query))
    if (!(op.allowedQuery ? op.allowedQuery.includes(key) : op.allowAnyQuery === true)) throw Error('QUERY_DENIED');
  url.search = queryString(query);
  const reserved = new Set(FORBIDDEN_REQUEST_HEADERS);
  for (const recipe of [envelope.read, envelope.write]) {
    if (recipe && 'headerName' in recipe) reserved.add(recipe.headerName.toLowerCase());
    if (recipe?.kind === 'headers') for (const k of Object.keys(recipe.headers)) reserved.add(k.toLowerCase());
    if (recipe?.kind === 'sigv4')
      for (const k of ['x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256']) reserved.add(k);
  }
  if (params.authFromStepHeader && !params.authFromStep) throw Error('OPERATION_DENIED');
  if (params.authFromStep) {
    if (effect === 'credential-issue') throw Error('OPERATION_DENIED');
    const spec = httpStepSpec.shape.authFromStepHeader.safeParse(params.authFromStepHeader);
    if (!spec.success) throw Error('HEADER_DENIED');
    const name = spec.data?.name.toLowerCase() ?? 'authorization';
    const recipe = (op.credentialClass ?? effect) === 'write' ? envelope.write : envelope.read;
    if (!(op.allowedAuthFromStepHeaders ?? ['Authorization']).some(k => k.toLowerCase() === name) ||
        (name === 'authorization' ? recipe && recipe.kind !== 'none' && recipe.kind !== 'mtls' : reserved.has(name)))
      throw Error('HEADER_DENIED');
    if (recipe?.kind === 'http-signature-hmac-sha256' &&
        ['accept', 'date', ...recipe.headers, ...Object.keys(recipe.staticHeaders ?? {})].some(k => k.toLowerCase() === name))
      throw Error('HEADER_DENIED');
    reserved.add(name);
  }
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
  targetHost?: string;
  operationId: string; effect: 'read' | 'write'; resourceType: string; command: string; issuerBinding?: string;
}) {
  if (envelope.carrier !== 'ssh') throw Error('WRONG_CARRIER');
  if (params.targetHost !== undefined && params.targetHost !== envelope.host && !envelope.allowedHosts?.includes(params.targetHost))
    throw Error('HOST_DENIED');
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
  if (params.args.length < op.argsTemplate.length || op.allowVariableArgs !== true && params.args.length !== op.argsTemplate.length)
    throw Error('ARG_DENIED');
  const admittedArgs: string[] = [];
  for (let i = 0; i < op.argsTemplate.length; i++) {
    const template = op.argsTemplate[i];
    const actual = params.args[i];
    if (typeof actual !== 'string' || !actual.length || actual.includes('\0')) throw Error('ARG_DENIED');
    if (envelope.allowedArgs && !isArgAllowedByList(template, envelope.allowedArgs)) throw Error('ARG_DENIED');
    if (!matchesArgTemplate(template, actual, params.resourceSlots, params.templateParams)) throw Error('ARG_DENIED');
    admittedArgs.push(actual);
  }
  for (const arg of params.args.slice(op.argsTemplate.length)) {
    if (typeof arg !== 'string' || !arg.length || arg.includes('\0')) throw Error('ARG_DENIED');
    if (envelope.allowedArgs && arg.startsWith('-')) {
      const [flag] = arg.split('=', 1);
      if (!envelope.allowedArgs.includes(flag) && !(arg.includes('=') && envelope.allowedArgs.includes(flag + '=')))
        throw Error('ARG_DENIED');
    }
    admittedArgs.push(arg);
  }
  if (envelope.allowedSubcommands) {
    if (!admittedArgs.length || !envelope.allowedSubcommands.includes(admittedArgs[0])) {
      throw Error('SUBCOMMAND_DENIED');
    }
  }
  return { op, args: admittedArgs };
}
