import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { EffectClearinghouse } from '../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import type { Authority, Result } from '../executor/change.ts';
import { hubRegistrations, loadHubRepository, registration } from '../executor/hub.ts';
import { syncRepoMirror } from '../executor/connectors/git.ts';
import { classification, visible } from '../executor/connectors/types.ts';
import type { Partition } from './colleague.ts';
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

function buildRegistrations(config: z.infer<typeof registration>[], stop: ShrinkOnlyKillSwitch, changeDir: string, key: string) {
  const signingKey = createHmac('sha256', key).update('detent/gitlab-target/v1').digest('hex');
  return config.map(({ policy, origin, readKey, writeKey, gitlabProjectId }) => {
    const readToken = setting(readKey), writeToken = setting(writeKey);
    const endpoint = gitlabProjectId ? gitlabMergeRequestTarget({ policy, projectId: gitlabProjectId, baseUrl: origin,
      readToken, writeToken, stop, stateDir: join(changeDir, 'gitlab-targets'), signingKey }) : gateway(origin, readToken, writeToken);
    return { policy, origin: gitlabProjectId ? origin + '/projects/' + gitlabProjectId : origin, endpoint };
  });
}

export function localExecutionHost(verify: Authority) {
  if (!process.env.DETENT_TARGETS) return;
  const config = z.array(registration).nonempty().parse(JSON.parse(setting('DETENT_TARGETS')));
  const secrets = [setting('DETENT_LEDGER_KEY'), setting('DETENT_CHANGE_KEY'), setting('DETENT_CARD_KEY')];
  for (const { readKey, writeKey } of config) secrets.push(setting(readKey), setting(writeKey));
  if (secrets.slice(0, 3).some(k => k.length < 32) || new Set(secrets).size !== secrets.length ||
      secrets.some(s => [process.env.GITLAB_REPLY_KEY, process.env.DEEPSEEK_API_KEY, process.env.GITLAB_COLLAB_TOKEN,
        process.env.GITLAB_READ_TOKEN, process.env.GITLAB_WEBHOOK_SECRET, process.env.DETENT_EXECUTOR_TOKEN].includes(s)))
    throw Error('REUSED_KEY');
  const changeDir = setting('DETENT_CHANGE_DIR');
  const seals = new Seals(changeDir, secrets[1]);
  const ledger = new EffectClearinghouse(createRoleMysqlClient('clearinghouse'), Buffer.from(secrets[0]), { ownsClient: true });
  const stop = new ShrinkOnlyKillSwitch(createRoleMysqlClient('kill_switch'), {}, { ownsClient: true });
  const build = (entries: typeof config) => buildRegistrations(entries, stop, changeDir, secrets[1]);
  const repo = process.env.DETENT_GIT_REPO, remoteUrl = process.env.DETENT_GIT_REMOTE;
  const level = classification.parse(process.env.DETENT_SOURCE_LEVEL ?? 'confidential');
  let revision: string | undefined;
  let registrations = build(config);
  class LocalExecutor extends Executor {
    override available(owner: Partition) {
      if (!repo || !visible(level, owner.audience)) return super.available(owner);
      const sha = syncRepoMirror(repo, { remoteUrl, ref: process.env.DETENT_GIT_REF || undefined,
        readToken: remoteUrl ? process.env.GITLAB_READ_TOKEN : undefined });
      if (sha !== revision) {
        const { targets } = loadHubRepository(repo, sha, {}, {});
        registrations = build(hubRegistrations(config, targets));
        revision = sha;
      }
      return registrations.filter(({ policy: p }) => p.project === String(owner.projectId) &&
        p.domain === owner.permissionDomain && visible(p.level, owner.audience));
    }
  }
  return { executor: new LocalExecutor(seals, ledger, stop, registrations, verify), cardKey: secrets[2], secrets,
    close: () => Promise.all([ledger.close(), stop.close()]) };
}

export async function decide(executor: ExecutorService, id: string, source: string,
  waiting?: (result: Result) => Promise<void>): Promise<Result> {
  const c = await executor.change(id);
  const grantId = await executor.authorize(id, source);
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
