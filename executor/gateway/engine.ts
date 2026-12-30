import { createHmac } from 'node:crypto';
import type { EffectClearinghouse, Receipt } from '../../clearinghouse/src/index.ts';
import {
  ancestorScopes, gatewayActionRequestSchema, gatewayCallMetaSchema, gatewayIssues, maxClassification, partitionSchema, visible,
  type ActionProposal, type ApprovalLocation, type ApprovalThread, type ApprovalVote, type Authority,
  type Classification, type ExecutionReceipt, type GatewayActionRequest, type GatewayCallMeta, type GatewayDispatchResult,
  type GatewayIssue, type GatewayService, type HubSnapshot, type Partition, type PrecheckSpec, type ReconcileSpec,
  type SessionReadMark, type VoteOutcome,
} from '../contracts.ts';
import { queryString, redactSecretsOnly } from '../connectors/types.ts';
import { executeCli } from '../exchange/cli.ts';
import { executeHttpExchange, scrub, type ExchangeResult, type WriteGuards } from '../exchange/http.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { executeSqlRead } from '../exchange/sql.ts';
import { executeSsh } from '../exchange/ssh.ts';
import { listServiceSummaries, mintEphemeralSshCredential, type CarrierHooks, type KeyringRegistry,
  type ResolvedService } from '../keyring/index.ts';
import { assertSafeJsonValue, canonical, code, digest, getJsonPointer, type Seals } from '../seal.ts';
import { grantFor, targetDigest } from './authority.ts';
import { classifyRequest, isHubRepo, matchesRepoIdentity, normalizeRepoKey,
  type ClassificationResult, type HubRepoIds, type RepoAliases } from './classifier.ts';
import { executeGitAction, gitEvidence, verifyMergeRule } from './git.ts';

type Maybe<T> = T | Promise<T>;
type Ledger = Pick<EffectClearinghouse, 'assertAvailable' | 'issueGrant' | 'getGrant' | 'getAttempt' |
  'reserveAndAcquireEpoch' | 'markMayHaveApplied' | 'markAborted' | 'settleAttempt' | 'latestReceipt' | 'activeAttempt'>;

export interface GatewayOptions extends CarrierHooks {
  readonly deferAutoApprove?: boolean;
  keyring: KeyringRegistry;
  seals: Seals;
  ledger: Ledger;
  killSwitch: { assertNotHeld(scope: string, expectedEpoch?: number): Maybe<number> };
  authority: Authority;
  currentHub: () => Maybe<HubSnapshot | undefined>;
  hubRepoIds?: HubRepoIds;
  onTaint?: (sessionId: string, level: Classification) => Maybe<void>;
  onAutoApproveBudget?: (proposal: ActionProposal) => Maybe<boolean>;
  signingKey: string;
  proposalTtlSeconds?: number;
  defaultRootOwners?: readonly string[];
}

const denied = (reason: string, ...issues: GatewayIssue[]): GatewayDispatchResult =>
  ({ tier: 'DENY', outcome: 'denied', reason, ...(issues.length && { issues }) });
const wrongCarrier = (path: string, expectedCarrier: ResolvedService['kind'], providedCarrier: GatewayActionRequest['carrier']) =>
  denied('WRONG_SERVICE', { path, code: 'WRONG_SERVICE', expectedCarrier, providedCarrier });

function readbackRequest({ carrier, serviceId, path, query }: PrecheckSpec | ReconcileSpec,
  responseMode: 'auto' | 'json'): GatewayActionRequest {
  return carrier === 'git' ? { carrier, serviceId, action: 'api_get', path, query, responseMode }
    : { carrier, serviceId, method: 'GET', path, query, responseMode };
}

class ReadbackError extends Error {
  constructor(readonly field: keyof PrecheckSpec, readonly code: string, readonly status?: number) { super(code); }
}

function precheckIssue(error: unknown): GatewayIssue {
  if (error instanceof ReadbackError) return { path: 'meta.precheck.' + error.field, code: error.code,
    ...(error.status !== undefined && { status: error.status }) };
  const path = 'meta.precheck.path';
  switch (error instanceof Error && error.message) {
    case 'INVALID_RESPONSE': return { path, code: 'NON_JSON' };
    case 'RESPONSE_LIMIT': return { path, code: 'TRUNCATED' };
    case 'REDIRECT_DENIED': return { path, code: 'REDIRECT_DENIED' };
    case 'INVALID_QUERY': return { path: 'meta.precheck.query', code: 'INVALID_QUERY' };
    case 'INVALID_PATH': case 'PATH_DENIED': return { path, code: 'PATH_DENIED' };
    default: return { path: 'meta.precheck', code: 'LOOKUP_FAILED' };
  }
}
const success = (status: number) => status >= 200 && status < 300;
function aliasScope(owner: Partition, service: Extract<ResolvedService, { kind: 'git' }>) {
  if (service.provider === 'gitlab' && visible(service.level, owner.audience))
    return JSON.stringify([owner.permissionDomain, service.id, service.origin]) + ':';
}

function crossFormatHub(ids: HubRepoIds | undefined, repo: string | number) {
  const numeric = /^\d+$/.test(normalizeRepoKey(repo));
  return ids && [...ids].some(id => /^\d+$/.test(normalizeRepoKey(id)) !== numeric);
}
const definiteApplied = (result: ExchangeResult) => result.exitCode === undefined
  ? [200, 201, 204].includes(result.status) : result.exitCode === 0;
const definiteNoEffect = (result: ExchangeResult) => result.exitCode === undefined &&
  [400, 401, 403, 404, 405, 410, 412, 413, 415, 422].includes(result.status);
const expired = (p: Pick<ActionProposal, 'expiresAt'>) => !(Date.parse(p.expiresAt) > Date.now());
const equalValue = (a: unknown, b: unknown) => a !== undefined && b !== undefined && canonical(a) === canonical(b);
const SAFE_AUTOMATIC_DENY_REASONS = new Set([
  'SCHEMA_DENIED', 'MULTIPLE_STATEMENTS', 'SQL_READ_ONLY', 'INVALID_SQL', 'INVALID_SQL_PARAMS',
  'SQL_TLS_ERROR', 'SQL_AUTH_FAILED', 'SQL_CONNECT_FAILED', 'SQL_TIMEOUT', 'SQL_QUERY_ERROR', 'SQL_READ_FAILED',
  'INVALID_MINT_PARAMETER', 'MINT_FAILED', 'MISSING_CREDENTIAL',
  'REDIRECT_DENIED', 'UNSAFE_BINARY_RESPONSE', 'PROTECTION_HELD', 'HOST_DENIED', 'STALE',
]);
const KNOWN_INTERNAL_ERROR_CODES = new Set([
  ...SAFE_AUTOMATIC_DENY_REASONS,
  'CONNECT_FAILED', 'LEDGER_UNAVAILABLE', 'SSH_UNCERTAIN', 'INVALID_IDENTITY',
  'HOST_KEY_REQUIRED', 'INVALID_COMMAND', 'INVALID_ISSUER', 'MISSING_IDENTITY',
  'INVALID_RESPONSE', 'SECRET_LEAK_BLOCKED', 'WRONG_SERVICE',
]);
const KNOWN_DRIVER_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'EACCES',
  'EPERM', 'ABORT_ERR', 'UPSTREAM_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED',
]);
const SAFE_RESPONSE_HEADERS = [
  'etag', 'last-modified', 'content-type', 'retry-after',
  'x-total', 'x-total-pages', 'x-next-page', 'x-page', 'x-per-page', 'link',
] as const;

