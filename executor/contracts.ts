import { z } from 'zod';
import { canonical } from './canonical.ts';

export const EMPTY_REPO_REVISION = '0'.repeat(40);
export const MAX_SELF_REPAIR_ATTEMPTS = 3;
// Leave room for the longest seal suffix in VARBINARY(128). IDs are case-sensitive path segments.
export const PROPOSAL_ID_RE = /^[\w:-][\w.:-]{0,118}$/;
export const HEX_SHA256_RE = /^[a-f0-9]{64}$/;
export const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const classification = z.enum(['public', 'internal', 'confidential', 'restricted']);
export type Classification = z.infer<typeof classification>;

export function visible(level: Classification, ceiling: Classification): boolean {
  const levels = classification.options;
  return levels.indexOf(level) <= levels.indexOf(ceiling);
}

export function maxClassification(a: Classification, b: Classification): Classification {
  return visible(b, a) ? a : b;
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
  const parts = pattern.split('*');
  const first = parts.shift()!, last = parts.pop()!;
  if (!branch.startsWith(first) || !branch.endsWith(last)) return false;
  let pos = first.length;
  for (const part of parts) {
    if (!part) continue;
    const index = branch.indexOf(part, pos);
    if (index < 0) return false;
    pos = index + part.length;
  }
  return pos <= branch.length - last.length;
}

const nonempty = z.string().min(1);
const positive = z.int().positive();
const text512 = nonempty.max(512);
const identifier = nonempty.max(256);
const text255 = nonempty.max(255);
const label = nonempty.max(128);
const slashPath = z.string().startsWith('/');
const stringMap = z.record(z.string(), z.string());
const commitSha = z.string().regex(COMMIT_SHA_RE);
const port = z.int().min(1).max(65535);
const executable = z.string().regex(/^\/[^\x00-\x1f\x7f\s]+$/);
const access = z.enum(['read', 'write']).default('write');
const defaultTimeoutMs = positive.max(600000).default(30000);
const repoId = z.union([positive, nonempty]);
const projectId = z.union([positive, identifier]);
const idString = z.string().regex(/^[\w.-]{1,128}$/);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const headerName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/);
const refString = nonempty.max(200);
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
  channel: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), permissionDomain: identifier, projectId,
  topic: text512, threadScope: text512, speakerId: identifier, audience: classification, internal: z.boolean(),
});
export type Partition = z.infer<typeof partitionSchema>;

const oauthFields = { tokenUrl: nonempty, scope: z.string().optional(), audience: nonempty.optional() };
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
    kind: z.literal('oauth2-client-credentials'), ...oauthFields, clientIdEnv: envName,
    clientSecretEnv: envName, authMethod: z.enum(['post', 'basic']).default('post').optional(),
    extraParams: z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), z.string().max(512)).optional(),
  }),
  z.strictObject({
    kind: z.literal('oauth2-private-key-jwt'), ...oauthFields, issuerEnv: envName,
    subjectEnv: envName.optional(), privateKeyEnv: envName, keyIdEnv: envName.optional(),
    algorithm: z.enum(['RS256', 'ES256']).default('RS256'),
  }),
  z.strictObject({
    kind: z.literal('sigv4'), accessKeyIdEnv: envName, secretAccessKeyEnv: envName,
    sessionTokenEnv: envName.optional(), region: idString, service: idString,
  }),
  z.strictObject({
    kind: z.literal('mtls'), certEnv: envName, keyEnv: envName, caEnv: envName.optional(),
  }),
  z.strictObject({
    kind: z.literal('http-signature-hmac-sha256'), keyIdEnv: envName, secretEnv: envName,
    headers: z.array(nonempty).nonempty().default(['(request-target)', 'accept', 'date']),
    accept: z.string().default('application/json'), staticHeaders: z.record(headerName, z.string()).optional(),
    headerName: headerName.default('Authorization'),
    format: z.string().default('Signature keyId="{keyId}",algorithm="hmac-sha256",headers="{headers}",signature="{signature}"'),
  }),
]);
export type AuthRecipe = z.infer<typeof authRecipeSchema>;

const serviceFields = { id: idString, description: z.string().max(256).optional(), level: classification.default('internal') };
const hostFields = { ...serviceFields, host: text255, level: classification.default('confidential') };

