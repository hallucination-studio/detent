import { createHmac } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { EffectClearinghouse } from '../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import { authorityFromVerifier, type Authority, type PreparedChange, type Result } from '../executor/change.ts';
import { ArtifactStore } from '../executor/artifact-store.ts';
import { deriveAdapterCapabilities } from '../executor/adapters/schema.ts';
import { emptyHubRepository, loadHubRepository, synthesizeHubRegistrations, type HubRepository } from '../executor/hub.ts';
import { HubRevisionManager, type HubActivationApproval } from '../executor/hub-revision.ts';
import { policy, type Policy, type Registration } from '../executor/connectors/registry.ts';
import type { LocalOptions, Target } from '../executor/connectors/target.ts';
import { EphemeralSecretStore } from '../executor/exchange/secrets.ts';
import { isPermittedConnectionOrigin } from '../executor/exchange/envelope.ts';
import { EMPTY_REPO_REVISION, syncRepoMirror } from '../executor/connectors/git.ts';
import { evaluateHubGovernance } from '../executor/policy-eval.ts';
import { classification } from '../executor/connectors/types.ts';
import { createExecutorClient, type ExecutorService } from '../executor/service.ts';
import { Executor } from '../executor/execution.ts';
import { MysqlSealStore } from '../executor/relay/control-plane.ts';
import { Seals, type SealBackend } from '../executor/seal.ts';
import { createRoleMysqlClient, type MysqlClient } from '../storage/src/index.ts';
import {
  createGitSignatureRevisionVerifier, type ApprovalVerifier, type HubRevisionVerifier,
} from './approvals.ts';
import { ensureGitLabConnection } from './gitlab/connections.ts';
import { gitlabMergeRequestTarget } from './gitlab/target.ts';
import { controlDatabase, gitlabSettings, projectRouting, loadConnections, setting } from './config.ts';
import { GitLabClient } from '../gitlab/src/index.ts';

export type { ApprovalVerifier, HubRevisionVerifier };

export interface VcsTargetRegistration {
  identityPrefix?: string;
  create: (spec: {
    projectId: number | string; policy: Policy; env: NodeJS.ProcessEnv; stop?: LocalOptions['stop'];
    changeDir: string; signingKey: string; sealBackend?: SealBackend; requireBackendLock?: boolean;
    artifactDomain?: string; artifactStore?: ArtifactStore;
  }) => { origin: string; endpoint: Target } | undefined;
}
export type VcsTargetRegistry = ReadonlyMap<string, VcsTargetRegistration>;
const registeredTargets = new Map<string, VcsTargetRegistration>();

export function registerVcsTarget(binding: string, registration: VcsTargetRegistration): void {
  if (typeof binding !== 'string' || !/^[\w.-]{1,128}$/.test(binding) || typeof registration?.create !== 'function')
    throw Error('INVALID_VCS_TARGET');
  registeredTargets.set(binding, registration);
}

export interface ExecutionHostOptions {
  vcsTargets?: VcsTargetRegistry;
  repos?: ReadonlyMap<string, string>;
  controlClient?: MysqlClient;
  hubRevisionVerifier?: HubRevisionVerifier;
  approvalVerifier?: ApprovalVerifier;
  checkUnattendedBudget?: (change: PreparedChange) => Promise<boolean> | boolean;
}

export async function channelAuthority(verifier?: ApprovalVerifier) {
  if (verifier) return authorityFromVerifier(verifier);
  const { gitlabApprovalVerifier } = await import('./gitlab/delivery.ts');
  const { settings, ...connection } = gitlabSettings();
  return authorityFromVerifier(gitlabApprovalVerifier({ ...settings, ...projectRouting(settings.projectId),
    client: new GitLabClient({ ...connection, collabToken: '' }) }));
}

