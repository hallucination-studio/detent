import { createHmac } from 'node:crypto';
import type { EffectClearinghouse, Receipt } from '../../clearinghouse/src/index.ts';
import {
  ancestorScopes, gatewayActionRequestSchema, gatewayCallMetaSchema, gatewayIssues, maxClassification, partitionSchema, visible,
  type ActionProposal, type ApprovalLocation, type ApprovalThread, type ApprovalVote, type Authority,
  type Classification, type ExecutionReceipt, type GatewayActionRequest, type GatewayCallMeta, type GatewayDispatchResult,
  type GatewayIssue, type GatewayService, type HubSnapshot, type Partition, type SessionReadMark, type VoteOutcome,
} from '../contracts.ts';
import { redactSecretsOnly } from '../connectors/types.ts';
import { executeCli } from '../exchange/cli.ts';
import { executeHttpExchange, scrub, type ExchangeResult, type WriteGuards } from '../exchange/http.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { executeSqlRead } from '../exchange/sql.ts';
import { executeSsh } from '../exchange/ssh.ts';
import { listServiceSummaries, mintEphemeralSshCredential, MissingMintParameterError, type CarrierHooks,
  type KeyringRegistry, type ResolvedService } from '../keyring/index.ts';
import { assertSafeJsonValue, canonical, code, digest, getJsonPointer, type Seals, type SealLockLease } from '../seal.ts';
import { grantFor, targetDigest } from './authority.ts';
import { classifyRequest, isHubRepo, type HubRepoIds } from './classifier.ts';
import { executeGitAction, gitEvidence, verifyMergeRule } from './git.ts';

type Maybe<T> = T | Promise<T>;
type ReceiptResult = ExchangeResult & { secrets: () => string[] };
type Target = Pick<ActionProposal, 'project' | 'environment' | 'resourceScope' | 'serviceId'>;
type Ledger = Pick<EffectClearinghouse, 'assertAvailable' | 'issueGrant' | 'getGrant' | 'getAttempt' |
  'reserveAndAcquireEpoch' | 'markMayHaveApplied' | 'markAborted' | 'settleAttempt' | 'latestReceipt' | 'activeAttempt'>;

export interface GatewayOptions extends CarrierHooks {
  readonly deferAutoApprove?: boolean;
  keyring: KeyringRegistry; seals: Seals; ledger: Ledger; signingKey: string;
  killSwitch: { assertNotHeld(scopes: readonly string[], expectedEpoch?: number): Maybe<number> };
  authority: Authority; currentHub: () => Maybe<HubSnapshot | undefined>; hubRepoIds?: HubRepoIds;
  onTaint?: (sessionId: string, level: Classification) => Maybe<void>;
  onAutoApproveBudget?: (proposal: ActionProposal) => Maybe<boolean>;
  proposalTtlSeconds?: number; defaultRootOwners?: readonly string[];
}

const denied = (reason: string, ...issues: GatewayIssue[]): GatewayDispatchResult =>
  ({ tier: 'DENY', outcome: 'denied', reason, ...(issues.length && { issues }) });
