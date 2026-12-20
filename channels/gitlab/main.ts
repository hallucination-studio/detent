import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { assertSupportedDriver, RuntimeBridge, SessionStore } from '../../runtime/src/index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore } from '../../executor/relay/store.ts';
import {
  DeliveryOutbox, MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore,
} from '../../executor/relay/control-plane.ts';
import { AdapterObserver, EphemeralSecretStore, classification, visible, loadHubRepository, synthesizeHubReadAdapters,
  syncRepoMirror } from '../../executor/index.ts';
import { ensureGitLabConnection } from './connections.ts';
import { automation, reportPromotionOutcome } from './automation.ts';
import { Colleague } from '../colleague.ts';
import { configuration, gitlabSettings, projectRouting, settingAny } from '../config.ts';
import { loadWebhookSources } from '../webhooks/generic.ts';
import { startScheduler } from '../scheduler.ts';
import { createGitLabWebhookServer } from './index.ts';
import { gitlabAuthority } from './delivery.ts';
import { execution } from '../executor.ts';

async function main() {
  const env = process.env;
  assertSupportedDriver(env);
  const config = configuration(env.DETENT_GIT_REPO);
  const { settings, ...connection } = gitlabSettings();
  const routing = projectRouting(settings.projectId);
  const sources = config.sources!;
  const connections = sources.connections = ensureGitLabConnection(new Map(sources.connections), env);
  const callerProjects = config.callerProjects = [String(settings.projectId)];
  const secrets = sources.secrets = new EphemeralSecretStore();
  const observers = new Map<string, AdapterObserver>();
  const control = (env.DETENT_CONTROL_MYSQL_DATABASE || env.MYSQL_DATABASE) ? createRoleMysqlClient('control') : undefined;
  const relay = control ? new RelayStore(control) : undefined;
  const inbox = control ? new MysqlWebhookInbox(control) : undefined;
  const outbox = control ? new DeliveryOutbox(control) : undefined;
  const reconcileQueue = control ? new ReconcileQueue(control) : undefined;
  const sessionLeases = control ? new SessionWriterLeaseStore(control) : undefined;
  const fireStore = control ? new ScheduleFireStore(control) : undefined;
  const writerOwner = 'gitlab-' + randomUUID();
  const sessionStore = new SessionStore(sessionLeases);
  const runtimeBridge = new RuntimeBridge(writerOwner);
  const webhookSources = loadWebhookSources(env);

  const client = new GitLabClient({
    ...connection, collabToken: settingAny('GITLAB_COLLAB_TOKEN', 'GITLAB_TOKEN'),
    secrets: [config.apiKey, env.DETENT_WORKER_SECRET ?? '', ...[...connections.values()].flatMap(c => c.allSecrets), env.MONITORING_READ_TOKEN ?? ''],
  });
  const trusted = execution((...args) => gitlabAuthority({ ...settings, ...routing, client })(...args), { controlClient: control });
  await trusted?.refreshHubRevision?.();
  const executorService = trusted?.service ?? trusted?.executor;

  const hooks = automation({ ...connection, ...settings, ...routing, relay, executor: executorService,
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

  const resolveLabImage = (projectId: number | string) => {
    const project = routing.currentProjects().find(p =>
      p.id === String(projectId) || Object.values(p.repositories).some(r => String(r.projectId) === String(projectId)));
    return project?.labImage;
  };
  const brain = new Colleague(config, executorService, relay, hooks.checkLiveWatch, {
    sessionLeases,
    writerOwner,
    sessionStore,
    runtimeBridge,
    resolveLabImage,
    async canAccessRepo(repoSpec, speakerId, audience) {
      const numericId = Number(repoSpec.projectId);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) return false;
      if (!routing.allowedProjectIds(numericId)) return false;
      const speaker = Number(speakerId);
      if (!Number.isSafeInteger(speaker) || speaker <= 0) return true;
      return client.checkSpeakerAccess(numericId, speaker, audience === 'restricted' ? 30 : 20);
    },
  });

  const server = await createGitLabWebhookServer({
    brain, client, ...settings, ...routing, relay, inbox, outbox, reconcileQueue, webhookSources, ...hooks,
    autoResolveDiscussions: true,
    autoContinueOnSettle: true,
    backfillHistory: env.DETENT_BACKFILL_HISTORY !== 'false',
    syncLabels: env.DETENT_SYNC_LABELS !== 'false',
    timeZone: env.DETENT_TIMEZONE?.trim() || 'Asia/Shanghai',
    botUsername: env.GITLAB_BOT_USERNAME?.trim() || undefined,
    requireMention: env.GITLAB_REQUIRE_MENTION === 'true',
    async onScheduledWakeup({ caseRecord, wakeup }) {
      const p = wakeup.payload;
      const scheduleId = String(p.scheduleId ?? '');
      const project = routing.currentProjects().find(spec => spec.id === caseRecord.originProjectId);
      const spec = project?.schedules?.find(s => s.id === scheduleId && s.enabled);
      if (!project || !spec) {
        console.warn('SCHEDULE_SKIPPED_DISABLED', caseRecord.originProjectId, scheduleId);
        return;
      }
      const prompt = String(p.prompt ?? spec.prompt);
      const audience = classification.parse(p.audience ?? spec.audience);
      const target = String(p.target ?? spec.target ?? 'default');
      const room = {
        channel: 'schedule',
        permissionDomain: settings.permissionDomain,
        projectId: project.id,
        topic: 'schedule/' + spec.id,
        threadScope: target,
        speakerId: 'system:scheduler',
        audience,
        internal: false,
      };
      const answer = await brain.ask(room, prompt, async () => true);
      const match = /^(\d+):(issue|mr):(\d+)$/.exec(target);
      if (match && routing.allowedProjectIds(Number(match[1]))) {
        const targetProject = Number(match[1]);
        const topic = { kind: match[2] as 'issue' | 'mr', iid: Number(match[3]) };
        if (outbox) {
          await outbox.enqueue({
            dedupKey: 'schedule-reply:' + wakeup.dedupKey,
            caseId: caseRecord.caseId,
            channel: 'gitlab',
            destination: `project/${targetProject}/${match[2]}/${match[3]}`,
            kind: 'notice',
            payload: { projectId: targetProject, topic, internal: false, body: answer },
          });
          await server.drainOutbox();
        } else {
          await client.createNote(targetProject, topic, answer, false);
        }
      }
    },
    async onPromotionHalted(info) {
      await reportPromotionOutcome(client, info, { outbox, baseUrl: connection.baseUrl, readToken: connection.readToken });
      await server.drainOutbox();
    },
    async onPushEvent(event) {
      if (event.project.id === settings.projectId) {
        await trusted?.refreshHubRevision?.();
      }
      const result = await hooks.onPushEvent(event);
      if (!result || result === 'confirmed' || result === 'pending') return;
      const sourceBranch = event.ref.replace(/^refs\/heads\//, '');
      const spec = routing.currentProjects().find(p =>
        Object.values(p.repositories).some(r => Number(r.projectId) === event.project.id) &&
        p.promotion?.sourceBranch === sourceBranch);
      await reportPromotionOutcome(
        client,
        {
          projectId: event.project.id,
          sha: event.after,
          outcome: result,
          sourceBranch,
          targetBranch: spec?.promotion?.targetBranch,
        },
        { outbox, baseUrl: connection.baseUrl, readToken: connection.readToken },
      );
      await server.drainOutbox();
    },
    traceLevel: connections.get('gitlab')?.envelope.level ?? sources.git?.level ?? 'confidential',
    secret: settingAny('GITLAB_WEBHOOK_SECRET', 'GITLAB_WEBHOOK_TOKEN'),
    cardKey: trusted?.cardKey,
    receiptDir: env.DETENT_REPLY_DIR?.trim() || join(env.BOT_DATA_ROOT || '.cache/detent-runtime', 'replies'),
    ackTimeoutMs: Number(env.GITLAB_WEBHOOK_ACK_MS ?? 5000),
    host: env.HOST ?? '127.0.0.1', port: Number(env.PORT ?? 3000),
  });

  const refreshMs = Number(env.DETENT_HUB_REFRESH_MS ?? 30_000);
  let refreshing: Promise<unknown> | undefined;
  const hubTimer = refreshMs > 0 && env.DETENT_GIT_REPO && env.DETENT_GIT_REMOTE
    ? setInterval(() => {
      refreshing ??= trusted?.refreshHubRevision?.().catch(err =>
        console.warn('HUB_REFRESH_FAILED', err instanceof Error ? err.message : 'UNKNOWN')).finally(() => { refreshing = undefined; });
    }, refreshMs).unref()
    : undefined;

  const scheduler = startScheduler({
    currentProjects: routing.currentProjects,
    fireStore,
    relay,
    permissionDomain: settings.permissionDomain,
    tickMs: Number(env.DETENT_SCHEDULER_TICK_MS ?? 30_000),
    onTrigger: relay ? undefined : async fire => {
      console.warn('SCHEDULE_DUE_NO_RELAY', fire.projectId, fire.schedule.id, fire.scheduledFor);
    },
  });

  const shutdown = async () => {
    clearInterval(hubTimer);
    await Promise.all([scheduler.close(), server.close(), refreshing]);
    await Promise.all([brain.close(), trusted?.close(), control?.close()]);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(() => {
  console.error('无法启动 GitLab 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
