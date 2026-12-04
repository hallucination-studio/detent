import type { FastifyInstance } from 'fastify';
import type { DetentExtensions } from './extensions.js';
import { configuredSecrets, logError } from './gitlab/redact.js';
import type { AppConfig } from './config.js';
import { createMySqlPool, initMySqlSchema } from './db/mysql.js';
import { MySqlDetentRepository } from './db/repository.js';
import { GitLabClient, redactGitUrl } from './gitlab/client.js';
import { createWebhookApp, dispatchWebhook, requiredWebhookEvents } from './gitlab/webhook.js';
import { WebhookQueue } from './gitlab/webhook-queue.js';
import { SessionOrchestrator } from './orchestrator/session-orchestrator.js';
import { loadMcpCapabilitiesFile, resolveMcpCapabilities } from './extensions/mcp-config.js';
import { MergeRequestOrchestrator } from './orchestrator/mr-orchestrator.js';
import { InteractionGateway } from './orchestrator/interaction-gateway.js';
import { WatchEngine } from './orchestrator/watch-engine.js';
import { PromotionController } from './orchestrator/promotion-controller.js';
import { Watchdog } from './orchestrator/watchdog.js';
import { createDecisionClient } from './decision/jev-client.js';
import { matchHubEvent, matchPush, runHubEvent } from './router/event-policy.js';
import { normalizeHubValue } from './workflows/hub-frontmatter.js';

export function createDetentApp(config: AppConfig, extensions: DetentExtensions = {}): FastifyInstance {
  if (!config.gitlabWebhookSecret) throw Error('GITLAB_WEBHOOK_SECRET is required');
  if (config.leaseTtlSeconds < 1) throw Error('Invalid lease duration');
  const { runner } = extensions;
  if (!runner) throw Error('AgentRunner is required');
  const pool = createMySqlPool(config);
  const client = new GitLabClient(config);
  const repo = new MySqlDetentRepository(pool, config.approvalMode);
  const capabilities = [...(extensions.capabilities ?? [])];
  const decision = extensions.decisionClient ?? createDecisionClient(config);
  const watchEngine: WatchEngine = new WatchEngine({ config, repo, gitlab: client,
    wakeQueuedIssue: session => orchestrator.wakeQueuedIssue(session),
    wakeMrSession: (session, reason) => mrs.wakeSession(session, reason),
  });
  const gateway: InteractionGateway = new InteractionGateway(config, repo, extensions.interaction, {
    gitlab: client, sessionVote: (s, intent, row) => (s.sessionKind === 'mr' ? mrs : orchestrator).voteOnApproval(s, intent, row),
  });
  const orchestrator: SessionOrchestrator = new SessionOrchestrator(config, repo, client, runner, { ...extensions, capabilities, decisionClient: decision },
    watchEngine, gateway, (mr, speaker) => mrs.handleMrCreated(mr, speaker));
  const report = (error: unknown) =>
    console.error(redactGitUrl(error instanceof Error ? error.message : String(error), configuredSecrets(config)));
  const promotion = new PromotionController(config, repo, client, runner, gateway, decision);
  const mrs: MergeRequestOrchestrator = new MergeRequestOrchestrator(config, repo, client, runner, { decision, gateway, watchEngine, promotion,
    runHubEvent: (event, body, label, options) => runHubEvent(client, config, event, body, orchestrator, label, options) });
  const queue = new WebhookQueue((event, id) => dispatchWebhook(orchestrator, event, id, mrs), report);
  const watchdog = new Watchdog(orchestrator, report, mrs, watchEngine, promotion, (event, due) =>
    queue.submit(event.eventId + ':push:' + due.getTime(), matchPush(client, config, event, promotion, decision)));
  const app = createWebhookApp(
    config, client, async (id, event) => {
      // An existing Issue can receive steering or interrupts while its first webhook still runs.
      const session = 'object_kind' in event && event.object_kind === 'note' && event.issue
        ? await repo.getSessionByIssue(event.project.id, event.issue.iid) : null;
      queue.submit(id, event, !!session, client.getBotIdentity()?.username);
    },
    extensions.matchWebhookEvent,
    // The CI worker evaluates failed pipelines with live MR context.
    async event => {
      if (event.kind === 'push') {
        if (!await repo.receivePush(event)) return null;
        return matchPush(client, config, event, promotion, decision);
      }
      if (event.kind === 'pipeline' && event.status === 'failed') return null;
      return matchHubEvent(client, config, event, decision);
    },
    { handleNormalizedEvent: async event => { await Promise.all([watchEngine.handleNormalizedEvent(event), promotion.event(event)]); } },
  );
  let stopExtension: void | (() => void | Promise<void>);
  let stopInteraction: typeof stopExtension;
  app.addHook('onReady', async () => {
    const secrets = configuredSecrets(config, capabilities.flatMap(pack => pack.mcpServer ? [pack.mcpServer] : []));
    if (config.mcpCapabilitiesFile || extensions.mcpCapabilities?.length) {
      const fileConfigs = config.mcpCapabilitiesFile ? await loadMcpCapabilitiesFile(config.mcpCapabilitiesFile) : [];
      const explicitNames = new Set(capabilities.map(pack => normalizeHubValue(pack.name)));
      const configs = [...fileConfigs, ...(extensions.mcpCapabilities ?? [])];
      const credentials = new Set(secrets);
      capabilities.push(...resolveMcpCapabilities(configs, credentials, explicitNames));
      config.additionalSecrets = [...credentials];
      configuredSecrets(config);
    }
    await initMySqlSchema(pool);
    await extensions.onInitSchema?.(pool);
    await client.initBotIdentity();
    if (config.detentPublicUrl) {
      try {
        const hooks = (await client.listProjectHooks(config.gitlabHubProjectId))
          .filter(hook => hook.url === config.detentPublicUrl + '/webhooks/gitlab');
        const missing = requiredWebhookEvents.filter(key => !hooks.some(hook => hook[key]));
        if (missing.length) {
          const problem = hooks.length ? 'Hub webhook is missing events' : 'No matching Hub webhook for events';
          console.warn('[detent:hub-webhook] ' + problem + ' ' + missing.join(', ') + '. Enable these events or rerun bootstrap.');
        }
      } catch (error) {
        logError('hub-webhook', error, configuredSecrets(config));
      }
    }
    try {
      stopInteraction = await extensions.interaction?.onReady?.({ dispatchInteraction: action => gateway.dispatchInteraction(action),
        gitlab: client, pool, config, report });
      stopExtension = await extensions.onReady?.({ orchestrator, repo, gitlab: client, report });
    } catch (error) {
      await Promise.allSettled([stopExtension?.(), stopInteraction?.()]);
      stopExtension = undefined;
      stopInteraction = undefined;
      throw error;
    }
    watchdog.start();
  });
  app.addHook('onClose', async () => {
    queue.stop();
    const stopped = watchdog.stop();
    try {
      await Promise.allSettled([stopped, queue.drain(), gateway.drain()]);
      await orchestrator.drain();
      await mrs.drain();
      await promotion.drain();
      const results = await Promise.allSettled([
        Promise.resolve().then(() => stopExtension?.()),
        Promise.resolve().then(() => stopInteraction?.()),
      ]);
      for (const item of results) {
        if (item.status === 'rejected') logError('app-close', item.reason, configuredSecrets(config));
      }
    } finally {
      await pool.end();
    }
  });
  return app;
}
