import { createHash } from 'node:crypto';
import { createAgentRunner } from '@detent/claude-code-bridge';
import { createNotifyExtension } from '@detent/notify';
import { releaseSettings, resolveJumpServerSettings } from './hub-config.js';
import {
  sourceKeyKind, createDecisionClient, createDetentApp, createGitLabReleaseCapability, GitLabClient, loadConfig, loadHubCapabilities, loadHubUsers,
  type DecisionClient, type AppConfig, type DetentCapabilityPack, type DetentExtensions, type ReleaseGitLab,
} from '@detent/core';
import { createDeliveryTurnProfileResolver } from './agents/profiles.js';
import { MySqlDeliveryAuditRepository, formatDeliveryExecutionsStatus, type DeliveryAuditRepository } from './db/audit.js';
import { authSecrets, loadDeliveryConfig, redactDeliveryOutput, type DeliveryConfig } from './config.js';
import { HttpJumpServerClient, type JobResultResponse, type JumpServerClient } from './jumpserver/client.js';
import { matchesRollout, createJumpServerCapability, createJumpServerTools, type DeliveryExecutionTracker } from './jumpserver/tools.js';
import { DeliveryJobPoller } from './jumpserver/job-poller.js';

export { DeliveryJobPoller, createDeliveryTurnProfileResolver, MySqlDeliveryAuditRepository, formatDeliveryExecutionsStatus };
export type { DeliveryAuditRepository, DeliveryExecutionRow } from './db/audit.js';
export { loadDeliveryConfig, HttpJumpServerClient, createJumpServerTools };
export { buildBatchShellScript, validatePlaybookPath } from './jumpserver/guards.js';
export type { DeliveryConfig, JumpServerClient, DeliveryExecutionTracker };
export type {
  JumpServerAuth, JumpServerNode, NodeQuery, JumpServerAsset, AssetQuery, ShellRequest, ReadonlyInspectResult, AnsibleJobRequest,
  AnsibleJobSubmission, JobResultResponse,
} from './jumpserver/client.js';
export type { DeliveryExecutionRecord } from './jumpserver/tools.js';

export interface DeliveryOptions extends DetentExtensions {
  decisionClient?: DecisionClient;
  deliveryConfig?: DeliveryConfig;
  gitlabClient?: ReleaseGitLab & Pick<GitLabClient, 'getMergeRequest'>;
  jumpserverClient?: JumpServerClient;
  executionTracker?: DeliveryExecutionTracker & Partial<DeliveryAuditRepository>;
}

