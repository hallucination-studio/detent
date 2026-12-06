import type { FastifyInstance } from 'fastify';
import type { DetentExtensions } from './extensions.js';
import { configuredSecrets, logError, scrubJson } from './gitlab/redact.js';
import type { NormalizedGitLabEvent } from './types.js';
import type { AppConfig } from './config.js';
import { createMySqlPool, initMySqlSchema } from './db/mysql.js';
import { MySqlDetentRepository } from './db/repository.js';
import { GitLabClient, redactGitUrl } from './gitlab/client.js';
import { createWebhookApp, requiredWebhookEvents } from './gitlab/webhook.js';
import { WebhookJournal } from './gitlab/webhook-journal.js';
import { TriageDispatcher } from './router/triage-dispatcher.js';
import { SessionOrchestrator } from './orchestrator/session-orchestrator.js';
import { loadMcpCapabilitiesFile, resolveMcpCapabilities } from './extensions/mcp-config.js';
import { InteractionGateway } from './orchestrator/interaction-gateway.js';
import { WatchEngine } from './orchestrator/watch-engine.js';
import { Watchdog } from './orchestrator/watchdog.js';
import { createDecisionClient } from './decision/jev-client.js';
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
  });
  const gateway: InteractionGateway = new InteractionGateway(config, repo, extensions.interaction, {
    gitlab: client, sessionVote: (s, intent, row) => orchestrator.voteOnApproval(s, intent, row),
  });
  const orchestrator: SessionOrchestrator = new SessionOrchestrator(config, repo, client, runner, { ...extensions, capabilities, decisionClient: decision },
    watchEngine, gateway);
  const report = (error: unknown) =>
    console.error(redactGitUrl(error instanceof Error ? error.message : String(error), configuredSecrets(config)));
  const dispatcher = new TriageDispatcher(orchestrator, client, runner, watchEngine, extensions.webhook);
  const journal = new WebhookJournal(repo, config.gitlabHubProjectId, (batch, signal) => orchestrator.runWithSignal(signal, () => dispatcher.dispatch(batch, signal)), report, config.pushDebounceMs);
  const watchdog = new Watchdog(orchestrator, report, watchEngine);
  const app = createWebhookApp(config, client, async event => {
    const clean = scrubJson(event, value => redactGitUrl(value, configuredSecrets(config))) as NormalizedGitLabEvent;
    const route = !clean.isBotActor && extensions.webhook?.match({ ...clean.raw, object_kind: clean.kind });
    await journal.receive({ ...clean, eventId: event.eventId, ...(route && { extensionRoute: route }) });
  });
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
    await journal.startRecovery(config.watchdogIntervalMs || 30000);
    watchdog.start();
  });
  app.addHook('onClose', async () => {
    const draining = journal.stop();
    const stopped = watchdog.stop();
    try {
      await Promise.allSettled([stopped, draining, gateway.drain()]);
      await orchestrator.drain();
      await gateway.drain();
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