export function execution(verify: Authority, opts: ExecutionHostOptions = {}) {
  const effectiveVerify = opts.approvalVerifier ? authorityFromVerifier(opts.approvalVerifier) : verify;
  const url = process.env.DETENT_EXECUTOR_URL;
  if (!url) return localExecutionHost(effectiveVerify, opts);
  const token = setting('DETENT_EXECUTOR_TOKEN'), cardKey = setting('DETENT_CARD_KEY');
  if (cardKey.length < 32 || cardKey === token) throw Error('INVALID_CARD_KEY');
  const service = createExecutorClient(url, token);
  const env = process.env;
  const repo = env.DETENT_GIT_REPO, remoteUrl = env.DETENT_GIT_REMOTE;
  let remoteHub: HubRepository | undefined;
  async function refreshHubRevision(): Promise<{ ok: boolean; revision?: string; reason?: string }> {
    if (!repo) return { ok: true, reason: 'NO_HUB_REPO' };
    let revision: string | undefined;
    try {
      revision = (await service.hubInfo?.())?.revision;
      if (!revision) {
        remoteHub = undefined;
        return { ok: false, reason: 'MISSING_EXECUTOR_HUB_REVISION' };
      }
      if (revision === EMPTY_REPO_REVISION) {
        if (remoteHub && remoteHub.revision !== revision) return { ok: false, revision, reason: 'EMPTY_HUB_REVISION' };
        remoteHub = emptyHubRepository();
        return { ok: true, revision };
      }
      syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined, readToken: env.GITLAB_READ_TOKEN });
      // The mirror can be ahead of the active revision. The loader verifies the exact commit.
      remoteHub = loadHubRepository(repo, revision, {}, env);
      return { ok: true, revision };
    } catch {
      return revision ? { ok: false, revision, reason: 'EXECUTOR_HUB_REVISION_UNAVAILABLE' }
        : { ok: false, reason: 'EXECUTOR_HUB_INFO_UNAVAILABLE' };
    }
  }
  return {
    executor: service,
    service,
    cardKey,
    secrets: [token, cardKey],
    currentHub: () => remoteHub,
    refreshHubRevision,
    close: async () => undefined,
  };
}

const envKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const vcsProjectId = z.union([
  z.int().positive(),
  z.string().min(1).max(256).regex(/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/).refine(
    value => !value.split('/').some(seg => seg === '.' || seg === '..'),
  ),
]);
const staticRegistration = z.strictObject({
  policy: policy.refine(p => p.action.kind !== 'adapter'),
  origin: z.string().min(1),
  gitlabProjectId: vcsProjectId,
  readKey: envKey,
  writeKey: envKey,
});

function isValidVcsProjectId(projectId: unknown): projectId is number | string {
  return vcsProjectId.safeParse(projectId).success;
}

const defaultVcsTarget = {
  identityPrefix: 'gitlab:',
  create({ projectId, policy, env, changeDir, ...options }) {
    const baseUrl = env.GITLAB_BASE_URL || env.GITLAB_URL, readToken = env.GITLAB_READ_TOKEN, writeToken = env.GITLAB_WRITE_TOKEN;
    if (!baseUrl || !readToken || !writeToken || !isValidVcsProjectId(projectId)) return;
    return {
      origin: baseUrl + '/projects/' + encodeURIComponent(String(projectId)),
      endpoint: gitlabMergeRequestTarget({ policy, baseUrl, projectId, readToken, writeToken,
        stateDir: join(changeDir, 'gitlab-targets', policy.operation), ...options }),
    };
  },
} satisfies VcsTargetRegistration;

async function resolveGitLabRevisionApproval(
  client: GitLabClient,
  hubProjectId: number | string,
  sha: string,
  botId?: string,
): Promise<HubActivationApproval | undefined> {
  const merged = await client.listMergedMergeRequestsForCommit(hubProjectId, sha);
  const mr = merged.find(item => item.merge_commit_sha === sha) ?? (merged.length === 1 ? merged[0] : undefined);
  if (!mr?.author?.id) return undefined;
  const approvals = await client.getMergeRequestApprovals(hubProjectId, mr.iid);
  const approverIds = [...new Set(
    (approvals.approved_by ?? [])
      .filter(entry => entry.user && entry.user.bot !== true && Number.isSafeInteger(entry.user.id) && entry.user.id > 0)
      .map(entry => 'gitlab:' + entry.user.id),
  )];
  return {
    authorId: 'gitlab:' + mr.author.id,
    approverIds,
    mrIid: mr.iid,
    sourceSha: sha,
    ...(botId ? { botId: 'gitlab:' + botId } : {}),
  };
}

function createGitLabMrRevisionVerifier(
  client: GitLabClient,
  hubProjectId: number | string,
  botId?: string,
): HubRevisionVerifier {
  return {
    kind: 'gitlab-mr',
    async verify({ revision }) {
      return resolveGitLabRevisionApproval(client, hubProjectId, revision, botId);
    },
  };
}

