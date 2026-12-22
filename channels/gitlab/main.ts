import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { GitLabClient, redactOutbound, type Topic } from '../../gitlab/src/index.ts';
import { assertSupportedDriver, RuntimeBridge, SessionStore } from '../../runtime/src/index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore, type CaseRecord, type ClaimedWakeup } from '../../executor/relay/store.ts';
import {
  DeliveryOutbox, MysqlSealStore, MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore,
} from '../../executor/relay/control-plane.ts';
import {
  AdapterObserver, DeliveryStore, EphemeralSecretStore, classification, visible,
  loadHubRepository, synthesizeHubReadAdapters, syncRepoMirror,
} from '../../executor/index.ts';
import { isPermittedServiceOrigin } from '../../executor/connectors/types.ts';
import { ensureGitLabConnection } from './connections.ts';
import { automation } from './automation.ts';
import { caseIdentity, Colleague, type Partition } from '../colleague.ts';
import {
  configuration, controlDatabase, createArtifactHistorySync, createRepoRemoteResolver,
  dataRoot, gitlabSettings, projectConfig, projectRouting, settingAny,
} from '../config.ts';
import { isCaseUnattendedBudgetAllowed, settleUnattendedChanges, UnattendedWakeLimiter } from '../engine.ts';
import { loadWebhookSources, webhookRepoAccess } from '../webhooks/generic.ts';
import { startScheduler } from '../scheduler.ts';
import { createGitLabWebhookServer } from './index.ts';
import { gitlabAuthority, parseMinApproverAccessLevel, restrictedProgress } from './delivery.ts';
import { execution } from '../executor.ts';

const SYSTEM_PRINCIPALS = new Set(['system:scheduler', 'system:gitlab-webhook']);

type ReplyTarget = { projectId: number; topic: Topic };
export function webhookTarget(c: CaseRecord, p?: ClaimedWakeup['payload']): ReplyTarget | undefined {
  const raw = p?.topic ?? c.originTopic;
  const match = typeof raw === 'string' ? /^(issue|mr)\/([1-9]\d*)$/.exec(raw) : undefined;
  const topic = typeof raw === 'object' && raw ? raw as Record<string, unknown> : undefined;
  const kind = match?.[1] ?? topic?.kind;
  const numericId = (value: unknown) => typeof value === 'number' || typeof value === 'string' && /^[1-9]\d*$/.test(value)
    ? Number(value) : NaN;
  const iid = numericId(match?.[2] ?? topic?.iid);
  const projectId = numericId(p?.topic !== undefined ? p.projectId ?? c.originProjectId : c.originProjectId);
  if (c.internal || !Number.isSafeInteger(projectId) || projectId < 1 || !Number.isSafeInteger(iid) || iid < 1 ||
      kind !== 'issue' && kind !== 'mr') return;
  return { projectId, topic: { kind, iid } };
}

