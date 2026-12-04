import type { PromotionController } from '../orchestrator/promotion-controller.js';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import type { AppConfig } from '../config.js';
import type { WebhookExtension } from '../extensions.js';
import { createHash } from 'node:crypto';
import { eventSourceKey, type PushClaim } from '../db/repository.js';
import { z } from 'zod';
import { logError } from '../gitlab/redact.js';
import type { GitLabClient } from '../gitlab/client.js';
import { hasBotMention } from '../gitlab/command-parser.js';
import { isCiStatusEvent } from '../gitlab/webhook.js';
import type { DecisionClient } from '../decision/jev-client.js';
import type { GitLabUser, NormalizedGitLabEvent } from '../types.js';

const action = z.enum(['ignore', 'notify', 'run']);
const route = z.enum(['ignore', 'notify', 'run', 'semantic']);
const oneOrMany = z.union([z.string(), z.array(z.string()).nonempty()]);
const fields = z.object({
  event: oneOrMany, status: oneOrMany.optional(), project: oneOrMany.optional(), branch: oneOrMany.optional(),
  ownership: z.enum(['assigned', 'mentioned', 'any']).optional(),
  allowedActions: z.array(action).nonempty().optional(), fallbackAction: action.optional(), promptHint: z.string().optional(),
  notifyTarget: z.enum(['resource', 'hub_issue', 'commit']).optional(), hubIssueLabel: z.string().optional(),
  maxAutoFixAttempts: z.number().int().min(0).max(10).optional(),
  targetBranch: z.string().trim().min(1).optional(), fixMode: z.enum(['ask', 'auto']).optional(),
  reuseActiveIssue: z.boolean().optional(), debounceSeconds: z.number().int().min(0).max(600).optional(),
});
// With actionType present, action filters the GitLab action. Otherwise action selects the route.
const ruleSchema = z.union([
  fields.extend({ actionType: route, action: oneOrMany.optional() }).strict(),
  fields.extend({ action: route }).strict().transform(({ action, ...rest }) => ({ ...rest, actionType: action, action: undefined })),
]);
type EventPolicyRule = z.infer<typeof ruleSchema>;
export type HubEventOptions = Pick<EventPolicyRule, 'reuseActiveIssue' | 'debounceSeconds'>;
const schema = z.object({ version: z.literal(1), rules: z.array(ruleSchema) });
type Policy = { present: boolean; rules: EventPolicyRule[] };

export async function loadHubEventPolicy(gitlab: Pick<GitLabClient, 'getRepositoryFile'>, project: number, ref: string): Promise<Policy> {
  const file = await gitlab.getRepositoryFile(project, 'events.json', ref);
  const { present, rules } = parseHubEventPolicy(file);
  return { present, rules };
}
export function parseHubEventPolicy(file: string | null) {
  const empty = { present: file !== null, rules: [], configured: [] };
  if (file === null) return empty;
  try {
    const input = JSON.parse(file);
    const { rules } = schema.parse(input);
    return { present: true, rules, configured: input.rules as { project?: string | string[] }[] };
  } catch (error) {
    logError('event-policy', error);
    return empty;
  }
}
function matches(filter: z.infer<typeof oneOrMany> | undefined, predicate: (candidate: string) => boolean) {
  return filter === undefined || (Array.isArray(filter) ? filter.some(predicate) : predicate(filter));
}
function glob(pattern: string, value?: string) {
  if (value === undefined) return false;
  const pieces = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp('^' + pieces.join('.*') + '$').test(value);
}
export function matchesProject(filter: z.infer<typeof oneOrMany> | undefined, project: { path?: string; id?: number }) {
  return matches(filter, value => glob(value, project.path) || glob(value, project.id?.toString()));
}
function owns(rule: EventPolicyRule, event: NormalizedGitLabEvent, bot?: GitLabUser) {
  const resource = event.mr ?? event.issue;
  if (rule.ownership === 'assigned') return !!bot && !!resource?.assignees.some(a => a.id === bot.id || a.username === bot.username);
  if (rule.ownership === 'mentioned') return [event.note?.body, resource?.title, resource?.description]
    .some(text => text && hasBotMention(text, bot?.username));
  return true;
}
export function matchEventRule(policy: Policy, event: NormalizedGitLabEvent, bot?: GitLabUser) {
  return policy.rules.find(r => matches(r.event, kind => kind === '*' || kind === event.kind) &&
    matches(r.action, action => action === event.action) && matches(r.status, status => status === event.status) &&
    matchesProject(r.project, event.project) &&
    matches(r.branch, branch => glob(branch, event.ref)) && owns(r, event, bot));
}
export async function evaluateEventPolicy(policy: Policy, event: NormalizedGitLabEvent,
  options: { decision?: DecisionClient; bot?: GitLabUser } = {}) {
  const rule = matchEventRule(policy, event, options.bot);
  if (!rule) return { action: 'ignore' as const };
  if (rule.actionType !== 'semantic') return { action: rule.actionType, rule };
  const choices = rule.allowedActions ?? action.options;
  if (options.decision) {
    try {
      const { action: answer } = await options.decision.decide({ summary: event.summary, hint: rule.promptHint }, {
        action: { type: 'choice', criteria: Object.fromEntries(choices.map(choice => [choice, choice])) },
      });
      const chosen = choices.find(choice => answer?.type === 'choice' && choice === answer.choice);
      if (chosen) return { action: chosen, rule };
    } catch (error) {
      logError('event-policy', error);
    }
  }
  return { action: rule.fallbackAction ?? 'notify', rule };
}

