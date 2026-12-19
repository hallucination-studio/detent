import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { EffectClearinghouse } from '../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import { authorityFromVerifier, type Authority, type Result } from '../executor/change.ts';
import { loadHubRepository, synthesizeHubRegistrations, type HubRepository } from '../executor/hub.ts';
import { policy, type Registration } from '../executor/connectors/registry.ts';
import { EphemeralSecretStore } from '../executor/exchange/secrets.ts';
import { syncRepoMirror } from '../executor/connectors/git.ts';
import { evaluateCapabilityCheck, tightenApprovalPolicy } from '../executor/policy-eval.ts';
import { classification } from '../executor/connectors/types.ts';
import type { Partition } from './colleague.ts';
import { ensureGitLabConnection } from './gitlab/connections.ts';
import { gitlabMergeRequestTarget } from './gitlab/target.ts';
import { createExecutorClient, type ExecutorService } from '../executor/service.ts';
import { gateway } from '../executor/connectors/target.ts';
import { Executor } from '../executor/execution.ts';
import { Seals } from '../executor/seal.ts';
import { createRoleMysqlClient } from '../storage/src/index.ts';
import { gitlabSettings, projectRouting, loadConnections, setting } from './config.ts';
import { GitLabClient } from '../gitlab/src/index.ts';

export async function channelAuthority() {
  const { gitlabApprovalVerifier } = await import('./gitlab/delivery.ts');
  const { settings, ...connection } = gitlabSettings();
  return authorityFromVerifier(gitlabApprovalVerifier({ ...settings, ...projectRouting(settings.projectId),
    client: new GitLabClient({ ...connection, collabToken: '' }) }));
}

export function execution(verify: Authority) {
  const url = process.env.DETENT_EXECUTOR_URL;
  if (!url) return localExecutionHost(verify);
  const token = setting('DETENT_EXECUTOR_TOKEN'), cardKey = setting('DETENT_CARD_KEY');
  if (cardKey.length < 32 || cardKey === token) throw Error('INVALID_CARD_KEY');
  return { executor: createExecutorClient(url, token), cardKey, secrets: [token, cardKey], close: async () => undefined };
}

const envKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
const staticRegistration = z.strictObject({
  policy: policy.refine(p => p.action.kind !== 'adapter'), origin: z.string().min(1),
  gitlabProjectId: z.int().positive().optional(), readKey: envKey, writeKey: envKey,
});

export function localExecutionHost(verify: Authority) {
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
  const seals = new Seals(changeDir, secrets[1]);
  const signingKey = createHmac('sha256', secrets[1]).update('detent/gitlab-target/v1').digest('hex');
  const adapterKey = createHmac('sha256', secrets[1]).update('detent/adapter-target/v1').digest('hex');
  const ledger = new EffectClearinghouse(createRoleMysqlClient('clearinghouse'), Buffer.from(secrets[0]), { ownsClient: true });
  const stop = new ShrinkOnlyKillSwitch(createRoleMysqlClient('kill_switch'), {}, { ownsClient: true });
  const fixed: Registration[] = config.map(({ policy, origin, readKey, writeKey, gitlabProjectId }) => {
    const readToken = setting(readKey), writeToken = setting(writeKey);
    const stateDir = join(changeDir, 'gitlab-targets', ...(policy.callerProjects ? [policy.operation] : []));
    const endpoint = gitlabProjectId ? gitlabMergeRequestTarget({ policy, baseUrl: origin, projectId: gitlabProjectId,
      readToken, writeToken, stop, stateDir, signingKey }) : gateway(origin, readToken, writeToken);
    return { policy, origin: gitlabProjectId ? origin + '/projects/' + gitlabProjectId : origin, endpoint };
  });
  const hubId = env.GITLAB_PROJECT_ID || env.GITLAB_HUB_PROJECT_ID || env.DETENT_PROJECT_ID;
  let hub: HubRepository | undefined;
  let registrations = fixed;
  class LocalExecutor extends Executor {
    protected override registered() {
      if (!repo) return registrations;
      const sha = syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined,
        readToken: remoteUrl ? env.GITLAB_READ_TOKEN : undefined });
      if (sha !== hub?.revision) {
        if (remoteUrl && hub && env.DETENT_HUB_ALLOW_UNVERIFIED_RELOAD !== '1') {
          console.warn('HUB_REVISION_PINNED', hub.revision, sha);
          return registrations;
        }
        const next = loadHubRepository(repo, sha, { connections, http: env.MONITORING_BASE_URL && env.MONITORING_PATHS ? [{
          name: 'monitoring', baseUrl: env.MONITORING_BASE_URL, paths: env.MONITORING_PATHS.split(','),
          readToken: env.MONITORING_READ_TOKEN, level: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'confidential'),
          maxStalenessSeconds: Number(env.MONITORING_MAX_AGE_SECONDS ?? 120),
        }] : [] }, {});
        const generated = synthesizeHubRegistrations(next, {
          domain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub', callerProjects: hubId ? [hubId] : [],
          defaultIdentityPrefix: 'gitlab:', defaultLevel: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'internal'),
          connections, stateDir: join(changeDir, 'adapter-targets'), signingKey: adapterKey, stop,
          secrets: ephemeralSecrets, extraSecrets: secrets,
          makeGitTarget({ projectId, policy, binding }) {
            if (typeof projectId !== 'number' || binding && binding !== 'gitlab' && binding !== 'vcs' ||
                !baseUrl || !readToken || !writeToken) return;
            return { origin: baseUrl + '/projects/' + projectId, endpoint: gitlabMergeRequestTarget({ policy, baseUrl,
              projectId, readToken, writeToken, stop, stateDir: join(changeDir, 'gitlab-targets', policy.operation), signingKey }) };
          },
        });
        const all = [...fixed, ...generated.registrations];
        if (new Set(all.map(r => r.policy.operation)).size !== all.length) throw Error('DUPLICATE_OPERATION');
        registrations = all;
        hub = next;
      }
      return registrations;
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
      const results = await Promise.all((hub?.hubChecks ?? []).filter(check => systems.includes(check.scope))
        .map(check => evaluateCapabilityCheck(check.source, input)));
      const res = tightenApprovalPolicy({ eligibleApprovers: approvers, minDistinctApprovers: minApprovers ?? 1 }, results);
      if (!res.allowed) return res;
      return { allowed: true, minApprovers: res.requirement.minDistinctApprovers,
        eligibleApprovers: res.requirement.eligibleApprovers, requiresHuman: results.some(v => v.verdict !== 'pass') };
    },
  });
  return { executor, cardKey: secrets[2], secrets,
    close: () => Promise.all([ledger.close(), stop.close()]) };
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

export async function reconcile(executor: ExecutorService, id: string) {
  const status = await executor.status(id);
  if (status.execution !== 'unknown' && status.execution !== 'partial') return status;
  const c = await executor.change(id);
  if (executor.lookupOnly) await executor.lookupOnly(c.effectId);
  else await executor.reconcile(c.effectId);
  return executor.status(id);
}
