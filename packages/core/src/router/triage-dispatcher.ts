import { encodeProjectRoleSourceKey, sourceHash, sourceKeyKind } from '../orchestrator/source-key.js';
import { z } from 'zod';
import type { AgentRunner } from '../agent/runner.js';
import type { GitLabClient } from '../gitlab/client.js';
import { hasBotMention } from '../gitlab/command-parser.js';
import { actionableMr, dispatchWebhook, isCiStatusEvent, webhookPayload } from '../gitlab/webhook.js';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import type { WatchEngine } from '../orchestrator/watch-engine.js';
import type { NormalizedGitLabEvent, IssueSessionRow } from '../types.js';
import type { WebhookExtension } from '../extensions.js';
import { configuredSecrets, redactGitUrl } from '../gitlab/redact.js';

const workflow = z.enum(['branch-sync', 'branch-promote', 'mr-assist', 'code-delivery', 'release', 'audit']);
const outcome = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('ignore') }), z.strictObject({ action: z.literal('notify') }),
  z.strictObject({ action: z.literal('append_to_issue'), iid: z.number().int().positive() }),
  z.strictObject({ action: z.literal('open_issue'), workflow, title: z.string().trim().min(1).max(255) }),
]);

export class TriageDispatcher {
  constructor(private sessions: SessionOrchestrator, private gitlab: GitLabClient, private runner: AgentRunner,
    private watches: WatchEngine, private extension?: WebhookExtension) {}
  private async append(session: IssueSessionRow, events: NormalizedGitLabEvent[], signal: AbortSignal, linked = false) {
    const { repo, config } = this.sessions;
    if (session.handedBack) return;
    const kind = sourceKeyKind(session.sourceKey);
    if (kind === 'project' || kind === 'rollout') {
      const hubIssue = await this.gitlab.getIssue(session.hubProjectId, session.hubIssueIid);
      if (hubIssue.state !== 'opened' || !hubIssue.assignees?.some(user => this.gitlab.isBotUser(user.id, user.username))) return;
    }
    for (const event of events) {
      signal.throwIfAborted();
      const position = (event.raw.object_attributes as { position?: unknown } | undefined)?.position;
      const detail = ['项目 ' + event.project.path + ' (' + event.project.id + ')', event.ref && 'ref=' + event.ref, event.kind === 'push' && '开发分支=' + config.developmentBranch, event.summary, event.url, event.note?.body, position && JSON.stringify(position),
        event.note?.discussionId && 'discussion_id=' + event.note.discussionId,
        event.mr && 'MR ' + event.project.id + '!' + event.mr.iid,
        event.mr?.sourceBranch && 'source_branch=' + event.mr.sourceBranch,
        event.mr?.targetBranch && 'target_branch=' + event.mr.targetBranch, event.sha].filter(Boolean).join('\n');
      const system = !event.actor?.id && isCiStatusEvent(event.kind);
      await repo.enqueueSessionInbox({ sessionId: session.id, eventId: event.eventId, sourceKind: system ? 'system' : 'gitlab', continuesTurn: linked && system,
        senderId: event.actor?.id, senderUsername: event.actor?.username, discussionId: event.note?.discussionId,
        content: redactGitUrl(detail, configuredSecrets(config)) });
    }
    await this.sessions.wakeQueuedIssue(session);
  }
  async dispatch(batch: NormalizedGitLabEvent[], signal: AbortSignal) {
    const { config, repo } = this.sessions;
    const hub = config.gitlabHubProjectId;
    const slow: NormalizedGitLabEvent[] = [];
    for (const event of batch) {
      signal.throwIfAborted();
      const watched = await this.watches.handleNormalizedEvent(event);
      const project = event.project.id;
      if (event.extensionRoute) {
        if (!this.extension) throw Error('Registered webhook handler is unavailable');
        await this.extension.handle(event.extensionRoute, { ...event.raw, object_kind: event.kind }, this.sessions, signal);
        continue;
      }
      const parsed = webhookPayload.safeParse(event.raw);
      if (project === hub && event.issue && parsed.success) {
        if (!event.isBotActor && (!event.note || !(event.raw.object_attributes as { system?: boolean })?.system) &&
            !(event.kind === 'note' && event.action && event.action !== 'create')) {
          await dispatchWebhook(this.sessions, parsed.data, event.eventId);
        }
        continue;
      }
      if (event.kind === 'emoji') continue;
      if (project && (event.mr || event.kind === 'pipeline' && event.ref)) {
        if (event.kind === 'note' && (event.isBotActor || event.action && event.action !== 'create' ||
            (event.raw.object_attributes as { system?: boolean })?.system)) continue;
        const links = event.mr ? await repo.findMergeRequest(project, event.mr.iid) : await repo.findMergeRequestByBranch(project, event.ref!);
        const live = await Promise.all(links.map(m => repo.getSession(m.sessionId)));
        const linked = live.filter((s): s is IssueSessionRow => !!s && s.status !== 'DONE');
        if (linked.length) {
          if (event.kind === 'pipeline' && event.pipelineId && event.status)
            await Promise.all(links.map(m => repo.updateMergeRequestPipeline(m.id, event.pipelineId!, event.status!)));
          if (event.kind === 'note' && (!event.actor?.id || !await this.gitlab.hasApprovalPermission(project, event.actor.id))) continue;
          if (!event.isBotActor && (event.kind === 'note' || event.status === 'failed' || ['merge','close'].includes(event.action ?? '')))
            await Promise.all(linked.filter(s => !watched.has(s.id)).map(s => this.append(s, [event], signal, true)));
          continue;
        }
      }
      if (watched.size || event.isBotActor) continue;
      if (!project || project === hub || event.action === 'delete') continue;
      if (!event.actor?.id && !isCiStatusEvent(event.kind)) continue;
      if (event.actor?.id && !await this.gitlab.hasApprovalPermission(project, event.actor.id)) continue;
      if (event.mr && (event.kind === 'merge_request' || event.kind === 'note')) {
        const assigned = parsed.success && parsed.data.object_kind === 'merge_request' && actionableMr(parsed.data, this.gitlab);
        if (event.action !== 'merge' && !assigned && !hasBotMention(event.note?.body ?? event.mr.description ?? '', this.gitlab.getBotIdentity()?.username)) continue;
      }
      slow.push(event);
    }
    if (!slow.length) return;
    const first = slow[0], project = first.project.id!;
    const [active, guide, instructions, agent] = await Promise.all([repo.listSourceIssues(project),
      ...['skills/triage/SKILL.md','AGENTS.md','.claude/agents/triage.md'].map(file =>
        this.gitlab.getRepositoryFile(hub, file, config.gitlabHubDefaultBranch))] as const);
    if (!guide) return;
    if (!this.runner.triage || !agent) throw Error('Hub triage role or readonly runner is unavailable');
    const secrets = configuredSecrets(config);
    const prompt = JSON.stringify({ project, projectPath: first.project.path, events: slow.map(e => ({ kind: e.kind, action: e.action, ref: e.ref,
      summary: e.summary, mr: e.mr?.iid, description: e.mr?.description?.slice(0, 2000), sourceBranch: e.mr?.sourceBranch, targetBranch: e.mr?.targetBranch,
      mentioned: hasBotMention(e.note?.body ?? e.mr?.description ?? '', this.gitlab.getBotIdentity()?.username),
      assigned: e.mr?.assignees.some(a => this.gitlab.isBotUser(a.id,a.username)) })), issues: active.map(s => ({
      iid: s.hubIssueIid, title: s.issueTitle, source: s.sourceKey })) });
    const action = outcome.parse(await this.runner.triage([agent, instructions, guide].filter(Boolean).join('\n'),
      redactGitUrl(prompt, secrets), z.toJSONSchema(outcome, { target: 'draft-7' }), signal));
    signal.throwIfAborted();
    if (action.action === 'ignore') return;
    if (action.action === 'notify') {
      return this.sessions.gateway.notify(this.gitlab, { eventId: first.eventId, category: 'notification', projectPath: first.project.path,
        projectId: project, mrIid: first.mr?.iid, issueIid: first.issue?.iid, sha: first.sha, target: 'resource',
        spec: { title: first.summary } }, signal);
    }
    if (action.action === 'append_to_issue') {
      const s = active.find(s => s.hubIssueIid === action.iid);
      if (!s) throw Error('Triage selected an Issue outside the active source project');
      return this.append(s, slow, signal);
    }
    if (action.workflow === 'mr-assist' && (!first.mr?.iid || !slow.some(e => e.mr?.assignees.some(a =>
      this.gitlab.isBotUser(a.id, a.username)) || hasBotMention(e.note?.body ?? e.mr?.description ?? '', this.gitlab.getBotIdentity()?.username)))) return;
    const key = encodeProjectRoleSourceKey(action.workflow === 'mr-assist' ? { project, role: action.workflow, scope: String(first.mr!.iid) }
      : action.workflow === 'branch-sync' || action.workflow === 'branch-promote' ? { project, role: action.workflow }
      : { project, role: action.workflow, scope: sourceHash(first.ref ?? first.eventId) });
    const marker = sourceHash(key);
    const session = await repo.getOrCreateActiveIssue(hub, key, previous =>
      this.gitlab.findOrCreateRoleIssue(hub, action.workflow === 'audit' ? 'audit' : 'code-delivery', marker, action.title, ['项目 ' + (first.project.path ?? '') + ' (' + project + ')', ...slow.map(e => e.summary)].join('\n'), previous, signal), first.eventId);
    if (action.workflow === 'mr-assist' && first.mr) {
      const mr = await this.gitlab.getMergeRequest(project, first.mr.iid);
      await repo.upsertMergeRequest({ sessionId: session.id, worktreeId: null, targetProjectId: project, targetProjectPath: first.project.path ?? String(project),
        mrIid: mr.iid, mrTitle: mr.title, mrWebUrl: mr.web_url, sourceBranch: mr.source_branch, targetBranch: mr.target_branch,
        mrState: mr.state, latestPipelineId: mr.head_pipeline?.id ?? null, latestPipelineStatus: mr.head_pipeline?.status ?? null });
    }
    await this.append(session, slow, signal);
  }
}