export function matchPush(gitlab: GitLabClient, config: AppConfig, event: NormalizedGitLabEvent, promotion: PromotionController,
  decision?: DecisionClient): NonNullable<ReturnType<WebhookExtension>> {
  return { key: 'policy/' + event.project.id + '/' + (event.ref ?? event.eventId), async handle(orchestrator) {
    const ttl = Math.max(60, config.leaseTtlSeconds) * 1000;
    let until = new Date(Date.now() + ttl);
    if (!await orchestrator.repo.claimPush(event.eventId, until)) return;
    const controller = new AbortController();
    let renewal: Promise<Date> | undefined;
    const renew = async () => {
      controller.signal.throwIfAborted();
      if (renewal) return renewal;
      const next = new Date(Math.max(+until + 1, Date.now() + ttl));
      renewal = orchestrator.repo.claimPush(event.eventId, next, until).then(held => {
        if (!held) throw Error('推送路由租约已失效');
        until = next;
        return until;
      }).catch(error => {
        controller.abort(error);
        throw error;
      }).finally(() => { renewal = undefined; });
      return renewal;
    };
    const timer = setInterval(() => { void renew().catch(error => { clearInterval(timer); logError('push-route-lease', error); }); }, ttl / 3).unref();
    try {
      await matchHubEvent(gitlab, config, event, decision, promotion, { signal: controller.signal, renew }).handle(orchestrator);
    } finally { clearInterval(timer); await renewal; }
    controller.signal.throwIfAborted();
    await orchestrator.repo.finishPush(event.eventId, until);
  } };
}

export function matchHubEvent(gitlab: GitLabClient, config: AppConfig, event: NormalizedGitLabEvent,
  decision?: DecisionClient, promotion?: PromotionController, claim?: PushClaim): NonNullable<ReturnType<WebhookExtension>> {
  const hub = config.gitlabHubProjectId;
  return { key: `policy/${event.project.id}/${event.mr?.iid ?? event.issue?.iid ?? event.ref ?? event.eventId}`,
    async handle(orchestrator) {
      const { action, rule } = await evaluateEventPolicy(await loadHubEventPolicy(gitlab, hub, config.gitlabHubDefaultBranch),
        event, { decision, bot: gitlab.getBotIdentity() });
      if (action === 'ignore') return;
      const body = [event.summary, event.url].filter(Boolean).join('\n');
      if (action === 'notify') {
        await claim?.renew();
        await orchestrator.gateway.notify(gitlab, { eventId: event.eventId, projectId: event.project.id,
          issueIid: event.issue?.iid, mrIid: event.mr?.iid, sha: event.sha, projectPath: event.project.path,
          category: event.status === 'failed' ? 'alert' : 'notification', spec: { title: event.summary, url: event.url ? { label: 'GitLab', href: event.url } : undefined },
          target: rule?.notifyTarget ?? 'resource', hubIssueLabel: rule?.hubIssueLabel }, ...(claim ? [claim.signal] as const : []));
        return;
      }
      if (event.kind === 'push' && (event.action === 'delete' || !event.ref)) return;
      if (!isCiStatusEvent(event.kind) && event.actor?.id !== undefined &&
          !await gitlab.hasApprovalPermission(event.project.id ?? hub, event.actor.id)) return;
      if (event.kind === 'push' && rule?.hubIssueLabel === 'branch::promote') {
        if (event.actor?.id && event.project.id) await promotion?.ingest(event, {
          target: rule.targetBranch ?? 'main', auto: rule.fixMode === 'auto', debounceSeconds: rule.debounceSeconds ?? 15,
        }, claim);
        return;
      }
      const source = event.project.id && `GitLab 来源项目：${event.project.path ?? ''} (project: ${event.project.id})`;
      await runHubEvent(gitlab, config, event, [body, source].filter(Boolean).join('\n'), orchestrator, rule?.hubIssueLabel, rule, claim);
    },
  };
}

export async function runHubEvent(gitlab: Pick<GitLabClient, 'createIssue' | 'getBotIdentity'>, config: AppConfig, event: NormalizedGitLabEvent,
  body: string, orchestrator: Pick<SessionOrchestrator, 'repo' | 'wakeQueuedIssue'>, label?: string,
  options?: HubEventOptions, claim?: PushClaim) {
  const hub = config.gitlabHubProjectId;
  const sourceKey = options?.reuseActiveIssue ? eventSourceKey(event, label) :
    claim ? 'push-event:' + createHash('sha256').update(event.eventId).digest('hex') : undefined;
  const create = async () => {
    if (event.project.id === hub && event.issue) return { iid: event.issue.iid, title: event.issue.title ?? event.summary };
    const bot = gitlab.getBotIdentity();
    if (!bot) throw Error('无法指派事件工单：GitLab Bot 身份尚未初始化');
    await claim?.renew();
    const issue = await gitlab.createIssue(hub, {
      title: event.summary.slice(0, 255), description: body, labels: label ? [label] : [], assignee_ids: [bot.id],
    }, ...(claim ? [claim.signal] as const : []));
    return { iid: issue.iid, title: issue.title ?? event.summary };
  };
  const session = sourceKey ? await orchestrator.repo.getOrCreateActiveIssue(hub, sourceKey, create, claim && event.eventId)
    : await create().then(issue => orchestrator.repo.getOrCreateSession(hub, issue.iid, issue.title));
  if (session.status === 'DONE') return;
  await claim?.renew();
  const added = await orchestrator.repo.enqueueSessionInbox({
    sessionId: session.id, eventId: event.eventId, sourceKind: event.kind,
    senderId: event.actor?.id, senderUsername: event.actor?.username, content: body,
  });
  if (added) await orchestrator.wakeQueuedIssue(session, options?.debounceSeconds);
}