function parseKeyOwnerMap(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('INVALID_HUB_KEY_OWNER_MAP');
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && value.trim()) map[key] = value.trim();
  }
  return map;
}

export function wantsLocalExecution(env: NodeJS.ProcessEnv = process.env): boolean {
  const repo = env.DETENT_GIT_REPO;
  const dynamic = Boolean(repo && (registeredTargets.size || env.GITLAB_WRITE_TOKEN || env.DETENT_CONNECTIONS || env.DETENT_CONNECTIONS_FILE));
  return Boolean(env.DETENT_TARGETS || dynamic);
}

function cliRepos(provided: ExecutionHostOptions['repos'], raw: string | undefined) {
  const source = provided ? Object.fromEntries(provided) : raw ? JSON.parse(raw) : {};
  const alias = z.string().regex(/^[\w.-]{1,128}$/).refine(v => !['.', '..', '.git', '__proto__'].includes(v.toLowerCase()));
  const path = z.string().refine(v => isAbsolute(v) && !/[\0\r\n]/.test(v));
  return new Map(Object.entries(z.record(alias, path).parse(source)));
}

export function reloadConnectionsFromFile(env: NodeJS.ProcessEnv = process.env) {
  const next = loadConnections(env);
  for (const { envelope, readAuth, writeAuth } of next.values()) {
    if (envelope.carrier === 'http') {
      if (!isPermittedConnectionOrigin(envelope.origin, envelope)) throw Error('INVALID_ORIGIN');
      if (envelope.read && !readAuth || envelope.write && !writeAuth) throw Error('MISSING_IDENTITY');
    }
    if (envelope.carrier === 'ssh' && envelope.auth?.kind === 'static-key' && !readAuth) throw Error('MISSING_IDENTITY');
  }
  return ensureGitLabConnection(next, env);
}