const httpServiceSpec = z.strictObject({
  kind: z.literal('http'), ...serviceFields, environment: idString.optional(), origin: nonempty,
  read: authRecipeSchema.optional(), write: authRecipeSchema.optional(), caEnv: envName.optional(),
  tls: z.strictObject({ caEnv: envName.optional(), certEnv: envName.optional(), keyEnv: envName.optional() }).optional(),
  allowInsecureHttp: z.boolean().optional(), insecureSkipVerify: z.boolean().optional(),
  allowRedirects: z.boolean().optional(), defaultTimeoutMs,
  maxResponseBytes: positive.max(64 * 1024 * 1024).default(2 * 1024 * 1024),
  preserveUnsafeIntegersAsStrings: z.boolean().optional(), secrets: z.record(idString, envName).optional(),
});

const gitServiceSpec = z.strictObject({
  kind: z.literal('git'), ...serviceFields,
  provider: z.enum(['gitlab', 'github', 'generic']).default('gitlab'), origin: nonempty,
  apiPathPrefix: slashPath.default('/api/v4'), readTokenEnv: envName.optional(),
  writeTokenEnv: envName.optional(), webhookSecretEnv: envName.optional(), botId: label.optional(),
  caEnv: envName.optional(), allowInsecureHttp: z.boolean().optional(),
});

const sshAuthSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('static-key'), privateKeyEnv: envName, passphraseEnv: envName.optional(),
    usernameEnv: envName.optional(),
  }),
  z.strictObject({
    kind: z.literal('http-minted-ephemeral'), issuerServiceId: idString,
    mintMethod: z.enum(['POST']).default('POST'), mintPath: slashPath,
    credentialClass: z.enum(['read', 'write']).default('read'),
    bodyTemplate: z.record(z.string(), z.unknown()).default({}), usernamePath: slashPath,
    usernamePrefix: z.string().max(32).optional(),
    passwordPaths: z.array(slashPath).nonempty().default(['/value', '/password', '/token']),
    maxTtlSeconds: z.int().min(1).max(300).default(60),
  }),
]);

const sshServiceSpec = z.strictObject({
  kind: z.literal('ssh'), ...hostFields, environment: idString.optional(), port: port.default(22), access,
  hostKey: z.string().optional(), requireHostKey: z.boolean().default(false), auth: sshAuthSchema,
  defaultTimeoutMs,
});

const sqlServiceSpec = z.strictObject({
  kind: z.literal('sql'), ...hostFields, dialect: z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/).default('mysql'),
  port: port.default(3306), database: label, readUserEnv: envName, readPasswordEnv: envName,
  sslCaEnv: envName.optional(), requireTls: z.boolean().optional(),
  defaultTimeoutMs: positive.max(120000).default(15000), maxRows: positive.max(5000).default(500),
  maxBytes: positive.max(2 * 1024 * 1024).default(262144),
});

const cliServiceSpec = z.strictObject({
  kind: z.literal('cli'), ...serviceFields, environment: idString.optional(), binary: executable,
  allowBundle: z.boolean().default(false),
  containerImage: z.string().regex(/^[a-zA-Z0-9][\w./:@-]{0,254}$/).optional(),
  containerNetwork: z.enum(['none', 'bridge', 'host']).default('bridge').optional(),
  containerReadOnly: z.boolean().default(false), dockerBin: executable.optional(), access,
  envSecrets: z.record(idString, envName).optional(),
  staticEnv: z.record(envName, z.string().refine(v => !/[\0\r\n]/.test(v))).optional(),
  cwd: z.string().regex(/^\/[^\x00-\x1f\x7f]*$/).optional(), defaultTimeoutMs,
  maxOutputBytes: positive.max(2 * 1024 * 1024).default(2 * 1024 * 1024),
});

const serviceSpecSchema = z.discriminatedUnion('kind', [
  httpServiceSpec, gitServiceSpec, sshServiceSpec, sqlServiceSpec, cliServiceSpec,
]);
export type ServiceSpec = z.infer<typeof serviceSpecSchema>;

export const keyringConfigSchema = z.strictObject({
  version: z.literal(1).default(1), services: z.array(serviceSpecSchema),
});

export interface ServiceSummary {
  readonly id: string; readonly kind: ServiceSpec['kind']; readonly level: Classification;
  readonly description?: string; readonly canWrite: boolean; readonly access?: 'read' | 'write';
  readonly globalBooleanFlags?: readonly string[]; readonly globalValueFlags?: readonly string[];
  readonly origin?: string; readonly host?: string; readonly database?: string; readonly dialect?: string;
  readonly environment?: string; readonly provider?: 'gitlab' | 'github' | 'generic';
  readonly apiPathPrefix?: string;
}

