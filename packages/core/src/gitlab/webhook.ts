import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ExtensionWebhookEvent, WebhookExtension } from '../extensions.js';
import type { AppConfig } from '../config.js';
import type { GitLabClient } from './client.js';
import type { MergeRequestOrchestrator } from '../orchestrator/mr-orchestrator.js';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import type { NormalizedGitLabEvent } from '../types.js';
import { watchQueueKey } from './webhook-queue.js';
import type { WatchEngine } from '../orchestrator/watch-engine.js';
import { parseEmojiIntent, parseNoteIntent } from './command-parser.js';

export const DETENT_WEBHOOK_EVENTS = {
  push_events: false, issues_events: true, note_events: true, emoji_events: true,
  merge_requests_events: true, pipeline_events: true, deployment_events: true, tag_push_events: true,
} as const;
export const requiredWebhookEvents = (Object.keys(DETENT_WEBHOOK_EVENTS) as (keyof typeof DETENT_WEBHOOK_EVENTS)[])
  .filter(key => DETENT_WEBHOOK_EVENTS[key]);

const id = z.number().int().positive();
const user = z.object({ id, username: z.string() });
const actor = user.partial().nullish();
const project = z.object({ id, path_with_namespace: z.string().optional() });
const issue = z.object({ iid: id, state: z.string().optional() });
const assignee = z.union([id, user.partial()]);
const assigneeChange = z.object({ previous: z.array(assignee), current: z.array(assignee) });
const labels = z.array(z.union([z.string(), z.object({ title: z.string() })]));
const mrResource = issue.extend({ target_project_id: id.optional() });
const payload = z.discriminatedUnion('object_kind', [
  z.object({
    object_kind: z.literal('merge_request'), user: user.extend({ id: id.optional() }), project,
    object_attributes: mrResource.extend({
      blocking_discussions_resolved: z.boolean().optional(), labels: labels.optional(), oldrev: z.string().nullish(),
      action: z.string(), title: z.string().optional(), description: z.string().nullish(), url: z.string().optional(),
      source_branch: z.string().optional(), target_branch: z.string().optional(), source_project_id: id.nullish(),
      merge_commit_sha: z.string().nullish(), last_commit: z.object({ id: z.string() }).nullish(), draft: z.boolean().optional(),
      assignee_id: id.nullish(), assignee_ids: z.array(id).optional(),
    }),
    labels: labels.optional(), assignees: z.array(assignee).optional(),
    changes: z.object({
      labels: z.object({ previous: labels.optional(), current: labels.optional() }).optional(),
      draft: z.object({ previous: z.boolean(), current: z.boolean() }).optional(),
      target_branch: z.object({ previous: z.string().optional(), current: z.string().optional() }).optional(),
      blocking_discussions_resolved: z.object({ current: z.boolean() }).optional(),
      assignees: assigneeChange.optional() }).passthrough().optional(),
  }),
  z.object({
    object_kind: z.literal('issue'),
    assignees: z.array(assignee).optional(), changes: z.object({ assignees: assigneeChange.optional() }).optional(),
    user,
    project,
    object_attributes: issue.extend({
      title: z.string(),
      action: z.string(),
      description: z.string().nullable().optional(),
    }),
  }),
  z.object({
    object_kind: z.literal('note'),
    user,
    project,
    issue: issue.nullish(),
    merge_request: mrResource.nullish(),
    object_attributes: z.object({
      note: z.string(), resolved: z.boolean().optional(),
      noteable_type: z.string(), system: z.boolean().optional(), discussion_id: z.string().nullish(), type: z.string().nullish(),
      position: z.object({ new_path: z.string().optional(), old_path: z.string().optional(),
        new_line: id.nullish(), old_line: id.nullish() }).nullish(),
      id,
      action: z.string().optional(),
    }),
  }),
  z.object({
    object_kind: z.literal('emoji'),
    user,
    project: project.optional(),
    project_id: id,
    note: z.object({ noteable_type: z.string().optional(), noteable_iid: id.optional(), discussion_id: z.string().nullish() }).nullish(),
    issue: issue.nullish(),
    merge_request: mrResource.nullish(),
    object_attributes: z.object({
      name: z.string(),
      awardable_type: z.string(),
      awardable_id: id,
      action: z.string().optional(),
    }),
  }),
  z.object({
    object_kind: z.literal('pipeline'),
    project, user: actor,
    object_attributes: z.object({ id, ref: z.string(), status: z.string(), sha: z.string().optional(), url: z.string().optional() }),
    merge_request: mrResource.extend({ source_branch: z.string().optional() }).nullish(),
  }),
]);
export type WebhookEvent = z.infer<typeof payload>;
export type EventOf<K extends WebhookEvent['object_kind']> = Extract<WebhookEvent, { object_kind: K }>;

