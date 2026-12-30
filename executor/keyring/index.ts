import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { keyringConfigSchema, visible, type AuthRecipe, type Classification, type ServiceSpec,
  type ServiceSummary } from '../contracts.ts';
import { checkedPath } from '../connectors/http.ts';
import { redactSecretsOnly } from '../connectors/types.ts';
import type { CliRunner } from '../exchange/cli.ts';
import { issueCredential } from '../exchange/http.ts';
import type { EphemeralSecretStore, EphemeralSecretHandle } from '../exchange/secrets.ts';
import type { SqlRunner } from '../exchange/sql.ts';
import type { SshRunner } from '../exchange/ssh.ts';
import { assertSafeJsonValue, getJsonPointer, parseSafeJson } from '../seal.ts';
import { isPermittedKeyringOrigin } from './origin.ts';
export { isPermittedKeyringOrigin };

export interface CarrierHooks {
  fetch?: typeof fetch;
  sshRunner?: SshRunner;
  cliRunner?: CliRunner;
  sqlRunner?: SqlRunner;
}

type Values = Record<string, string>;
type Spec<K extends ServiceSpec['kind']> = Extract<ServiceSpec, { kind: K }>;
export type ResolvedService = CarrierHooks & {
  allSecrets: string[];
  canWrite: boolean;
  ca?: string;
} & (
  | (Omit<Spec<'http'>, 'tls' | 'secrets'> & { readAuth?: Values; writeAuth?: Values; secrets: Values;
      tls?: { ca?: string; cert?: string; key?: string } })
  | (Spec<'git'> & { readToken?: string; writeToken?: string; webhookSecret?: string })
  | (Spec<'ssh'> & { privateKey?: string; username?: string; passphrase?: string })
  | (Spec<'sql'> & { username: string; password: string })
  | (Spec<'cli'> & { envSecrets: Values })
  | { kind: 'plan'; id: 'plan'; level: Classification }
);
export type Service<K extends ResolvedService['kind']> = Extract<ResolvedService, { kind: K }>;
export type KeyringRegistry = ReadonlyMap<string, ResolvedService>;

function readFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Error('INVALID_FILE');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

