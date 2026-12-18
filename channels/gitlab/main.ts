import { join } from 'node:path';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { closeProcessWorkerBroker, ensureProcessWorkerBroker } from '../../runtime/src/index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore } from '../../executor/relay/store.ts';
import { AdapterObserver, EphemeralSecretStore, classification, visible, loadHubRepository, synthesizeHubReadAdapters,
  syncRepoMirror } from '../../executor/index.ts';
import { ensureGitLabConnection } from './connections.ts';
import { automation } from './automation.ts';
import { Colleague } from '../colleague.ts';
import { configuration, gitlabSettings, projectRouting, settingAny } from '../config.ts';
import { createGitLabWebhookServer } from './index.ts';
import { gitlabAuthority } from './delivery.ts';
import { execution } from '../executor.ts';

async function main() {
  const env = process.env;
  await ensureProcessWorkerBroker(env);
  const config = configuration(env.DETENT_GIT_REPO);
  const { settings, ...connection } = gitlabSettings();
  const routing = projectRouting(settings.projectId);
  const sources = config.sources!;
  const connections = sources.connections = ensureGitLabConnection(new Map(sources.connections), env);
  const callerProjects = config.callerProjects = [String(settings.projectId)];
  const secrets = sources.secrets = new EphemeralSecretStore();
  const observers = new Map<string, AdapterObserver>();
  const control = (env.DETENT_CONTROL_MYSQL_DATABASE || env.MYSQL_DATABASE) && createRoleMysqlClient('control');
  const relay = control ? new RelayStore(control) : undefined;
  const trusted = execution((...args) => gitlabAuthority({ ...settings, ...routing, client })(...args));
  const hooks = automation({ ...connection, ...settings, ...routing, relay, executor: trusted?.executor,
    async evaluateAdapterWatch(w) {
      const pending = { terminal: false, summary: '尚未核实终态' };
      const git = sources.git;
      if (!git || !w.resourceKey) return pending;
      const audience = classification.parse(w.metadata?.audience);
      const caller = String(w.metadata?.callerProject);
      if (!visible(git.level, audience) || !routing.allowedProjectIds(Number(caller))) return pending;
      const hub = loadHubRepository(git.repo, syncRepoMirror(git.repo, git), sources);
      const reads = synthesizeHubReadAdapters(hub, connections, { defaultLevel: git.level, callerProjects });
      const a = reads.find(a => a.key === w.resourceKey && a.adapterId === w.adapterId && a.manifest.binding === w.binding);
      if (!a || !a.callerProjects?.includes(caller) || !visible(a.level, audience)) return pending;
      const key = JSON.stringify([w.metadata?.sessionId, caller, audience, hub.revision]);
      const observer = observers.get(key) ?? new AdapterObserver({ connections, secrets, extraSecrets: hub.extraSecrets });
      observers.set(key, observer);
      if (observers.size > 1024) observers.delete(observers.keys().next().value!);
      return observer.evaluateWatch({ ...a.manifest, level: a.level }, a.moduleSource, a.resourceSlots, w.input ?? {},
        audience, w.expected);
    } });
  const brain = new Colleague(config, trusted?.executor, relay, hooks.checkLiveWatch);
  const client = new GitLabClient({
    ...connection, collabToken: settingAny('GITLAB_COLLAB_TOKEN', 'GITLAB_TOKEN'),
    secrets: [config.apiKey, env.DETENT_WORKER_SECRET ?? '', ...[...connections.values()].flatMap(c => c.allSecrets), env.MONITORING_READ_TOKEN ?? '', ...trusted?.secrets ?? []],
  });
  const server = await createGitLabWebhookServer({
    brain, client, ...settings, ...routing, relay, ...hooks,
    autoResolveDiscussions: true, autoContinueOnSettle: true,
    async onPushEvent(event) {
      const result = await hooks.onPushEvent(event);
      if (!result || result === 'confirmed' || result === 'pending') return;
      const reason = { red: '流水线或必需作业未通过', conflict: '存在冲突或无法唯一核实合并请求',
        advanced: '合并时目标分支已前移，请复核合并结果', stale: '分支或授权已变化',
        unverified: '未能核实合并范围、门禁或策略委托', unknown: '结果未知，请先查证，勿重发' };
      console.warn('项目', event.project.id, '已停止自动晋级。', Object.hasOwn(reason, result)
        ? reason[result as keyof typeof reason] : '执行未确认完成');
    },
    traceLevel: connections.get('gitlab')?.envelope.level ?? sources.git?.level ?? 'confidential', secret: settingAny('GITLAB_WEBHOOK_SECRET', 'GITLAB_WEBHOOK_TOKEN'),
    cardKey: trusted?.cardKey,
    receiptDir: env.DETENT_REPLY_DIR?.trim() || join(env.BOT_DATA_ROOT || '.cache/detent-runtime', 'replies'),
    ackTimeoutMs: Number(env.GITLAB_WEBHOOK_ACK_MS ?? 5000),
    host: env.HOST ?? '127.0.0.1', port: Number(env.PORT ?? 3000),
  });
  const shutdown = async () => { await server.close(); await Promise.all([brain.close(), closeProcessWorkerBroker(), trusted?.close(), control && control.close()]); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(() => {
  console.error('无法启动 GitLab 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
