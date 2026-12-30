import { z } from 'zod';
import { canonical } from './canonical.ts';

export const EMPTY_REPO_REVISION = '0'.repeat(40);
export const DEFAULT_WORK_BRANCH_PREFIXES = ['detent/'] as const;
const DEFAULT_PROTECTED_BRANCHES = ['main', 'master', 'release/*', 'prod', 'production'] as const;
export const MAX_SELF_REPAIR_ATTEMPTS = 3;
export const PROPOSAL_ID_RE = /^D-[0-9A-F]{8}$/;
export const HEX_SHA256_RE = /^[a-f0-9]{64}$/;
export const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const classification = z.enum(['public', 'internal', 'confidential', 'restricted']);
export type Classification = z.infer<typeof classification>;

export function visible(level: Classification, ceiling: Classification): boolean {
  const levels = classification.options;
  return levels.indexOf(level) <= levels.indexOf(ceiling);
}

export function maxClassification(a: Classification, b: Classification): Classification {
  const levels = classification.options;
  return levels.indexOf(a) >= levels.indexOf(b) ? a : b;
}

export function ancestorScopes(resourceScope: string): string[] {
  const segments = resourceScope.split(':');
  const parents: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    const parent = segments.slice(0, i).join(':');
    if (parent) parents.push(parent);
  }
  return parents;
}

// Matches exact branch names or patterns with `*` wildcards (including `/`) in linear time.
export function matchesBranchPattern(pattern: string, branch: string): boolean {
  if (!pattern || !branch) return false;
  if (!pattern.includes('*')) return pattern === branch;
  const parts = pattern.split('*').filter((part, i, arr) => part !== '' || i === 0 || i === arr.length - 1);
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (first && !branch.startsWith(first)) return false;
  if (last && !branch.endsWith(last)) return false;
  let pos = first.length;
  const end = branch.length - last.length;
  if (parts.length > 1 && pos > end) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!part) continue;
    const idx = branch.indexOf(part, pos);
    if (idx < 0 || idx + part.length > end) return false;
    pos = idx + part.length;
  }
  return true;
}