function safeResponseHeaders(headers: Headers, secrets: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out[name] = redactSecretsOnly(value, secrets);
  }
  return Object.keys(out).length ? out : undefined;
}

function actionName(r: GatewayActionRequest) {
  switch (r.carrier) {
    case 'http': return r.method + ' ' + r.path;
    case 'git': return r.action + ('repo' in r ? ' ' + r.repo : '');
    case 'cli': return r.serviceId + ' ' + (r.args[0] ?? '');
    case 'ssh': return r.serviceId + ' ' + r.command.split(/\s/)[0];
    case 'sql': return r.serviceId;
    case 'plan': return r.plan.split('\n')[0]?.replace(/^#+\s*/, '').trim().slice(0, 120) || 'plan';
  }
}

interface SessionState {
  lastReadAt: string;
  maxTaintLevel: Classification;
  readCount: number;
  lastConfirmedMutationAt?: string;
  lastConfirmedProposalId?: string;
  pendingProposals: Map<string, Pick<ActionProposal, 'expiresAt'>>;
}

export class RatchetGateway implements GatewayService {
  private readonly sessionReadMarks = new Map<string, SessionState>();
  private readonly repoAliases = new Map<string, Set<string>>();
  private readonly aliasExpiry = new Map<string, number>();
  private readonly secrets = new EphemeralSecretStore();
  private readonly seals: Seals;
  private readonly ledger: Ledger;

  constructor(private readonly options: GatewayOptions) {
    if (options.signingKey.length < 32) throw Error('INVALID_SIGNING_KEY');
    const ttl = options.proposalTtlSeconds ?? 900;
    if (!Number.isSafeInteger(ttl) || ttl < 1) throw Error('INVALID_TTL');
    this.seals = options.seals;
    this.ledger = options.ledger;
  }

  async hubInfo() {
    const hub = await this.options.currentHub();
    if (hub) return { revision: hub.revision, isBootstrap: hub.isBootstrap,
      projectIds: Object.keys(hub.governance.projects), rootOwners: [...hub.rootOwners] };
  }

  listServices(owner: Partition) {
    return listServiceSummaries(this.options.keyring, partitionSchema.parse(owner).audience);
  }

  private activeState(sessionId: string) {
    const state = this.sessionReadMarks.get(sessionId);
    if (!state) return;
    for (const [id, proposal] of state.pendingProposals) {
      if (expired(proposal)) state.pendingProposals.delete(id);
    }
    if (!state.readCount && !state.lastConfirmedMutationAt && !state.pendingProposals.size) {
      this.sessionReadMarks.delete(sessionId);
      return;
    }
    return state;
  }

  sessionReadMark(sessionId: string): SessionReadMark | undefined {
    const state = this.activeState(sessionId);
    if (!state) return;
    const { pendingProposals, ...mark } = state;
    return Object.freeze({ sessionId, ...mark, pendingProposalIds: Object.freeze([...pendingProposals.keys()]) });
  }

  private sessionState(sessionId: string): SessionState {
    let state = this.activeState(sessionId);
    if (!state) {
      state = { lastReadAt: '', maxTaintLevel: 'public', readCount: 0, pendingProposals: new Map() };
      this.sessionReadMarks.set(sessionId, state);
    }
    return state;
  }

  private confirmMutation(sessionId: string, at: string, proposalId?: string) {
    const state = this.sessionState(sessionId);
    if (state.lastConfirmedMutationAt && state.lastConfirmedMutationAt > at) return;
    state.lastConfirmedMutationAt = at;
    if (proposalId) state.lastConfirmedProposalId = proposalId;
    else delete state.lastConfirmedProposalId;
  }

  private async mark(sessionId: string, level: Classification) {
    const state = this.sessionState(sessionId);
    state.lastReadAt = new Date().toISOString();
    state.maxTaintLevel = maxClassification(state.maxTaintLevel, level);
    state.readCount++;
    await this.options.onTaint?.(sessionId, state.maxTaintLevel);
    return state.maxTaintLevel;
  }

  private planService(owner: Partition): ResolvedService {
    return { kind: 'plan', id: 'plan', level: owner.audience, allSecrets: [], canWrite: true };
  }

  private service(id: string, owner: Partition): ResolvedService {
    const s = this.options.keyring.get(id);
    if (!s || !visible(s.level, owner.audience)) throw Error('AUDIENCE_DENIED');
    const { fetch, sshRunner, cliRunner, sqlRunner } = this.options;
    // Override transport only. A read must not enumerate or copy the host's write identity.
    if (!fetch && !sshRunner && !cliRunner && !sqlRunner) return s;
    return Object.assign(Object.create(s), { fetch: fetch ?? s.fetch, sshRunner: sshRunner ?? s.sshRunner,
      cliRunner: cliRunner ?? s.cliRunner, sqlRunner: sqlRunner ?? s.sqlRunner });
  }

  private async resolveRepoAliases(owner: Partition, service: ResolvedService, request: GatewayActionRequest,
    hub?: HubSnapshot): Promise<RepoAliases | undefined> {
    if (service.kind !== 'git' || request.carrier !== 'git' || !('repo' in request)) return;
    const scope = aliasScope(owner, service);
    const { repo } = request;
    if (!scope || repo === undefined) return;
    const key = normalizeRepoKey(repo);
    const cached = this.repoAliases.get(scope + key);
    if (cached && this.aliasExpiry.get(scope + key)! > Date.now()) return new Map([[key, cached]]);
    const hubIds = this.options.hubRepoIds;
    if (isHubRepo(hubIds, repo)) return;
    const crossFormat = crossFormatHub(hubIds, repo);
    if (!crossFormat && Object.values(hub?.governance.projects ?? {})
      .some(p => p.repos.some(id => matchesRepoIdentity(id, repo)))) return;

    // A governance project match cannot prove that a slug and a numeric hub ID are distinct.
    const aliases = service.readToken ? await this.lookupRepoAliases(service, repo, scope) : undefined;
    if (!aliases && crossFormat && request.action !== 'api_get') throw Error('REPO_IDENTITY_UNVERIFIED');
    return aliases;
  }

  private async lookupRepoAliases(service: Extract<ResolvedService, { kind: 'git' }>, repo: string | number,
    scope: string): Promise<RepoAliases | undefined> {
    try {
      const { status, data } = await executeGitAction(service, { carrier: 'git', serviceId: service.id,
        action: 'api_get', path: '/projects/' + encodeURIComponent(String(repo)) }, { fetch: this.options.fetch });
      if (status !== 200 || !data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'number' ||
          !Number.isSafeInteger(data.id) || data.id < 1 || !('path_with_namespace' in data) ||
          typeof data.path_with_namespace !== 'string') return;
      const id = normalizeRepoKey(data.id), slug = normalizeRepoKey(data.path_with_namespace);
      if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(slug) || slug.split('/').some(part => part === '.' || part === '..') ||
          !matchesRepoIdentity(repo, id) && !matchesRepoIdentity(repo, slug)) return;
      const expires = Date.now() + 300_000;
      const aliases = new Map([[id, new Set([slug])], [slug, new Set([id])]]);
      for (const [name, values] of aliases) {
        this.repoAliases.set(scope + name, values);
        this.aliasExpiry.set(scope + name, expires);
      }
      while (this.repoAliases.size > 512) {
        const oldest = this.repoAliases.keys().next().value!;
        this.repoAliases.delete(oldest);
        this.aliasExpiry.delete(oldest);
      }
      return aliases;
    } catch { return undefined; }
  }

  private secretValues() {
    return [...this.options.keyring.values()].flatMap(s => s.allSecrets).concat(this.options.signingKey)
      .sort((a, b) => b.length - a.length);
  }

  private async execute(owner: Partition, r: GatewayActionRequest, guards: WriteGuards & { readOnlyFs?: boolean } = {},
    repoAliases?: RepoAliases): Promise<ExchangeResult> {
    if (r.carrier === 'plan') {
      await guards.beforeSend?.();
      return { status: 200, data: { approved: true } };
    }
    const s = this.service(r.serviceId, owner);
    if (s.kind === 'http' && r.carrier === 'http') return executeHttpExchange(s, r, guards, () => this.secretValues());
    if (s.kind === 'git' && r.carrier === 'git') return executeGitAction(s, r, {
      ...guards, repoAliases, hubRepoIds: this.options.hubRepoIds, binarySecrets: () => this.secretValues(),
    });
    if (s.kind === 'sql' && r.carrier === 'sql') {
      const result = await executeSqlRead(s, r);
      return { status: 200, data: result.rows, truncated: result.truncated };
    }
    if (s.kind === 'ssh' && r.carrier === 'ssh') {
      const ephemeralSecrets: string[] = [];
      const handle = s.auth.kind === 'http-minted-ephemeral' ? await mintEphemeralSshCredential(s,
        this.service(s.auth.issuerServiceId, owner), { ...r.mintParams, ...(r.assetId && { assetId: r.assetId }),
          ...(r.account && { account: r.account }), targetHost: r.targetHost ?? s.host }, this.secrets, 15000,
        ephemeralSecrets) : undefined;
      const result = await executeSsh(s, r, this.secrets, handle, guards.beforeSend);
      const data = ephemeralSecrets.length
        ? scrub(result.output, [...ephemeralSecrets].sort((a, b) => b.length - a.length))
        : result.output;
      return { status: result.exitCode === 0 ? 200 : 422, exitCode: result.exitCode, data };
    }
    if (s.kind === 'cli' && r.carrier === 'cli') {
      const result = await executeCli(s, r, guards.beforeSend, { readOnlyFs: guards.readOnlyFs });
      return { status: result.exitCode === 0 ? 200 : 422, exitCode: result.exitCode,
        data: result, truncated: result.truncated };
    }
    throw Error('WRONG_SERVICE');
  }

  private async protection(target: Pick<ActionProposal, 'project' | 'environment' | 'resourceScope' | 'serviceId'>,
    expected?: number) {
    const { project, environment, resourceScope, serviceId } = target;
    const base = [project, environment, serviceId].filter(Boolean).join(':');
    const scopes = new Set([serviceId, ...ancestorScopes(base), base, ...ancestorScopes(resourceScope)]);
    scopes.delete(resourceScope);
    for (const scope of scopes) await this.options.killSwitch.assertNotHeld(scope);
    const epoch = await this.options.killSwitch.assertNotHeld(resourceScope, expected);
    if (expected !== undefined && epoch !== expected) throw Error('STALE_PROTECTION_EPOCH');
    return epoch;
  }

  private async lookup(owner: Partition, spec: PrecheckSpec | ReconcileSpec, responseMode: 'auto' | 'json' = 'auto') {
    const res = await this.execute(owner, readbackRequest(spec, responseMode), { rejectRedirects: true });
    const { status } = res;
    if (!success(status)) throw new ReadbackError('path',
      status >= 300 && status < 400 && status !== 304 ? 'REDIRECT_DENIED' : 'HTTP_STATUS', status);
    if (res.truncated) throw Error('RESPONSE_LIMIT');
    return res;
  }

  private async baseline(owner: Partition, check?: PrecheckSpec) {
    if (!check) return {};
    const res = await this.lookup(owner, check, 'json');
    const value = check.jsonPointer ? getJsonPointer(res.data, check.jsonPointer) : res.data;
    const etag = res.headers?.get('etag') ?? undefined;
    if (value === undefined) throw new ReadbackError('jsonPointer', 'POINTER_MISSING');
    if (check.expectedValue !== undefined && !equalValue(value, check.expectedValue))
      throw new ReadbackError('expectedValue', 'VALUE_MISMATCH');
    if (etag !== undefined && (!/^(?:W\/)?"[!#-~\x80-\xff]*"$/.test(etag) || redactSecretsOnly(etag, this.secretValues()) !== etag))
      throw new ReadbackError('path', 'INVALID_ETAG');
    if (check.expectedEtag !== undefined && etag !== check.expectedEtag)
      throw new ReadbackError('expectedEtag', 'ETAG_MISMATCH');
    const basis = check.expectedEtag !== undefined && check.jsonPointer === undefined && check.expectedValue === undefined
      ? { etag } : { value, etag };
    return { baselineVersion: etag, baselineDigest: digest(basis) };
  }

  private policyDigest(hub: HubSnapshot | undefined, owner: Partition, ids: string[]) {
    // Include host configuration changes, excluding transport functions and rotating response secrets.
    const service = this.options.keyring.get(ids[0]);
    if (service?.kind === 'ssh' && service.auth.kind === 'http-minted-ephemeral') ids.push(service.auth.issuerServiceId);
    const services = ids.map(id => {
      const s = this.options.keyring.get(id);
      if (!s || !visible(s.level, owner.audience)) throw Error('AUDIENCE_DENIED');
      const { allSecrets, fetch, sshRunner, cliRunner, sqlRunner, ...config } = s;
      return config;
    });
    return this.seals.sign(canonical({ revision: hub?.revision, governance: hub?.governance,
      roots: hub?.rootOwners, defaults: this.options.defaultRootOwners, services, hubRepoIds: [...this.options.hubRepoIds ?? []] }));
  }

  private approvers(hub: HubSnapshot | undefined, r: GatewayActionRequest, c: ClassificationResult,
    repoAliases?: RepoAliases) {
    const rootOnly = r.carrier === 'git' && r.action === 'merge_mr' && isHubRepo(this.options.hubRepoIds, r.repo, repoAliases);
    const projects = hub?.governance.projects;
    const project = !rootOnly && projects && Object.hasOwn(projects, c.project) ? projects[c.project] : undefined;
    const env = project && c.environment && Object.hasOwn(project.environments, c.environment)
      ? project.environments[c.environment] : undefined;
    const roots = hub && (rootOnly || hub.rootOwners.length) ? hub.rootOwners : this.options.defaultRootOwners ?? [];
    const eligibleApprovers = [...new Set(env?.owners ?? project?.owners ?? roots)];
    const minApprovers = env?.minApprovers ?? project?.minApprovers ?? 1;
    return { eligibleApprovers, minApprovers };
  }

  private async ruleAllows(hub: HubSnapshot | undefined, r: GatewayActionRequest, owner: Partition,
    ruleId?: string, repoAliases?: RepoAliases) {
    if (!ruleId || !hub || hub.isBootstrap) return false;
    const rules = hub.governance.autoApprove.filter(rule => rule.id === ruleId);
    if (rules.length !== 1) return false;
    const rule = rules[0];
    if (rule.kind === 'http_rule') return r.carrier === 'http' && rule.serviceId === r.serviceId && rule.method === r.method;
    const s = this.service(r.serviceId, owner);
    if (r.carrier !== 'git' || r.action !== 'merge_mr' || s.kind !== 'git') return false;
    try { return await verifyMergeRule(s, r, rule, this.options.hubRepoIds, repoAliases); }
    catch { return false; }
  }

  async dispatch(rawOwner: Partition, sessionId: string, input: GatewayActionRequest,
    rawMeta: GatewayCallMeta = {}): Promise<GatewayDispatchResult> {
    let owner: Partition, request: GatewayActionRequest, meta: GatewayCallMeta;
    try {
      owner = partitionSchema.parse(rawOwner);
      if (!sessionId?.trim()) return denied('INVALID_SESSION');
      assertSafeJsonValue(input);
      assertSafeJsonValue(rawMeta);
      const action = gatewayActionRequestSchema.safeParse(input);
      if (!action.success) return denied('INVALID_REQUEST', ...gatewayIssues(action.error, 'request'));
      const options = gatewayCallMetaSchema.safeParse(rawMeta);
      if (!options.success) return denied('INVALID_REQUEST', ...gatewayIssues(options.error, 'meta'));
      request = structuredClone(action.data);
      meta = structuredClone(options.data);
    } catch { return denied('INVALID_REQUEST'); }
    const service = request.carrier === 'plan' ? this.planService(owner) : this.options.keyring.get(request.serviceId);
    if (!service) return denied('UNKNOWN_SERVICE', { path: 'request.serviceId', code: 'UNKNOWN_SERVICE' });
    const hub = await this.options.currentHub();
    let repoAliases: RepoAliases | undefined;
    try { repoAliases = await this.resolveRepoAliases(owner, service, request, hub); }
    catch { return denied('REPO_IDENTITY_UNVERIFIED'); }
    const c = classifyRequest({ service, request, meta, owner, hub, repoAliases, hubRepoIds: this.options.hubRepoIds });
    if (c.tier === 'DENY') {
      if (c.reason === 'WRONG_SERVICE') return wrongCarrier('request.carrier', service.kind, request.carrier);
      if (c.reason === 'AUDIENCE_DENIED') return denied(c.reason, { path: 'request.serviceId', code: c.reason });
      return denied(c.reason);
    }
    if (service.kind === 'ssh' && service.auth.kind === 'http-minted-ephemeral') {
      const issuer = this.options.keyring.get(service.auth.issuerServiceId);
      if (!issuer || !visible(issuer.level, owner.audience)) return denied('AUDIENCE_DENIED');
    }
    if (!c.read && !service.canWrite) return denied('MISSING_WRITE_IDENTITY');
    const ids = request.carrier === 'plan' ? [] : [service.id];
    let level = service.level;
    for (const key of ['precheck', 'reconcile'] as const) {
      const spec = meta[key];
      if (!spec) continue;
      const path = `meta.${key}`;
      if (request.carrier === 'plan' || c.tier === 'AUTO')
        return denied('INVALID_REQUEST', { path, code: 'UNSUPPORTED_METADATA' });
      const target = this.options.keyring.get(spec.serviceId);
      if (!target || !visible(target.level, owner.audience))
        return denied('AUDIENCE_DENIED', { path: path + '.serviceId', code: 'AUDIENCE_DENIED' });
      if (target.kind !== spec.carrier) return wrongCarrier(path + '.carrier', target.kind, spec.carrier);
      // Check the future read's route and query without sending it or inspecting a pre-write response.
      if (key === 'reconcile') {
        if (spec.query) {
          try { queryString(spec.query); }
          catch { return denied('INVALID_REQUEST', { path: path + '.query', code: 'INVALID_QUERY' }); }
        }
        const read = classifyRequest({ owner, service: target, request: readbackRequest(spec, 'auto') });
        if (read.tier !== 'AUTO' || !read.read) return denied('INVALID_REQUEST', read.reason === 'INVALID_QUERY'
          ? { path: path + '.query', code: 'INVALID_QUERY' } : { path: path + '.path', code: 'PATH_DENIED' });
      }
      ids.push(target.id);
      level = maxClassification(level, target.level);
    }
    if (c.tier === 'AUTO') return this.automatic(owner, sessionId, request, service, meta, c, repoAliases);
    let protectionEpoch: number;
    try { protectionEpoch = await this.protection({ ...c, serviceId: service.id }); }
    catch { return denied('PROTECTION_HELD'); }
    let baseline;
    try { baseline = await this.baseline(owner, meta.precheck); }
    catch (error) { return denied('PRECHECK_FAILED', precheckIssue(error)); }
    const { minApprovers, eligibleApprovers } = this.approvers(hub, request, c, repoAliases);
    const eligible = await this.ruleAllows(hub, request, owner, c.autoApproveRuleId, repoAliases);
    if (!eligible && eligibleApprovers.length < minApprovers) return denied('INSUFFICIENT_ELIGIBLE_APPROVERS');
    const now = Date.now();
    const requestDigest = digest(request);
    const id = code();
    const effectId = digest([owner.permissionDomain, service.id, meta.idempotencyKey ?? [requestDigest, baseline.baselineDigest ?? id]]);
    const clean = (value: string) => redactSecretsOnly(value, this.secretValues());
    const baselineNote = meta.precheck ? '已记录预检样本，执行后仍需核实实际影响。' : '未提供现场基线，无法核实目标是否已变化。';
    const proposal: ActionProposal = {
      id, owner, sessionId, project: c.project, environment: c.environment, resourceScope: c.resourceScope,
      effectId, requestDigest, policyDigest: this.policyDigest(hub, owner, ids), protectionEpoch,
      carrier: request.carrier, serviceId: service.id, frozenRequest: request,
      summary: clean(meta.summary ?? actionName(request)), rollbackHint: meta.rollbackHint && clean(meta.rollbackHint),
      precheck: meta.precheck, reconcile: meta.reconcile, ...baseline,
      unknowns: request.carrier === 'plan' ? '方案仅锁定实施范围与步骤，后续具体变更仍按网关边界逐项核验。' : baselineNote,
      minApprovers, eligibleApprovers, autoApproveEligible: eligible, autoApproveRuleId: c.autoApproveRuleId, level,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (this.options.proposalTtlSeconds ?? 900) * 1000).toISOString(),
    };
    await this.seals.putAsync(id + '.proposal', proposal);
    const sealed = await this.proposal(id);
    if (!this.options.deferAutoApprove && eligible && c.autoApproveRuleId) {
      let grantId;
      try { grantId = await this.authorizeByPolicy(id, c.autoApproveRuleId); }
      catch (error) {
        if (!(error instanceof Error && ['POLICY_NOT_DELEGATED', 'BUDGET_EXCEEDED'].includes(error.message))) throw error;
      }
      if (grantId) return { outcome: 'gated', tier: 'GATED', proposal: sealed,
        autoApproved: true, receipt: await this.commit(id, grantId) };
    }
    this.sessionState(sessionId).pendingProposals.set(sealed.id, { expiresAt: sealed.expiresAt });
    return { outcome: 'gated', tier: 'GATED', proposal: sealed };
  }

  private async automatic(owner: Partition, sessionId: string, r: GatewayActionRequest, s: ResolvedService,
    meta: GatewayCallMeta, c: ClassificationResult, repoAliases?: RepoAliases): Promise<GatewayDispatchResult> {
    const { read } = c;
    if (!read) {
      try { await this.protection({ ...c, serviceId: s.id }); }
      catch { return denied('PROTECTION_HELD'); }
    }
    let sending = false;
    try {
      let autoKey: unknown = meta.idempotencyKey;
      if (autoKey === undefined) {
        if (r.carrier === 'git' && r.action === 'trigger_pipeline' && s.kind === 'git') {
          const branch = await this.execute(owner, {
            carrier: 'git', serviceId: s.id, action: 'api_get',
            path: '/projects/' + encodeURIComponent(String(r.repo)) + '/repository/branches/' + encodeURIComponent(r.ref),
          }).catch(() => undefined);
          const headSha = branch?.status === 200 && !branch.truncated
            ? (branch.data as { commit?: { id?: string } } | undefined)?.commit?.id : undefined;
          autoKey = headSha ? [r, headSha] : r;
        } else {
          autoKey = r;
        }
      }
      const effectId = digest(['auto', owner, sessionId, s.id, autoKey]);
      const guards = read ? { readOnlyFs: true } : { effectId, beforeSend: async () => {
        this.ledger.assertAvailable();
        await this.protection({ ...c, serviceId: s.id });
        await this.seals.putAsync(effectId + '.attempt', { requestDigest: digest(r) });
        sending = true;
      } };
      const result = await this.execute(owner, r, guards, repoAliases).catch(async error => {
        if (sending && error instanceof Error && error.message === 'CONNECT_FAILED') {
          await this.seals.retireAsync(effectId + '.attempt');
          sending = false;
        }
        throw error;
      });
      // Only the successful claimant may retire its seal. Ambiguous sends stay fenced.
      if (sending && meta.idempotencyKey === undefined && definiteNoEffect(result))
        await this.seals.retireAsync(effectId + '.attempt');
      const hasData = result.data !== null && result.data !== undefined;
      const taintLevel = read && (success(result.status) || hasData) ? await this.mark(sessionId, s.level) : s.level;
      const secrets = this.secretValues();
      const headers = read && r.carrier === 'http' && result.headers ? safeResponseHeaders(result.headers, secrets) : undefined;
      const observedAt = new Date().toISOString();
      if (!read && definiteApplied(result)) this.confirmMutation(sessionId, observedAt);
      return { outcome: 'executed', tier: 'AUTO', read, status: result.status,
        ...(headers && { headers }), data: scrub(result.data, secrets),
        truncated: result.truncated, observedAt, taintLevel };
    } catch (error) {
      const msgCode = error instanceof Error && KNOWN_INTERNAL_ERROR_CODES.has(error.message) ? error.message : undefined;
      const errName = (error as { name?: unknown })?.name ?? (error as { cause?: { name?: unknown } })?.cause?.name;
      const rawDriverCode = (error as { code?: unknown })?.code ?? (error as { cause?: { code?: unknown } })?.cause?.code;
      const normalizedDriverCode = errName === 'TimeoutError' || rawDriverCode === 'UND_ERR_HEADERS_TIMEOUT' || rawDriverCode === 'UND_ERR_BODY_TIMEOUT'
        ? 'UPSTREAM_TIMEOUT'
        : typeof rawDriverCode === 'string' && KNOWN_DRIVER_ERROR_CODES.has(rawDriverCode) ? rawDriverCode : undefined;
      const code = msgCode ?? normalizedDriverCode ?? 'UNKNOWN';
      let reason = 'EXCHANGE_FAILED';
      if (sending) reason = 'SEND_UNCERTAIN';
      else if (read && (msgCode === 'CONNECT_FAILED' || msgCode === 'INVALID_RESPONSE')) reason = msgCode;
      else if (msgCode && SAFE_AUTOMATIC_DENY_REASONS.has(msgCode)) reason = msgCode;
      console.warn('GATEWAY_EXCHANGE_FAILED', JSON.stringify({ serviceId: s.id, carrier: r.carrier, read, reason, code }));
      return denied(reason);
    }
  }

  async proposal(id: string) {
    const p = await this.seals.getAsync<ActionProposal>(id + '.proposal');
    if (p.id !== id || digest(p.frozenRequest) !== p.requestDigest || p.frozenRequest.serviceId !== p.serviceId)
      throw Error('CORRUPT_PROPOSAL');
    return p;
  }

  async bind(id: string, owner: Partition, threadId: string, root: number, approvalLocation?: ApprovalLocation) {
    const p = await this.proposal(id);
    if (!threadId.trim() || !Number.isSafeInteger(root) || root < 0 || !equalValue(p.owner, owner)) throw Error('INVALID_BINDING');
    await this.seals.putAsync(id + '.thread', { id: threadId, root, boundAt: Date.now(), approvalLocation });
  }

  private async optional<T>(name: string) {
    if (await this.seals.hasAsync(name)) return this.seals.getAsync<T>(name);
  }

  thread(id: string) { return this.optional<ApprovalThread>(id + '.thread'); }
  bound(id: string) { return this.seals.hasAsync(id + '.thread'); }
  voted(id: string) { return this.seals.hasAsync(id + '.vote'); }
  async votes(id: string) { return await this.optional<ApprovalVote[]>(id + '.votes') ?? []; }
  async receipt(id: string) {
    const r = await this.optional<ExecutionReceipt>(id + '.receipt');
    if (r && r.status !== 'waiting') {
      const p = await this.optional<ActionProposal>(id + '.proposal');
      if (p) this.trackReceipt(p, r);
    }
    return r;
  }

  private assertAutoReviewAllowed(p: ActionProposal, hub: HubSnapshot | undefined,
    service: ResolvedService, repoAliases?: RepoAliases) {
    if (!hub || hub.isBootstrap || p.minApprovers !== 1 || p.autoApproveRuleId !== undefined ||
        ['schedule', 'webhook'].includes(p.owner.channel))
      throw Error('POLICY_NOT_DELEGATED');
    const r = p.frozenRequest;
    const hubIds = this.options.hubRepoIds;
    if (r.carrier === 'plan' || isHubRepo(hubIds, p.project, repoAliases) ||
        r.carrier === 'git' && (!('repo' in r) || r.repo === undefined || isHubRepo(hubIds, r.repo, repoAliases)))
      throw Error('POLICY_NOT_DELEGATED');
    if (r.carrier !== 'http') return;
    if (service.kind !== 'http') throw Error('POLICY_NOT_DELEGATED');
    const origin = new URL(service.origin).origin;
    for (const candidate of this.options.keyring.values()) {
      if (candidate.kind === 'git' && new URL(candidate.origin).origin === origin) throw Error('POLICY_NOT_DELEGATED');
    }
  }

  private async current(p: ActionProposal, policyRef?: string) {
    if (expired(p)) throw Error('EXPIRED');
    const hub = await this.options.currentHub();
    const ids = p.carrier === 'plan' ? [] : [p.serviceId];
    for (const check of [p.precheck, p.reconcile]) if (check) ids.push(check.serviceId);
    if (this.policyDigest(hub, p.owner, ids) !== p.policyDigest) throw Error('POLICY_CHANGED');
    await this.protection(p, p.protectionEpoch);
    const request = p.frozenRequest;
    const service = request.carrier === 'plan' ? this.planService(p.owner) : this.service(p.serviceId, p.owner);
    const repoAliases = await this.resolveRepoAliases(p.owner, service, request, hub);
    const isAutoReview = policyRef === 'jev/auto-review';
    if (isAutoReview) this.assertAutoReviewAllowed(p, hub, service, repoAliases);
    if ((policyRef && !isAutoReview) || request.carrier === 'git') {
      const c = classifyRequest({ service, request, repoAliases,
        owner: p.owner, meta: p, hub, hubRepoIds: this.options.hubRepoIds });
      if (policyRef && !isAutoReview && (!p.autoApproveEligible || p.autoApproveRuleId !== policyRef || c.autoApproveRuleId !== policyRef ||
          !await this.ruleAllows(hub, request, p.owner, policyRef, repoAliases))) throw Error('POLICY_NOT_DELEGATED');
      const approvers = this.approvers(hub, request, c, repoAliases);
      if (c.tier !== 'GATED' || c.project !== p.project || approvers.minApprovers !== p.minApprovers ||
          !equalValue(approvers.eligibleApprovers, p.eligibleApprovers)) throw Error('POLICY_CHANGED');
    }
    return repoAliases;
  }

  private async issue(p: ActionProposal, thread: ApprovalThread, vote: ApprovalVote) {
    const grant = grantFor(p, thread, vote);
    try {
      await this.ledger.issueGrant(grant);
    } catch (error) {
      const existing = await this.ledger.getGrant(grant.grantId).catch(() => undefined);
      if (!existing || existing.changeDigest !== grant.changeDigest || existing.resourceScope !== grant.resourceScope) {
        throw error;
      }
    }
    await this.seals.putAsync(p.id + '.vote', vote);
    return grant.grantId;
  }

  rejected(id: string) { return this.seals.hasAsync(id + '.rejected'); }

  async rejectVote(id: string, approver: string, reason = 'REJECTED'): Promise<void> {
    await this.seals.voting(id, async lease => {
      const p = await this.proposal(id);
      if (!p.eligibleApprovers.includes(approver)) throw Error('INELIGIBLE');
      const receipt = await this.receipt(id);
      if (await this.voted(id) || receipt && receipt.status !== 'waiting') throw Error('ALREADY_AUTHORIZED');
      if (await this.rejected(id)) return;
      lease?.assertHeld();
      await this.seals.putAsync(id + '.rejected', { approver, reason, rejectedAt: Date.now() });
      if (p.sessionId) this.activeState(p.sessionId)?.pendingProposals.delete(id);
    });
  }

  async authorizeVote(id: string, source: string): Promise<VoteOutcome> {
    return this.seals.voting<VoteOutcome>(id, async lease => {
      const p = await this.proposal(id);
      if (await this.rejected(id)) throw Error('ALREADY_REJECTED');
      const thread = await this.thread(id);
      if (!thread || !source.trim() || Buffer.byteLength(source) > 65536) throw Error('INVALID_BINDING');
      if (await this.voted(id)) throw Error('ALREADY_AUTHORIZED');
      await this.current(p);
      const approver = await this.options.authority(p, thread, source);
      if (!p.eligibleApprovers.includes(approver) || expired(p)) throw Error('INELIGIBLE');
      const prior = await this.votes(id);
      if (prior.some(v => v.approver === approver || v.source === source)) throw Error('DUPLICATE_APPROVER');
      const approvalNoteRef = digest([p.owner.channel, p.owner.permissionDomain, source]);
      const vote = { approver, source, authorizedAt: Date.now(), approvalNoteRef };
      lease?.assertHeld();
      await this.seals.putAsync(approvalNoteRef + '.vote', { id, approver });
      const votes = await this.seals.appendVoteAsync(id, vote, lease);
      const progress = { approvedCount: votes.length, requiredCount: p.minApprovers };
      if (votes.length < p.minApprovers) return { ...progress, ready: false };
      lease?.assertHeld();
      const group = votes.length === 1 ? vote : { ...vote, approver: canonical(votes.map(v => v.approver)), source: digest(votes) };
      return { ...progress, ready: true, grantId: await this.issue(p, thread, group) };
    });
  }

  async authorizeByPolicy(id: string, ruleId: string) {
    return this.seals.voting(id, async lease => {
      const p = await this.proposal(id);
      if (await this.rejected(id)) throw Error('ALREADY_REJECTED');
      if (!ruleId || !p.autoApproveEligible || p.autoApproveRuleId !== ruleId || await this.voted(id) ||
          (await this.votes(id)).length) throw Error('POLICY_NOT_DELEGATED');
      await this.current(p, ruleId);
      if (this.options.onAutoApproveBudget && !await this.options.onAutoApproveBudget(p)) throw Error('BUDGET_EXCEEDED');
      lease?.assertHeld();
      if (!await this.bound(id)) await this.bind(id, p.owner, 'policy/' + ruleId, 0);
      const thread = await this.seals.getAsync<ApprovalThread>(id + '.thread');
      return this.issue(p, thread, { policyRef: ruleId, source: p.policyDigest, approver: 'policy/' + ruleId,
        authorizedAt: Date.now() });
    });
  }

  async authorizeAutoReview(id: string, reviewer: string) {
    return this.seals.voting(id, async lease => {
      const p = await this.proposal(id);
      if (await this.rejected(id)) throw Error('ALREADY_REJECTED');
      const approver = reviewer.trim();
      const principal = approver.startsWith('jev:') ? approver.slice(4).trim() : '';
      if (!principal || !p.eligibleApprovers.includes(principal) || await this.voted(id) || (await this.votes(id)).length)
        throw Error('POLICY_NOT_DELEGATED');
      const policyRef = 'jev/auto-review';
      await this.current(p, policyRef);
      if (this.options.onAutoApproveBudget && !await this.options.onAutoApproveBudget(p)) throw Error('BUDGET_EXCEEDED');
      lease?.assertHeld();
      if (!await this.bound(id)) await this.bind(id, p.owner, policyRef + '/' + approver, 0);
      const thread = await this.seals.getAsync<ApprovalThread>(id + '.thread');
      return this.issue(p, thread, { policyRef, source: p.policyDigest, approver, authorizedAt: Date.now() });
    });
  }

  private async record(p: ActionProposal, status: ExecutionReceipt['status'], summary: string,
    result?: ExchangeResult, fact?: Receipt) {
    const output = result ? scrub(result.data, this.secretValues()) : undefined;
    const data: ExecutionReceipt = {
      proposalId: p.id, effectId: p.effectId, requestDigest: p.requestDigest, status, summary,
      appliedCount: fact?.appliedCount ?? 0, totalCount: 1, executedAt: new Date().toISOString(),
      ...(result && (result.exitCode === undefined ? { httpStatus: result.status } : { exitCode: result.exitCode })),
      ...(output !== undefined && { output, outputDigest: digest(output) }), ...(fact && { ledgerSeq: fact.seq }),
    };
    const signature = createHmac('sha256', this.options.signingKey).update(canonical(data)).digest('hex');
    const prior = await this.receipt(p.id);
    if (prior && (prior.status !== 'unknown' || status === 'unknown')) return this.trackReceipt(p, prior);
    const receipt = { ...data, signature };
    if (prior) await this.seals.putReplaceAsync(p.id + '.receipt', receipt);
    else await this.seals.putAsync(p.id + '.receipt', receipt);
    return this.trackReceipt(p, receipt);
  }

  // Use the sealed receipt even when another gateway instance settled the attempt.
  private trackReceipt(p: ActionProposal, receipt: ExecutionReceipt) {
    if (p.sessionId && receipt.status !== 'waiting') {
      this.activeState(p.sessionId)?.pendingProposals.delete(p.id);
      if (receipt.status === 'confirmed' && p.carrier !== 'plan') this.confirmMutation(p.sessionId, receipt.executedAt, p.id);
    }
    return receipt;
  }

  private async fromFact(p: ActionProposal, fact: Receipt, result?: ExchangeResult) {
    if (fact.attemptId !== p.id || fact.effectId !== p.effectId || fact.targetDigest !== targetDigest(p))
      throw Error('BINDING_MISMATCH');
    let status: ExecutionReceipt['status'] = 'partial';
    if (fact.outcome === 'CONFIRMED') status = 'confirmed';
    else if (fact.outcome === 'PROVEN_NO_EFFECT') status = result?.status === 412 ? 'stale' : 'failed';
    return this.record(p, status, fact.evidenceSummary, result, fact);
  }

  private async settle(p: ActionProposal, result: ExchangeResult, applied: boolean, reconciled = false) {
    const confirmed = p.carrier === 'plan' ? '方案已获批准。' : '目标已确认执行。';
    const rejected = result.status === 412 ? '目标拒绝了已过期的版本条件。' : '目标已拒绝请求。';
    const evidenceSummary = applied ? confirmed : rejected;
    const kind = applied ? 'RECONCILED_CONFIRMED' : 'RECONCILED_NO_EFFECT';
    let fact: Receipt;
    try {
      fact = await this.ledger.settleAttempt({ attemptId: p.id, outcome: applied ? 'CONFIRMED' : 'PROVEN_NO_EFFECT',
        appliedCount: applied ? 1 : 0, totalCount: 1, evidenceSummary,
        evidenceDigest: digest([p.effectId, result.status, result.exitCode, result.data]) },
      reconciled ? { kind, reasonCode: 'READ_BACK', detail: evidenceSummary } : undefined);
    } catch {
      // The settlement transaction may have committed before its acknowledgement was lost.
      const durable = await this.ledger.latestReceipt(p.id).catch(() => undefined);
      if (!durable) return this.unknown(p);
      fact = durable;
    }
    return this.fromFact(p, fact, result);
  }

  private unknown(p: ActionProposal, result?: ExchangeResult) {
    return this.record(p, 'unknown', '发送结果还未核实，只能按原编号查证。', result);
  }

  private async verifyGrant(grant: ReturnType<typeof grantFor>) {
    const active = await this.ledger.getGrant(grant.grantId);
    if (Object.entries(grant).some(([key, v]) => v !== active[key as keyof typeof grant])) throw Error('INVALID_GRANT');
  }

  async commit(id: string, grantId: string): Promise<ExecutionReceipt> {
    return this.seals.voting(id, async lease => {
      const p = await this.proposal(id);
      const vote = await this.seals.getAsync<ApprovalVote>(id + '.vote');
      const thread = await this.seals.getAsync<ApprovalThread>(id + '.thread');
      const grant = grantFor(p, thread, vote);
      if (grantId !== grant.grantId) throw Error('INVALID_GRANT');
      const existing = await this.receipt(id);
      if (existing) return this.trackReceipt(p, existing);
      this.ledger.assertAvailable();
      const attempt = await this.ledger.getAttempt(id);
      if (attempt) {
        const fact = await this.ledger.latestReceipt(id);
        if (fact) return this.fromFact(p, fact);
        if (attempt.state === 'MAY_HAVE_APPLIED') return this.unknown(p);
        if (attempt.state === 'PREPARED') await this.ledger.markAborted(id, 'INTERRUPTED');
        return this.record(p, 'stale', '先前准备已中断，未发送请求。');
      }
      if (expired(p)) return this.record(p, 'stale', '批准已过期，未发送请求。');
      await this.verifyGrant(grant);
      let repoAliases;
      try { repoAliases = await this.current(p); }
      catch { return this.record(p, 'stale', '授权或保护状态已变化，未发送请求。'); }
      const binding = { grantId, reservationId: id, resourceScope: p.resourceScope };
      const epoch = await this.ledger.reserveAndAcquireEpoch({ ...binding, requestedBudget: 1 },
        { attemptId: id, effectId: p.effectId, targetDigest: targetDigest(p) });
      let marking = false;
      let result: ExchangeResult;
      try {
        await this.seals.advanceAsync(digest(p.resourceScope), epoch);
        const beforeSend = async () => {
          if (marking) throw Error('GRANT_SPENT');
          await this.current(p, vote.policyRef);
          const baseline = await this.baseline(p.owner, p.precheck);
          if (baseline.baselineDigest !== p.baselineDigest || baseline.baselineVersion !== p.baselineVersion)
            throw Error('STALE');
          await this.protection(p, p.protectionEpoch);
          if (expired(p)) throw Error('EXPIRED');
          lease?.assertHeld();
          marking = true;
          await this.ledger.markMayHaveApplied(id, epoch, binding);
          this.ledger.assertAvailable();
        };
        result = await this.execute(p.owner, p.frozenRequest, { effectId: p.effectId, fencingEpoch: epoch,
          etag: p.precheck?.serviceId === p.serviceId ? p.baselineVersion : undefined, beforeSend }, repoAliases);
        if (!marking) throw Error('MISSING_SEND_MARK');
      } catch (error) {
        if (marking) {
          const durable = await this.ledger.getAttempt(id).catch(() => undefined);
          if (durable?.state !== 'PREPARED') return this.unknown(p);
        }
        await this.ledger.markAborted(id, 'PRE_SEND_REJECTED');
        const failed = error instanceof Error && ['UNSUPPORTED_GIT_ACTION', 'INVALID_CONTENT', 'INVALID_WEBHOOK'].includes(error.message);
        return this.record(p, failed ? 'failed' : 'stale', '发送前核对未通过，未发送请求。');
      }
      // Only explicit terminal HTTP statuses establish definite application or definite non-effect.
      // Ambiguous responses (202, 207, other 2xx, 3xx, 408, 409, 429, 5xx, non-zero exit) stay unknown for read-back.
      const applied = definiteApplied(result);
      if (!applied && !definiteNoEffect(result)) return this.unknown(p, result);
      return this.settle(p, result, applied);
    });
  }

  async reconcile(effectId: string): Promise<ExecutionReceipt> {
    const attempt = await this.ledger.activeAttempt(effectId);
    if (!attempt) throw Error('ATTEMPT_NOT_FOUND');
    const id = attempt.attemptId;
    return this.seals.voting(id, async () => {
      const p = await this.proposal(id);
      if (p.effectId !== effectId || targetDigest(p) !== attempt.targetDigest) throw Error('BINDING_MISMATCH');
      const prior = await this.receipt(id);
      if (prior && prior.status !== 'unknown') return this.trackReceipt(p, prior);
      const fact = await this.ledger.latestReceipt(id);
      if (fact) return this.fromFact(p, fact);
      if (attempt.state !== 'MAY_HAVE_APPLIED') throw Error('NOT_DISPATCHED');
      let result: ExchangeResult | undefined;
      let applied: boolean | undefined;
      try {
        const spec = p.reconcile;
        if (spec) {
          result = await this.lookup(p.owner, spec);
          if (spec.matchPointer && !equalValue(getJsonPointer(result.data, spec.matchPointer), spec.matchValue))
            return this.unknown(p);
          const status = spec.statusPointer ? getJsonPointer(result.data, spec.statusPointer) : result.data;
          const positive = spec.successValues?.some(v => equalValue(v, status)) ??
            (!!spec.matchPointer && !spec.statusPointer && !spec.failureValues);
          const negative = spec.failureValues?.some(v => equalValue(v, status)) ?? false;
          if (positive !== negative) applied = positive;
        } else if (p.carrier === 'plan') {
          // The local approval itself is the effect. Recover its evidence without issuing another grant.
          if (!await this.seals.hasAsync(id + '.vote') || !await this.seals.hasAsync(id + '.thread'))
            return this.unknown(p);
          const vote = await this.seals.getAsync<ApprovalVote>(id + '.vote');
          const thread = await this.seals.getAsync<ApprovalThread>(id + '.thread');
          const grant = grantFor(p, thread, vote);
          if (vote.policyRef || attempt.grantId !== grant.grantId) return this.unknown(p);
          await this.verifyGrant(grant);
          result = { status: 200, data: { approved: true } };
          applied = true;
        } else {
          const service = this.service(p.serviceId, p.owner);
          if (service.kind === 'git' && p.frozenRequest.carrier === 'git') {
            const data = await gitEvidence(service, p.frozenRequest, effectId);
            if (data) { result = { status: 200, data }; applied = true; }
          }
        }
      } catch { return this.unknown(p); }
      if (!result || applied === undefined) return this.unknown(p);
      return this.settle(p, result, applied, true);
    });
  }
}
