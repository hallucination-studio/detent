import { localAuthority } from '../channels/cli/index.ts';
import { gitlabSettings, projectRouting, setting } from '../channels/config.ts';
import { localExecutionHost } from '../channels/executor.ts';
import { gitlabAuthority } from '../channels/gitlab/delivery.ts';
import { GitLabClient } from '../gitlab/src/index.ts';
import { createExecutorServer } from './service.ts';

function gitlabVerifier() {
  const { settings, ...connection } = gitlabSettings();
  return gitlabAuthority({ ...settings, ...projectRouting(settings.projectId), client: new GitLabClient({ ...connection, collabToken: '' }) });
}

async function main() {
  const env = process.env;
  const token = setting('DETENT_EXECUTOR_TOKEN');
  const verify = env.DETENT_AUTHORITY_MODE === 'cli' ? localAuthority : gitlabVerifier();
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