function resolve(spec: ServiceSpec, env: NodeJS.ProcessEnv, hooks: CarrierHooks): ResolvedService {
  const allSecrets: string[] = [];
  const common = { ...hooks, allSecrets };
  function value(name: string, pem = false) {
    let v = env[name];
    if (pem && v && isAbsolute(v)) {
      try { v = readFile(v); } catch { throw Error('INVALID_PEM_FILE'); }
    }
    if (!v?.trim() || v.includes('\0')) throw Error('MISSING_SECRET');
    return v;
  }
  function secret(name: string, pem = false) {
    const v = value(name, pem);
    allSecrets.push(v);
    return v;
  }
  function fields(mapping: Values = {}) {
    return Object.fromEntries(Object.entries(mapping).map(([k, variable]) => [k, secret(variable)]));
  }
  function auth(recipe?: AuthRecipe) {
    if (!recipe) return;
    if (recipe.kind === 'headers') return fields(recipe.headers);
    if ('tokenUrl' in recipe && !isPermittedKeyringOrigin(recipe.tokenUrl, spec as Spec<'http'>))
      throw Error('INVALID_TOKEN_URL');
    const values: Values = {};
    for (const [field, name] of Object.entries(recipe)) {
      if (!field.endsWith('Env') || typeof name !== 'string') continue;
      const read = ['usernameEnv', 'clientIdEnv', 'keyIdEnv', 'issuerEnv', 'subjectEnv', 'caEnv', 'certEnv'].includes(field)
        ? value : secret;
      values[field.slice(0, -3)] = read(name, recipe.kind === 'mtls' || field === 'privateKeyEnv');
    }
    return values;
  }
  if ('origin' in spec && !isPermittedKeyringOrigin(spec.origin, spec)) throw Error('INVALID_ORIGIN');
  switch (spec.kind) {
    case 'http': {
      const { caEnv = spec.caEnv, certEnv, keyEnv } = spec.tls ?? {};
      if (!!certEnv !== !!keyEnv) throw Error('MISSING_MTLS_CREDENTIALS');
      const ca = caEnv && value(caEnv, true);
      const tls = certEnv && keyEnv ? { ca, cert: value(certEnv, true), key: secret(keyEnv, true) } : undefined;
      const start = allSecrets.length;
      const readAuth = auth(spec.read);
      const readSecrets = new Set(allSecrets.slice(start));
      const writeStart = allSecrets.length;
      const writeAuth = auth(spec.write);
      if (allSecrets.slice(writeStart).some(s => readSecrets.has(s))) throw Error('CREDENTIAL_REUSE');
      return { ...spec, ...common, readAuth, writeAuth, ca, tls, secrets: fields(spec.secrets), canWrite: !!spec.write };
    }
    case 'git': {
      checkedPath(spec.apiPathPrefix);
      const readToken = spec.readTokenEnv && secret(spec.readTokenEnv);
      const writeToken = spec.writeTokenEnv && secret(spec.writeTokenEnv);
      if (readToken && readToken === writeToken) throw Error('CREDENTIAL_REUSE');
      return { ...spec, ...common, readToken, writeToken, canWrite: !!writeToken,
        webhookSecret: spec.webhookSecretEnv && secret(spec.webhookSecretEnv), ca: spec.caEnv && value(spec.caEnv, true) };
    }
    case 'ssh': {
      if (spec.requireHostKey && !spec.hostKey?.trim()) throw Error('HOST_KEY_REQUIRED');
      const a = spec.auth;
      return { ...spec, ...common, canWrite: spec.access === 'write', ...(a.kind === 'static-key' && {
        privateKey: secret(a.privateKeyEnv, true), passphrase: a.passphraseEnv && secret(a.passphraseEnv),
        username: a.usernameEnv && value(a.usernameEnv) }) };
    }
    case 'sql':
      return { ...spec, ...common, username: value(spec.readUserEnv), password: secret(spec.readPasswordEnv),
        ca: spec.sslCaEnv && value(spec.sslCaEnv, true), canWrite: false };
    case 'cli':
      return { ...spec, ...common, envSecrets: fields(spec.envSecrets), canWrite: spec.access === 'write' };
  }
}

export function resolveKeyring(raw: unknown, env: NodeJS.ProcessEnv, hooks: CarrierHooks = {}): KeyringRegistry {
  assertSafeJsonValue(raw);
  const config = keyringConfigSchema.safeParse(raw);
  if (!config.success) throw Error('INVALID_KEYRING');
  const services = new Map<string, ResolvedService>();
  for (const spec of config.data.services) {
    if (spec.id === 'plan') throw Error('RESERVED_SERVICE_ID');
    if (services.has(spec.id)) throw Error('DUPLICATE_SERVICE_ID');
    services.set(spec.id, resolve(spec, env, hooks));
  }
  for (const s of services.values()) {
    if (s.kind !== 'ssh' || s.auth.kind !== 'http-minted-ephemeral') continue;
    const issuer = services.get(s.auth.issuerServiceId);
    if (issuer?.kind !== 'http' || !issuer[s.auth.credentialClass]) throw Error('INVALID_ISSUER');
    checkedPath(s.auth.mintPath);
  }
  return services;
}

export function loadKeyringFromEnv(env: NodeJS.ProcessEnv, hooks: CarrierHooks = {}): KeyringRegistry {
  const { DETENT_KEYRING: inline, DETENT_KEYRING_FILE: path } = env;
  if (!inline && !path) return new Map();
  let raw: unknown;
  try { raw = inline ? parseSafeJson(inline) : parseYaml(readFile(path!), { maxAliasCount: 0 }); }
  catch { throw Error('INVALID_KEYRING'); }
  return resolveKeyring(raw, env, hooks);
}