async function main() {
  const env = process.env;
  const sharedThreadSessions = env.DETENT_SHARED_THREAD_SESSIONS !== '0';
  assertSupportedDriver(env);
  const config = configuration(env.DETENT_GIT_REPO);
  const { settings, ...connection } = gitlabSettings();
  const minApproverAccessLevel = parseMinApproverAccessLevel(env.GITLAB_MIN_ACCESS_LEVEL);
  const routing = projectRouting(settings.projectId, () => trusted?.currentHub());
  const sources = config.sources!;
  const connections = sources.connections = ensureGitLabConnection(new Map(sources.connections), env);
  const callerProjects = config.callerProjects = [String(settings.projectId)];
  const secrets = sources.secrets = new EphemeralSecretStore();
  const observers = new Map<string, AdapterObserver>();
  const control = controlDatabase(env) ? createRoleMysqlClient('control') : undefined;
  const relay = control ? new RelayStore(control) : undefined;
  const deliveryStore = control ? new DeliveryStore(control) : undefined;
  const inbox = control ? new MysqlWebhookInbox(control) : undefined;
  const outbox = control ? new DeliveryOutbox(control) : undefined;
  const reconcileQueue = control ? new ReconcileQueue(control) : undefined;
  const sessionLeases = control ? new SessionWriterLeaseStore(control) : undefined;
  const fireStore = control ? new ScheduleFireStore(control) : undefined;
  const sealBackend = control ? new MysqlSealStore(control) : undefined;
  const writerOwner = 'gitlab-' + randomUUID();
  const sessionStore = new SessionStore(sessionLeases);
  const runtimeBridge = new RuntimeBridge(writerOwner);
  const webhookSources = loadWebhookSources(env);
  const secret = settingAny('GITLAB_WEBHOOK_SECRET', 'GITLAB_WEBHOOK_TOKEN');
  const collabToken = settingAny('GITLAB_COLLAB_TOKEN', 'GITLAB_TOKEN');
  const outboundSecrets = [secret, settings.signingKey, config.apiKey, env.DETENT_WORKER_SECRET ?? '',
    ...[...webhookSources.values()].map(s => s.secret), ...[...connections.values()].flatMap(c => c.allSecrets),
    env.MONITORING_READ_TOKEN ?? ''];

  const client = new GitLabClient({
    ...connection, collabToken, secrets: outboundSecrets,
  });
  const trusted: ReturnType<typeof execution> = execution(gitlabAuthority({ ...settings, ...routing, client, minApproverAccessLevel }), {
    controlClient: control,
    async checkUnattendedBudget(change) {
      if (!relay) return true;
      const matched = await relay.findCaseByIdentity(caseIdentity(change.owner, { sharedThread: sharedThreadSessions }));
      return isCaseUnattendedBudgetAllowed(matched);
    },
  });
  await trusted?.refreshHubRevision?.();
  const executorService = trusted?.service ?? trusted?.executor;

  const limiter = new UnattendedWakeLimiter();
  const hooks = automation({ ...connection, ...settings, ...routing, relay, limiter,
    async evaluateAdapterWatch(w) {
      const pending = { terminal: false, summary: '尚未核实终态' };
      const git = sources.git;
      if (!git || !w.resourceKey) return pending;
      const audience = classification.parse(w.metadata?.audience);
      const caller = String(w.metadata?.callerProject);
      if (!visible(git.level, audience) || !routing.allowedProjectIds(Number(caller))) return pending;
      const hub = trusted?.currentHub() ?? loadHubRepository(git.repo, syncRepoMirror(git.repo, git), sources, env);
      const reads = synthesizeHubReadAdapters(hub, connections, { defaultLevel: git.level, callerProjects });
      const a = reads.find(a => a.key === w.resourceKey && a.adapterId === w.adapterId && a.adapter.meta.binding === w.binding);
      if (!a || !a.callerProjects?.includes(caller) || !visible(a.level, audience)) return pending;
      const key = JSON.stringify([w.metadata?.sessionId, w.metadata?.speakerId, caller, audience, hub.revision]);
      const observer = observers.get(key) ?? new AdapterObserver({ connections, secrets, extraSecrets: hub.extraSecrets });
      observers.set(key, observer);
      if (observers.size > 1024) observers.delete(observers.keys().next().value!);
      return observer.evaluateWatch({ ...a.adapter, meta: { ...a.adapter.meta, level: a.level } }, a.resourceSlots, w.input ?? {},
        audience, w.expected);
    } });

  const resolveRepoRemote = createRepoRemoteResolver({
    baseUrl: connection.baseUrl,
    readToken: connection.readToken,
    async lookupProject(numericId) {
      if (!isPermittedServiceOrigin(connection.baseUrl)) return undefined;
      const root = connection.baseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects/' + numericId;
      const res = await fetch(root, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: { 'PRIVATE-TOKEN': connection.readToken },
      });
      if (!res.ok) { await res.body?.cancel(); return undefined; }
      const data = await res.json() as { http_url_to_repo?: unknown; path_with_namespace?: unknown; default_branch?: unknown };
      return {
        ...(typeof data.http_url_to_repo === 'string' ? { remoteUrl: data.http_url_to_repo } : {}),
        ...(typeof data.path_with_namespace === 'string' ? { pathWithNamespace: data.path_with_namespace } : {}),
        ...(typeof data.default_branch === 'string' ? { defaultBranch: data.default_branch } : {}),
      };
    },
  });
  const artifactStore = trusted && 'artifactStore' in trusted ? trusted.artifactStore : undefined;
  const historySync = artifactStore && fireStore
    ? createArtifactHistorySync(artifactStore, fireStore, settings.permissionDomain, 'gitlab')
    : undefined;

  const brain = new Colleague(config, executorService, relay, hooks.checkLiveWatch, {
    sharedThreadSessions,
    deliveryStore,
    currentHub: trusted?.currentHub,
    sessionLeases,
    writerOwner,
    sessionStore,
    runtimeBridge,
    historySync,
    sharedExperienceDir: config.sharedExperienceDir,
    resolveProjectConfig: projectId => projectConfig(routing.currentProjects(), projectId),
    resolveRepoRemote,
    async canAccessRepo(repoSpec, speakerId, audience) {
      const numericId = Number(repoSpec.projectId);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) return false;
      if (!routing.allowedProjectIds(numericId)) return false;
      const scoped = webhookRepoAccess(webhookSources, repoSpec, speakerId);
      if (scoped !== undefined) return scoped;
      if (SYSTEM_PRINCIPALS.has(speakerId)) return true;
      const speaker = Number(speakerId);
      if (!Number.isSafeInteger(speaker) || speaker <= 0) return false;
      return client.checkSpeakerAccess(numericId, speaker, audience === 'restricted' ? 30 : 20);
    },
  });

  async function respondUnattended(room: Partition, prompt: string, verify: () => Promise<boolean>,
    caseRecord: CaseRecord, wakeup: Pick<ClaimedWakeup, 'dedupKey' | 'wakeupId'>, target?: ReplyTarget) {
    const changes = new Set<string>();
    const answer = await brain.ask(room, prompt, verify, id => changes.add(id));
    let finalAnswer = answer;
    if (executorService && changes.size) {
      const check = async () => { if (!await verify()) throw Error('ACCESS_DENIED'); };
      const { notes, pendingIds, hasRestricted } = await settleUnattendedChanges({
        executor: executorService, room, caseRecord, changes, deliveryStore, reconcileQueue, beforeCommit: check,
        onPending: id => server.previewChange(id, room, verify, false, undefined, room.channel === 'schedule' ? target : undefined),
      });
      if (pendingIds.length) notes.push(`有 ${pendingIds.length} 项变更待核对，请查看审批卡。`);
      finalAnswer = hasRestricted ? restrictedProgress : [answer, ...notes].filter(Boolean).join('\n\n');
    }
    if (!target) {
      if (room.channel === 'webhook') console.info('WEBHOOK_WAKEUP_COMPLETED', {
        caseId: caseRecord.caseId, wakeupId: wakeup.wakeupId, answerLen: answer.length,
      });
      return;
    }
    const { projectId, topic } = target;
    if (!await verify() || !routing.allowedProjectIds(projectId)) return;
    const a = await client.resolveWriteAudience(projectId, topic, { internal: false });
    if (!a.verified || !visible(room.audience, a.level)) return;
    const body = redactOutbound(finalAnswer, [...outboundSecrets, connection.readToken, collabToken], true);
    if (outbox) {
      await outbox.enqueue({
        dedupKey: room.channel + '-reply:' + wakeup.dedupKey,
        caseId: caseRecord.caseId,
        permissionDomain: settings.permissionDomain,
        channel: 'gitlab',
        destination: `project/${projectId}/${topic.kind}/${topic.iid}`,
        kind: 'notice',
        payload: { projectId, topic, internal: false, audience: room.audience, body },
      });
      await server.drainOutbox();
    } else {
      await client.createNote(projectId, topic, body, false);
    }
  }

  function scheduleTarget(target: string): ReplyTarget | undefined {
    const match = /^(\d+):(issue|mr):(\d+)$/.exec(target);
    if (match) return { projectId: Number(match[1]), topic: { kind: match[2] as 'issue' | 'mr', iid: Number(match[3]) } };
  }

  async function verifyUnattended(room: Partition) {
    if (room.permissionDomain !== settings.permissionDomain) return false;
    const project = String(room.projectId);
    if (room.channel === 'schedule') {
      const id = room.topic.split('/')[1];
      const live = routing.currentProjects().find(item => item.id === project)?.schedules?.find(item => item.id === id);
      if (room.speakerId !== 'system:scheduler' || !live?.enabled || (live.target ?? 'default') !== room.threadScope ||
          live.audience !== room.audience || room.internal) return false;
      const location = scheduleTarget(room.threadScope);
      if (!location) return true;
      if (!routing.allowedProjectIds(location.projectId)) return false;
      const res = await client.resolveWriteAudience(location.projectId, location.topic, { internal: false });
      return res.verified && visible(room.audience, res.level);
    }
    if (room.channel !== 'webhook') return false;
    const scoped = webhookRepoAccess(webhookSources, { project, projectId: project }, room.speakerId);
    if (scoped === false || scoped === undefined && !SYSTEM_PRINCIPALS.has(room.speakerId)) return false;
    const numId = Number(project);
    if (Number.isSafeInteger(numId) && numId > 0) return routing.allowedProjectIds(numId);
    return routing.currentProjects().some(proj => proj.id === project);
  }

  const server = await createGitLabWebhookServer({
    sharedThreadSessions, limiter,
    brain, client, ...settings, ...routing, relay, deliveryStore, inbox, outbox, reconcileQueue, sealBackend, webhookSources, ...hooks,
    artifactStore, artifactDomain: settings.permissionDomain,
    minApproverAccessLevel,
    autoResolveDiscussions: true,
    autoContinueOnSettle: true,
    backfillHistory: env.DETENT_BACKFILL_HISTORY !== 'false',
    syncLabels: env.DETENT_SYNC_LABELS !== 'false',
    timeZone: env.DETENT_TIMEZONE?.trim() || 'Asia/Shanghai',
    botUsername: env.GITLAB_BOT_USERNAME?.trim() || undefined,
    requireMention: env.GITLAB_REQUIRE_MENTION === 'true',
    verifyUnattended,
    async continueUnattended(room, body, key, verify) {
      const record = await relay?.findCaseByIdentity(caseIdentity(room));
      if (!record || !isCaseUnattendedBudgetAllowed(record) || !await verify()) return;
      const target = room.channel === 'schedule' ? scheduleTarget(room.threadScope)
        : webhookTarget(record, await relay?.latestWebhookPayload(record));
      await respondUnattended(room, body, verify, record, { dedupKey: key, wakeupId: key }, target);
    },
    async onScheduledWakeup({ caseRecord, wakeup }) {
      const p = wakeup.payload;
      const scheduleId = String(p.scheduleId ?? caseRecord.originTopic.split('/')[1] ?? '');
      const project = routing.currentProjects().find(spec => spec.id === caseRecord.originProjectId);
      const spec = project?.schedules?.find(s => s.id === scheduleId && s.enabled);
      if (!project || !spec) {
        console.warn('SCHEDULE_SKIPPED_DISABLED', caseRecord.originProjectId, scheduleId);
        return;
      }
      const prompt = String(p.prompt ?? p.summary ?? spec.prompt);
      const audience = classification.parse(p.audience ?? spec.audience);
      const target = String(p.target ?? spec.target ?? 'default');
      if (caseRecord.audience !== audience || caseRecord.threadScope !== target ||
          caseRecord.originTopic.split('/')[1] !== scheduleId) return;
      const room: Partition = {
        channel: 'schedule',
        permissionDomain: settings.permissionDomain,
        projectId: project.id,
        topic: caseRecord.originTopic,
        threadScope: target,
        speakerId: 'system:scheduler',
        audience,
        internal: false,
      };
      const verifyTarget = () => verifyUnattended(room);
      if (!await verifyTarget()) return;
      await respondUnattended(room, prompt, verifyTarget, caseRecord, wakeup, scheduleTarget(target));
    },
    async onWebhookWakeup({ caseRecord, wakeup }) {
      const p = wakeup.payload;
      const audience = classification.parse(caseRecord.audience);
      const room: Partition = {
        channel: caseRecord.originChannel,
        permissionDomain: settings.permissionDomain,
        projectId: caseRecord.originProjectId,
        topic: caseRecord.originTopic,
        threadScope: caseRecord.threadScope,
        speakerId: caseRecord.speakerId,
        audience,
        internal: caseRecord.internal,
      };
      const verifyScope = () => verifyUnattended(room);
      if (!await verifyScope()) return;
      const summary = String(p.summary ?? '收到外部事件唤醒。');
      const details = p.data !== undefined ? `\n\n\`\`\`json\n${JSON.stringify(p.data).slice(0, 4000)}\n\`\`\`` : '';
      await respondUnattended(room, summary + details, verifyScope, caseRecord, wakeup, webhookTarget(caseRecord, p));
    },
    async onPushEvent(event) {
      if (event.project.id === settings.projectId) {
        await trusted?.refreshHubRevision?.();
      }
      await hooks.onPushEvent(event);
    },
    traceLevel: connections.get('gitlab')?.envelope.level ?? sources.git?.level ?? 'confidential',
    secret,
    cardKey: trusted?.cardKey,
    receiptDir: env.DETENT_REPLY_DIR?.trim() || join(dataRoot(env), 'replies'),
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
    channel: 'gitlab',
    tickMs: Number(env.DETENT_SCHEDULER_TICK_MS ?? 30_000),
    async verifyOutbound(fire) {
      const target = fire.schedule.target ?? 'default';
      const match = /^(\d+):(issue|mr):(\d+)$/.exec(target);
      if (!match) return true;
      const targetProject = Number(match[1]);
      if (!routing.allowedProjectIds(targetProject)) return false;
      const res = await client.resolveWriteAudience(
        targetProject,
        { kind: match[2] as 'issue' | 'mr', iid: Number(match[3]) },
        { internal: false },
      );
      return res.verified && visible(fire.schedule.audience, res.level);
    },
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
if (import.meta.main) main().catch(() => {
  console.error('无法启动 GitLab 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
