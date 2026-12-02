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
import { loadMcpCapabilitiesFile, loadMcpCapabilityPacks } from './extensions/mcp-bridge.js';
import { MergeRequestOrchestrator } from './orchestrator/mr-orchestrator.js';
import { InteractionGateway } from './orchestrator/interaction-gateway.js';
import { MrAutoMerge } from './orchestrator/mr-auto-merge.js';
import { WatchEngine } from './orchestrator/watch-engine.js';
import { Watchdog } from './orchestrator/watchdog.js';
import { createDecisionClient } from './decision/jev-client.js';
import { matchHubEvent, runHubEvent } from './router/event-policy.js';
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
    mrVote: (...args) => autoMerge.vote(...args),
  });
  const autoMerge = new MrAutoMerge(config, repo, client, runner, extensions.canAutoMergeMr, gateway);
  const orchestrator = new SessionOrchestrator(config, repo, client, runner, { ...extensions, capabilities, decisionClient: decision }, watchEngine, gateway);
  const report = (error: unknown) =>
    console.error(redactGitUrl(error instanceof Error ? error.message : String(error), configuredSecrets(config)));
  const mrs = new MergeRequestOrchestrator(config, repo, client, runner, { decision, gateway, autoMerge,
    watchEngine,
    runHubEvent: (event, body, label) => runHubEvent(client, config, event, body, orchestrator, label) });
  const watchdog = new Watchdog(orchestrator, report, mrs, watchEngine);
  const queue = new WebhookQueue((event, id) => dispatchWebhook(orchestrator, event, id, mrs), report);
  const app = createWebhookApp(
    config, client, async (id, event) => {
      // An existing Issue can receive steering or interrupts while its first webhook still runs.
      const session = 'object_kind' in event && event.object_kind === 'note' && event.issue
        ? await repo.getSessionByIssue(event.project.id, event.issue.iid) : null;
      queue.submit(id, event, !!session, client.getBotIdentity()?.username);
    },
    extensions.matchWebhookEvent,
    // The CI worker evaluates failed pipelines with live MR context.
    event => event.kind === 'pipeline' && event.status === 'failed' ? null : matchHubEvent(client, config, event, decision),
    watchEngine,
  );
  let stopExtension: void | (() => void | Promise<void>);
  let stopInteraction: typeof stopExtension;
  app.addHook('onReady', async () => {
    if (config.mcpCapabilitiesFile || extensions.mcpCapabilities?.length) {
      const fileConfigs = config.mcpCapabilitiesFile ? await loadMcpCapabilitiesFile(config.mcpCapabilitiesFile) : [];
      const explicitNames = new Set(capabilities.map(pack => normalizeHubValue(pack.name)));
      const configs = [...fileConfigs, ...(extensions.mcpCapabilities ?? [])]
        .filter(cfg => !explicitNames.has(normalizeHubValue(cfg.name)));
      const reservedToolNames = new Set([
        ...(extensions.tools ?? []), ...capabilities.filter(pack => pack.enabled).flatMap(pack => pack.tools),
      ].map(tool => tool.name));
      capabilities.push(...await loadMcpCapabilityPacks(configs, { reservedToolNames, secrets: configuredSecrets(config) }));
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
      await Promise.allSettled([stopped, queue.drain(), mrs.drain(), gateway.drain()]);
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