export function localExecutionHost(verify: Authority, opts: ExecutionHostOptions = {}) {
  const env = process.env;
  const repo = env.DETENT_GIT_REPO, remoteUrl = env.DETENT_GIT_REMOTE;
  if (!wantsLocalExecution(env) && !(repo && opts.vcsTargets?.size)) return;
  const vcsTargets = new Map<string, VcsTargetRegistration>([
    ['gitlab', defaultVcsTarget], ...registeredTargets, ...opts.vcsTargets ?? [],
  ]);
  const resolveTarget = (binding = 'gitlab') => vcsTargets.get(binding) ?? (binding === 'vcs' ? vcsTargets.get('gitlab') : undefined);
  const defaultPrefix = resolveTarget()?.identityPrefix ?? defaultVcsTarget.identityPrefix;
  const vcsEnv = Object.freeze({ ...env });
  const repos = cliRepos(opts.repos, env.DETENT_CLI_REPOS);
  const effectiveVerify = opts.approvalVerifier ? authorityFromVerifier(opts.approvalVerifier) : verify;
  const config = env.DETENT_TARGETS ? z.array(staticRegistration).nonempty().parse(JSON.parse(setting('DETENT_TARGETS'))) : [];
  let connections = ensureGitLabConnection(loadConnections(env), env);
  const ephemeralSecrets = new EphemeralSecretStore();
  const baseUrl = env.GITLAB_BASE_URL || env.GITLAB_URL, readToken = env.GITLAB_READ_TOKEN, writeToken = env.GITLAB_WRITE_TOKEN;
  const fixedSecrets = [setting('DETENT_LEDGER_KEY'), setting('DETENT_CHANGE_KEY'), setting('DETENT_CARD_KEY')];
  for (const { readKey, writeKey } of config) fixedSecrets.push(setting(readKey), setting(writeKey));
  if (repo && writeToken) fixedSecrets.push(writeToken);
  function validatedSecrets(registry: typeof connections) {
    const mounted = [...registry.values()].flatMap(c => c.allSecrets);
    const protectedKeys = [env.GITLAB_REPLY_KEY, env.DEEPSEEK_API_KEY, env.GITLAB_COLLAB_TOKEN, env.DETENT_EXECUTOR_TOKEN,
      env.BOT_TURN_KEY, env.GITLAB_TOKEN, env.DETENT_WORKER_SECRET, env.DETENT_IM_APPROVAL_SECRET];
    if (fixedSecrets.slice(0, 3).some(k => k.length < 32 || mounted.includes(k)) || new Set(fixedSecrets).size !== fixedSecrets.length ||
        fixedSecrets.some(s => [readToken, env.GITLAB_WEBHOOK_SECRET, env.GITLAB_WEBHOOK_TOKEN].includes(s)) ||
        [...fixedSecrets, ...mounted].some(s => protectedKeys.includes(s))) throw Error('REUSED_KEY');
    return [...new Set([...fixedSecrets, ...mounted])];
  }
  const secrets = validatedSecrets(connections);
  const changeDir = setting('DETENT_CHANGE_DIR');
  const artifactDomain = env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub';
  const artifactStore = new ArtifactStore(env.DETENT_ARTIFACT_DIR?.trim() || join(changeDir, 'artifacts'));
  const ownsControl = !opts.controlClient && Boolean(controlDatabase(env));
  const controlClient = opts.controlClient ?? (ownsControl ? createRoleMysqlClient('control') : undefined);
  const sealBackend = controlClient ? new MysqlSealStore(controlClient) : undefined;
  const requireBackendLock = Boolean(controlClient);
  const seals = sealBackend
    ? new Seals(undefined, secrets[1], { backend: sealBackend, requireBackendLock, artifactStore, artifactDomain })
    : new Seals(changeDir, secrets[1], { artifactStore, artifactDomain });
  const signingKey = createHmac('sha256', secrets[1]).update('detent/gitlab-target/v1').digest('hex');
  const adapterKey = createHmac('sha256', secrets[1]).update('detent/adapter-target/v1').digest('hex');
  const ledger = new EffectClearinghouse(createRoleMysqlClient('clearinghouse'), Buffer.from(secrets[0]), { ownsClient: true });
  const stop = new ShrinkOnlyKillSwitch(createRoleMysqlClient('kill_switch'), {}, { ownsClient: true });
  const fixed: Registration[] = config.map(({ policy, origin, readKey, writeKey, gitlabProjectId }) => {
    const targetRead = setting(readKey), targetWrite = setting(writeKey);
    const stateDir = join(changeDir, 'gitlab-targets', ...(policy.callerProjects ? [policy.operation] : []));
    const endpoint = gitlabMergeRequestTarget({ policy, baseUrl: origin, projectId: gitlabProjectId,
      readToken: targetRead, writeToken: targetWrite, stop, stateDir, signingKey, sealBackend, requireBackendLock,
      artifactDomain, artifactStore });
    return { policy, origin: origin + '/projects/' + encodeURIComponent(String(gitlabProjectId)), endpoint };
  });
  const hubId = env.GITLAB_PROJECT_ID || env.GITLAB_HUB_PROJECT_ID || env.DETENT_PROJECT_ID;
  const resolvedHubProjectId: number | string | undefined = hubId
    ? (/^\d+$/.test(hubId) ? Number(hubId) : (isValidVcsProjectId(hubId) ? hubId : undefined))
    : undefined;
  const bootstrapOwners = (env.DETENT_HUB_BOOTSTRAP_OWNERS ?? '')
    .split(',').map(v => v.trim()).filter(Boolean);
  const hubManager = new HubRevisionManager<Registration[]>(bootstrapOwners);
  const allowedSignersFile = env.DETENT_HUB_ALLOWED_SIGNERS_FILE?.trim() || undefined;
  const gpgHome = env.DETENT_HUB_GPG_HOME?.trim() || undefined;
  const revisionVerifier: HubRevisionVerifier | undefined = opts.hubRevisionVerifier
    ?? (allowedSignersFile || gpgHome
      ? createGitSignatureRevisionVerifier({
        allowedSignersFile,
        gpgHome,
        keyOwnerMap: parseKeyOwnerMap(env.DETENT_HUB_KEY_OWNER_MAP),
      })
      : (remoteUrl && baseUrl && readToken && resolvedHubProjectId !== undefined
        ? createGitLabMrRevisionVerifier(new GitLabClient({ baseUrl, readToken, collabToken: '' }), resolvedHubProjectId, env.GITLAB_BOT_ID)
        : undefined));
  let hub: HubRepository | undefined;
  let registrations = fixed;

  function loadHubAt(sha: string, registry = connections): HubRepository {
    if (!repo) throw Error('NO_HUB_REPO');
    const sources = { connections: registry, http: env.MONITORING_BASE_URL && env.MONITORING_PATHS ? [{
      name: 'monitoring', baseUrl: env.MONITORING_BASE_URL, paths: env.MONITORING_PATHS.split(','),
      readToken: env.MONITORING_READ_TOKEN, level: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'confidential'),
      maxStalenessSeconds: Number(env.MONITORING_MAX_AGE_SECONDS ?? 120),
    }] : [] };
    return sha === EMPTY_REPO_REVISION ? emptyHubRepository(sources) : loadHubRepository(repo, sha, sources, env);
  }

  function compileHub(loaded: HubRepository, registry = connections, redactions = secrets): Registration[] {
    const domain = env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub';
    const defaultLevel = classification.parse(env.DETENT_SOURCE_LEVEL ?? 'internal');
    const createTarget = (factory: VcsTargetRegistration, projectId: number | string, policy: Policy) =>
      factory.create({ projectId, policy, env: vcsEnv, stop, changeDir,
        signingKey, sealBackend, requireBackendLock, artifactDomain, artifactStore });
    const generated = synthesizeHubRegistrations(loaded, {
      domain, callerProjects: hubId ? [hubId] : [],
      defaultIdentityPrefix: binding => resolveTarget(binding)?.identityPrefix ?? defaultPrefix,
      defaultLevel,
      connections: registry, repos, stateDir: join(changeDir, 'adapter-targets'), signingKey: adapterKey, stop,
      secrets: ephemeralSecrets, extraSecrets: redactions, sealBackend, requireBackendLock, artifactDomain, artifactStore,
      makeGitTarget({ projectId, policy, binding }) {
        const factory = resolveTarget(binding);
        return factory && createTarget(factory, projectId, policy);
      },
    });
    const all = [...fixed, ...generated.registrations];
    const operation = 'hub.propose_mr';
    const factory = resolveTarget(env.DETENT_HUB_VCS_BINDING || undefined);
    const owners = loaded.rootOwners ?? bootstrapOwners;
    if (hubId && resolvedHubProjectId !== undefined && factory && owners.length &&
        (factory !== defaultVcsTarget || baseUrl && readToken && writeToken) &&
        !all.some(r => r.policy.operation === operation)) {
      const prefix = factory.identityPrefix ?? defaultPrefix;
      const ref = env.DETENT_GIT_REF?.replace(/^refs\/heads\//, '');
      const p = policy.parse({ domain, operation, target: operation, budgetKey: operation, resourceScope: 'hub',
        project: hubId, callerProjects: [...new Set([hubId, ...loaded.hubProjects.map(project => project.id)])],
        level: defaultLevel, ttlSeconds: 1800, unknowns: '合入时间与生效版本待核实',
        approvers: [...new Set(owners.map(id => /^\d+$/.test(id) ? prefix + id : id))], minApprovers: 1,
        action: { kind: 'git', base: ref && ref !== 'HEAD' ? ref : 'main', paths: ['**'], allowedBranchPrefixes: ['detent/'] } });
      const target = createTarget(factory, resolvedHubProjectId, p);
      if (target) all.push({ policy: p, ...target });
    }
    if (new Set(all.map(r => r.policy.operation)).size !== all.length) throw Error('DUPLICATE_OPERATION');
    return all;
  }

  function refreshConnections() {
    const next = reloadConnectionsFromFile(env);
    const redactions = validatedSecrets(next);
    // Recompile the already approved revision. In-flight targets keep their original registry.
    const loaded = hub && loadHubAt(hub.revision, next);
    const compiled = loaded ? compileHub(loaded, next, redactions) : fixed;
    secrets.splice(0, secrets.length, ...redactions);
    connections = next;
    hub = loaded;
    registrations = compiled;
  }

  let lastRejectedHub: string | undefined;
  function warnHubRejected(sha: string, reason: string) {
    const key = sha + ':' + reason;
    if (lastRejectedHub === key) return;
    lastRejectedHub = key;
    console.warn('HUB_REVISION_REJECTED', sha, reason);
  }

  function activateLoaded(next: HubRepository, approval: HubActivationApproval, allowUnverifiedInitial: boolean) {
    const activation = hubManager.activate(next, approval, compileHub, { allowUnverifiedInitial });
    if (!activation.ok) {
      warnHubRejected(next.revision, activation.reason);
      return { ok: false as const, revision: next.revision, reason: activation.reason };
    }
    try {
      // Sanity-check compiled registrations after swap; roll back atomically if invariants fail.
      if (new Set(activation.active.compiled.map(r => r.policy.operation)).size !== activation.active.compiled.length) {
        throw Error('DUPLICATE_OPERATION');
      }
      registrations = activation.active.compiled;
      hub = activation.active.hub;
      lastRejectedHub = undefined;
      return { ok: true as const, revision: activation.active.revision };
    } catch (err) {
      const rolled = hubManager.rollback();
      if (rolled) {
        registrations = rolled.compiled;
        hub = rolled.hub;
      }
      const reason = err instanceof Error ? err.message : 'POST_ACTIVATION_FAILED';
      console.warn('HUB_REVISION_ROLLBACK', next.revision, reason);
      return { ok: false as const, revision: next.revision, reason };
    }
  }

  function reloadLocalSync() {
    if (!repo) return { ok: true, reason: 'NO_HUB_REPO' };
    const sha = syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined,
      readToken: remoteUrl ? env.GITLAB_READ_TOKEN : undefined, allowEmpty: true });
    if (sha === hub?.revision) return { ok: true, revision: sha };
    if (sha === EMPTY_REPO_REVISION && hubManager.active) {
      warnHubRejected(sha, 'EMPTY_HUB_REVISION');
      return { ok: false, revision: sha, reason: 'EMPTY_HUB_REVISION' };
    }
    const next = loadHubAt(sha);
    return activateLoaded(
      next,
      { authorId: 'host', approverIds: bootstrapOwners, ...(env.GITLAB_BOT_ID ? { botId: 'gitlab:' + env.GITLAB_BOT_ID } : {}) },
      !hubManager.active && (sha === EMPTY_REPO_REVISION || !remoteUrl || bootstrapOwners.length === 0),
    );
  }

  async function refreshHubRevision(): Promise<{ ok: boolean; revision?: string; reason?: string }> {
    if (!repo) return { ok: true, reason: 'NO_HUB_REPO' };
    if (!remoteUrl) return reloadLocalSync();
    const sha = syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined,
      readToken: env.GITLAB_READ_TOKEN, includeRefs: revisionVerifier?.kind === 'git-signature', allowEmpty: true });
    if (sha === hub?.revision) return { ok: true, revision: sha };
    if (sha === EMPTY_REPO_REVISION && hubManager.active) {
      warnHubRejected(sha, 'EMPTY_HUB_REVISION');
      return { ok: false, revision: sha, reason: 'EMPTY_HUB_REVISION' };
    }
    const next = loadHubAt(sha);
    if (!hubManager.active && (sha === EMPTY_REPO_REVISION || bootstrapOwners.length === 0)) {
      return activateLoaded(next, { authorId: 'host', approverIds: [] }, true);
    }
    if (!revisionVerifier) {
      warnHubRejected(sha, 'MISSING_HUB_REVISION_VERIFIER');
      return { ok: false, revision: sha, reason: 'MISSING_HUB_REVISION_VERIFIER' };
    }
    const rootOwners = hubManager.active?.hub.rootOwners ?? bootstrapOwners;
    const approval = await revisionVerifier.verify({
      repoPath: repo,
      revision: sha,
      rootOwners,
      ...(env.GITLAB_BOT_ID ? { botId: 'gitlab:' + env.GITLAB_BOT_ID } : {}),
    }).catch(err => {
      console.warn('HUB_APPROVAL_LOOKUP_FAILED', sha, err instanceof Error ? err.message : 'UNKNOWN');
      return undefined;
    });
    if (!approval) {
      warnHubRejected(sha, 'UNVERIFIED_HUB_REVISION');
      return { ok: false, revision: sha, reason: 'UNVERIFIED_HUB_REVISION' };
    }
    // A connection refresh may have completed while approval was being verified.
    return activateLoaded(next.sources.connections === connections ? next : loadHubAt(sha), approval, false);
  }

  class LocalExecutor extends Executor {
    protected override registered() {
      // Remote hubs refresh asynchronously via refreshHubRevision() using the pluggable HubRevisionVerifier.
      // Local-only repos reload synchronously so tests/dev mirrors observe commits immediately.
      if (repo && !remoteUrl) reloadLocalSync();
      return registrations;
    }

    override async authorizeByPolicy(id: string, policyRef: string): Promise<string> {
      const c = await this.changeAsync(id);
      if (c.delegateReady !== true) throw Error('POLICY_NOT_DELEGATED');
      if (opts.checkUnattendedBudget && !await opts.checkUnattendedBudget(c)) {
        throw Error('UNATTENDED_BUDGET_EXCEEDED');
      }
      return super.authorizeByPolicy(id, policyRef);
    }
  }

  const executor = new LocalExecutor(seals, ledger, stop, registrations, effectiveVerify, {
    artifactStore,
    async policyEvaluator(c) {
      const reg = registrations.find(r => r.policy.operation === c.operation);
      if (!reg) return { allowed: false, reason: 'UNREGISTERED_OPERATION' };
      const { action, project, approvers, minApprovers } = reg.policy;
      const adapter = action.kind === 'adapter' ? hub?.hubAdapters.find(a => a.meta.id === action.adapterId) : undefined;
      const [projectName, segment] = c.operation.split('.');
      const spec = hub?.hubProjects.find(p =>
        reg.policy.resourceScope === p.id || reg.policy.resourceScope.startsWith(p.id + ':'));
      const environment = spec && Object.hasOwn(spec.environments, segment) ? segment : undefined;
      const systems = [...action.kind === 'adapter' ? [action.binding, action.adapterId] : [action.kind],
        'global', 'all', projectName, project, ...spec ? [spec.id] : []];
      type Changes = { files?: object; binaryFiles?: object; deleteFiles?: string[] };
      const payload = c.payload as Changes & { candidate?: Changes };
      const candidate = payload.candidate ?? payload;
      const input = { operation: c.operation, project, timestampIso: new Date().toISOString(), actorId: c.owner.speakerId,
        environment, candidate, payload,
        ...(action.kind === 'adapter' ? { resourceSlots: action.resourceSlots } : {}),
        changedPaths: [...Object.keys(candidate.files ?? {}), ...Object.keys(candidate.binaryFiles ?? {}), ...candidate.deleteFiles ?? []],
        metadata: { target: c.target, units: c.units, level: c.level, payloadDigest: c.payloadDigest } };
      const governance = await evaluateHubGovernance({
        capabilities: adapter && deriveAdapterCapabilities(adapter),
        checks: hub?.hubChecks ?? [],
        matchScopes: systems,
        evalInput: input,
        base: { eligibleApprovers: approvers, minDistinctApprovers: minApprovers ?? 1 },
      });
      if (!governance.allowed) return governance;
      return {
        allowed: true,
        minApprovers: governance.minApprovers,
        eligibleApprovers: governance.eligibleApprovers,
        requiresHuman: governance.requiresHuman,
      };
    },
  });

  const service = executor.asService();
  return {
    executor,
    service,
    cardKey: secrets[2],
    secrets,
    artifactStore,
    currentHub: () => hub,
    refreshConnections,
    refreshHubRevision,
    close: async () => {
      await Promise.all([ledger.close(), stop.close(), ownsControl && controlClient ? controlClient.close() : Promise.resolve()]);
    },
  };
}

export async function decide(executor: ExecutorService, id: string, source: string,
  waiting?: (result: Result) => Promise<void>, issuedGrant?: string): Promise<Result> {
  const c = await executor.change(id);
  const grantId = issuedGrant ?? await executor.authorize(id, source);
  // Poll only before reservation, only for an explicitly closed condition. Never retry uncertainty.
  for (;;) {
    const result = await executor.commit(id, grantId);
    if (!c.condition || result.execution !== 'waiting') return result;
    await waiting?.(result);
    waiting = undefined;
    await delay(Math.min(5000, Math.max(1, Date.parse(c.expiresAt) - Date.now()), c.condition.windowMs));
  }
}

export async function reconcile(executor: ExecutorService, id: string, opts: { readOnly?: boolean } = {}) {
  const status = await executor.status(id);
  if (status.execution !== 'unknown' && status.execution !== 'partial') return status;
  const c = await executor.change(id);
  if (opts.readOnly === true) {
    if (executor.lookupOnly) await executor.lookupOnly(c.effectId);
    else throw Error('READ_ONLY_LOOKUP_UNAVAILABLE');
  } else {
    await executor.reconcile(c.effectId);
  }
  return executor.status(id);
}