export type RatchetTier = 'AUTO' | 'GATED' | 'DENY';
type GatewayCarrier = ServiceSpec['kind'] | 'plan';

const readbackPointer = slashPath.refine(p => !/~(?![01])/.test(p), 'Invalid JSON pointer escape');
const readbackFields = {
  carrier: z.enum(['http', 'git']), serviceId: idString, path: slashPath, query: stringMap.optional(),
};
const precheckSpecSchema = z.strictObject({
  ...readbackFields, jsonPointer: readbackPointer.optional(), expectedValue: z.unknown().optional(),
  expectedEtag: identifier.optional(),
});
type PrecheckSpec = z.infer<typeof precheckSpecSchema>;

const reconcileSpecSchema = z.strictObject({
  ...readbackFields, matchPointer: readbackPointer.optional(), matchValue: z.unknown().optional(),
  successValues: z.array(z.unknown()).nonempty().optional(),
  failureValues: z.array(z.unknown()).nonempty().optional(), statusPointer: readbackPointer.optional(),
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
  carrier: z.literal('http'), serviceId: idString,
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']), path: slashPath,
  query: stringMap.optional(), headers: stringMap.optional(), body: z.unknown().optional(),
  contentType: label.optional(),
  multipart: z.array(z.strictObject({
    name: nonempty.max(64), filename: text255.optional(), contentType: label.optional(),
    value: z.string().optional(), base64: z.string().optional(),
  })).max(16).optional(),
  readOnly: z.boolean().optional(),
  responseMode: z.enum(['auto', 'json', 'text', 'tail', 'base64']).default('auto'),
});

const fileFields = {
  path: text512, encoding: z.enum(['utf8', 'base64']).default('utf8'), mode: z.enum(['100644', '100755']).optional(),
};
const gitFileChangeSchema = z.strictObject({ ...fileFields, content: z.string().max(2 * 1024 * 1024).nullable() });

const gitWebhookEventsSchema = z.record(z.string(), z.boolean());
const gitRequest = { carrier: z.literal('git'), serviceId: idString };
const repoRequest = { ...gitRequest, repo: repoId };

const gatewayGitRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...gitRequest, action: z.literal('api_get'),
    repo: repoId.optional(), path: slashPath, query: stringMap.optional(),
    responseMode: z.enum(['auto', 'json', 'text', 'base64']).default('auto').optional() }),
  z.strictObject({ ...repoRequest, action: z.literal('create_branch'), branch: refString, ref: refString }),
  z.strictObject({ ...repoRequest, action: z.literal('push_files'),
    branch: refString, baseSha: commitSha, commitMessage: nonempty.max(4000), changes: z.array(gitFileChangeSchema).min(1).max(512), force: z.boolean().default(false) }),
  z.strictObject({ ...repoRequest, action: z.literal('open_mr'),
    sourceBranch: refString, targetBranch: refString, title: text255, description: z.string().max(16384).default('') }),
  z.strictObject({ ...repoRequest, action: z.literal('update_mr'),
    mrIid: positive, title: text255.optional(), description: z.string().max(16384).optional(), stateEvent: z.enum(['close', 'reopen']).optional() }),
  z.strictObject({ ...repoRequest, action: z.literal('merge_mr'),
    mrIid: positive, expectedSourceSha: commitSha, expectedTargetSha: commitSha.optional(), squash: z.boolean().optional(), removeSourceBranch: z.boolean().optional() }),
  z.strictObject({ ...repoRequest, action: z.literal('create_tag'),
    tagName: refString, ref: refString, message: z.string().max(4000).optional() }),
  z.strictObject({ ...repoRequest, action: z.literal('create_release'),
    tagName: refString, name: text255.optional(), description: z.string().max(16384).default(''), ref: refString.optional() }),
  z.strictObject({ ...repoRequest, action: z.literal('trigger_pipeline'), ref: refString, variables: stringMap.optional() }),
  z.strictObject({ ...repoRequest, action: z.literal('retry_pipeline'), pipelineId: positive, ref: refString }),
  z.strictObject({ ...repoRequest, action: z.literal('configure_webhook'),
    url: z.string().url(), events: gitWebhookEventsSchema.default({ issues_events: true, merge_requests_events: true, note_events: true, push_events: true, pipeline_events: true }) }),
  z.strictObject({ ...gitRequest, action: z.literal('create_project'),
    name: text255, path: text255.optional(), namespaceId: positive.optional(), defaultBranch: refString.default('main'), visibility: z.enum(['private', 'internal', 'public']).default('private') }),
  z.strictObject({ ...repoRequest, action: z.literal('delete_branch'), branch: refString }),
]);