const MINT_PLACEHOLDER_RE = /^\$?\{([\w.-]+)\}$/;

function extractMintParams(value: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(value)) for (const item of value) extractMintParams(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) extractMintParams(item, out);
  else if (typeof value === 'string') {
    const key = MINT_PLACEHOLDER_RE.exec(value)?.[1];
    if (key) out.add(key);
  }
  return [...out];
}

export function listServiceSummaries(keyring: KeyringRegistry, ceiling: Classification): ServiceSummary[] {
  const secrets = [...keyring.values()].flatMap(s => s.allSecrets);
  return [...keyring.values()].filter(s => s.kind !== 'plan').filter(s => visible(s.level, ceiling)).map(s => {
    const mintParams = s.kind === 'ssh' && s.auth.kind === 'http-minted-ephemeral'
      ? extractMintParams(s.auth.bodyTemplate) : [];
    return {
      id: s.id, kind: s.kind, level: s.level, canWrite: s.canWrite,
      ...('access' in s && { access: s.access }),
      ...(s.description && { description: redactSecretsOnly(s.description, secrets) }),
      ...('origin' in s && { origin: new URL(s.origin).origin }),
      ...('host' in s && { host: s.host }),
      ...('environment' in s && s.environment && { environment: s.environment }),
      ...(s.kind === 'git' && { provider: s.provider, apiPathPrefix: s.apiPathPrefix }),
      ...(s.kind === 'sql' && { database: s.database, dialect: s.dialect }),
      ...(mintParams.length > 0 && { requiredMintParams: mintParams }),
    };
  });
}

export class MissingMintParameterError extends Error {
  constructor(readonly params: readonly string[]) { super('INVALID_MINT_PARAMETER'); }
}

const isValidMintParam = (params: Record<string, unknown>, key: string) =>
  Object.hasOwn(params, key) && ['string', 'number', 'boolean'].includes(typeof params[key]);

// Only the host template chooses the issuer fields. Values never become URL or header fragments.
function mintBody(value: unknown, params: Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map(v => mintBody(v, params));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mintBody(v, params)]));
  if (typeof value !== 'string') return value;
  const key = MINT_PLACEHOLDER_RE.exec(value)?.[1];
  if (!key) return value;
  if (!isValidMintParam(params, key)) throw new MissingMintParameterError([key]);
  return params[key];
}

export async function mintEphemeralSshCredential(service: ResolvedService, issuerService: ResolvedService,
  mintParams: Record<string, unknown>, secrets: EphemeralSecretStore, timeoutMs: number,
  ephemeralSecrets?: string[]): Promise<EphemeralSecretHandle> {
  if (service.kind !== 'ssh' || service.auth.kind !== 'http-minted-ephemeral' ||
      issuerService.kind !== 'http' || service.auth.issuerServiceId !== issuerService.id) throw Error('INVALID_ISSUER');
  const a = service.auth;
  const missing = extractMintParams(a.bodyTemplate).filter(key => !isValidMintParam(mintParams, key));
  if (missing.length) throw new MissingMintParameterError(missing);
  const doc = await issueCredential(issuerService, a.mintPath, mintBody(a.bodyTemplate, mintParams), a.credentialClass, timeoutMs);
  const user = getJsonPointer(doc, a.usernamePath);
  const password = a.passwordPaths.map(p => getJsonPointer(doc, p)).find(v => typeof v === 'string' && v.trim());
  if ((typeof user !== 'string' && typeof user !== 'number') || !String(user).trim() || typeof password !== 'string')
    throw Error('MISSING_CREDENTIAL');
  const username = (a.usernamePrefix ?? '') + user;
  ephemeralSecrets?.push(password, username);
  const handle = secrets.issue({ issuerBinding: issuerService.id, consumerBinding: service.id, operationId: 'ssh',
    targetId: String(mintParams.targetHost ?? service.host), purpose: 'ssh-auth', ttlSeconds: a.maxTtlSeconds },
  { username, password });
  return handle;
}
