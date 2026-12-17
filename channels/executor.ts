import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { EffectClearinghouse } from '../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import type { Authority, Result } from '../executor/change.ts';
import { hubRegistrations, loadHubRepository, registration, synthesizeHubProjectRegistrations, type HubRepository } from '../executor/hub.ts';
import { syncRepoMirror } from '../executor/connectors/git.ts';
import { evaluateCapabilityCheck, tightenApprovalPolicy } from '../executor/policy-eval.ts';
import { classification } from '../executor/connectors/types.ts';
import type { Partition } from './colleague.ts';
import { gitlabOpsTarget } from '../executor/connectors/gitlab-ops.ts';
import { jumpserverV4Target } from '../executor/connectors/jumpserver.ts';
import { declarativeHttpTarget, probeTarget, type HttpSource } from '../executor/connectors/http.ts';
import { gitlabMergeRequestTarget } from '../executor/connectors/gitlab-target.ts';
import { createExecutorClient, type ExecutorService } from '../executor/service.ts';
import { gateway } from '../executor/connectors/target.ts';
import { Executor } from '../executor/execution.ts';
import { Seals } from '../executor/seal.ts';
import { createRoleMysqlClient } from '../storage/src/index.ts';
import { setting } from './config.ts';

export function execution(verify: Authority) {
  const url = process.env.DETENT_EXECUTOR_URL;
  if (!url) return localExecutionHost(verify);
  const token = setting('DETENT_EXECUTOR_TOKEN'), cardKey = setting('DETENT_CARD_KEY');
  if (cardKey.length < 32 || cardKey === token) throw Error('INVALID_CARD_KEY');
  return { executor: createExecutorClient(url, token), cardKey, secrets: [token, cardKey], close: async () => undefined };
}

function buildRegistrations(config: z.infer<typeof registration>[], stop: ShrinkOnlyKillSwitch, changeDir: string, key: string, sources?: HttpSource[]) {
  const signingKey = createHmac('sha256', key).update('detent/gitlab-target/v1').digest('hex');
  return config.map(({ policy, origin, readKey, writeKey, gitlabProjectId, http }) => {
    const stateDir = join(changeDir, 'gitlab-targets', ...(policy.callerProjects ? [policy.operation] : []));
    if (policy.action.kind === 'http_probe') {
      const { source } = policy.action;
      const registered = sources?.find(s => s.name === source);
      if (!registered) throw Error('UNCONFIGURED_PROBE');
      const config = { ...registered, readToken: registered.readTokenEnv ? setting(registered.readTokenEnv) : registered.readToken };
      return { policy, origin: registered.baseUrl, endpoint: probeTarget({ policy, stateDir, signingKey, stop }, config) };
    }
    const readToken = setting(readKey), writeToken = setting(writeKey);
    const options = { policy, baseUrl: origin, readToken, writeToken, stop, stateDir, signingKey };
    const env = process.env;
    if (policy.action.kind === 'gitlab_ops') return { policy, origin,
      endpoint: gitlabOpsTarget({ ...options, projectId: gitlabProjectId, botId: Number(env.GITLAB_BOT_ID),
        webhookSecret: env.GITLAB_WEBHOOK_SECRET || env.GITLAB_WEBHOOK_TOKEN }) };
    if (policy.action.kind === 'jumpserver_v4') return { policy, origin, endpoint: jumpserverV4Target({ ...options,
      gitlabBaseUrl: env.GITLAB_BASE_URL || env.GITLAB_URL, gitlabReadToken: env.GITLAB_READ_TOKEN,
      orgId: env.JUMPSERVER_ORG_ID, kokoHost: env.JUMPSERVER_KOKO_HOST,
      kokoPort: Number(env.JUMPSERVER_KOKO_PORT || 2222), kokoHostKey: env.JUMPSERVER_KOKO_HOST_KEY,
      allowedAssets: env.JUMPSERVER_ASSETS?.split(','), blockedAssets: env.JUMPSERVER_BLOCKED_ASSETS?.split(','),
    }) };
    if (http) return { policy, origin: origin + '#' + createHmac('sha256', key).update(JSON.stringify(http)).digest('hex'),
      endpoint: declarativeHttpTarget({ ...options, ...http }) };
    const endpoint = gitlabProjectId ? gitlabMergeRequestTarget({ ...options, projectId: gitlabProjectId })
      : gateway(origin, readToken, writeToken);
    return { policy, origin: gitlabProjectId ? origin + '/projects/' + gitlabProjectId : origin, endpoint };
  });
}

