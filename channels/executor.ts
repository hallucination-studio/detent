import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { EffectClearinghouse } from '../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import { authorityFromVerifier, type Authority, type Result } from '../executor/change.ts';
import { ArtifactStore } from '../executor/artifact-store.ts';
import { loadHubRepository, synthesizeHubRegistrations, type HubRepository } from '../executor/hub.ts';
import { HubRevisionManager, type HubActivationApproval } from '../executor/hub-revision.ts';
import { policy, type Registration } from '../executor/connectors/registry.ts';
import { EphemeralSecretStore } from '../executor/exchange/secrets.ts';
import { syncRepoMirror } from '../executor/connectors/git.ts';
import { evaluateHubGovernance } from '../executor/policy-eval.ts';
import { classification } from '../executor/connectors/types.ts';
import { createExecutorClient, type ExecutorService } from '../executor/service.ts';
import { Executor } from '../executor/execution.ts';
import { MysqlSealStore } from '../executor/relay/control-plane.ts';
import { Seals } from '../executor/seal.ts';
import { createRoleMysqlClient, type MysqlClient } from '../storage/src/index.ts';
import { ensureGitLabConnection } from './gitlab/connections.ts';
import { gitlabMergeRequestTarget } from './gitlab/target.ts';
import { gitlabSettings, projectRouting, loadConnections, setting } from './config.ts';
import { GitLabClient } from '../gitlab/src/index.ts';

export async function channelAuthority() {
  const { gitlabApprovalVerifier } = await import('./gitlab/delivery.ts');
  const { settings, ...connection } = gitlabSettings();
  return authorityFromVerifier(gitlabApprovalVerifier({ ...settings, ...projectRouting(settings.projectId),
    client: new GitLabClient({ ...connection, collabToken: '' }) }));
}

