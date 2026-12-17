import { localAuthority } from '../channels/cli/index.ts';
import { setting } from '../channels/config.ts';
import { localExecutionHost } from '../channels/executor.ts';
import { gitlabAuthority } from '../channels/gitlab/delivery.ts';
import { GitLabClient } from '../gitlab/src/index.ts';
import { createExecutorServer } from './service.ts';

async function main() {
  const env = process.env;
  const token = setting('DETENT_EXECUTOR_TOKEN');
  const verify = env.DETENT_AUTHORITY_MODE === 'cli' ? localAuthority : gitlabAuthority({
    client: new GitLabClient({ baseUrl: setting('GITLAB_BASE_URL'), readToken: setting('GITLAB_READ_TOKEN'),
      collabToken: '', internalNotesVerified: env.GITLAB_INTERNAL_NOTES_VERIFIED === 'true' }),
    projectId: Number(setting('GITLAB_PROJECT_ID')), botId: Number(setting('GITLAB_BOT_ID')),
    signingKey: setting('GITLAB_REPLY_KEY'), permissionDomain: setting('DETENT_PERMISSION_DOMAIN'),
  });
  const local = localExecutionHost(verify);
  if (!local) throw Error('NO_TARGETS');
  const server = await createExecutorServer(local.executor, token, Number(env.DETENT_EXECUTOR_PORT ?? 3002),
    env.HOST ?? '127.0.0.1').catch(async error => { await local.close(); throw error; });
  const shutdown = async () => { server.close(); await local.close(); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(() => {
  console.error('无法启动执行端，请核对凭据、授权来源和监听地址。');
  process.exitCode = 1;
});
