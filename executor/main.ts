import { localAuthority } from '../channels/cli/index.ts';
import { setting } from '../channels/config.ts';
import { localExecutionHost, channelAuthority } from '../channels/executor.ts';
import { createExecutorServer } from './service.ts';

async function main() {
  const env = process.env;
  const token = setting('DETENT_EXECUTOR_TOKEN');
  const verify = env.DETENT_AUTHORITY_MODE === 'cli' ? localAuthority : await channelAuthority();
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
    env.HOST ?? '127.0.0.1').catch(async error => {
      clearInterval(refreshTimer);
      await refreshing;
      await local.close();
      throw error;
    });
  const shutdown = async () => {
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