const expired = (at: string) => !(Date.parse(at) > Date.now());
const nowIso = () => new Date().toISOString();
function applied({ status, exitCode }: ExchangeResult) {
  if (exitCode !== undefined) return exitCode === 0;
  if ([200, 201, 204].includes(status)) return true;
  if ([400, 401, 403, 404, 405, 410, 412, 413, 415, 422].includes(status)) return false;
  // A transport status alone cannot settle an ambiguous send.
}
const safeCode = (value: unknown): value is string => typeof value === 'string' && /^[A-Z0-9_]{2,48}$/.test(value);
function safeResponseHeaders(headers: Headers, secrets: readonly string[]) {
  const names = ['etag', 'last-modified', 'content-type', 'retry-after', 'x-total', 'x-total-pages', 'x-next-page', 'x-page', 'x-per-page', 'link'];
  const out: Record<string, string> = {};
  for (const name of names) {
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
  lastReadAt: string; maxTaintLevel: Classification; readCount: number;
  lastConfirmedMutationAt?: string; lastConfirmedProposalId?: string; pending: Map<string, string>;
}

export class RatchetGateway implements GatewayService {
  private readonly sessionReadMarks = new Map<string, SessionState>();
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

  listServices(owner: Partition) { return listServiceSummaries(this.options.keyring, partitionSchema.parse(owner).audience); }

  private activeState(id: string) {
    const state = this.sessionReadMarks.get(id);
    if (!state) return;
    for (const [key, at] of state.pending) if (expired(at)) state.pending.delete(key);
    if (state.readCount || state.lastConfirmedMutationAt || state.pending.size) return state;
    this.sessionReadMarks.delete(id);
  }
  sessionReadMark(sessionId: string): SessionReadMark | undefined {
    const state = this.activeState(sessionId);
    if (!state) return;
    const { pending, ...mark } = state;
    return Object.freeze({ sessionId, ...mark, pendingProposalIds: Object.freeze([...pending.keys()]) });
  }
  private sessionState(id: string): SessionState {
    const active = this.activeState(id);
    if (active) return active;
    const state: SessionState = { lastReadAt: '', maxTaintLevel: 'public', readCount: 0, pending: new Map() };
    this.sessionReadMarks.set(id, state);
    return state;
  }
  private confirmMutation(sessionId: string, at: string, proposalId: string) {
    const state = this.sessionState(sessionId);
    if (state.lastConfirmedMutationAt && state.lastConfirmedMutationAt > at) return;
    state.lastConfirmedMutationAt = at;
    state.lastConfirmedProposalId = proposalId;
  }

  private service(id: string, owner: Partition): ResolvedService {
    const s = this.options.keyring.get(id);
    if (!s || !visible(s.level, owner.audience)) throw Error('AUDIENCE_DENIED');
    const { fetch, sshRunner, cliRunner, sqlRunner } = this.options;
    if (!fetch && !sshRunner && !cliRunner && !sqlRunner) return s;
    return Object.assign(Object.create(s), { fetch: fetch ?? s.fetch, sshRunner: sshRunner ?? s.sshRunner,
      cliRunner: cliRunner ?? s.cliRunner, sqlRunner: sqlRunner ?? s.sqlRunner });
  }

  private redactionSecrets() {
    // Keep references for late OAuth tokens, even if SIGHUP replaces the issuing service.
    const groups = new Set<string[]>();
    for (const service of this.options.keyring.values()) groups.add(service.allSecrets);
    return () => {
      for (const service of this.options.keyring.values()) groups.add(service.allSecrets);
      const values = new Set([this.options.signingKey]);
      for (const group of groups) for (const secret of group) values.add(secret);
      return [...values].sort((a, b) => b.length - a.length);
    };
  }

  private async execute(owner: Partition, r: GatewayActionRequest, binarySecrets: () => string[],
    guards: WriteGuards = {}): Promise<ExchangeResult> {
    if (r.carrier === 'plan') {
      await guards.beforeSend?.();
      return { status: 200, data: { approved: true } };
    }
    const s = this.service(r.serviceId, owner);
    if (s.kind === 'http' && r.carrier === 'http') return executeHttpExchange(s, r, guards, binarySecrets);
    if (s.kind === 'git' && r.carrier === 'git') return executeGitAction(s, r, { ...guards, binarySecrets });
    if (s.kind === 'sql' && r.carrier === 'sql') {
      const result = await executeSqlRead(s, r);
      return { status: 200, data: result.rows, truncated: result.truncated };
    }
    const command = (exitCode: number, data: unknown) => ({ status: exitCode === 0 ? 200 : 422, exitCode, data });
    if (s.kind === 'cli' && r.carrier === 'cli') {
      const result = await executeCli(s, r, guards.beforeSend);
      return { ...command(result.exitCode, result), truncated: result.truncated };
    }
    if (s.kind !== 'ssh' || r.carrier !== 'ssh') throw Error('WRONG_SERVICE');
    const ephemeral: string[] = [];
    const handle = s.auth.kind === 'http-minted-ephemeral' ? await mintEphemeralSshCredential(s,
      this.service(s.auth.issuerServiceId, owner), { ...r.mintParams, ...(r.assetId && { assetId: r.assetId }),
        ...(r.account && { account: r.account }), targetHost: s.host }, this.secrets, 15000, ephemeral) : undefined;
    const result = await executeSsh(s, r, this.secrets, handle, guards.beforeSend);
    return command(result.exitCode, scrub(result, ephemeral.sort((a, b) => b.length - a.length)));
  }

  private protection({ project, environment, resourceScope, serviceId }: Target, expectedEpoch?: number) {
    const base = [project, environment, serviceId].filter(Boolean).join(':');
    const scopes = new Set([serviceId, ...ancestorScopes(base), base, ...ancestorScopes(resourceScope), resourceScope]);
    return this.options.killSwitch.assertNotHeld([...scopes], expectedEpoch);
  }

  private async baseline(owner: Partition, spec: NonNullable<ActionProposal['precheck']>) {
    const { carrier, serviceId, path, query, jsonPointer, expectedValue, expectedEtag } = spec;
    const service = this.service(serviceId, owner);
    const read = { serviceId, path, query, responseMode: 'json' as const };
    const result = carrier === 'http' && service.kind === 'http'
      ? await executeHttpExchange(service, { ...read, carrier, method: 'GET' }, { noRedirects: true })
      : carrier === 'git' && service.kind === 'git'
        ? await executeGitAction(service, { ...read, carrier, action: 'api_get' }) : undefined;
    if (!result || result.status !== 200 || result.truncated) throw Error('PRECHECK_FAILED');
    const value = getJsonPointer(result.data, jsonPointer ?? '');
    const etag = result.headers?.get('etag');
    if (value === undefined || expectedValue !== undefined && canonical(expectedValue) !== canonical(value) ||
        expectedEtag !== undefined && etag !== expectedEtag) throw Error('PRECHECK_FAILED');
    return this.seals.sign(canonical([value, expectedEtag]));
  }

  private policyDigest(hub: HubSnapshot | undefined, service: ResolvedService | undefined, precheck?: ActionProposal['precheck']) {
    const services = new Set<ResolvedService>();
    if (service) services.add(service);
    if (service?.kind === 'ssh' && service.auth.kind === 'http-minted-ephemeral') {
      const issuer = this.options.keyring.get(service.auth.issuerServiceId);
      if (issuer) services.add(issuer);
    }
    if (precheck) {
      const source = this.options.keyring.get(precheck.serviceId);
      if (source) services.add(source);
    }
    const configs = [...services].map(({ allSecrets, fetch, sshRunner, cliRunner, sqlRunner, ...config }) => config);
    // Compute directly from live keyring so SIGHUP changes always invalidate stale proposals.
    return this.seals.sign(canonical({ revision: hub?.revision, services: configs }));
  }

  // Fallback: project/env owners -> defaultRootOwners -> [] (channel-verified human members, never anonymous).
  private approvers(hub: HubSnapshot | undefined, r: GatewayActionRequest, c: Target) {
    const rootOnly = r.carrier === 'git' && 'repo' in r && r.repo !== undefined &&
      isHubRepo(this.options.hubRepoIds, r.repo);
    const projects = hub?.governance.projects;
    const project = !rootOnly && projects && Object.hasOwn(projects, c.project) ? projects[c.project] : undefined;
    const env = project && c.environment && Object.hasOwn(project.environments, c.environment)
      ? project.environments[c.environment] : undefined;
    const roots = hub?.rootOwners.length ? hub.rootOwners : this.options.defaultRootOwners ?? [];
    const group = env ?? project;
    return { eligibleApprovers: [...new Set(group?.owners ?? roots)], minApprovers: group?.minApprovers ?? 1 };
  }
  private async ruleAllows(hub: HubSnapshot | undefined, r: GatewayActionRequest, owner: Partition, ruleId?: string) {
    if (!ruleId || !hub || hub.isBootstrap) return false;
    const rules = hub.governance.autoApprove.filter(rule => rule.id === ruleId);
    if (rules.length !== 1) return false;
    const rule = rules[0];
    if (rule.kind === 'http_rule') return r.carrier === 'http' && rule.serviceId === r.serviceId && rule.method === r.method;
    const s = this.service(r.serviceId, owner);
    if (r.carrier !== 'git' || r.action !== 'merge_mr' || s.kind !== 'git') return false;
    try { return await verifyMergeRule(s, r, rule, this.options.hubRepoIds); }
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
      request = action.data;
      meta = options.data;
    } catch { return denied('INVALID_REQUEST'); }

    const hub = await this.options.currentHub();
    const service = request.carrier === 'plan' ? {
      kind: 'plan' as const, id: 'plan' as const, level: owner.audience, allSecrets: [], canWrite: true,
    } : this.options.keyring.get(request.serviceId);
    if (!service) return denied('UNKNOWN_SERVICE', { path: 'request.serviceId', code: 'UNKNOWN_SERVICE' });
    const { tier, reason, read, project, environment, resourceScope, autoApproveRuleId } =
      classifyRequest({ service, request, meta, owner, hub, hubRepoIds: this.options.hubRepoIds });
    const { id: serviceId, level } = service, { carrier } = request;
    if (tier === 'DENY') {
      if (reason === 'WRONG_SERVICE') return denied(reason, { path: 'request.carrier', code: reason, expectedCarrier: service.kind, providedCarrier: carrier });
      return reason === 'AUDIENCE_DENIED' ? denied(reason, { path: 'request.serviceId', code: reason }) : denied(reason);
    }
    if (service.kind === 'ssh' && service.auth.kind === 'http-minted-ephemeral') {
      const issuer = this.options.keyring.get(service.auth.issuerServiceId);
      if (!issuer || !visible(issuer.level, owner.audience)) return denied('AUDIENCE_DENIED');
    }
    const target = { project, environment, resourceScope, serviceId };
    if (meta.precheck && (tier === 'AUTO' || carrier === 'plan')) return denied('INVALID_PRECHECK');
    if (tier === 'AUTO') return this.automatic(owner, sessionId, request, level, read, target, service.canWrite);
    const secrets = this.redactionSecrets();
    if (!service.canWrite) return denied('MISSING_WRITE_IDENTITY');
    let protectionEpoch = 0;
    try { protectionEpoch = await this.protection(target); }
    catch { return denied('PROTECTION_HELD'); }
    const { precheck } = meta;
    let baselineDigest: string | undefined;
    if (precheck) {
      const source = this.options.keyring.get(precheck.serviceId);
      if (!source || !visible(source.level, owner.audience)) return denied('AUDIENCE_DENIED');
      if (source.kind !== precheck.carrier) return denied('WRONG_SERVICE');
      try { baselineDigest = await this.baseline(owner, precheck); }
      catch { return denied('PRECHECK_FAILED', { path: 'meta.precheck', code: 'PRECHECK_FAILED' }); }
    }

    const eligible = await this.ruleAllows(hub, request, owner, autoApproveRuleId);
    const now = Date.now(), requestDigest = digest(request), id = code();
    const values = secrets();
    const clean = (value: string) => redactSecretsOnly(value, values);
    const proposal: ActionProposal = {
      id, owner, sessionId, ...target, carrier, level, requestDigest, protectionEpoch, frozenRequest: request,
      effectId: digest([owner.permissionDomain, serviceId, meta.idempotencyKey ?? [requestDigest, baselineDigest ?? id]]),
      precheck, baselineDigest, policyDigest: this.policyDigest(hub, service.kind === 'plan' ? undefined : service, precheck),
      autoApproveEligible: eligible, ...(autoApproveRuleId !== undefined && { autoApproveRuleId }),
      ...this.approvers(hub, request, target), summary: clean(meta.summary ?? actionName(request)),
      ...(meta.rollbackHint !== undefined && { rollbackHint: meta.rollbackHint && clean(meta.rollbackHint) }),
      unknowns: carrier === 'plan' ? '方案仅锁定实施范围与步骤，后续具体变更仍按网关边界逐项核验。' : '执行后仍需核实实际影响。',
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (this.options.proposalTtlSeconds ?? 900) * 1000).toISOString(),
    };
    await this.seals.putAsync(id + '.proposal', proposal);
    const gated = { outcome: 'gated', tier: 'GATED', proposal } as const;
    if (!this.options.deferAutoApprove && eligible && autoApproveRuleId) {
      const grant = await this.authorizeByPolicy(id, autoApproveRuleId).catch(error => {
        if (!(error instanceof Error && ['POLICY_NOT_DELEGATED', 'BUDGET_EXCEEDED'].includes(error.message))) throw error;
      });
      if (grant) return { ...gated, autoApproved: true, receipt: await this.commit(id, grant) };
    }
    this.sessionState(sessionId).pending.set(id, gated.proposal.expiresAt);
    return gated;
  }

  private async automatic(owner: Partition, sessionId: string, r: GatewayActionRequest, level: Classification,
    read: boolean, target: Target, canWrite: boolean): Promise<GatewayDispatchResult> {
    if (!read) {
      if (!canWrite) return denied('MISSING_WRITE_IDENTITY');
      try { await this.protection(target); }
      catch { return denied('PROTECTION_HELD'); }
    }
    const currentSecrets = this.redactionSecrets();
    try {
      const result = await this.execute(owner, r, currentSecrets);
      const { status, data, truncated } = result;
      let taintLevel = this.activeState(sessionId)?.maxTaintLevel ?? 'public';
      if (read && (status >= 200 && status < 300 || data != null)) {
        const state = this.sessionState(sessionId);
        state.lastReadAt = nowIso();
        state.maxTaintLevel = maxClassification(state.maxTaintLevel, level);
        state.readCount++;
        await this.options.onTaint?.(sessionId, state.maxTaintLevel);
        taintLevel = state.maxTaintLevel;
      }
      const secrets = currentSecrets();
      const headers = r.carrier === 'http' && result.headers && safeResponseHeaders(result.headers, secrets);
      const observedAt = nowIso();
      return { outcome: 'executed', tier: 'AUTO', read, status, ...(headers && { headers }),
        data: scrub(data, secrets), truncated, observedAt, taintLevel };
    } catch (error) {
      const err = error as { code?: unknown; cause?: { code?: unknown } };
      const candidate = [error instanceof Error && error.message, err?.code, err?.cause?.code].find(safeCode);
      const reason = candidate && redactSecretsOnly(candidate, currentSecrets()) === candidate ? candidate : 'EXCHANGE_FAILED';
      console.warn('GATEWAY_EXCHANGE_FAILED', JSON.stringify({ serviceId: r.serviceId, carrier: r.carrier, read, reason }));
      if (error instanceof MissingMintParameterError) {
        return denied(reason, ...error.params.map(name => ({
          path: 'request.mintParams.' + name, code: reason, message: 'Missing mint parameter: ' + name,
        })));
      }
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
    if (!threadId.trim() || !Number.isSafeInteger(root) || root < 0 || canonical(p.owner) !== canonical(owner)) throw Error('INVALID_BINDING');
    await this.seals.putAsync(id + '.thread', { id: threadId, root, boundAt: Date.now(), approvalLocation });
  }

  private async optional<T>(name: string) {
    return this.seals.findAsync<T>(name);
  }

  thread(id: string) { return this.optional<ApprovalThread>(id + '.thread'); }
  bound(id: string) { return this.seals.hasAsync(id + '.thread'); }
  voted(id: string) { return this.seals.hasAsync(id + '.vote'); }
  async votes(id: string) { return await this.optional<ApprovalVote[]>(id + '.votes') ?? []; }
  async receipt(id: string) {
    const r = await this.optional<ExecutionReceipt>(id + '.receipt');
    if (!r || r.status === 'waiting') return r;
    const p = await this.optional<ActionProposal>(id + '.proposal');
    return p ? this.trackReceipt(p, r) : r;
  }

  private locked<T>(id: string, run: (p: ActionProposal, lease?: SealLockLease) => Promise<T>) {
    return this.seals.voting(id, async lease => run(await this.proposal(id), lease));
  }
  private async checkLive(p: ActionProposal, policyRef?: string) {
    if (expired(p.expiresAt)) throw Error('EXPIRED');
    const hub = await this.options.currentHub();
    const service = p.carrier === 'plan' ? undefined : this.options.keyring.get(p.serviceId);
    if (this.policyDigest(hub, service, p.precheck) !== p.policyDigest) throw Error('POLICY_CHANGED');
    if (policyRef && (!p.autoApproveEligible || p.autoApproveRuleId !== policyRef ||
        !await this.ruleAllows(hub, p.frozenRequest, p.owner, policyRef))) throw Error('POLICY_NOT_DELEGATED');
    await this.protection(p, p.protectionEpoch);
  }
  private requireApprover(p: ActionProposal, approver: string) {
    if (!approver.trim() || p.eligibleApprovers.length && !p.eligibleApprovers.includes(approver)) throw Error('INELIGIBLE');
  }
  private async issue(p: ActionProposal, thread: ApprovalThread, vote: ApprovalVote) {
    const grant = grantFor(p, thread, vote);
    try { await this.ledger.issueGrant(grant); }
    catch (error) {
      const existing = await this.ledger.getGrant(grant.grantId).catch(() => undefined);
      if (!existing || existing.changeDigest !== grant.changeDigest || existing.resourceScope !== grant.resourceScope) throw error;
    }
    await this.seals.putAsync(p.id + '.vote', vote);
    return grant.grantId;
  }
  rejected(id: string) { return this.seals.hasAsync(id + '.rejected'); }

  async rejectVote(id: string, approver: string, reason = 'REJECTED'): Promise<void> {
    await this.locked(id, async (p, lease) => {
      this.requireApprover(p, approver);
      const [receipt, voted, rejected] = await Promise.all([
        this.optional<ExecutionReceipt>(id + '.receipt'),
        this.voted(id),
        this.rejected(id),
      ]);
      if (voted || receipt && receipt.status !== 'waiting') throw Error('ALREADY_AUTHORIZED');
      if (rejected) return;
      lease?.assertHeld();
      await this.seals.putAsync(id + '.rejected', { approver, reason, rejectedAt: Date.now() });
      if (p.sessionId) this.activeState(p.sessionId)?.pending.delete(id);
    });
  }

  async authorizeVote(id: string, source: string): Promise<VoteOutcome> {
    return this.locked<VoteOutcome>(id, async (p, lease) => {
      const [rejected, thread, voted] = await Promise.all([
        this.rejected(id),
        this.thread(id),
        this.voted(id),
      ]);
      if (rejected) throw Error('ALREADY_REJECTED');
      if (!thread || !source.trim() || Buffer.byteLength(source) > 65536) throw Error('INVALID_BINDING');
      if (voted) throw Error('ALREADY_AUTHORIZED');
      await this.checkLive(p);
      const approver = await this.options.authority(p, thread, source);
      this.requireApprover(p, approver);
      if (expired(p.expiresAt)) throw Error('INELIGIBLE');
      const prior = await this.votes(id);
      if (prior.some(v => v.approver === approver || v.source === source)) throw Error('DUPLICATE_APPROVER');
      const approvalNoteRef = digest([p.owner.channel, p.owner.permissionDomain, source]);
      const vote = { approver, source, authorizedAt: Date.now(), approvalNoteRef };
      lease?.assertHeld();
      await this.seals.putAsync(approvalNoteRef + '.vote', { id, approver });
      const votes = [...prior, vote];
      lease?.assertHeld();
      await this.seals.putReplaceAsync(id + '.votes', votes);
      const progress = { approvedCount: votes.length, requiredCount: p.minApprovers };
      if (votes.length < p.minApprovers) return { ...progress, ready: false };
      lease?.assertHeld();
      const group = votes.length === 1 ? vote : { ...vote, approver: canonical(votes.map(v => v.approver)), source: digest(votes) };
      return { ...progress, ready: true, grantId: await this.issue(p, thread, group) };
    });
  }

  async authorizeByPolicy(id: string, ruleId: string) {
    return this.locked(id, async (p, lease) => {
      const [rejected, voted, votes] = await Promise.all([
        this.rejected(id),
        this.voted(id),
        this.votes(id),
      ]);
      if (rejected) throw Error('ALREADY_REJECTED');
      if (!ruleId || voted || votes.length) throw Error('POLICY_NOT_DELEGATED');
      await this.checkLive(p, ruleId);
      if (this.options.onAutoApproveBudget && !await this.options.onAutoApproveBudget(p)) throw Error('BUDGET_EXCEEDED');
      const approver = 'policy/' + ruleId;
      lease?.assertHeld();
      let thread = await this.thread(id);
      if (!thread) {
        thread = { id: approver, root: 0, boundAt: Date.now() };
        await this.seals.putAsync(id + '.thread', thread);
      }
      return this.issue(p, thread, { policyRef: ruleId, source: p.policyDigest, approver, authorizedAt: Date.now() });
    });
  }

  private async record(p: ActionProposal, status: ExecutionReceipt['status'], summary: string,
    result?: ReceiptResult, fact?: Receipt) {
    const name = p.id + '.receipt', prior = await this.optional<ExecutionReceipt>(name);
    if (prior && (prior.status !== 'unknown' || status === 'unknown')) return this.trackReceipt(p, prior);
    const output = result ? scrub(result.data, result.secrets()) : undefined;
    const data: ExecutionReceipt = {
      proposalId: p.id, effectId: p.effectId, requestDigest: p.requestDigest, status, summary,
      appliedCount: fact?.appliedCount ?? 0, totalCount: 1, executedAt: nowIso(),
      ...(result && (result.exitCode === undefined ? { httpStatus: result.status } : { exitCode: result.exitCode })),
      ...(output !== undefined && { output, outputDigest: digest(output) }), ...(fact && { ledgerSeq: fact.seq }),
    };
    const signature = createHmac('sha256', this.options.signingKey).update(canonical(data)).digest('hex');
    const receipt = { ...data, signature };
    if (prior) await this.seals.putReplaceAsync(name, receipt);
    else await this.seals.putAsync(name, receipt);
    return this.trackReceipt(p, receipt);
  }

  private trackReceipt(p: ActionProposal, receipt: ExecutionReceipt) {
    if (p.sessionId && receipt.status !== 'waiting') {
      this.activeState(p.sessionId)?.pending.delete(p.id);
      if (receipt.status === 'confirmed' && p.carrier !== 'plan') this.confirmMutation(p.sessionId, receipt.executedAt, p.id);
    }
    return receipt;
  }

  private async fromFact(p: ActionProposal, fact: Receipt, result?: ReceiptResult) {
    if (fact.attemptId !== p.id || fact.effectId !== p.effectId || fact.targetDigest !== targetDigest(p))
      throw Error('BINDING_MISMATCH');
    const status = fact.outcome === 'CONFIRMED' ? 'confirmed' : fact.outcome !== 'PROVEN_NO_EFFECT' ? 'partial'
      : result?.status === 412 ? 'stale' : 'failed';
    return this.record(p, status, fact.evidenceSummary, result, fact);
  }
  private async settle(p: ActionProposal, result: ReceiptResult, reconciled = false) {
    const confirmed = applied(result);
    if (confirmed === undefined) return this.unknown(p, result);
    const evidenceSummary = confirmed ? (p.carrier === 'plan' ? '方案已获批准。' : '目标已确认执行。')
      : result.status === 412 ? '目标拒绝了已过期的版本条件。' : '目标已拒绝请求。';
    const kind = confirmed ? 'RECONCILED_CONFIRMED' : 'RECONCILED_NO_EFFECT';
    let fact: Receipt | undefined;
    try {
      fact = await this.ledger.settleAttempt({ attemptId: p.id, outcome: confirmed ? 'CONFIRMED' : 'PROVEN_NO_EFFECT',
        appliedCount: Number(confirmed), totalCount: 1, evidenceSummary,
        evidenceDigest: digest([p.effectId, result.status, result.exitCode, result.data]) },
      reconciled ? { kind, reasonCode: 'READ_BACK', detail: evidenceSummary } : undefined);
    } catch { fact = await this.ledger.latestReceipt(p.id).catch(() => undefined); }
    return fact ? this.fromFact(p, fact, result) : this.unknown(p);
  }
  private unknown(p: ActionProposal, result?: ReceiptResult) {
    return this.record(p, 'unknown', '发送结果还未核实，只能按原编号查证。', result);
  }

  private async authorization(p: ActionProposal) {
    const [vote, thread] = await Promise.all([
      this.seals.getAsync<ApprovalVote>(p.id + '.vote'),
      this.seals.getAsync<ApprovalThread>(p.id + '.thread'),
    ]);
    return { vote, grant: grantFor(p, thread, vote) };
  }

  private async verifyGrant(grant: ReturnType<typeof grantFor>) {
    const active = await this.ledger.getGrant(grant.grantId);
    if (Object.entries(grant).some(([key, v]) => v !== active[key as keyof typeof grant])) throw Error('INVALID_GRANT');
  }

  async commit(id: string, grantId: string): Promise<ExecutionReceipt> {
    return this.locked(id, async (p, lease) => {
      const { vote, grant } = await this.authorization(p);
      if (grantId !== grant.grantId) throw Error('INVALID_GRANT');
      const existing = await this.optional<ExecutionReceipt>(id + '.receipt');
      if (existing) return this.trackReceipt(p, existing);
      const { ledger } = this;
      ledger.assertAvailable();
      const attempt = await ledger.getAttempt(id);
      if (attempt) {
        const fact = await ledger.latestReceipt(id);
        if (fact) return this.fromFact(p, fact);
        if (attempt.state === 'MAY_HAVE_APPLIED') return this.unknown(p);
        if (attempt.state === 'PREPARED') await ledger.markAborted(id, 'INTERRUPTED');
        return this.record(p, 'stale', '先前准备已中断，未发送请求。');
      }
      await this.verifyGrant(grant);
      try { await this.checkLive(p); }
      catch { return this.record(p, 'stale', '授权或保护状态已变化，未发送请求。'); }
      const { resourceScope, effectId } = p, binding = { grantId, reservationId: id, resourceScope };
      const epoch = await ledger.reserveAndAcquireEpoch({ ...binding, requestedBudget: 1 },
        { attemptId: id, effectId, targetDigest: targetDigest(p) });
      const secrets = this.redactionSecrets();
      let marking = false, result: ExchangeResult;
      try {
        await this.seals.advanceAsync(digest(resourceScope), epoch);
        const beforeSend = async () => {
          if (marking) throw Error('GRANT_SPENT');
          if (p.precheck && await this.baseline(p.owner, p.precheck) !== p.baselineDigest) throw Error('STALE');
          await this.checkLive(p, vote.policyRef);
          lease?.assertHeld();
          marking = true;
          await ledger.markMayHaveApplied(id, epoch, binding);
          ledger.assertAvailable();
        };
        result = await this.execute(p.owner, p.frozenRequest, secrets, { effectId, fencingEpoch: epoch, beforeSend });
        if (!marking) throw Error('MISSING_SEND_MARK');
      } catch (error) {
        // Only a durable PREPARED state disproves an uncertain mark.
        if (marking && (await ledger.getAttempt(id).catch(() => undefined))?.state !== 'PREPARED') return this.unknown(p);
        await ledger.markAborted(id, 'PRE_SEND_REJECTED');
        const failed = error instanceof Error && ['UNSUPPORTED_GIT_ACTION', 'INVALID_CONTENT', 'INVALID_WEBHOOK'].includes(error.message);
        return this.record(p, failed ? 'failed' : 'stale', '发送前核对未通过，未发送请求。');
      }
      return this.settle(p, { ...result, secrets });
    });
  }
  async reconcile(effectId: string): Promise<ExecutionReceipt> {
    const attempt = await this.ledger.activeAttempt(effectId);
    if (!attempt) throw Error('ATTEMPT_NOT_FOUND');
    const id = attempt.attemptId;
    return this.locked(id, async p => {
      if (p.effectId !== effectId || targetDigest(p) !== attempt.targetDigest) throw Error('BINDING_MISMATCH');
      const prior = await this.optional<ExecutionReceipt>(id + '.receipt');
      if (prior && prior.status !== 'unknown') return this.trackReceipt(p, prior);
      const fact = await this.ledger.latestReceipt(id);
      if (fact) return this.fromFact(p, fact);
      if (attempt.state !== 'MAY_HAVE_APPLIED') throw Error('NOT_DISPATCHED');
      const secrets = this.redactionSecrets();
      let data: unknown;
      try {
        if (p.carrier === 'plan') {
          const { vote, grant } = await this.authorization(p);
          if (vote.policyRef || attempt.grantId !== grant.grantId) return this.unknown(p);
          await this.verifyGrant(grant);
          data = { approved: true };
        } else if (p.frozenRequest.carrier === 'git') {
          const service = this.service(p.serviceId, p.owner);
          if (service.kind === 'git') data = await gitEvidence(service, p.frozenRequest, effectId);
        }
      } catch { return this.unknown(p); }
      return data ? this.settle(p, { status: 200, data, secrets }, true) : prior ?? this.unknown(p);
    });
  }
}
