import { join } from 'node:path';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { assertSupportedDriver } from '../../runtime/src/index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore, type CaseRecord, type CaseWatch, type ClaimedWakeup } from '../../executor/relay/store.ts';
import {
  DeliveryOutbox, MysqlSealStore, MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore,
} from '../../executor/relay/control-plane.ts';
import { matchesBranchPattern, partitionSchema, visible, type GatewayDispatchResult, type Partition } from '../../executor/contracts.ts';
import { automation, deliverGitLabUnattendedReply, deliverRepairBlocked } from './automation.ts';
import { Colleague, partition } from '../colleague.ts';
import {
  channelArtifacts, configuration, controlDatabase, createRepoRemoteResolver, dataRoot, gitlabSettings,
  jevConfiguration, loadKeyring, openChannelHub, remoteGateway, setting,
} from '../config.ts';
import { settleProposalAndContinue, acceptsUnattended, caseOwner, tryDelegatedAutoApprove, UnattendedWakeLimiter, wakeupPrompt } from '../engine.ts';
import { loadWebhookSources } from '../webhooks/generic.ts';
import { startScheduler, type SchedulerOptions } from '../scheduler.ts';
import { createGitLabWebhookServer } from './index.ts';
import { parseMinApproverAccessLevel } from './delivery.ts';

export async function handleUnattendedWakeup(record: CaseRecord, wake: ClaimedWakeup, options: {
  brain: Colleague;
  relay?: RelayStore;
  server: Pick<Awaited<ReturnType<typeof createGitLabWebhookServer>>, 'settleProposalAndContinue' | 'previewProposal'>;
  verifyUnattended: (room: Partition) => Promise<boolean>;
  deliver: (room: Partition, answer: string, proposals: { size: number }) => Promise<void>;
}) {
  const { brain, relay, server, verifyUnattended } = options;
  const { gateway } = brain;
  const room = caseOwner(record);
  const verify = () => verifyUnattended(room);
  if (!await verify()) throw Error('ACCESS_DENIED');
  let mutated = false;
  const onMutation = () => { mutated = true; };
  const proposals = new Map<string, Extract<GatewayDispatchResult, { outcome: 'gated' }>>();
  const settle: typeof server.settleProposalAndContinue = async (proposal, receipt) => {
    const result = proposals.get(proposal.id);
    if (result) proposals.set(proposal.id, { ...result, receipt });
    await server.settleProposalAndContinue(proposal, receipt);
    proposals.delete(proposal.id);
  };
  try {
    const answer = await brain.ask(room, wakeupPrompt(wake.payload), verify,
      (id, result) => proposals.set(id, result), undefined, { onMutation });
    const size = proposals.size;
    if (gateway) for (const [id, { receipt: dispatched }] of proposals) {
      const proposal = await gateway.proposal(id);
      if (proposal.id !== id || partition(proposal.owner) !== partition(room)) throw Error('OWNER_CHANGED');
      const receipt = dispatched ?? await gateway.receipt(id);
      if (receipt && receipt.status !== 'waiting') {
        await settle(proposal, receipt);
        continue;
      }
      if (!await tryDelegatedAutoApprove({ gateway, proposal, caseRecord: record,
        reservedRepair: wake.kind === 'PIPELINE_FAILED',
        beforeCommit: async () => { if (!await verify()) throw Error('ACCESS_DENIED'); },
        settle, beforeSend: onMutation })) {
        const status = await server.previewProposal(id, room, verify);
        if (status === 'waiting_approval' || status === 'restricted') await relay?.markCaseWaitingApproval(record.caseId);
      }
    }
    if (answer.trim() && await verify()) await options.deliver(room, answer, { size });
  } catch (error) {
    if (!mutated) throw error;
    console.warn('UNATTENDED_POST_MUTATION_ERROR', error instanceof Error ? error.message : 'UNKNOWN');
    for (const [id, { proposal, receipt }] of proposals) {
      if (proposal.id === id && partition(proposal.owner) === partition(room) && receipt && receipt.status !== 'waiting')
        await server.settleProposalAndContinue(proposal, receipt).catch(() => console.warn('UNATTENDED_SETTLEMENT_FAILED', id));
    }
  }
}

