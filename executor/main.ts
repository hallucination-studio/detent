import { localAuthority } from '../channels/cli/index.ts';
import { signedInteractionApprovalVerifier } from '../channels/approvals.ts';
import { checkImDirectory } from '../channels/im/webhook.ts';
import { setting, settingAny } from '../channels/config.ts';
import { localExecutionHost, channelAuthority } from '../channels/executor.ts';
import { createExecutorServer } from './service.ts';

function imVerifier(env: NodeJS.ProcessEnv) {
  const allowed = (env.DETENT_IM_ALLOWED_APPROVERS ?? '').split(',').map(id => id.trim()).filter(Boolean);
  const url = env.DETENT_IM_ACCESS_CHECK_URL?.trim();
  const channel = env.DETENT_IM_CHANNEL?.trim() || 'im';
  if (!allowed.length && !url) throw Error('IM_APPROVAL_NOT_CONFIGURED');
  const signingKey = url ? settingAny('DETENT_IM_SIGNING_SECRET', 'DETENT_IM_SECRET') : undefined;
  return signedInteractionApprovalVerifier({
    signingSecret: setting('DETENT_IM_APPROVAL_SECRET').trim(), botId: env.DETENT_IM_BOT_ID?.trim(),
    async verifyApprover({ change, approverId, workspaceId, audience }) {
      if (![channel, 'schedule', 'webhook'].includes(change.owner.channel) ||
          allowed.length && !allowed.includes(approverId)) return false;
      return url ? checkImDirectory(url, signingKey!, { channel, workspaceId, senderId: approverId, audience })
        : allowed.includes(approverId);
    },
  });
}

async function main() {
  const env = process.env;
  const token = setting('DETENT_EXECUTOR_TOKEN');
  const verify = env.DETENT_AUTHORITY_MODE === 'cli' ? localAuthority
    : env.DETENT_AUTHORITY_MODE === 'im' ? await channelAuthority(imVerifier(env)) : await channelAuthority();
  const local = localExecutionHost(verify);
  if (!local) throw Error('NO_TARGETS');
  await local.refreshHubRevision();
  const refreshMs = Number(env.DETENT_HUB_REFRESH_MS ?? 30_000);
  let refreshing: Promise<unknown> | undefined;
  const refreshTimer = refreshMs > 0 && env.DETENT_GIT_REPO && env.DETENT_GIT_REMOTE
    ? setInterval(() => {
      refreshing ??= local.refreshHubRevision().catch(err =>
        console.warn('HUB_REFRESH_FAILED', err instanceof Error ? err.message : 'UNKNOWN')).finally(() => { refreshing = undefined; });
    }, refreshMs).unref()
    : undefined;
  const server = await createExecutorServer(local.executor, token, Number(env.DETENT_EXECUTOR_PORT ?? 3002),
    env.HOST ?? '127.0.0.1', {
      hubInfo() {
        const h = local.currentHub();
        return h ? { revision: h.revision, projectIds: h.hubProjects.map(p => p.id), rootOwners: [...h.rootOwners ?? []] } : undefined;
      },
    }).catch(async error => {
      clearInterval(refreshTimer);
      await refreshing;
      await local.close();
      throw error;
    });
  const reload = () => {
    try { local.refreshConnections(); }
    catch { console.warn('CONNECTION_RELOAD_FAILED'); }
  };
  if (env.DETENT_CONNECTIONS_FILE) process.on('SIGHUP', reload);
  const shutdown = async () => {
    process.off('SIGHUP', reload);
    clearInterval(refreshTimer);
    server.close();
    await refreshing;
    await local.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(() => {
  console.error('无法启动执行端，请核对凭据、授权来源和监听地址。');
  process.exitCode = 1;
});