function includesBot(list: z.infer<typeof assignee>[], client: Pick<GitLabClient, 'isBotUser'>) {
  return list.some(a => typeof a === 'number' ? client.isBotUser(a) : client.isBotUser(a.id, a.username));
}
function newlyAssigned(change: z.infer<typeof assigneeChange> | undefined, client: Pick<GitLabClient, 'isBotUser'>) {
  return !!change && !includesBot(change.previous, client) && includesBot(change.current, client);
}
export function actionableIssueAssign(event: EventOf<'issue'>, client: Pick<GitLabClient, 'isBotUser'>) {
  const { action, state } = event.object_attributes;
  return action === 'update' && state === 'opened' && newlyAssigned(event.changes?.assignees, client);
}
export function actionableMr(event: EventOf<'merge_request'>, client: Pick<GitLabClient, 'isBotUser'>) {
  const attrs = event.object_attributes;
  if (!event.user.username.trim()) return false;
  if (attrs.action === 'merge') return !attrs.state || attrs.state === 'merged';
  if (attrs.action === 'close') return !attrs.state || attrs.state === 'closed';
  if (attrs.state !== 'opened' || event.user.id === undefined) return false;
  if (attrs.action === 'update') return newlyAssigned(event.changes?.assignees, client);
  return ['open', 'reopen'].includes(attrs.action) &&
    includesBot(event.assignees ?? attrs.assignee_ids ?? (attrs.assignee_id ? [attrs.assignee_id] : []), client);
}
export function workflowMrEvent(event: EventOf<'merge_request'>) {
  const { action, state, oldrev } = event.object_attributes;
  if (state !== 'opened' || !event.user.username.trim()) return false;
  if (['open', 'reopen', 'approved', 'unapproved', 'approval', 'unapproval'].includes(action)) return true;
  const changes = event.changes;
  if (action === 'update' && !oldrev && event.object_attributes.blocking_discussions_resolved !== undefined &&
      !Object.keys(changes ?? {}).length) return 'recheck';
  if (action === 'update' && changes?.target_branch && changes.target_branch.previous !== changes.target_branch.current) return 'retarget';
  return action === 'update' && !!(oldrev || changes?.labels?.current || changes?.draft || changes?.blocking_discussions_resolved ||
    (changes?.assignees && JSON.stringify(changes.assignees.previous) !== JSON.stringify(changes.assignees.current)));
}
type WebhookIdentity = Pick<GitLabClient, 'isBotUser'> & Partial<Pick<GitLabClient, 'getBotIdentity'>>;
type MatchedWebhook = NonNullable<ReturnType<WebhookExtension>>;
export type QueuedWebhook = WebhookEvent | MatchedWebhook;
type IncomingBody = Record<string, unknown> | null;
const eventKinds = new Set<string>(payload.options.map((option) => option.shape.object_kind.value));

export function isCiStatusEvent(kind: string) {
  return ['pipeline', 'build', 'deployment'].includes(kind);
}