export function createDeliveryApp(config: AppConfig = loadConfig(), options: DeliveryOptions = {}): ReturnType<typeof createDetentApp> {
  const { deliveryConfig = loadDeliveryConfig(), jumpserverClient, gitlabClient, executionTracker, decisionClient, ...extensions } = options;
  config = { ...config, additionalSecrets: [...(config.additionalSecrets ?? []),
    ...authSecrets(deliveryConfig.jumpserverReadonlyAuth), ...authSecrets(deliveryConfig.jumpserverJobAuth)] };
  const decision = decisionClient ?? createDecisionClient(config);
  const clients = new Map<string, HttpJumpServerClient>();
  function httpClient(settings: DeliveryConfig) {
    const key = createHash('sha256').update(JSON.stringify([settings.jumpserverBaseUrl?.replace(/\/$/, ''), settings.jumpserverOrgId,
      settings.kokoHost, settings.kokoPort, settings.kokoHostKey, settings.jumpserverReadonlyAuth, settings.jumpserverJobAuth, settings.jumpserverTimeoutMs])).digest('hex');
    const cached = clients.get(key);
    if (cached) return cached;
    const client = new HttpJumpServerClient(settings, config);
    if (clients.size >= 16) clients.delete(clients.keys().next().value!);
    clients.set(key, client);
    return client;
  }
  const client = jumpserverClient ?? (deliveryConfig.jumpserverBaseUrl ? httpClient(deliveryConfig) : undefined);
  const auditRepo = new MySqlDeliveryAuditRepository();
  const tracker = executionTracker ?? auditRepo;
  let botUsername: string | undefined;
  let poller: DeliveryJobPoller | undefined;
  async function onTerminalResult(sessionId: string, jobId: string, result: JobResultResponse) {
    if (poller && tracker.listSessionExecutions) {
      const row = (await tracker.listSessionExecutions(sessionId)).find(row => row.jumpserverJobId === jobId);
      if (!row) throw Error('未找到当前会话的任务记录');
      await poller.complete(row, result);
    } else {
      await tracker.updateExecutionResult?.(sessionId, jobId, result.status, result.outputSummary);
    }
  }
  const clientForCore = new GitLabClient(config);
  const api = gitlabClient ?? clientForCore;
  const release: DetentCapabilityPack = deliveryConfig.enableReleaseTools
    ? {
        ...createGitLabReleaseCapability({ gitlab: api, blockFailedPipeline: deliveryConfig.blockFailedPipeline }),
        approverTier: 'prod',
        setupHint: '可在服务端设置 DELIVERY_ENABLE_RELEASE_TOOLS=true 启用发版能力包',
      }
    : { name: 'gitlab-release', enabled: false, setupHint: '服务端已禁用 gitlab-release（DELIVERY_ENABLE_RELEASE_TOOLS=false）', tools: [] };
  const jumpserver: DetentCapabilityPack = {
    ...(client ? createJumpServerCapability('jumpserver', { gitlab: api, client, config: deliveryConfig, tracker, decision, onTerminalResult, get botUsername() { return botUsername; } })
      : { name: 'jumpserver', enabled: false, tools: [] }),
    setupHint: '请在 Hub capabilities.json 配置 jumpserver.base_url 和 auth，并在服务端提供 DETENT_SECRET_JMS_AK_ID 与 DETENT_SECRET_JMS_AK_SECRET',
  };
  const packs = new Map<string, DetentCapabilityPack>();
  for (const pack of [release, jumpserver, ...(extensions.capabilities ?? [])]) packs.set(pack.name.trim().toLowerCase(), pack);
  const releaseTools = new Set(['detent_list_tags', 'detent_create_release', 'detent_trigger_pipeline']);
  const applyServerFloor = (pack: DetentCapabilityPack) => deliveryConfig.enableReleaseTools ? pack :
    { ...pack, tools: pack.tools.filter(tool => !releaseTools.has(tool.name)) };
  const capabilities = [...packs.values()].map(applyServerFloor);
  return createDetentApp(config, {
    ...extensions, tools: deliveryConfig.enableReleaseTools ? extensions.tools : extensions.tools?.filter(t => !releaseTools.has(t.name)), capabilities,
    runner: extensions.runner ?? createAgentRunner(config),
    interaction: extensions.interaction ?? createNotifyExtension(),
    async resolveCapabilities(ctx) {
      const users = await loadHubUsers(ctx.gitlab, ctx.hubProjectId, ctx.hubDefaultBranch);
      const dynamic: DetentCapabilityPack[] = [];
      for (const [name, entry] of Object.entries(ctx.document.entries)) {
        if (entry.type === 'jumpserver') {
          const resolved = resolveJumpServerSettings(entry, ctx.config.secrets, deliveryConfig, { users, botUsername });
          dynamic.push('setupHint' in resolved ? { name, enabled: false, tools: [], setupHint: resolved.setupHint }
            : createJumpServerCapability(name, { gitlab: api, config: resolved.config, tracker, decision, onTerminalResult, defaultAccount: resolved.defaultAccount,
              botUsername, client: httpClient(resolved.config) }));
        } else if (entry.type === 'gitlab-release') {
          const parsed = releaseSettings.safeParse(entry);
          dynamic.push(!deliveryConfig.enableReleaseTools || entry.enabled === false || !parsed.success
            ? { name, enabled: false, tools: [], setupHint: '请检查 Hub capabilities.json 中的 gitlab-release 配置（approver_tier 支持 standard 或 prod）' }
            : { ...createGitLabReleaseCapability({ gitlab: api, approverTier: parsed.data.approver_tier, blockFailedPipeline: parsed.data.block_failed_pipeline ?? deliveryConfig.blockFailedPipeline }),
              name, approverTier: parsed.data.approver_tier });
        }
      }
      return [...dynamic, ...(await extensions.resolveCapabilities?.(ctx) ?? [])].map(applyServerFloor);
    },
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig, {
      async canCloseIssue({ session, repo }) {
        const rows = await tracker.listSessionExecutions?.(session.id);
        const pending = rows?.find(row => row.callbackPending || ['UNCONFIRMED','RUNNING','PENDING'].includes(row.status));
        if (pending) return { ok: false, reason: '交付执行或回调待确认：' + pending.status };
        const latest = rows?.at(-1);
        if (latest && latest.status !== 'SUCCESS')
          return { ok: false, reason: '最新交付执行记录状态为 ' + latest.status + '，未成功前禁止关闭工单' };
        if (sourceKeyKind(session.sourceKey) === 'rollout') {
          const deployment = rows?.filter(row => row.mrId).at(-1);
          if (!deployment || deployment.status !== 'SUCCESS') return { ok: false, reason: '此环境尚无成功部署记录' };
          const [approval, links] = await Promise.all([repo.getApproval(deployment.approvalId), repo.listSessionMergeRequests(session.id)]);
          const input = approval?.toolInput;
          const configMr = links.find(mr => mr.id === deployment.mrId && mr.mrState === 'merged');
          if (approval?.sessionId !== session.id || approval.toolName !== 'jms_job' || approval.status !== 'APPROVED' || !input ||
              !matchesRollout(session.sourceKey, input.environment, input.release) || !configMr ||
              configMr.mergeCommitSha !== deployment.commitSha || input.commit_sha !== deployment.commitSha ||
              input.target_project_id !== configMr.targetProjectId || input.mr_iid !== configMr.mrIid)
            return { ok: false, reason: '作业验收记录与当前发布版本、环境或配置 MR 不一致' };
          return { ok: true, deployment: { project: configMr.targetProjectId, repository: configMr.targetProjectPath,
            mr: configMr.mrIid, sha: deployment.commitSha, job: deployment.jumpserverJobId, status: 'SUCCESS' } };
        }
        return { ok: true };
      },
      hubDefaultBranch: config.gitlabHubDefaultBranch, resolveTurnProfile: extensions.resolveTurnProfile,
    }),
    async onReady(ctx) {
      botUsername = ctx.gitlab.getBotIdentity?.()?.username;
      const cleanup = await extensions.onReady?.(ctx);
      if (!tracker.listPendingExecutions || !tracker.completeExecution || !tracker.acknowledgeCallback) return cleanup;
      // All concurrent lookups in one scan share the live Hub revision.
      let document: ReturnType<typeof loadHubCapabilities> | undefined;
      poller = new DeliveryJobPoller({
        auditRepo: {
          listPendingExecutions: tracker.listPendingExecutions.bind(tracker),
          acknowledgeCallback: tracker.acknowledgeCallback.bind(tracker),
          completeExecution: tracker.completeExecution.bind(tracker),
          claimLogAttempt: tracker.claimLogAttempt?.bind(tracker), storeJobLog: tracker.storeJobLog?.bind(tracker),
        },
        report: ctx.report, intervalMs: deliveryConfig.deliveryJobPollIntervalMs,
        async resolveClient(row) {
          document ??= loadHubCapabilities(ctx.gitlab, config.gitlabHubProjectId, config.gitlabHubDefaultBranch)
            .finally(() => { document = undefined; });
          const hub = await document;
          if (hub.invalid) throw Error(hub.error);
          for (const entry of Object.values(hub.entries)) {
            if (entry.type !== 'jumpserver' || typeof entry.base_url !== 'string' ||
                !row.jumpserverJobUrl.startsWith(entry.base_url.trim().replace(/\/$/, '') + '/')) continue;
            const resolved = resolveJumpServerSettings(entry, config.secrets, deliveryConfig, { botUsername, skipOwnerValidation: true });
            if ('setupHint' in resolved) throw Error(resolved.setupHint);
            return httpClient(resolved.config);
          }
          if (client && !Object.keys(hub.entries).some(name => name.toLowerCase() === 'jumpserver') &&
              (jumpserverClient || row.jumpserverJobUrl.startsWith(deliveryConfig.jumpserverBaseUrl!.replace(/\/$/, '') + '/'))) return client;
          throw Error('未找到与执行记录匹配的 JumpServer 配置');
        },
        async onCompleted(row, result) {
          const scrub = (value: string) => redactDeliveryOutput(value, deliveryConfig, config);
          const message = scrub([
            `JumpServer 任务 ${row.jumpserverJobId} 已结束（${result.status}）`, row.jumpserverJobUrl,
            `作业 ${row.playbookPath} @ ${row.commitSha}`,
            '请依据任务状态继续核验。以下为远端输出摘要：',
          ].join('\n')) + '\n' + scrub(result.outputSummary).slice(0, 2000);
          const session = await ctx.repo.getSession(row.sessionId);
          if (session?.status === 'DONE') {
            await ctx.orchestrator.gateway.notify(ctx.gitlab, { eventId: 'jms-job:' + row.jumpserverJobId, category: 'notification',
              target: 'resource', projectId: session.hubProjectId, issueIid: session.hubIssueIid,
              projectPath: (await ctx.gitlab.getProject(session.hubProjectId)).path_with_namespace,
              spec: { title: '交付作业终态', body: message } });
            return;
          }
          if (!session) throw Error('未找到交付执行所属工单');
          await ctx.repo.enqueueSessionInbox({ sessionId: session.id, eventId: 'jms-job:' + row.jumpserverJobId,
            sourceKind: 'system', continuesTurn: true, senderUsername: 'jumpserver', content: message });
          return () => ctx.orchestrator.wakeQueuedIssue(session);
        },
      });
      poller.start();
      return async () => {
        try { await poller?.stop(); }
        finally { await cleanup?.(); }
      };
    },
    async onInitSchema(pool) {
      if (!executionTracker) await auditRepo.init(pool);
      await extensions.onInitSchema?.(pool);
    },
    async renderStatusExtra(session) {
      const rows = await tracker.listSessionExecutions?.(session.id);
      const extra = await extensions.renderStatusExtra?.(session);
      return [rows && formatDeliveryExecutionsStatus(rows), extra?.trim()].filter(Boolean).join('\n\n') || null;
    },
  }, clientForCore);
}