const commandFields = { serviceId: idString, stdin: z.string().max(262144).optional(), readOnly: z.boolean().optional() };
const gatewaySshRequestSchema = z.strictObject({
  carrier: z.literal('ssh'), ...commandFields, targetHost: text255.optional(), assetId: label.optional(),
  account: label.optional(), command: nonempty.max(8192),
  mintParams: z.record(z.string(), z.unknown()).optional(),
});

const gatewaySqlRequestSchema = z.strictObject({
  carrier: z.literal('sql'), serviceId: idString, sql: nonempty.max(65536),
  params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

const cliBundleFileSchema = z.strictObject({ ...fileFields, content: z.string().max(4 * 1024 * 1024) });

const gatewayCliRequestSchema = z.strictObject({
  carrier: z.literal('cli'), ...commandFields, bundle: z.array(cliBundleFileSchema).min(1).max(256).optional(),
  args: z.array(z.string().max(4096)).max(64), env: stringMap.optional(), cwd: text512.optional(),
});

const gatewayPlanRequestSchema = z.strictObject({
  carrier: z.literal('plan'), serviceId: z.literal('plan'),
  plan: z.string().trim().min(1).max(65536)
    .refine(v => Buffer.byteLength(v, 'utf8') <= 65536, 'Plan exceeds 65536 UTF-8 bytes.'),
});

export const gatewayActionRequestSchema = z.union([
  gatewayPlanRequestSchema, gatewayHttpRequestSchema, gatewayGitRequestSchema, gatewaySshRequestSchema,
  gatewaySqlRequestSchema, gatewayCliRequestSchema,
]);
export type GatewayActionRequest = z.infer<typeof gatewayActionRequestSchema>;

export const gatewayCallMetaSchema = z.strictObject({
  summary: text512.optional(), precheck: precheckSpecSchema.optional(),
  reconcile: reconcileSpecSchema.optional(), rollbackHint: z.string().max(512).optional(),
  project: label.optional(), environment: label.optional(), targetScope: identifier.optional(),
  idempotencyKey: label.optional(),
});
export type GatewayCallMeta = z.infer<typeof gatewayCallMetaSchema>;

export interface ActionProposal {
  readonly id: string; readonly owner: Partition; readonly sessionId?: string; readonly project: string;
  readonly environment?: string; readonly resourceScope: string; readonly effectId: string;
  readonly requestDigest: string; readonly policyDigest: string; readonly protectionEpoch: number;
  readonly carrier: GatewayCarrier; readonly serviceId: string; readonly summary: string;
  readonly frozenRequest: GatewayActionRequest; readonly precheck?: PrecheckSpec;
  readonly reconcile?: ReconcileSpec; readonly baselineVersion?: string; readonly baselineDigest?: string;
  readonly rollbackHint?: string; readonly unknowns: string; readonly minApprovers: number;
  readonly eligibleApprovers: readonly string[]; readonly autoApproveEligible: boolean;
  readonly autoApproveRuleId?: string; readonly level: Classification; readonly expiresAt: string;
  readonly createdAt: string;
}

type ExecutionStatus = 'waiting' | 'stale' | 'failed' | 'unknown' | 'partial' | 'confirmed';

export interface ExecutionReceipt {
  readonly proposalId: string; readonly effectId: string; readonly requestDigest: string;
  readonly status: ExecutionStatus; readonly appliedCount: number; readonly totalCount: number;
  readonly httpStatus?: number; readonly exitCode?: number; readonly output?: unknown;
  readonly outputDigest?: string; readonly summary: string; readonly executedAt: string;
  readonly ledgerSeq?: number; readonly signature?: string;
}

export interface GatewayIssue {
  readonly path: string; readonly code: string; readonly message?: string;
  readonly expectedCarrier?: GatewayCarrier; readonly providedCarrier?: GatewayCarrier;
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
      const matching = issue.errors.filter(branch => branch.length && !branch.some(isDiscMismatch) && !isMissingAction(branch));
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
      readonly outcome: 'executed'; readonly tier: 'AUTO'; readonly status: number;
      readonly headers?: Record<string, string>; readonly data: unknown; readonly truncated?: boolean;
      readonly observedAt: string; readonly taintLevel: Classification; readonly read?: boolean;
    }
  | {
      readonly outcome: 'gated'; readonly tier: 'GATED'; readonly proposal: ActionProposal;
      readonly autoApproved?: boolean; readonly receipt?: ExecutionReceipt;
    }
  | {
      readonly outcome: 'denied'; readonly issues?: readonly GatewayIssue[]; readonly tier: 'DENY';
      readonly reason: string;
    };

export interface SessionReadMark {
  readonly sessionId: string; readonly lastReadAt: string; readonly maxTaintLevel: Classification;
  readonly readCount: number; readonly lastConfirmedMutationAt?: string;
  readonly lastConfirmedProposalId?: string; readonly pendingProposalIds?: readonly string[];
}

export interface ApprovalLocation {
  readonly projectId: number | string;
  readonly topic: { readonly kind: string; readonly iid: number | string };
}

export interface ApprovalThread {
  readonly id: string; readonly root: number; readonly boundAt: number;
  readonly approvalLocation?: ApprovalLocation;
}

export interface ApprovalVote {
  readonly approver: string; readonly source: string; readonly authorizedAt: number;
  readonly policyRef?: string; readonly approvalNoteRef?: string;
}

interface ApprovalChallenge {
  readonly proposal: ActionProposal; readonly thread: ApprovalThread; readonly source: string;
  readonly mode?: 'redelivery'; readonly challengeDigest: string; readonly assurance?: string;
  readonly audienceId?: string;
}

interface VerifiedApproval {
  readonly challengeDigest: string; readonly approverId: string; readonly approved: boolean;
  readonly assurance?: string; readonly audienceId?: string;
}

export interface ApprovalSourceVerifier {
  verify(challenge: ApprovalChallenge): Promise<VerifiedApproval>;
}

export type Authority = (
  proposal: ActionProposal, thread: ApprovalThread, source: string,
  mode?: 'redelivery',
) => Promise<string>;

export type VoteOutcome = { approvedCount: number; requiredCount: number } & (
  | { ready: false }
  | { ready: true; grantId: string }
);

const hubNotifyTargetSchema = z.strictObject({
  issueIid: positive.optional(), mrIid: positive.optional(), imThreadId: identifier.optional(),
}).refine(v => Number(v.issueIid !== undefined) + Number(v.mrIid !== undefined) + Number(v.imThreadId !== undefined) === 1);

const wakeupFields = {
  id: idString, notifyTarget: hubNotifyTargetSchema.optional(), audience: classification.default('internal'),
  project: idString.optional(), prompt: z.string().max(4096).optional(),
};
const gitWakeup = { ...wakeupFields, project: idString, repo: repoId };
const hubWakeupSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...gitWakeup, kind: z.literal('gitlab_push'), branch: branchPattern }),
  z.strictObject({
    ...gitWakeup, kind: z.literal('gitlab_pipeline'), branch: branchPattern.optional(),
    statuses: z.array(z.enum(['failed', 'success', 'canceled'])).nonempty().default(['failed']),
  }),
  z.strictObject({ ...wakeupFields, kind: z.literal('webhook'), source: idString }),
  z.strictObject({
    ...wakeupFields, kind: z.literal('schedule'), cron: z.string().trim().min(1).max(128),
    timezone: nonempty.max(64).optional(), prompt: z.string().trim().min(1).max(4096), enabled: z.boolean().default(true),
  }),
]);
export type HubWakeupSpec = z.infer<typeof hubWakeupSchema>;

const hubAutoApproveSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('gitlab_mr_merge'), id: idString, project: idString, repo: repoId, sourceBranch: refString,
    targetBranch: refString, requireGreenPipeline: z.boolean().default(true),
    requiredJobs: z.array(text255).optional(), allowedPaths: z.array(identifier).optional(),
  }),
  z.strictObject({
    kind: z.literal('http_rule'), id: idString, project: idString, serviceId: idString,
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), pathPrefix: slashPath,
    requirePrecheck: z.boolean().default(true),
  }),
]);
export type HubAutoApproveRule = z.infer<typeof hubAutoApproveSchema>;

const ownership = {
  owners: z.array(ownerId).nonempty(), minApprovers: z.int().min(1).max(10).default(1),
};
const hubProjectSchema = z.strictObject({
  ...ownership, audience: classification.default('internal'), repos: z.array(projectId).default([]),
  environments: z.record(idString, z.strictObject(ownership)).default({}), labImage: text255.optional(),
  labResources: z.strictObject({
    cpus: z.number().positive().max(32), memoryMb: z.int().min(256).max(65536),
    pidsLimit: z.int().min(64).max(8192),
  }).optional(),
  maxWatchTimeoutSeconds: z.int().min(60).max(86400).optional(),
});

export const hubGovernanceSchema = z.strictObject({
  version: z.literal(1).default(1), rootOwners: z.array(ownerId).nonempty().optional(),
  projects: z.record(idString, hubProjectSchema).default({}), wakeups: z.array(hubWakeupSchema).default([]),
  autoApprove: z.array(hubAutoApproveSchema).default([]),
});
export type HubGovernance = z.infer<typeof hubGovernanceSchema>;