export function localExecutionHost(verify: Authority) {
  const env = process.env;
  const dynamic = !!(env.DETENT_GIT_REPO && env.GITLAB_WRITE_TOKEN);
  if (!env.DETENT_TARGETS && !dynamic) return;
  const config = env.DETENT_TARGETS ? z.array(registration).nonempty().parse(JSON.parse(setting('DETENT_TARGETS'))) : [];
  const secrets = [setting('DETENT_LEDGER_KEY'), setting('DETENT_CHANGE_KEY'), setting('DETENT_CARD_KEY')];
  for (const { readKey, writeKey } of config) secrets.push(setting(readKey), setting(writeKey));
  if (dynamic) {
    secrets.push(setting('GITLAB_WRITE_TOKEN'));
    if (env.JUMPSERVER_WRITE_TOKEN) secrets.push(setting('JUMPSERVER_WRITE_TOKEN'), setting('JUMPSERVER_READ_TOKEN'));
  }
  if (secrets.slice(0, 3).some(k => k.length < 32) || new Set(secrets).size !== secrets.length ||
      secrets.some(s => [process.env.GITLAB_REPLY_KEY, process.env.DEEPSEEK_API_KEY, process.env.GITLAB_COLLAB_TOKEN,
        process.env.GITLAB_READ_TOKEN, process.env.GITLAB_WEBHOOK_SECRET, process.env.DETENT_EXECUTOR_TOKEN,
        process.env.BOT_TURN_KEY, process.env.GITLAB_TOKEN, process.env.GITLAB_WEBHOOK_TOKEN].includes(s)))
    throw Error('REUSED_KEY');
  const changeDir = setting('DETENT_CHANGE_DIR');
  const seals = new Seals(changeDir, secrets[1]);
  const ledger = new EffectClearinghouse(createRoleMysqlClient('clearinghouse'), Buffer.from(secrets[0]), { ownsClient: true });
  const stop = new ShrinkOnlyKillSwitch(createRoleMysqlClient('kill_switch'), {}, { ownsClient: true });
  const build = (entries: typeof config, sources?: HttpSource[]) => buildRegistrations(entries, stop, changeDir, secrets[1], sources);
  const repo = process.env.DETENT_GIT_REPO, remoteUrl = process.env.DETENT_GIT_REMOTE;
  let hub: HubRepository | undefined;
  let registrations = build(config);
  class LocalExecutor extends Executor {
    protected override registered() {
      if (!repo) return registrations;
      const sha = syncRepoMirror(repo, { remoteUrl, ref: env.DETENT_GIT_REF || undefined,
        readToken: remoteUrl ? env.GITLAB_READ_TOKEN : undefined });
      if (sha !== hub?.revision) {
        const next = loadHubRepository(repo, sha, { http: env.MONITORING_BASE_URL && env.MONITORING_PATHS ? [{
          name: 'monitoring', baseUrl: env.MONITORING_BASE_URL, paths: env.MONITORING_PATHS.split(','),
          readToken: env.MONITORING_READ_TOKEN, level: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'confidential'),
          maxStalenessSeconds: Number(env.MONITORING_MAX_AGE_SECONDS ?? 120),
        }] : [] }, {});
        const generated = dynamic ? synthesizeHubProjectRegistrations(next, {
          domain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
          hubProjectId: z.int().positive().parse(Number(env.GITLAB_PROJECT_ID || env.GITLAB_HUB_PROJECT_ID || env.DETENT_PROJECT_ID)),
          gitlabBaseUrl: env.GITLAB_BASE_URL || setting('GITLAB_URL'), gitlabReadKey: 'GITLAB_READ_TOKEN',
          gitlabWriteKey: 'GITLAB_WRITE_TOKEN', webhookUrl: env.GITLAB_WEBHOOK_URL || undefined,
          jumpserverBaseUrl: env.JUMPSERVER_WRITE_TOKEN && env.JUMPSERVER_BASE_URL,
          jumpserverReadKey: 'JUMPSERVER_READ_TOKEN', jumpserverWriteKey: 'JUMPSERVER_WRITE_TOKEN',
          defaultLevel: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'internal'),
        }) : [];
        const all = [...hubRegistrations(config, next.targets), ...generated];
        if (new Set(all.map(r => r.policy.operation)).size !== all.length) throw Error('DUPLICATE_OPERATION');
        registrations = build(all, next.sources.http);
        hub = next;
      }
      return registrations;
    }
  }
  const executor = new LocalExecutor(seals, ledger, stop, registrations, verify, {
    async policyEvaluator(c) {
      const reg = registrations.find(r => r.policy.operation === c.operation)!;
      const { action, project, approvers, minApprovers } = reg.policy;
      const systems = [action.kind, 'global', 'all', c.operation.split('.')[0]];
      if (action.kind === 'gitlab_ops' || action.kind === 'git') systems.push('gitlab', 'git');
      if (action.kind === 'jumpserver_v4') systems.push('jumpserver', 'jms');
      const payload = c.payload as { files?: object; deleteFiles?: string[]; candidate?: { files?: object; deleteFiles?: string[] } };
      const candidate = payload.candidate ?? payload;
      const input = { operation: c.operation, project, timestampIso: new Date().toISOString(), actorId: c.owner.speakerId,
        environment: c.operation.split('.jms.')[1]?.split('.update')[0],
        changedPaths: [...Object.keys(candidate.files ?? {}), ...candidate.deleteFiles ?? []],
        metadata: { target: c.target, units: c.units, level: c.level, payloadDigest: c.payloadDigest } };
      const results = await Promise.all((hub?.hubChecks ?? []).filter(check => systems.includes(check.system))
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
  await executor.reconcile(c.effectId);
  return executor.status(id);
}
