import { join } from 'node:path';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore } from '../../executor/relay/store.ts';
import { automation } from './automation.ts';
import { Colleague } from '../colleague.ts';
import { configuration, gitlabSettings, projectRouting, settingAny } from '../config.ts';
import { createGitLabWebhookServer } from './index.ts';
import { gitlabAuthority } from './delivery.ts';
import { execution } from '../executor.ts';

async function main() {
  const env = process.env;
  const config = configuration(env.DETENT_GIT_REPO);
  const { settings, ...connection } = gitlabSettings();
  const routing = projectRouting(settings.projectId);
  const control = (env.DETENT_CONTROL_MYSQL_DATABASE || env.MYSQL_DATABASE) && createRoleMysqlClient('control');
  const relay = control ? new RelayStore(control) : undefined;
  const trusted = execution((...args) => gitlabAuthority({ ...settings, ...routing, client })(...args));
  const hooks = automation({ ...connection, ...settings, ...routing, relay, executor: trusted?.executor,
    jumpserver: config.sources?.jumpserver });
  const brain = new Colleague(config, trusted?.executor, relay, hooks.checkLiveWatch);
  const client = new GitLabClient({
    ...connection, collabToken: settingAny('GITLAB_COLLAB_TOKEN', 'GITLAB_TOKEN'),
    secrets: [config.apiKey, env.JUMPSERVER_READ_TOKEN ?? '', env.MONITORING_READ_TOKEN ?? '', ...trusted?.secrets ?? []],
  });
  const server = await createGitLabWebhookServer({
    brain, client, ...settings, ...routing, relay, ...hooks,
    async onPushEvent(event) {
      const result = await hooks.onPushEvent(event);
      if (!result || result === 'confirmed' || result === 'pending') return;
      const reason = { red: '流水线或必需作业未通过', conflict: '存在冲突或无法唯一核实合并请求',
        advanced: '合并时目标分支已前移，请复核合并结果', stale: '分支或授权已变化',
        unverified: '未能核实合并范围、门禁或策略委托', unknown: '结果未知，请先查证，勿重发' };
      console.warn('项目', event.project.id, '已停止自动晋级。', Object.hasOwn(reason, result)
        ? reason[result as keyof typeof reason] : '执行未确认完成');
    },
    traceLevel: config.sources?.gitlab?.level ?? config.sources?.git?.level ?? 'confidential', secret: settingAny('GITLAB_WEBHOOK_SECRET', 'GITLAB_WEBHOOK_TOKEN'),
    cardKey: trusted?.cardKey,
    receiptDir: env.DETENT_REPLY_DIR?.trim() || join(env.BOT_DATA_ROOT || '.cache/detent-runtime', 'replies'),
    ackTimeoutMs: Number(env.GITLAB_WEBHOOK_ACK_MS ?? 5000),
    host: env.HOST ?? '127.0.0.1', port: Number(env.PORT ?? 3000),
  });
  const shutdown = async () => { await server.close(); await Promise.all([brain.close(), trusted?.close(), control && control.close()]); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(() => {
  console.error('无法启动 GitLab 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