export function isWatchableTerminalEvent({ kind, action }: NormalizedGitLabEvent) {
  return isCiStatusEvent(kind) || kind === 'tag_push' ||
    (kind === 'merge_request' && (action === 'merge' || action === 'close')) ||
    (kind === 'issue' && action === 'close');
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown) => typeof value === 'string' ? value : undefined;
const num = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export function normalizeGitLabEvent(eventId: string, body: Record<string, unknown>, gitlab?: Pick<GitLabClient, 'isBotUser'>): NormalizedGitLabEvent {
  const kind = str(body.object_kind) ?? 'unknown';
  const attrs = record(body.object_attributes);
  const project = record(body.project);
  const user = record(body.user);
  const resource = (value: unknown) => {
    const r = record(value);
    const iid = num(r.iid);
    if (!iid) return;
    const assigned = body.assignees ?? r.assignees ?? r.assignee_ids ?? r.assignee_id;
    const assignees = (Array.isArray(assigned) ? assigned : assigned ? [assigned] : []).map(a => ({
      id: num(a) ?? num(record(a).id), username: str(record(a).username),
    }));
    return { iid, state: str(r.state), title: str(r.title), description: str(r.description), assignees };
  };
  const issue = resource(kind === 'issue' ? attrs : body.issue);
  const mrAttrs = kind === 'merge_request' ? attrs : record(body.merge_request);
  const mrResource = resource(mrAttrs);
  const mr = mrResource && { ...mrResource, sourceBranch: str(mrAttrs.source_branch), targetBranch: str(mrAttrs.target_branch),
    mergeCommitSha: str(mrAttrs.merge_commit_sha) };
  const actor = { id: num(user.id ?? body.user_id), username: str(user.username ?? body.user_username) };
  const note = kind === 'note' ? attrs : record(body.note);
  const ref = str(attrs.ref ?? body.ref ?? attrs.source_branch ?? record(body.merge_request).source_branch ?? body.tag)
    ?.replace(/^refs\/(?:heads|tags)\//, '');
  const commit = record(body.commit);
  const commitUrl = str(body.commit_url);
  const deploySha = commitUrl?.match(/\/commit\/([a-f\d]{40,64})$/i)?.[1] ?? body.short_sha;
  const sha = str(attrs.sha ?? body.sha ?? body.checkout_sha ?? body.after ?? record(attrs.last_commit).id ?? commit.sha ?? commit.id ?? attrs.commit_id ?? deploySha);
  const action = str(attrs.action ?? body.action);
  const status = str(attrs.status ?? body.build_status ?? body.status ?? attrs.state);
  const path = str(project.path_with_namespace ?? body.project_name);
  const projectId = num(project.id ?? body.project_id);
  const url = str(attrs.url ?? body.url ?? body.deployable_url ?? commitUrl ?? commit.url ?? project.web_url ?? record(body.repository).homepage);
  const detail = str(note.note ?? mr?.title ?? issue?.title ?? body.name ?? body.build_name ?? body.environment);
  return {
    eventId, kind, action, status, project: { id: projectId, path }, ref, sha, issue, mr,
    note: typeof note.note === 'string' ? { id: num(note.id), body: note.note, discussionId: str(note.discussion_id) } : undefined,
    emoji: kind === 'emoji' ? str(attrs.name) : undefined,
    actor, isBotActor: gitlab?.isBotUser(actor.id, actor.username) ?? false,
    pipelineId: num(kind === 'pipeline' ? attrs.id : body.pipeline_id),
    deploymentId: num(body.deployment_id ?? (kind === 'deployment' ? attrs.id : undefined)),
    environment: str(body.environment) ?? str(record(body.environment).name) ?? str(attrs.environment) ?? str(record(attrs.environment).name),
    url, summary: [kind, action, status, path ?? projectId, ref, detail].filter(Boolean).join(' · ').slice(0, 1600), raw: body,
  };
}

function routesToOrchestrator(e: WebhookEvent, config: AppConfig,
  gitlab: WebhookIdentity): boolean {
  switch (e.object_kind) {
    case 'pipeline': return true;
    case 'merge_request': return actionableMr(e, gitlab) || !!workflowMrEvent(e);
    case 'issue': return e.project.id === config.gitlabHubProjectId &&
      (['open', 'reopen', 'close'].includes(e.object_attributes.action) || actionableIssueAssign(e, gitlab));
    case 'emoji': return e.object_attributes.awardable_type === 'Note' &&
      (!!e.merge_request || e.note?.noteable_type === 'MergeRequest' ||
        (e.project_id === config.gitlabHubProjectId && !!e.issue && e.issue.state !== 'closed'));
    case 'note': {
      const a = e.object_attributes;
      const mr = a.noteable_type === 'MergeRequest';
      const resource = mr ? e.merge_request : e.issue;
      if (!resource || (!mr && (a.noteable_type !== 'Issue' || e.project.id !== config.gitlabHubProjectId))) return false;
      if (mr && resource.state === 'opened' && a.discussion_id && a.action === 'update' && a.resolved !== undefined) return true;
      if (a.system || (a.action && a.action !== 'create')) return false;
      if (!mr) return true; // "Comment & reopen" can carry the Issue's old state.
      if (resource.state === 'closed' || resource.state === 'merged')
        return parseNoteIntent({ noteBody: a.note, userId: e.user.id, username: e.user.username,
          sessionStatus: 'DONE', botUsername: gitlab.getBotIdentity?.()?.username }).type === 'STATUS';
      return resource.state === 'opened';
    }
  }
}

type Submit<T> = (id: string, event: WebhookEvent | T) => void | Promise<void>;
type PolicyMatch<T> = (event: NormalizedGitLabEvent) => T | null;

export function createWebhookApp<T extends MatchedWebhook = never>(config: AppConfig, gitlab: WebhookIdentity, submit: Submit<T>,
  matchWebhookEvent?: (event: ExtensionWebhookEvent) => T | null, matchPolicy?: PolicyMatch<T>): FastifyInstance;
export function createWebhookApp(config: AppConfig, gitlab: WebhookIdentity, submit: Submit<MatchedWebhook>,
  matchWebhookEvent: WebhookExtension | undefined, matchPolicy: PolicyMatch<MatchedWebhook> | undefined,
  watchEngine: Pick<WatchEngine, 'handleNormalizedEvent'>): FastifyInstance;
export function createWebhookApp(config: AppConfig, gitlab: WebhookIdentity, submit: Submit<MatchedWebhook>,
  matchWebhookEvent?: WebhookExtension, matchPolicy?: PolicyMatch<MatchedWebhook>, watchEngine?: Pick<WatchEngine, 'handleNormalizedEvent'>) {
  const app = Fastify();
  app.get('/healthz', async () => ({ ok: true, podId: config.podId }));
  app.post<{ Body: IncomingBody }>('/webhooks/gitlab', async (req, reply) => {
    const token = req.headers['x-gitlab-token'];
    const hash = (s: string) => createHash('sha256').update(s).digest();
    if (
      !config.gitlabWebhookSecret ||
      typeof token !== 'string' ||
      !timingSafeEqual(hash(config.gitlabWebhookSecret), hash(token))
    )
      return reply.code(401).send();
    const body = req.body;
    if (typeof body?.object_kind !== 'string') return reply.code(400).send();
    if (!isCiStatusEvent(body.object_kind) && !actor.safeParse(body.user).success) return reply.code(400).send();
    const uuid = req.headers['idempotency-key'] ?? req.headers['x-gitlab-event-uuid'];
    const eventId = hash(typeof uuid === 'string' ? uuid : JSON.stringify(body)).toString('hex');
    const normalized = normalizeGitLabEvent(eventId, body, gitlab);
    if (normalized.isBotActor && !isWatchableTerminalEvent(normalized)) return { ignored: true };
    const parsed = eventKinds.has(body.object_kind) ? payload.safeParse(body) : undefined;
    if (parsed && !parsed.success) return reply.code(400).send();

    let accepted = false;
    if (watchEngine) {
      await submit(eventId + ':watch', { key: watchQueueKey(normalized), handle: () => watchEngine.handleNormalizedEvent(normalized) });
      accepted = true;
    }
    if (!normalized.isBotActor) {
      if (parsed && routesToOrchestrator(parsed.data, config, gitlab)) {
        await submit(eventId, parsed.data);
        accepted = true;
      }
      const ext = matchWebhookEvent?.({ ...body, object_kind: body.object_kind });
      if (ext) {
        await submit(eventId + ':ext', ext);
        accepted = true;
      }
      const policy = ext ? null : matchPolicy?.(normalized);
      if (policy) {
        await submit(eventId + ':policy', policy);
        accepted = true;
      }
    }
    return accepted ? reply.code(202).send({ accepted: true }) : { ignored: true };
  });
  return app;
}

export async function dispatchWebhook(
  orchestrator: SessionOrchestrator,
  event: QueuedWebhook,
  eventId?: string,
  mrs?: MergeRequestOrchestrator,
) {
  if ('handle' in event) return event.handle(orchestrator);
  if (event.object_kind === 'pipeline' || event.object_kind === 'merge_request' ||
      (event.object_kind === 'note' && event.object_attributes.noteable_type === 'MergeRequest') ||
      (event.object_kind === 'emoji' && (event.merge_request || event.note?.noteable_type === 'MergeRequest'))) {
    if (!mrs) throw Error('MR worker is required');
    switch (event.object_kind) {
      case 'pipeline': return mrs.handlePipelineEvent(event, eventId);
      case 'merge_request': return mrs.handleMergeRequestEvent(event, eventId);
      case 'note': return mrs.handleMergeRequestNote(event, eventId);
      case 'emoji': return mrs.handleMergeRequestEmoji(event);
    }
  }
  if (event.object_kind === 'issue') {
    if (event.object_attributes.action === 'open' || event.object_attributes.action === 'reopen')
      return orchestrator.handleIssueOpened(event);
    if (event.object_attributes.action === 'update') return orchestrator.handleIssueAssigned(event, eventId);
    if (event.object_attributes.action === 'close')
      return orchestrator.handleIssueClosed(event.project.id, event.object_attributes.iid);
    return;
  }
  if (!event.issue) return;
  const iid = event.issue.iid;
  const actor = { userId: event.user.id, username: event.user.username };
  if (event.object_kind === 'emoji') {
    const a = event.object_attributes;
    const intent = parseEmojiIntent({
      ...actor,
      noteId: a.awardable_id,
      action: a.action,
      emojiName: a.name,
    });
    if (intent) await orchestrator.handleUserIntent(event.project_id, iid, intent);
  } else {
    const s = await orchestrator.repo.getSessionByIssue(event.project.id, iid);
    const intent = parseNoteIntent({ ...actor, mergeRequest: false, botUsername: orchestrator.gitlab.getBotIdentity?.()?.username, sessionStatus: s?.status ?? 'IDLE', noteBody: event.object_attributes.note });
    if (!s && intent.type !== 'HELP') return;
    await orchestrator.handleUserIntent(event.project.id, iid, intent, eventId ?? `note/${event.object_attributes.id}`, event.issue.state === 'closed');
  }
}