export interface HubSnapshot {
  readonly revision: string; readonly isBootstrap: boolean; readonly rootOwners: readonly string[];
  readonly governance: HubGovernance; readonly repoPath?: string; readonly fileCount: number;
}

interface HubInfo {
  readonly revision: string; readonly isBootstrap: boolean; readonly projectIds: readonly string[];
  readonly rootOwners: readonly string[];
}

export const watchSpecSchema = z.strictObject({
  kind: z.enum(['gitlab_pipeline', 'gitlab_mr', 'http_poll', 'timer']), serviceId: idString.optional(),
  projectId: projectId.optional(), repo: projectId.optional(), targetId: identifier,
  targetKind: z.enum(['pipeline_id', 'ref', 'sha']).optional(), targetSha: commitSha.optional(),
  path: slashPath.optional(), query: stringMap.optional(), headers: stringMap.optional(),
  statusPath: slashPath.optional(), terminalStatuses: z.array(nonempty.max(64)).nonempty().optional(),
  expectedValue: z.unknown().optional(), timeoutSeconds: positive.max(2592000).optional(),
  waitSeconds: z.int().min(0).max(120).optional(),
  barrier: z.strictObject({ groupId: label, mode: z.enum(['all', 'any']) }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type WatchSpec = z.infer<typeof watchSpecSchema>;

export type WakeupKind = 'WEBHOOK' | 'WATCH_MATCH' | 'OVERDUE_POLL' | 'APPROVAL_SETTLED' | 'PIPELINE_FAILED';

export interface WakeupPayload {
  readonly approvedPlanId?: string; readonly source: string; readonly summary: string;
  readonly eventKind?: string; readonly projectId?: string | number;
  readonly topic?: string | { readonly kind: 'issue' | 'mr'; readonly iid: number };
  readonly branch?: string; readonly sha?: string; readonly proposalId?: string;
  readonly receipt?: ExecutionReceipt;
  readonly rejection?: {
    readonly proposalId: string; readonly rejectedBy: string; readonly reason?: string;
    readonly rejectedAt: string;
  };
  readonly data?: unknown;
}

type Maybe<T> = T | Promise<T>;

export interface GatewayService {
  hubInfo(): Maybe<HubInfo | undefined>;
  listServices(owner: Partition): Maybe<readonly ServiceSummary[]>;
  dispatch(owner: Partition, sessionId: string, request: GatewayActionRequest, meta?: GatewayCallMeta): Maybe<GatewayDispatchResult>;
  sessionReadMark(sessionId: string): Maybe<SessionReadMark | undefined>;
  proposal(id: string): Maybe<ActionProposal>;
  bind(id: string, owner: Partition, threadId: string, rootNoteId: number, approvalLocation?: ApprovalLocation): Maybe<void>;
  thread(id: string): Maybe<ApprovalThread | undefined>;
  bound(id: string): Maybe<boolean>;
  voted(id: string): Maybe<boolean>;
  votes(id: string): Maybe<readonly ApprovalVote[]>;
  rejectVote(id: string, approver: string, reason?: string): Maybe<void>;
  authorizeVote(id: string, source: string): Maybe<VoteOutcome>;
  authorizeByPolicy(id: string, ruleId: string): Maybe<string>;
  commit(id: string, grantId: string): Maybe<ExecutionReceipt>;
  receipt(id: string): Maybe<ExecutionReceipt | undefined>;
  reconcile(effectId: string): Maybe<ExecutionReceipt>;
}