const label = z.string().min(1).max(128);
const idString = z.string().regex(/^[\w.-]{1,128}$/);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const headerName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/);
const refString = z.string().min(1).max(200);
const branchPattern = z.string().regex(/^[a-zA-Z0-9._/*-]{1,200}$/).refine(value =>
  value !== 'HEAD' && !value.startsWith('-') && !value.includes('..') && !value.endsWith('.') &&
  value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock')),
'Invalid branch pattern; omit branch or use exact name / * wildcard (e.g. detent/* or *).',
);
const ownerId = z.string().trim().min(1).max(256);
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'host',
  'content-length', 'transfer-encoding', 'connection', 'te', 'trailer', 'upgrade',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-http-method-override', 'x-method-override', 'x-http-method',
]);

export const partitionSchema = z.strictObject({
  channel: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  permissionDomain: z.string().min(1).max(256),
  projectId: z.union([z.int().positive(), z.string().min(1).max(256)]),
  topic: z.string().min(1).max(512),
  threadScope: z.string().min(1).max(512),
  speakerId: z.string().min(1).max(256),
  audience: classification,
  internal: z.boolean(),
});
export type Partition = z.infer<typeof partitionSchema>;

const authRecipeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('bearer'), tokenEnv: envName }),
  z.strictObject({ kind: z.literal('header'), headerName, valueEnv: envName }),
  z.strictObject({
    kind: z.literal('headers'),
    headers: z.record(headerName, envName).refine(map => {
      const keys = Object.keys(map).map(k => k.toLowerCase());
      return keys.length > 0 && new Set(keys).size === keys.length &&
        !keys.some(k => FORBIDDEN_REQUEST_HEADERS.has(k));
    }),
  }),
  z.strictObject({ kind: z.literal('basic'), usernameEnv: envName, passwordEnv: envName }),
  z.strictObject({
    kind: z.literal('oauth2-client-credentials'),
    tokenUrl: z.string().min(1),
    clientIdEnv: envName,
    clientSecretEnv: envName,
    scope: z.string().optional(),
    authMethod: z.enum(['post', 'basic']).default('post').optional(),
    audience: z.string().min(1).optional(),
    extraParams: z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), z.string().max(512)).optional(),
  }),
  z.strictObject({
    kind: z.literal('oauth2-private-key-jwt'),
    tokenUrl: z.string().min(1),
    issuerEnv: envName,
    subjectEnv: envName.optional(),
    audience: z.string().min(1).optional(),
    privateKeyEnv: envName,
    keyIdEnv: envName.optional(),
    algorithm: z.enum(['RS256', 'ES256']).default('RS256'),
    scope: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal('sigv4'),
    accessKeyIdEnv: envName,
    secretAccessKeyEnv: envName,
    sessionTokenEnv: envName.optional(),
    region: idString,
    service: idString,
  }),
  z.strictObject({
    kind: z.literal('mtls'),
    certEnv: envName,
    keyEnv: envName,
    caEnv: envName.optional(),
  }),
  z.strictObject({
    kind: z.literal('http-signature-hmac-sha256'),
    keyIdEnv: envName,
    secretEnv: envName,
    headers: z.array(z.string().min(1)).nonempty().default(['(request-target)', 'accept', 'date']),
    accept: z.string().default('application/json'),
    staticHeaders: z.record(headerName, z.string()).optional(),
    headerName: headerName.default('Authorization'),
    format: z.string().default('Signature keyId="{keyId}",algorithm="hmac-sha256",headers="{headers}",signature="{signature}"'),
  }),
]);
export type AuthRecipe = z.infer<typeof authRecipeSchema>;

const httpServiceSpec = z.strictObject({
  kind: z.literal('http'),
  id: idString,
  environment: idString.optional(),
  origin: z.string().min(1),
  description: z.string().max(256).optional(),
  level: classification.default('internal'),
  read: authRecipeSchema.optional(),
  write: authRecipeSchema.optional(),
  caEnv: envName.optional(),
  tls: z.strictObject({ caEnv: envName.optional(), certEnv: envName.optional(), keyEnv: envName.optional() }).optional(),
  allowInsecureHttp: z.boolean().optional(),
  allowedInsecureHosts: z.array(z.string().min(1).max(255)).nonempty().optional(),
  allowRedirects: z.boolean().optional(),
  allowedRedirectOrigins: z.array(z.string().min(1)).nonempty().optional(),
  denyPathPrefixes: z.array(z.string().startsWith('/')).default([]),
  readPathPrefixes: z.array(z.string().regex(/^\/[\w~-][\w.~-]*(?:\/[\w~-][\w.~-]*)*$/)).optional(),
  defaultTimeoutMs: z.int().positive().max(600000).default(30000),
  maxResponseBytes: z.int().positive().max(64 * 1024 * 1024).default(2 * 1024 * 1024),
  preserveUnsafeIntegersAsStrings: z.boolean().optional(),
  secrets: z.record(idString, envName).optional(),
});

const gitServiceSpec = z.strictObject({
  kind: z.literal('git'),
  id: idString,
  provider: z.enum(['gitlab', 'github', 'generic']).default('gitlab'),
  origin: z.string().min(1),
  description: z.string().max(256).optional(),
  level: classification.default('internal'),
  apiPathPrefix: z.string().startsWith('/').default('/api/v4'),
  readTokenEnv: envName.optional(),
  writeTokenEnv: envName.optional(),
  webhookSecretEnv: envName.optional(),
  botId: z.string().min(1).max(128).optional(),
  protectedBranches: z.array(z.string().min(1).max(128)).default([...DEFAULT_PROTECTED_BRANCHES]),
  workBranchPrefixes: z.array(z.string().regex(/^[a-zA-Z0-9._/-]{1,40}\/$/)).default([...DEFAULT_WORK_BRANCH_PREFIXES]),
  caEnv: envName.optional(),
  allowInsecureHttp: z.boolean().optional(),
  allowedInsecureHosts: z.array(z.string().min(1).max(255)).nonempty().optional(),
});

const sshAuthSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('static-key'),
    privateKeyEnv: envName,
    passphraseEnv: envName.optional(),
    usernameEnv: envName.optional(),
  }),
  z.strictObject({
    kind: z.literal('http-minted-ephemeral'),
    issuerServiceId: idString,
    mintMethod: z.enum(['POST']).default('POST'),
    mintPath: z.string().startsWith('/'),
    credentialClass: z.enum(['read', 'write']).default('read'),
    bodyTemplate: z.record(z.string(), z.unknown()).default({}),
    usernamePath: z.string().startsWith('/'),
    usernamePrefix: z.string().max(32).optional(),
    passwordPaths: z.array(z.string().startsWith('/')).nonempty().default(['/value', '/password', '/token']),
    maxTtlSeconds: z.int().min(1).max(300).default(60),
  }),
]);

const sshServiceSpec = z.strictObject({
  kind: z.literal('ssh'),
  id: idString,
  environment: idString.optional(),
  host: z.string().min(1).max(255),
  port: z.int().min(1).max(65535).default(22),
  description: z.string().max(256).optional(),
  level: classification.default('confidential'),
  hostKey: z.string().optional(),
  requireHostKey: z.boolean().default(true),
  allowedHosts: z.array(z.string().min(1).max(255)).nonempty().optional(),
  usernamePattern: z.string().optional(),
  auth: sshAuthSchema,
  defaultTimeoutMs: z.int().positive().max(600000).default(30000),
  readCommands: z.array(z.string().trim().min(1).max(128)).optional(),
  readCommandPrefixes: z.array(z.string().min(1).max(128)).default([
    'uptime', 'df', 'du', 'free', 'ps', 'top -b', 'ss', 'netstat', 'ls', 'cat', 'head', 'tail',
    'grep', 'awk', 'stat', 'hostname', 'uname', 'whoami', 'id', 'systemctl status', 'systemctl is-active',
    'journalctl', 'docker ps', 'docker logs', 'kubectl get', 'kubectl describe', 'kubectl logs',
  ]),
});

const sqlServiceSpec = z.strictObject({
  kind: z.literal('sql'),
  id: idString,
  dialect: z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/).default('mysql'),
  host: z.string().min(1).max(255),
  port: z.int().min(1).max(65535).default(3306),
  database: z.string().min(1).max(128),
  description: z.string().max(256).optional(),
  level: classification.default('confidential'),
  readUserEnv: envName,
  readPasswordEnv: envName,
  sslCaEnv: envName.optional(),
  allowedInsecureHosts: z.array(z.string().min(1).max(255)).nonempty().optional(),
  requireTls: z.boolean().optional(),
  allowedSchemas: z.array(idString).nonempty().optional(),
  defaultTimeoutMs: z.int().positive().max(120000).default(15000),
  maxRows: z.int().positive().max(5000).default(500),
  maxBytes: z.int().positive().max(2 * 1024 * 1024).default(262144),
});

const flagName = z.string().regex(/^(?:-[a-zA-Z0-9]|--[a-zA-Z0-9][a-zA-Z0-9-]{0,62})$/);

const cliServiceSpec = z.strictObject({
  kind: z.literal('cli'),
  id: idString,
  environment: idString.optional(),
  binary: z.string().regex(/^\/[^\x00-\x1f\x7f\s]+$/),
  allowBundle: z.boolean().default(false),
  containerImage: z.string().regex(/^[a-zA-Z0-9][\w./:@-]{0,254}$/).optional(),
  containerNetwork: z.enum(['none', 'bridge', 'host']).default('bridge').optional(),
  containerReadOnly: z.boolean().default(false),
  dockerBin: z.string().regex(/^\/[^\x00-\x1f\x7f\s]+$/).optional(),
  description: z.string().max(256).optional(),
  level: classification.default('internal'),
  globalBooleanFlags: z.array(flagName).default([]),
  globalValueFlags: z.array(flagName).default([]),
  allowOutputFormatFlag: z.boolean().default(false),
  allowedSubcommands: z.array(z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/)).nonempty().optional(),
  readSubcommands: z.array(z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/)).default([
    'get', 'list', 'describe', 'status', 'version', 'diff', 'template', 'lint', 'check', 'plan', 'show',
  ]),
  envSecrets: z.record(idString, envName).optional(),
  staticEnv: z.record(envName, z.string().refine(v => !/[\0\r\n]/.test(v))).optional(),
  cwd: z.string().regex(/^\/[^\x00-\x1f\x7f]*$/).optional(),
  defaultTimeoutMs: z.int().positive().max(600000).default(30000),
  maxOutputBytes: z.int().positive().max(2 * 1024 * 1024).default(2 * 1024 * 1024),
});

const serviceSpecSchema = z.discriminatedUnion('kind', [
  httpServiceSpec, gitServiceSpec, sshServiceSpec, sqlServiceSpec, cliServiceSpec,
]);
export type ServiceSpec = z.infer<typeof serviceSpecSchema>;

export const keyringConfigSchema = z.strictObject({
  version: z.literal(1).default(1),
  services: z.array(serviceSpecSchema),
});

export interface ServiceSummary {
  readonly id: string;
  readonly kind: ServiceSpec['kind'];
  readonly level: Classification;
  readonly description?: string;
  readonly canWrite: boolean;
  readonly origin?: string;
  readonly host?: string;
  readonly database?: string;
  readonly dialect?: string;
  readonly environment?: string;
  readonly allowedSchemas?: readonly string[];
  readonly provider?: 'gitlab' | 'github' | 'generic';
  readonly apiPathPrefix?: string;
  readonly workBranchPrefixes?: readonly string[];
  readonly protectedBranches?: readonly string[];
  readonly readPathPrefixes?: readonly string[];
  readonly readCommands?: readonly string[];
  readonly readCommandPrefixes?: readonly string[];
  readonly readSubcommands?: readonly string[];
  readonly allowedSubcommands?: readonly string[];
  readonly globalBooleanFlags?: readonly string[];
  readonly globalValueFlags?: readonly string[];
}

export type RatchetTier = 'AUTO' | 'GATED' | 'DENY';
type GatewayCarrier = ServiceSpec['kind'] | 'plan';

const readbackPointer = z.string().startsWith('/').refine(p => !/~(?![01])/.test(p), 'Invalid JSON pointer escape');
const readbackFields = {
  carrier: z.enum(['http', 'git']),
  serviceId: idString,
  path: z.string().startsWith('/'),
  query: z.record(z.string(), z.string()).optional(),
};
const precheckSpecSchema = z.strictObject({
  ...readbackFields,
  jsonPointer: readbackPointer.optional(),
  expectedValue: z.unknown().optional(),
  expectedEtag: z.string().min(1).max(256).optional(),
});
export type PrecheckSpec = z.infer<typeof precheckSpecSchema>;

const reconcileSpecSchema = z.strictObject({
  ...readbackFields,
  matchPointer: readbackPointer.optional(),
  matchValue: z.unknown().optional(),
  successValues: z.array(z.unknown()).nonempty().optional(),
  failureValues: z.array(z.unknown()).nonempty().optional(),
  statusPointer: readbackPointer.optional(),
}).superRefine((spec, ctx) => {
  if (spec.successValues && spec.failureValues) {
    const success = new Set(spec.successValues.map(canonical));
    if (spec.failureValues.some(value => success.has(canonical(value))))
      ctx.addIssue({ code: 'custom', path: ['failureValues'], message: 'successValues and failureValues must be disjoint' });
  }
  if (spec.matchPointer && spec.matchValue === undefined)
    ctx.addIssue({ code: 'custom', path: ['matchValue'], message: 'matchPointer requires matchValue' });
  if (!spec.matchPointer && spec.matchValue !== undefined)
    ctx.addIssue({ code: 'custom', path: ['matchPointer'], message: 'matchValue requires matchPointer' });
  if (!spec.successValues && !spec.failureValues && (spec.statusPointer || !spec.matchPointer && spec.matchValue === undefined))
    ctx.addIssue({ code: 'custom', path: [spec.statusPointer ? 'statusPointer' : 'successValues'],
      message: 'Provide successValues or failureValues, or use a match pair alone' });
});
export type ReconcileSpec = z.infer<typeof reconcileSpecSchema>;

const gatewayHttpRequestSchema = z.strictObject({
  carrier: z.literal('http'),
  serviceId: idString,
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().startsWith('/'),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  contentType: z.string().min(1).max(128).optional(),
  multipart: z.array(z.strictObject({
    name: z.string().min(1).max(64),
    filename: z.string().min(1).max(255).optional(),
    contentType: z.string().min(1).max(128).optional(),
    value: z.string().optional(),
    base64: z.string().optional(),
  })).max(16).optional(),
  readOnly: z.boolean().optional(),
  responseMode: z.enum(['auto', 'json', 'text', 'tail', 'base64']).default('auto'),
});

const gitFileChangeSchema = z.strictObject({
  path: z.string().min(1).max(512),
  content: z.string().max(2 * 1024 * 1024).nullable(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  mode: z.enum(['100644', '100755']).optional(),
});

const gitWebhookEventsSchema = z.strictObject({
  push_events: z.boolean().optional(),
  issues_events: z.boolean().optional(),
  confidential_issues_events: z.boolean().optional(),
  merge_requests_events: z.boolean().optional(),
  tag_push_events: z.boolean().optional(),
  note_events: z.boolean().optional(),
  confidential_note_events: z.boolean().optional(),
  job_events: z.boolean().optional(),
  pipeline_events: z.boolean().optional(),
  wiki_page_events: z.boolean().optional(),
  deployment_events: z.boolean().optional(),
  feature_flag_events: z.boolean().optional(),
  releases_events: z.boolean().optional(),
  emoji_events: z.boolean().optional(),
  resource_access_token_events: z.boolean().optional(),
  vulnerability_events: z.boolean().optional(),
  subgroup_events: z.boolean().optional(),
  member_events: z.boolean().optional(),
});

const gatewayGitRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('api_get'),
    repo: z.union([z.int().positive(), z.string().min(1)]).optional(), path: z.string().startsWith('/'),
    query: z.record(z.string(), z.string()).optional(),
    responseMode: z.enum(['auto', 'json', 'text', 'base64']).default('auto').optional() }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('create_branch'), repo: z.union([z.int().positive(), z.string().min(1)]), branch: refString, ref: refString }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('push_files'), repo: z.union([z.int().positive(), z.string().min(1)]), branch: refString, baseSha: z.string().regex(COMMIT_SHA_RE), commitMessage: z.string().min(1).max(4000), changes: z.array(gitFileChangeSchema).min(1).max(512), force: z.boolean().default(false) }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('open_mr'), repo: z.union([z.int().positive(), z.string().min(1)]), sourceBranch: refString, targetBranch: refString, title: z.string().min(1).max(255), description: z.string().max(16384).default('') }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('update_mr'), repo: z.union([z.int().positive(), z.string().min(1)]), mrIid: z.int().positive(), title: z.string().min(1).max(255).optional(), description: z.string().max(16384).optional(), stateEvent: z.enum(['close', 'reopen']).optional() }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('merge_mr'), repo: z.union([z.int().positive(), z.string().min(1)]), mrIid: z.int().positive(), expectedSourceSha: z.string().regex(COMMIT_SHA_RE), expectedTargetSha: z.string().regex(COMMIT_SHA_RE).optional(), squash: z.boolean().optional(), removeSourceBranch: z.boolean().optional() }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('create_tag'), repo: z.union([z.int().positive(), z.string().min(1)]), tagName: refString, ref: refString, message: z.string().max(4000).optional() }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('create_release'), repo: z.union([z.int().positive(), z.string().min(1)]), tagName: refString, name: z.string().min(1).max(255).optional(), description: z.string().max(16384).default(''), ref: refString.optional() }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('trigger_pipeline'), repo: z.union([z.int().positive(), z.string().min(1)]), ref: refString, variables: z.record(z.string(), z.string()).optional() }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('retry_pipeline'), repo: z.union([z.int().positive(), z.string().min(1)]), pipelineId: z.int().positive(), ref: refString }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('configure_webhook'), repo: z.union([z.int().positive(), z.string().min(1)]), url: z.string().url(), events: gitWebhookEventsSchema.default({ issues_events: true, merge_requests_events: true, note_events: true, push_events: true, pipeline_events: true }) }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('create_project'), name: z.string().min(1).max(255), path: z.string().min(1).max(255).optional(), namespaceId: z.int().positive().optional(), defaultBranch: refString.default('main'), visibility: z.enum(['private', 'internal', 'public']).default('private') }),
  z.strictObject({ carrier: z.literal('git'), serviceId: idString, action: z.literal('delete_branch'), repo: z.union([z.int().positive(), z.string().min(1)]), branch: refString }),
]);

const gatewaySshRequestSchema = z.strictObject({
  carrier: z.literal('ssh'),
  serviceId: idString,
  targetHost: z.string().min(1).max(255).optional(),
  assetId: z.string().min(1).max(128).optional(),
  account: z.string().min(1).max(128).optional(),
  command: z.string().min(1).max(8192),
  stdin: z.string().max(262144).optional(),
  readOnly: z.boolean().optional(),
  mintParams: z.record(z.string(), z.unknown()).optional(),
});

const gatewaySqlRequestSchema = z.strictObject({
  carrier: z.literal('sql'),
  serviceId: idString,
  sql: z.string().min(1).max(65536),
  params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

const cliBundleFileSchema = z.strictObject({
  path: z.string().min(1).max(512),
  content: z.string().max(4 * 1024 * 1024),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  mode: z.enum(['100644', '100755']).optional(),
});

const gatewayCliRequestSchema = z.strictObject({
  carrier: z.literal('cli'),
  serviceId: idString,
  bundle: z.array(cliBundleFileSchema).min(1).max(256).optional(),
  args: z.array(z.string().max(4096)).max(64),
  env: z.record(z.string(), z.string()).optional(),
  stdin: z.string().max(262144).optional(),
  cwd: z.string().min(1).max(512).optional(),
  readOnly: z.boolean().optional(),
});

const gatewayPlanRequestSchema = z.strictObject({
  carrier: z.literal('plan'),
  serviceId: z.literal('plan'),
  plan: z.string().trim().min(1).max(65536)
    .refine(v => Buffer.byteLength(v, 'utf8') <= 65536, 'Plan exceeds 65536 UTF-8 bytes.'),
});

export const gatewayActionRequestSchema = z.union([
  gatewayPlanRequestSchema,
  gatewayHttpRequestSchema,
  gatewayGitRequestSchema,
  gatewaySshRequestSchema,
  gatewaySqlRequestSchema,
  gatewayCliRequestSchema,
]);
export type GatewayActionRequest = z.infer<typeof gatewayActionRequestSchema>;

export const gatewayCallMetaSchema = z.strictObject({
  summary: z.string().min(1).max(512).optional(),
  precheck: precheckSpecSchema.optional(),
  reconcile: reconcileSpecSchema.optional(),
  rollbackHint: z.string().max(512).optional(),
  project: z.string().min(1).max(128).optional(),
  environment: z.string().min(1).max(128).optional(),
  targetScope: z.string().min(1).max(256).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type GatewayCallMeta = z.infer<typeof gatewayCallMetaSchema>;

export interface ActionProposal {
  readonly id: string;
  readonly owner: Partition;
  readonly sessionId?: string;
  readonly project: string;
  readonly environment?: string;
  readonly resourceScope: string;
  readonly effectId: string;
  readonly requestDigest: string;
  readonly policyDigest: string;
  readonly protectionEpoch: number;
  readonly carrier: GatewayCarrier;
  readonly serviceId: string;
  readonly summary: string;
  readonly frozenRequest: GatewayActionRequest;
  readonly precheck?: PrecheckSpec;
  readonly reconcile?: ReconcileSpec;
  readonly baselineVersion?: string;
  readonly baselineDigest?: string;
  readonly rollbackHint?: string;
  readonly unknowns: string;
  readonly minApprovers: number;
  readonly eligibleApprovers: readonly string[];
  readonly autoApproveEligible: boolean;
  readonly autoApproveRuleId?: string;
  readonly level: Classification;
  readonly expiresAt: string;
  readonly createdAt: string;
}

type ExecutionStatus = 'waiting' | 'stale' | 'failed' | 'unknown' | 'partial' | 'confirmed';

export interface ExecutionReceipt {
  readonly proposalId: string;
  readonly effectId: string;
  readonly requestDigest: string;
  readonly status: ExecutionStatus;
  readonly appliedCount: number;
  readonly totalCount: number;
  readonly httpStatus?: number;
  readonly exitCode?: number;
  readonly output?: unknown;
  readonly outputDigest?: string;
  readonly summary: string;
  readonly executedAt: string;
  readonly ledgerSeq?: number;
  readonly signature?: string;
}

export interface GatewayIssue {
  readonly path: string;
  readonly code: string;
  readonly message?: string;
  readonly expectedCarrier?: GatewayCarrier;
  readonly providedCarrier?: GatewayCarrier;
  readonly status?: number;
}

function flattenUnionIssues(issues: readonly z.core.$ZodIssue[], prefix: readonly PropertyKey[] = []): {
  path: readonly PropertyKey[]; code: string; message: string;
}[] {
  const isDiscMismatch = (sub: z.core.$ZodIssue) => sub.path.length === 1 && sub.path[0] === 'carrier' &&
    (sub.code === 'invalid_value' || sub.code === 'invalid_type');
  const isMissingAction = (branch: readonly z.core.$ZodIssue[]) => branch.some(sub =>
    sub.code === 'invalid_union' && 'note' in sub && sub.path.length === 1 && sub.path[0] === 'action');
  const out: { path: readonly PropertyKey[]; code: string; message: string }[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_union' && Array.isArray(issue.errors)) {
      const carrierMatched = issue.errors.filter(branch => branch.length > 0 && !branch.some(isDiscMismatch));
      const matching = carrierMatched.length === 1 && !isMissingAction(carrierMatched[0])
        ? carrierMatched
        : carrierMatched.filter(branch => !isMissingAction(branch));
      if (matching.length === 1) {
        out.push(...flattenUnionIssues(matching[0], path));
        continue;
      }
    }
    out.push({ path, code: issue.code,
      message: issue.code === 'unrecognized_keys' ? 'Unexpected field' : issue.message });
  }
  return out;
}

// Stop before arbitrary map keys. Zod's default messages can include caller-supplied keys.
export function gatewayIssues(error: z.ZodError, root?: 'request' | 'meta'): GatewayIssue[] {
  return flattenUnionIssues(error.issues, root ? [root] : []).slice(0, 8).map(issue => {
    const depth = issue.path[0] === 'meta' && (issue.path[1] === 'precheck' || issue.path[1] === 'reconcile') ? 3 : 2;
    return { path: issue.path.slice(0, depth).join('.'), code: issue.code, message: issue.message };
  });
}

export type GatewayDispatchResult =
  | {
      readonly outcome: 'executed';
      readonly tier: 'AUTO';
      readonly status: number;
      readonly headers?: Record<string, string>;
      readonly data: unknown;
      readonly truncated?: boolean;
      readonly observedAt: string;
      readonly taintLevel: Classification;
      readonly read?: boolean;
    }
  | {
      readonly outcome: 'gated';
      readonly tier: 'GATED';
      readonly proposal: ActionProposal;
      readonly autoApproved?: boolean;
      readonly receipt?: ExecutionReceipt;
    }
  | {
      readonly outcome: 'denied';
      readonly issues?: readonly GatewayIssue[];
      readonly tier: 'DENY';
      readonly reason: string;
    };

export interface SessionReadMark {
  readonly sessionId: string;
  readonly lastReadAt: string;
  readonly maxTaintLevel: Classification;
  readonly readCount: number;
  readonly lastConfirmedMutationAt?: string;
  readonly lastConfirmedProposalId?: string;
  readonly pendingProposalIds?: readonly string[];
}

export interface ApprovalLocation {
  readonly projectId: number | string;
  readonly topic: { readonly kind: string; readonly iid: number | string };
}

export interface ApprovalThread {
  readonly id: string;
  readonly root: number;
  readonly boundAt: number;
  readonly approvalLocation?: ApprovalLocation;
}

export interface ApprovalVote {
  readonly approver: string;
  readonly source: string;
  readonly authorizedAt: number;
  readonly policyRef?: string;
  readonly approvalNoteRef?: string;
}

interface ApprovalChallenge {
  readonly proposal: ActionProposal;
  readonly thread: ApprovalThread;
  readonly source: string;
  readonly mode?: 'redelivery';
  readonly challengeDigest: string;
  readonly assurance?: string;
  readonly audienceId?: string;
}

interface VerifiedApproval {
  readonly challengeDigest: string;
  readonly approverId: string;
  readonly approved: boolean;
  readonly assurance?: string;
  readonly audienceId?: string;
}

export interface ApprovalSourceVerifier {
  verify(challenge: ApprovalChallenge): Promise<VerifiedApproval>;
}

export type Authority = (
  proposal: ActionProposal,
  thread: ApprovalThread,
  source: string,
  mode?: 'redelivery',
) => Promise<string>;

export type VoteOutcome = { approvedCount: number; requiredCount: number } & (
  | { ready: false }
  | { ready: true; grantId: string }
);

const hubNotifyTargetSchema = z.strictObject({
  issueIid: z.int().positive().optional(),
  mrIid: z.int().positive().optional(),
  imThreadId: z.string().min(1).max(256).optional(),
}).refine(v => Number(v.issueIid !== undefined) + Number(v.mrIid !== undefined) + Number(v.imThreadId !== undefined) === 1);

const hubWakeupSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('gitlab_push'),
    notifyTarget: hubNotifyTargetSchema.optional(),
    id: idString,
    project: idString,
    repo: z.union([z.int().positive(), z.string().min(1)]),
    branch: branchPattern.describe('Exact Git branch name or * wildcard pattern (e.g. dev, detent/*, or *).'),
    prompt: z.string().max(4096).optional(),
    audience: classification.default('internal'),
  }),
  z.strictObject({
    kind: z.literal('gitlab_pipeline'),
    notifyTarget: hubNotifyTargetSchema.optional(),
    id: idString,
    project: idString,
    repo: z.union([z.int().positive(), z.string().min(1)]),
    branch: branchPattern.optional().describe('Exact Git branch name or * wildcard pattern (e.g. detent/* or *). Omit to match all branches.'),
    statuses: z.array(z.enum(['failed', 'success', 'canceled'])).nonempty().default(['failed']),
    prompt: z.string().max(4096).optional(),
    audience: classification.default('internal'),
  }),
  z.strictObject({
    kind: z.literal('webhook'),
    notifyTarget: hubNotifyTargetSchema.optional(),
    id: idString,
    source: idString,
    project: idString.optional(),
    prompt: z.string().max(4096).optional(),
    audience: classification.default('internal'),
  }),
  z.strictObject({
    kind: z.literal('schedule'),
    notifyTarget: hubNotifyTargetSchema.optional(),
    id: idString,
    cron: z.string().trim().min(1).max(128),
    timezone: z.string().min(1).max(64).optional(),
    project: idString.optional(),
    prompt: z.string().trim().min(1).max(4096),
    audience: classification.default('internal'),
    enabled: z.boolean().default(true),
  }),
]);
export type HubWakeupSpec = z.infer<typeof hubWakeupSchema>;

const hubAutoApproveSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('gitlab_mr_merge'),
    id: idString,
    project: idString,
    repo: z.union([z.int().positive(), z.string().min(1)]),
    sourceBranch: refString,
    targetBranch: refString,
    requireGreenPipeline: z.boolean().default(true),
    requiredJobs: z.array(z.string().min(1).max(255)).optional(),
    allowedPaths: z.array(z.string().min(1).max(256)).optional(),
  }),
  z.strictObject({
    kind: z.literal('http_rule'),
    id: idString,
    project: idString,
    serviceId: idString,
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
    pathPrefix: z.string().startsWith('/'),
    requirePrecheck: z.boolean().default(true),
  }),
]);
export type HubAutoApproveRule = z.infer<typeof hubAutoApproveSchema>;

const hubProjectSchema = z.strictObject({
  owners: z.array(ownerId).nonempty(),
  minApprovers: z.int().min(1).max(10).default(1),
  audience: classification.default('internal'),
  repos: z.array(z.union([z.int().positive(), z.string().min(1).max(256)])).default([]),
  environments: z.record(idString, z.strictObject({
    owners: z.array(ownerId).nonempty(),
    minApprovers: z.int().min(1).max(10).default(1),
  })).default({}),
  labImage: z.string().min(1).max(255).optional(),
  labResources: z.strictObject({
    cpus: z.number().positive().max(32),
    memoryMb: z.int().min(256).max(65536),
    pidsLimit: z.int().min(64).max(8192),
  }).optional(),
  maxWatchTimeoutSeconds: z.int().min(60).max(86400).optional(),
});

export const hubGovernanceSchema = z.strictObject({
  version: z.literal(1).default(1),
  rootOwners: z.array(ownerId).nonempty().optional(),
  projects: z.record(idString, hubProjectSchema).default({}),
  wakeups: z.array(hubWakeupSchema).default([]),
  autoApprove: z.array(hubAutoApproveSchema).default([]),
});
export type HubGovernance = z.infer<typeof hubGovernanceSchema>;

export interface HubSnapshot {
  readonly revision: string;
  readonly isBootstrap: boolean;
  readonly rootOwners: readonly string[];
  readonly governance: HubGovernance;
  readonly repoPath?: string;
  readonly fileCount: number;
}

interface HubInfo {
  readonly revision: string;
  readonly isBootstrap: boolean;
  readonly projectIds: readonly string[];
  readonly rootOwners: readonly string[];
}

export const watchSpecSchema = z.strictObject({
  kind: z.enum(['gitlab_pipeline', 'gitlab_mr', 'http_poll', 'timer']),
  serviceId: idString.optional(),
  projectId: z.union([z.int().positive(), z.string().min(1).max(256)]).optional(),
  repo: z.union([z.int().positive(), z.string().min(1).max(256)]).optional(),
  targetId: z.string().min(1).max(256),
  targetKind: z.enum(['pipeline_id', 'ref', 'sha']).optional(),
  targetSha: z.string().regex(COMMIT_SHA_RE).optional(),
  path: z.string().startsWith('/').optional(),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  statusPath: z.string().startsWith('/').optional(),
  terminalStatuses: z.array(z.string().min(1).max(64)).nonempty().optional(),
  expectedValue: z.unknown().optional(),
  timeoutSeconds: z.int().positive().max(2592000).optional(),
  waitSeconds: z.int().min(0).max(120).optional(),
  barrier: z.strictObject({ groupId: label, mode: z.enum(['all', 'any']) }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type WatchSpec = z.infer<typeof watchSpecSchema>;

export type WakeupKind = 'WEBHOOK' | 'WATCH_MATCH' | 'OVERDUE_POLL' | 'APPROVAL_SETTLED' | 'PIPELINE_FAILED';

export interface WakeupPayload {
  readonly approvedPlanId?: string;
  readonly source: string;
  readonly summary: string;
  readonly eventKind?: string;
  readonly projectId?: string | number;
  readonly topic?: string | { readonly kind: 'issue' | 'mr'; readonly iid: number };
  readonly branch?: string;
  readonly sha?: string;
  readonly proposalId?: string;
  readonly receipt?: ExecutionReceipt;
  readonly rejection?: {
    readonly proposalId: string;
    readonly rejectedBy: string;
    readonly reason?: string;
    readonly rejectedAt: string;
  };
  readonly data?: unknown;
}

type Maybe<T> = T | Promise<T>;

export interface GatewayService {
  hubInfo(): Maybe<HubInfo | undefined>;
  listServices(owner: Partition): Maybe<readonly ServiceSummary[]>;
  dispatch(
    owner: Partition,
    sessionId: string,
    request: GatewayActionRequest,
    meta?: GatewayCallMeta,
  ): Maybe<GatewayDispatchResult>;
  sessionReadMark(sessionId: string): Maybe<SessionReadMark | undefined>;
  proposal(id: string): Maybe<ActionProposal>;
  bind(
    id: string,
    owner: Partition,
    threadId: string,
    rootNoteId: number,
    approvalLocation?: ApprovalLocation,
  ): Maybe<void>;
  thread(id: string): Maybe<ApprovalThread | undefined>;
  bound(id: string): Maybe<boolean>;
  voted(id: string): Maybe<boolean>;
  votes(id: string): Maybe<readonly ApprovalVote[]>;
  rejectVote(id: string, approver: string, reason?: string): Maybe<void>;
  authorizeVote(id: string, source: string): Maybe<VoteOutcome>;
  authorizeByPolicy(id: string, ruleId: string): Maybe<string>;
  authorizeAutoReview(id: string, reviewer: string): Maybe<string>;
  commit(id: string, grantId: string): Maybe<ExecutionReceipt>;
  receipt(id: string): Maybe<ExecutionReceipt | undefined>;
  reconcile(effectId: string): Maybe<ExecutionReceipt>;
}