export function execution(verify: Authority, opts: { controlClient?: MysqlClient } = {}) {
  const url = process.env.DETENT_EXECUTOR_URL;
  if (!url) return localExecutionHost(verify, opts);
  const token = setting('DETENT_EXECUTOR_TOKEN'), cardKey = setting('DETENT_CARD_KEY');
  if (cardKey.length < 32 || cardKey === token) throw Error('INVALID_CARD_KEY');
  const service = createExecutorClient(url, token);
  return {
    executor: service,
    service,
    cardKey,
    secrets: [token, cardKey],
    currentHub: () => undefined as HubRepository | undefined,
    refreshHubRevision: async () => ({ ok: true, reason: 'REMOTE_EXECUTOR' }),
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

export function localExecutionHost(verify: Authority, opts: { controlClient?: MysqlClient } = {}) {
  const env = process.env;
  const repo = env.DETENT_GIT_REPO, remoteUrl = env.DETENT_GIT_REMOTE;
  const dynamic = repo && (env.GITLAB_WRITE_TOKEN || env.DETENT_CONNECTIONS || env.DETENT_CONNECTIONS_FILE);
  if (!env.DETENT_TARGETS && !dynamic) return;
  const config = env.DETENT_TARGETS ? z.array(staticRegistration).nonempty().parse(JSON.parse(setting('DETENT_TARGETS'))) : [];
  const connections = ensureGitLabConnection(loadConnections(env), env);
  const ephemeralSecrets = new EphemeralSecretStore();
  const baseUrl = env.GITLAB_BASE_URL || env.GITLAB_URL, readToken = env.GITLAB_READ_TOKEN, writeToken = env.GITLAB_WRITE_TOKEN;
  const secrets = [setting('DETENT_LEDGER_KEY'), setting('DETENT_CHANGE_KEY'), setting('DETENT_CARD_KEY')];
  for (const { readKey, writeKey } of config) secrets.push(setting(readKey), setting(writeKey));
  if (dynamic && writeToken) secrets.push(writeToken);
  const mounted = [...connections.values()].flatMap(c => c.allSecrets);
  const protectedKeys = [env.GITLAB_REPLY_KEY, env.DEEPSEEK_API_KEY, env.GITLAB_COLLAB_TOKEN, env.DETENT_EXECUTOR_TOKEN,
    env.BOT_TURN_KEY, env.GITLAB_TOKEN, env.DETENT_WORKER_SECRET];
  if (secrets.slice(0, 3).some(k => k.length < 32 || mounted.includes(k)) || new Set(secrets).size !== secrets.length ||
      secrets.some(s => [readToken, env.GITLAB_WEBHOOK_SECRET, env.GITLAB_WEBHOOK_TOKEN].includes(s)) ||
      [...secrets, ...mounted].some(s => protectedKeys.includes(s))) throw Error('REUSED_KEY');
  secrets.push(...new Set(mounted.filter(k => !secrets.includes(k))));
  const changeDir = setting('DETENT_CHANGE_DIR');
  const artifactStore = new ArtifactStore(env.DETENT_ARTIFACT_DIR?.trim() || join(changeDir, 'artifacts'));
  const ownsControl = !opts.controlClient && Boolean(env.DETENT_CONTROL_MYSQL_DATABASE);
  const controlClient = opts.controlClient ?? (ownsControl ? createRoleMysqlClient('control') : undefined);
  const seals = controlClient
    ? new Seals(undefined, secrets[1], {
      backend: new MysqlSealStore(controlClient),
      artifactStore,
      artifactDomain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
    })
    : new Seals(changeDir, secrets[1], {
      artifactStore,
      artifactDomain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
    });
  const signingKey = createHmac('sha256', secrets[1]).update('detent/gitlab-target/v1').digest('hex');
  const adapterKey = createHmac('sha256', secrets[1]).update('detent/adapter-target/v1').digest('hex');
  const ledger = new EffectClearinghouse(createRoleMysqlClient('clearinghouse'), Buffer.from(secrets[0]), { ownsClient: true });
  const stop = new ShrinkOnlyKillSwitch(createRoleMysqlClient('kill_switch'), {}, { ownsClient: true });
  const fixed: Registration[] = config.map(({ policy, origin, readKey, writeKey, gitlabProjectId }) => {
    const targetRead = setting(readKey), targetWrite = setting(writeKey);
    const stateDir = join(changeDir, 'gitlab-targets', ...(policy.callerProjects ? [policy.operation] : []));
    const endpoint = gitlabMergeRequestTarget({ policy, baseUrl: origin, projectId: gitlabProjectId,
      readToken: targetRead, writeToken: targetWrite, stop, stateDir, signingKey });
    return { policy, origin: origin + '/projects/' + encodeURIComponent(String(gitlabProjectId)), endpoint };
  });
  const hubId = env.GITLAB_PROJECT_ID || env.GITLAB_HUB_PROJECT_ID || env.DETENT_PROJECT_ID;
  const resolvedHubProjectId: number | string | undefined = hubId
    ? (/^\d+$/.test(hubId) ? Number(hubId) : (isValidVcsProjectId(hubId) ? hubId : undefined))
    : undefined;
  const bootstrapOwners = (env.DETENT_HUB_BOOTSTRAP_OWNERS ?? '')
    .split(',').map(v => v.trim()).filter(Boolean);
  const hubManager = new HubRevisionManager<Registration[]>(bootstrapOwners);
  const hubClient = remoteUrl && baseUrl && readToken && resolvedHubProjectId !== undefined
    ? new GitLabClient({ baseUrl, readToken, collabToken: '' })
    : undefined;
  let hub: HubRepository | undefined;
  let registrations = fixed;

  function loadHubAt(sha: string): HubRepository {
    if (!repo) throw Error('NO_HUB_REPO');
    return loadHubRepository(repo, sha, { connections, http: env.MONITORING_BASE_URL && env.MONITORING_PATHS ? [{
      name: 'monitoring', baseUrl: env.MONITORING_BASE_URL, paths: env.MONITORING_PATHS.split(','),
      readToken: env.MONITORING_READ_TOKEN, level: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'confidential'),
      maxStalenessSeconds: Number(env.MONITORING_MAX_AGE_SECONDS ?? 120),
    }] : [] }, {});
  }

  function compileHub(loaded: HubRepository): Registration[] {
    const generated = synthesizeHubRegistrations(loaded, {
      domain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub', callerProjects: hubId ? [hubId] : [],
      defaultIdentityPrefix: 'gitlab:', defaultLevel: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'internal'),
      connections, stateDir: join(changeDir, 'adapter-targets'), signingKey: adapterKey, stop,
      secrets: ephemeralSecrets, extraSecrets: secrets,
      makeGitTarget({ projectId, policy, binding }) {
        if (binding && binding !== 'gitlab' && binding !== 'vcs' || !baseUrl || !readToken || !writeToken) return;
        if (!isValidVcsProjectId(projectId)) return;
        return {
          origin: baseUrl + '/projects/' + encodeURIComponent(String(projectId)),
          endpoint: gitlabMergeRequestTarget({ policy, baseUrl, projectId, readToken, writeToken, stop,
            stateDir: join(changeDir, 'gitlab-targets', policy.operation), signingKey }),
        };
      },
    });
    const all = [...fixed, ...generated.registrations];
    if (new Set(all.map(r => r.policy.operation)).size !== all.length) throw Error('DUPLICATE_OPERATION');
    return all;
  }

  function activateLoaded(next: HubRepository, approval: HubActivationApproval, allowUnverifiedInitial: boolean) {
    const activation = hubManager.activate(next, approval, compileHub, { allowUnverifiedInitial });
    if (!activation.ok) {
      console.warn('HUB_REVISION_REJECTED', next.revision, activation.reason);
      return { ok: false as const, revision: next.revision, reason: activation.reason };
    }
    try {
      // Sanity-check compiled registrations after swap; roll back atomically if invariants fail.
      if (new Set(activation.active.compiled.map(r => r.policy.operation)).size !== activation.active.compiled.length) {
        throw Error('DUPLICATE_OPERATION');
      }
      registrations = activation.active.compiled;
      hub = activation.active.hub;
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
    if (!repo) return registrations;
    const sha = syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined,
      readToken: remoteUrl ? env.GITLAB_READ_TOKEN : undefined });
    if (sha === hub?.revision) return registrations;
    const next = loadHubAt(sha);
    activateLoaded(
      next,
      { authorId: 'host', approverIds: bootstrapOwners, ...(env.GITLAB_BOT_ID ? { botId: 'gitlab:' + env.GITLAB_BOT_ID } : {}) },
      !hubManager.active && (!remoteUrl || bootstrapOwners.length === 0),
    );
    return registrations;
  }

  async function refreshHubRevision(): Promise<{ ok: boolean; revision?: string; reason?: string }> {
    if (!repo) return { ok: true, reason: 'NO_HUB_REPO' };
    if (!remoteUrl) {
      reloadLocalSync();
      return { ok: true, revision: hub?.revision };
    }
    const sha = syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined,
      readToken: env.GITLAB_READ_TOKEN });
    if (sha === hub?.revision) return { ok: true, revision: sha };
    const next = loadHubAt(sha);
    if (!hubManager.active && bootstrapOwners.length === 0) {
      return activateLoaded(next, { authorId: 'host', approverIds: [] }, true);
    }
    if (!hubClient || resolvedHubProjectId === undefined) {
      console.warn('HUB_REVISION_REJECTED', sha, 'MISSING_GITLAB_APPROVAL_CLIENT');
      return { ok: false, revision: sha, reason: 'MISSING_GITLAB_APPROVAL_CLIENT' };
    }
    const approval = await resolveGitLabRevisionApproval(hubClient, resolvedHubProjectId, sha, env.GITLAB_BOT_ID).catch(err => {
      console.warn('HUB_APPROVAL_LOOKUP_FAILED', sha, err instanceof Error ? err.message : 'UNKNOWN');
      return undefined;
    });
    if (!approval) {
      console.warn('HUB_REVISION_REJECTED', sha, 'UNVERIFIED_MERGED_MR');
      return { ok: false, revision: sha, reason: 'UNVERIFIED_MERGED_MR' };
    }
    return activateLoaded(next, approval, false);
  }

  class LocalExecutor extends Executor {
    protected override registered() {
      // Remote hubs refresh asynchronously via refreshHubRevision() using real GitLab MR approvals.
      // Local-only repos reload synchronously so tests/dev mirrors observe commits immediately.
      if (!repo || remoteUrl) return registrations;
      return reloadLocalSync();
    }
  }

  const executor = new LocalExecutor(seals, ledger, stop, registrations, verify, {
    async policyEvaluator(c) {
      const reg = registrations.find(r => r.policy.operation === c.operation)!;
      const { action, project, approvers, minApprovers } = reg.policy;
      const [projectName, segment] = c.operation.split('.');
      const spec = hub?.hubProjects.find(p => p.id === reg.policy.resourceScope);
      const environment = spec && Object.hasOwn(spec.environments, segment) ? segment : undefined;
      const systems = [...action.kind === 'adapter' ? [action.binding, action.adapterId] : [action.kind],
        'global', 'all', projectName, project, ...spec ? [spec.id] : []];
      const payload = c.payload as { files?: object; deleteFiles?: string[]; candidate?: { files?: object; deleteFiles?: string[] } };
      const candidate = payload.candidate ?? payload;
      const input = { operation: c.operation, project, timestampIso: new Date().toISOString(), actorId: c.owner.speakerId,
        environment,
        changedPaths: [...Object.keys(candidate.files ?? {}), ...candidate.deleteFiles ?? []],
        metadata: { target: c.target, units: c.units, level: c.level, payloadDigest: c.payloadDigest } };
      const governance = await evaluateHubGovernance({
        rules: hub?.hubPolicies ?? [],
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
  if (opts.readOnly) {
    if (executor.lookupOnly) await executor.lookupOnly(c.effectId);
    else throw Error('READ_ONLY_LOOKUP_UNAVAILABLE');
  } else if (c.steps?.length && await executor.voted(id)) {
    // Authorized composite change: advance confirmed step i immediately to step i + 1.
    await executor.advance(c.id);
  } else if (executor.lookupOnly) {
    await executor.lookupOnly(c.effectId);
  } else {
    await executor.reconcile(c.effectId);
  }
  return executor.status(id);
}