async function main() {
  const env = process.env;
  assertSupportedDriver(env);
  const config = configuration();
  const jev = jevConfiguration(env);
  const { settings, ...connection } = gitlabSettings();
  const { permissionDomain } = settings;
  const gateway = remoteGateway();
  const hub = await openChannelHub(gateway);
  const { currentGovernance } = hub;
  const control = controlDatabase(env) ? createRoleMysqlClient('control') : undefined;
  if (gateway && !control) throw Error('MISSING_CONTROL_DATABASE');
  const relay = control && new RelayStore(control);
  const fireStore = control && new ScheduleFireStore(control);
  const { artifactStore, historySync } = channelArtifacts(fireStore, permissionDomain, 'gitlab');
  const webhookSources = loadWebhookSources(env);
  const secret = setting('GITLAB_WEBHOOK_SECRET');
  const collabToken = setting('GITLAB_COLLAB_TOKEN');
  const cardKey = gateway ? setting('BOT_TURN_KEY') : undefined;
  const secrets = [secret, settings.signingKey, config.apiKey, jev?.apiKey ?? '', env.DETENT_EXECUTOR_TOKEN ?? '', cardKey ?? '',
    ...[...webhookSources.values()].map(s => s.secret)];
  const client = new GitLabClient({ ...connection, collabToken, secrets });
  const service = loadKeyring().services.find(s => s.kind === 'git' && s.provider === 'gitlab' &&
    URL.parse(s.origin)?.origin === URL.parse(connection.baseUrl)?.origin);
  const verifiedSlugIds = new Map<number, string>();
  const origGetProject = client.getProject.bind(client);
  client.getProject = async idOrSlug => {
    const data = await origGetProject(idOrSlug);
    verifiedSlugIds.set(data.id, data.path_with_namespace);
    return data;
  };
  const limiter = new UnattendedWakeLimiter();
  const allowedProjectIds = (pid: number) => pid === settings.projectId ||
    Object.values(currentGovernance().projects).some(p => p.repos.some(repo =>
      String(repo) === String(pid) || repo === verifiedSlugIds.get(pid)));
  const sharedThreadSessions = env.DETENT_SHARED_THREAD_SESSIONS !== '0';
  const resolveRepoRemote = createRepoRemoteResolver({
    baseUrl: connection.baseUrl,
    readToken: connection.readToken,
    async lookupProject(id) {
      const data = await client.getProject(id);
      return { remoteUrl: data.http_url_to_repo, pathWithNamespace: data.path_with_namespace,
        defaultBranch: data.default_branch ?? undefined };
    },
  });
  const verifyUnattended = async (room: Partition) => {
    if (room.permissionDomain !== permissionDomain || room.internal) return false;
    const governance = currentGovernance();
    if (room.speakerId !== 'system:gitlab-webhook') return acceptsUnattended(room, governance);
    const [kind, id, repo, ...ref] = room.topic.split('/');
    if (room.channel !== 'webhook' || room.threadScope !== id || !/^[1-9]\d*$/.test(repo)) return false;
    for (const rule of governance.wakeups) {
      if (rule.kind !== 'gitlab_push' && rule.kind !== 'gitlab_pipeline' || rule.kind !== kind ||
          rule.id !== id || rule.audience !== room.audience || rule.project !== room.projectId ||
          rule.branch !== undefined && !matchesBranchPattern(rule.branch, ref.join('/'))) continue;
      const project = governance.projects[rule.project];
      if (!project || !visible(project.audience, room.audience)) continue;
      const slug = String(rule.repo) === repo ? undefined : (await client.getProject(Number(repo))).path_with_namespace;
      if ((String(rule.repo) === repo || rule.repo === slug) &&
          project.repos.some(value => String(value) === repo || value === slug)) return true;
    }
    return false;
  };
  async function canReadWatch(watch: CaseWatch) {
    if (watch.kind === 'timer' || watch.kind === 'http_poll') return true;
    const parsed = partitionSchema.safeParse(watch.metadata?.owner);
    if (!parsed.success || parsed.data.permissionDomain !== permissionDomain ||
        watch.serviceId && watch.serviceId !== service?.id) return false;
    const room = parsed.data;
    const repo = watch.repo ?? watch.projectId;
    if (!repo || !visible(service?.level ?? 'internal', room.audience)) return false;
    const projects = Object.entries(currentGovernance().projects).filter(([, project]) =>
      visible(project.audience, room.audience) && project.repos.some(id => String(id) === String(repo)));
    if (room.channel !== 'gitlab') {
      return projects.some(([name]) => name === room.projectId) && await verifyUnattended(room);
    }
    if (String(room.projectId) !== String(repo) ? !projects.length : !allowedProjectIds(Number(repo))) return false;
    return client.checkSpeakerAccess(repo, Number(room.speakerId), room.internal || room.audience === 'restricted' ? 30 : 20);
  }
  const replies = { client, settings, allowedProjectIds, secrets: [...secrets, connection.readToken, collabToken] };
  const outbox = control && new DeliveryOutbox(control);
  let serverRef: Awaited<ReturnType<typeof createGitLabWebhookServer>> | undefined;
  const hooks = relay && automation({ ...connection, permissionDomain, currentGovernance, relay, limiter, gateway,
    onRepairBlocked: async info => {
      await deliverRepairBlocked(info, { ...replies, outbox });
      if (outbox) await serverRef?.drainOutbox();
    },
    canReadWatch, serviceId: service?.id, workBranchPrefixes: service?.kind === 'git' ? service.workBranchPrefixes : undefined,
    traceLevel: service?.level, secrets: [...secrets, collabToken] });
  const reconcileQueue = control && new ReconcileQueue(control);
  const brain = new Colleague(config, gateway, relay, hooks?.checkLiveWatch, {
    jev: jev && { ...jev, secrets: replies.secrets },
    onDispatchReceipt: relay && ((p, r, sourceNoteId) => settleProposalAndContinue(p, r,
      { relay, reconcileQueue, sharedThreadSessions, sourceNoteId })),
    historySync, sharedThreadSessions, currentHub: hub.currentHub, resolveProjectConfig: hub.resolveProjectConfig,
    sessionLeases: control && new SessionWriterLeaseStore(control), resolveRepoRemote,
    async canAccessRepo(repo, speakerId, audience) {
      const project = currentGovernance().projects[repo.project];
      if (!project?.repos.some(value => String(value) === String(repo.projectId)) || !visible(project.audience, audience)) return false;
      if (speakerId.startsWith('system:')) return true;
      return client.checkSpeakerAccess(repo.projectId, Number(speakerId), audience === 'restricted' ? 30 : 20);
    },
  });
  const acceptSchedule: SchedulerOptions['acceptSchedule'] = s => !s.notifyTarget || !('imThreadId' in s.notifyTarget);
  const sealBackend = control && new MysqlSealStore(control);
  const server = serverRef = await createGitLabWebhookServer({
    ...settings, ...hooks, artifactStore, artifactDomain: permissionDomain, client, brain, secret, cardKey, relay, limiter, sharedThreadSessions,
    acceptSchedule, currentGovernance, allowedProjectIds, verifyUnattended, webhookSources, canReadWatch,
    async verifyEventProject({ project }) {
      const { id, path_with_namespace: slug } = project;
      const byPath = slug && Object.values(currentGovernance().projects).some(p => p.repos.includes(slug));
      if (!allowedProjectIds(id) && !byPath) return false;
      return !slug || (await client.getProject(id)).path_with_namespace === slug;
    },
    minApproverAccessLevel: parseMinApproverAccessLevel(env.GITLAB_MIN_ACCESS_LEVEL),
    inbox: control && new MysqlWebhookInbox(control, { permissionDomain, channel: 'gitlab' }), outbox,
    reconcileQueue, sealBackend,
    backfillHistory: env.DETENT_BACKFILL_HISTORY !== 'false', syncLabels: env.DETENT_SYNC_LABELS !== 'false',
    timeZone: env.DETENT_TIMEZONE?.trim() || 'Asia/Shanghai', botUsername: env.GITLAB_BOT_USERNAME?.trim(),
    requireMention: env.GITLAB_REQUIRE_MENTION === 'true',
    receiptDir: env.DETENT_REPLY_DIR?.trim() || join(dataRoot(env), 'replies'),
    host: env.HOST ?? '127.0.0.1', port: Number(env.PORT ?? 3000),
    async onUnattendedWakeup(record, wake): Promise<void> {
      return handleUnattendedWakeup(record, wake, { brain, relay, server, verifyUnattended,
        async deliver(room, answer, proposals) {
          await deliverGitLabUnattendedReply({ ...replies, room, wake, answer, proposals, gateway, currentGovernance, outbox });
          if (outbox) await server.drainOutbox();
        },
      });
    },
  });
  const scheduler = relay && startScheduler({ currentGovernance, fireStore, relay, permissionDomain,
    acceptSchedule,
    channel: 'gitlab', tickMs: Number(env.DETENT_SCHEDULER_TICK_MS ?? 30_000) });
  const close = async () => {
    await Promise.all([scheduler?.close(), server.close(), hub.close()]);
    await brain.close();
    await control?.close();
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}

if (import.meta.main) main().catch(() => {
  console.error('无法启动 GitLab 协作服务，请核对配置与监听地址。');
  process.exitCode = 1;
});
