import { GitLabClient } from '../../gitlab/src/index.ts';
import { Colleague } from '../colleague.ts';
import { configuration, setting } from '../config.ts';
import { createGitLabWebhookServer } from './index.ts';
import { gitlabAuthority } from './delivery.ts';
import { execution } from '../executor.ts';

async function main() {
  const env = process.env;
  const config = configuration(env.DETENT_GIT_REPO);
  const settings = { projectId: Number(setting('GITLAB_PROJECT_ID')), botId: Number(setting('GITLAB_BOT_ID')),
    permissionDomain: setting('DETENT_PERMISSION_DOMAIN'), signingKey: setting('GITLAB_REPLY_KEY') };
  const trusted = execution((...args) => gitlabAuthority({ ...settings, client })(...args));
  const brain = new Colleague(config, trusted?.executor);
  const client = new GitLabClient({
    baseUrl: setting('GITLAB_BASE_URL'), readToken: setting('GITLAB_READ_TOKEN'), collabToken: setting('GITLAB_COLLAB_TOKEN'),
    internalNotesVerified: env.GITLAB_INTERNAL_NOTES_VERIFIED === 'true',
    secrets: [config.apiKey, env.JUMPSERVER_READ_TOKEN ?? '', env.MONITORING_READ_TOKEN ?? '', ...trusted?.secrets ?? []],
  });
  const server = await createGitLabWebhookServer({
    brain, client, ...settings, secret: setting('GITLAB_WEBHOOK_SECRET'),
    cardKey: trusted?.cardKey, receiptDir: setting('DETENT_REPLY_DIR'),
    ackTimeoutMs: Number(env.GITLAB_WEBHOOK_ACK_MS ?? 5000),
    host: env.HOST ?? '127.0.0.1', port: Number(env.PORT ?? 3000),
  });
  const shutdown = async () => { await server.close(); await Promise.all([brain.close(), trusted?.close()]); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(() => {
  console.error('无法启动 GitLab 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
