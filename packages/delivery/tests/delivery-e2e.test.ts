import { createHash } from 'node:crypto';
import { WatchEngine } from '../../core/src/orchestrator/watch-engine.js';
import { TriageDispatcher } from '../../core/src/router/triage-dispatcher.js';
import { GitLabClient } from '../../core/src/gitlab/client.js';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createDetentApp, createWebhookApp, loadHubUsers, SessionOrchestrator, type DetentExtensions } from '@detent/core';
import type { TurnInput } from '../../core/src/agent/runner.js';
import { transcriptPath } from '../../core/src/agent/transcript-hydrator.js';
import { dispatchWebhook } from '../../core/src/gitlab/webhook.js';
import { WebhookJournal } from '../../core/src/gitlab/webhook-journal.js';
import { createRelayTools } from '../../core/src/workspace/relay-tools.js';
import { EphemeralSandbox, git } from '../../core/src/workspace/ephemeral-sandbox.js';
import {
  createDeliveryApp, HttpJumpServerClient, loadDeliveryConfig, DeliveryJobPoller, createDeliveryTurnProfileResolver, createJumpServerTools, formatDeliveryExecutionsStatus,
  type DeliveryAuditRepository, type DeliveryExecutionRow,
} from '../src/index.js';
import { resolveJumpServerSettings } from '../src/hub-config.js';
import { inspectionDecision } from './delivery-fixture.js';
import { createJumpServerCapability } from '../src/jumpserver/tools.js';
import { deliveryFixture, developer, hub, hubUsers, issue, maintainer, opened } from './delivery-fixture.js';

vi.mock('@detent/core', async original => {
  const core = await original<typeof import('@detent/core')>();
  return { ...core, createDetentApp: vi.fn<typeof core.createDetentApp>() };
});

function auditFixture() {
  const rows: DeliveryExecutionRow[] = [];
  const tracker: DeliveryAuditRepository = {
    async recordExecution(record) {
      if (rows.some(row => row.approvalId === record.approvalId)) throw Error('Duplicate approval');
      rows.push({ ...record, id: randomUUID(), createdAt: new Date(), finishedAt: null, outputSummary: null });
    },
    async confirmSubmission(sessionId, approvalId, job) {
      Object.assign(rows.find(row => row.sessionId === sessionId && row.approvalId === approvalId)!, { jumpserverJobId: job.jobId, jumpserverJobUrl: job.jobUrl, status: job.status });
    },
    async hasSessionJob(session, job) { return rows.some(r => r.sessionId === session && r.jumpserverJobId === job); },
    async listPendingExecutions() { return rows.filter(r => r.status === 'PENDING' || r.status === 'RUNNING'); },
    async claimLogAttempt(row) {
      if (!row.logRetriesLeft) return false;
      row.logRetriesLeft--; return true;
    },
    async storeJobLog(id, outputSummary) { Object.assign(rows.find(row => row.id === id)!, { outputSummary, logRetriesLeft: 0 }); },
    acknowledgeCallback: vi.fn(async () => {}),
    async completeExecution(session, job, status, outputSummary) {
      const row = rows.find(r => r.sessionId === session && r.jumpserverJobId === job);
      if (!row || row.finishedAt) return false;
      Object.assign(row, { status, outputSummary, finishedAt: new Date() });
      return true;
    },
    async listSessionExecutions(session) { return rows.filter(r => r.sessionId === session); },
  };
  return { rows, tracker };
}

type Fixture = Awaited<ReturnType<typeof deliveryFixture>>;
type Run = (turn: TurnInput) => Promise<string>;

function checkpointed(run: Run) {
  return { async run(turn: TurnInput) {
    const file = transcriptPath(turn.sandbox.agentHome, turn.sandbox.workspaceRoot, turn.session.agentSessionId!);
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, JSON.stringify({ type: 'assistant', prompt: turn.prompt }) + '\n');
    return run(turn);
  } };
}

function webhookFixture({ repo, config, gitlab }: Fixture, run: Run, extensions: DetentExtensions) {
  const report = vi.fn();
  const clientForMr: GitLabClient = Object.assign(new GitLabClient(config, async () => { throw Error('Unexpected GitLab API call'); }), gitlab, { listOpenMergeRequestsByBranch: async () => [] });
  clientForMr.getMergeRequest = async (project, iid) => ({
    iid, state: 'opened', title: issue.title, description: null, web_url: 'https://git.test/mr/' + iid,
    source_project_id: project, target_project_id: project, source_branch: 'feature', target_branch: 'main',
  });
  const watchEngine: WatchEngine = new WatchEngine({ config, repo, gitlab: clientForMr,
    wakeQueuedIssue: session => orchestrator.wakeQueuedIssue(session),
  });
  const orchestrator = new SessionOrchestrator(config, repo, gitlab, checkpointed(run), extensions, watchEngine);
  const dispatcher = new TriageDispatcher(orchestrator, clientForMr, { ...checkpointed(run), triage: async () => ({ action: 'ignore' }) }, watchEngine);
  const queue = new WebhookJournal(repo, config.gitlabHubProjectId, (batch, signal) => dispatcher.dispatch(batch, signal), report);
  const app = createWebhookApp(config, gitlab, event => queue.receive(event));
  const post = async (payload: object) => {
    const response = await app.inject({ method: 'POST', url: '/webhooks/gitlab', payload,
      headers: { 'x-gitlab-token': config.gitlabWebhookSecret, 'x-gitlab-event-uuid': randomUUID() } });
    expect(response.statusCode).toBe(202);
  };
  const approve = (noteId: number, user: typeof developer) => post({
    object_kind: 'emoji', project_id: hub.id, issue, user,
    object_attributes: { awardable_type: 'Note', awardable_id: noteId, name: 'thumbsup', action: 'award' },
  });
  onTestFinished(async () => {
    await queue.stop();
    await app.close();
    expect(report).not.toHaveBeenCalled();
  });
  return { post, approve, queue, report, clientForMr, orchestrator };
}

it('governs Issue #88 through inspection, Plan, MR !205, production approval, execution and verification', async () => {
  const fixture = await deliveryFixture(['role::env-ops','env::prod']);
  const { root, config, repo, gitlab, notes, client, deliveryConfig } = fixture;
  deliveryConfig.environments = { prod: { match: ['web01'], approverTier: 'prod' } };
  client.getAsset = async id => ({ id, name: id, address: id });
  const readHub = gitlab.getRepositoryFile;
  let flowAccount = 'plan-account';
  gitlab.getRepositoryFile = async (project, file) => file === '.claude/agents/code-delivery.md'
    ? (await readHub(project, file))!.replace('name: code-delivery', 'name: code-delivery\naccount: ' + flowAccount)
    : readHub(project, file);
  const { rows, tracker } = auditFixture();
  const branch = 'issue/88';
  const playbook = 'deploy/nginx-reload.yml';
  const mrUrl = 'https://git.test/ops/ansible/-/merge_requests/205';
  const live = { iid: 205, state: 'opened' as 'opened' | 'merged', title: issue.title, description: null, web_url: mrUrl,
    target_project_id: 2, source_project_id: 2, source_branch: branch, target_branch: 'main', merge_commit_sha: '' };
  gitlab.getMergeRequest.mockImplementation(async () => live);
  const projects = gitlab.getProject;
  gitlab.getProject = async id => {
    const project = await projects(id);
    return project.id === 2 ? { ...project, path_with_namespace: 'ops/ansible' } : project;
  };
  gitlab.createMergeRequest.mockResolvedValue({ iid: 205, title: issue.title, web_url: mrUrl,
    state: 'opened', source_branch: branch, target_branch: 'main' });
  const job = { environment: 'prod', target_project_id: 2, mr_iid: 205, playbook_path: playbook, asset_ids: ['web01'], commit_sha: '' };
  const inspect = { intent: 'inspect', environment: 'prod', asset_ids: job.asset_ids, commands: ['systemctl status nginx'] };
  const planReport = 'Inspect web01, reload nginx after review, verify health and roll back on failure.';
  const finalReport = 'Reload verified on web01.';
  const run = vi.fn<(turn: TurnInput) => Promise<string>>()
    .mockImplementationOnce(async ({ gate }) => {
      expect(await gate.invokeExtension('mcp__detent__jms_list_assets', {})).toMatchObject([{ id: 'web01' }]);
      expect(await gate.invokeExtension('mcp__detent__jms_exec', inspect)).toMatchObject({ outputSummary: 'active' });
      expect(await gate.preflight('Bash', { command: 'git status' })).toMatchObject({ behavior: 'deny' });
      await gate.canUseTool('ExitPlanMode', { plan: planReport });
      return planReport;
    })
    .mockImplementationOnce(async ({ sandbox, gate, session }) => {
      expect(session.status).toBe('CODING');
      const dir = await gate.invokeExtension('mcp__detent__detent_checkout_worktree', { project: 2, branch_name: branch });
      const file = path.join(sandbox.workspaceRoot, 'projects', String(dir), playbook);
      expect(await gate.preflight('Write', { file_path: file })).toMatchObject({ behavior: 'allow' });
      await mkdir(path.dirname(file));
      await writeFile(file, '- hosts: all\n  tasks:\n    - ansible.builtin.service: { name: nginx, state: reloaded }\n');
      job.commit_sha = String(await gate.invokeExtension('mcp__detent__detent_commit_and_push', { directory_name: dir, commit_message: issue.title }));
      await gate.invokeExtension('mcp__detent__detent_create_mr', { project: 2, source_branch: branch, target_branch: 'main', title: issue.title, description: '' });
      await expect(gate.invokeExtension('mcp__detent__jms_job', job)).rejects.toThrow('尚未合并');
      expect(await gate.invokeExtension('mcp__detent__detent_watch', { project: 2, iid: 205, kind: 'merge_request',
        reason: 'Deploy after review' })).toMatchObject({ watching: true });
      return 'Please review and merge ' + mrUrl;
    })
    .mockImplementationOnce(async ({ gate, prompt }) => {
      expect(prompt).toContain(job.commit_sha);
      await gate.invokeExtension('mcp__detent__jms_job', job);
      throw Error('Expected production approval hold');
    })
    .mockImplementationOnce(async ({ gate, prompt }) => {
      expect(prompt).toContain('nginx reloaded');
      expect(await gate.invokeExtension('mcp__detent__jms_exec', inspect)).toMatchObject({ outputSummary: 'active' });
      return finalReport;
    });
  const { post, approve, queue, report, orchestrator } = webhookFixture(fixture, run, {
    capabilities: [createJumpServerCapability('jumpserver', { client, config: deliveryConfig, tracker, decision: inspectionDecision, gitlab })],
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig),
    renderStatusExtra: async s => formatDeliveryExecutionsStatus(await tracker.listSessionExecutions(s.id)),
  });
  const planned = await repo.getOrCreateSession(hub.id, issue.iid, issue.title);
  await repo.updateSessionState(planned.id, { permissionMode: 'plan', approvalMode: 'auto' });
  await post(opened);
  await queue.drain();
  const session = (await repo.getSessionByIssue(hub.id, issue.iid))!;
  expect(session.status).toBe('WAITING_PLAN');
  const plan = (await repo.getLatestPendingApproval(session.id))!;
  expect(notes[plan.gitlabNoteId! - 1]).toContain(planReport);
  await approve(plan.gitlabNoteId!, developer);
  await queue.drain();
  expect(await repo.getLatestApproval(session.id)).toMatchObject({ id: plan.id, status: 'APPROVED', decidedBy: developer.username });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE' });
  const [mr] = await repo.listSessionMergeRequests(session.id);
  expect(mr).toMatchObject({ mrState: 'opened', mrIid: 205, targetProjectPath: 'ops/ansible' });
  expect(notes.join('\n')).not.toContain('生产变更执行审批');
  expect(client.runAnsibleJob).not.toHaveBeenCalled();

  // Fast-forward the test remote exactly as the human merge described by the webhook.
  const remote = path.join(root, '2.git');
  expect((await git(['rev-parse', branch], remote, root)).trim()).toBe(job.commit_sha);
  await git(['update-ref', 'refs/heads/main', job.commit_sha], remote, root);
  expect(await git(['show', 'main:' + playbook], remote, root)).toContain('state: reloaded');
  Object.assign(live, { state: 'merged', merge_commit_sha: job.commit_sha });
  await post({ object_kind: 'merge_request', user: maintainer, project: { id: 2 }, object_attributes: {
    action: 'merge', state: 'merged', iid: 205, merge_commit_sha: job.commit_sha,
  } });
  await vi.waitFor(async () => expect((await repo.getSession(session.id))?.status).toBe('WAITING_TOOL'));
  expect(run.mock.calls[2][0]).toMatchObject({
    resume: true, session: { id: session.id, agentSessionId: session.agentSessionId, permissionMode: 'default' },
  });
  expect(await repo.findMergeRequest(2, 205)).toMatchObject([{ id: mr.id, mrState: 'merged', mergeCommitSha: job.commit_sha }]);
  expect(await repo.listSessionWatches(session.id)).toMatchObject([{ watchKind: 'merge_request', status: 'RESOLVED' }]);
  const approval = (await repo.getLatestPendingApproval(session.id))!;
  const card = notes[approval.gitlabNoteId! - 1];
  for (const value of ['生产变更执行审批', job.commit_sha, mrUrl, playbook, 'web01']) expect(card).toContain(value);
  expect(card).toContain('生产审批人（Hub users.json 的 prod_approver 角色：@sre');
  await approve(approval.gitlabNoteId!, developer);
  await queue.drain();
  expect(notes.at(-1)).toMatch(/@dev 无权审批.*users.json.*prod_approver.*@sre/);
  expect((await repo.getApproval(approval.id))?.status).toBe('PENDING');
  expect(client.runAnsibleJob).not.toHaveBeenCalled();
  flowAccount = 'approved-flow-account';
  await approve(approval.gitlabNoteId!, maintainer);
  await queue.drain();
  expect(client.runAnsibleJob).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ account: flowAccount, commitSha: job.commit_sha, playbookPath: playbook }));
  expect(await repo.getApproval(approval.id)).toMatchObject({ status: 'APPROVED', decidedBy: maintainer.username });
  expect(rows[0].status).toBe('PENDING');
  expect(run).toHaveBeenCalledTimes(3);
  expect(notes.at(-1)).toContain('https://jms.test/job-88');
  expect(client.getJobResult).not.toHaveBeenCalled();
  const poller = new DeliveryJobPoller({
    auditRepo: tracker, resolveClient: () => client, report,
    async onCompleted(row, result) {
      await orchestrator.deliverSystemEvent(row.sessionId, 'jms-job:' + row.jumpserverJobId, result.outputSummary, { sender: 'jumpserver' });
    },
  });
  await poller.pollOnce();
  expect(rows).toMatchObject([{
    sessionId: session.id, mrId: mr.id, approvalId: approval.id, agentProfile: 'code-delivery', jumpserverJobId: 'job-88',
    playbookPath: playbook, commitSha: job.commit_sha, targetAssets: ['web01'], status: 'SUCCESS', outputSummary: 'nginx reloaded',
  }]);
  expect(client.runShell).toHaveBeenCalledTimes(2);
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  expect(notes.join('\n')).toContain(finalReport);
  await post({ object_kind: 'note', project: hub, issue, user: developer,
    object_attributes: { id: 1000, noteable_type: 'Issue', note: '/status' } });
  await queue.drain();
  for (const value of ['ops/ansible!205', 'merged @ ' + job.commit_sha.slice(0, 8), '### 交付执行记录',
    'code-delivery', 'SUCCESS', playbook, rows[0].jumpserverJobUrl, approval.id]) expect(notes.at(-1)).toContain(value);
  expect(report).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(4);
  expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
}, 15000);

it('creates one independent Hub Issue per rollout station and rejects skipped or changed releases', async () => {
  const { repo, gitlab, config } = await deliveryFixture(['role::release']);
  const sha = 'a'.repeat(40);
  let id = 100;
  const api = { ...gitlab, listPipelines: async () => [{ id: 7, sha, ref: 'v1', status: 'success', web_url: 'https://git.test/pipeline/7' }], getTag: async () => ({ name: 'v1', message: null, commit: { id: sha } }),
    findOrCreateRoleIssue: vi.fn(async (_hub: number, _role: string, _marker: string, title: string) => ({ ...issue, state: 'opened' as const, iid: ++id, title, labels: ['role::env-rollout'] })) };
  const host = new EphemeralSandbox(config, repo, api);
  const release = await repo.getOrCreateSession(1, 88, 'Release v1');
  const tool = createRelayTools(host, undefined).find(t => t.name === 'detent_spawn_issue')!;
  const ctx = { repo, session: release, speakerIds: () => [42], profileName: 'release', permissionMode: release.permissionMode, workspaceRoot: '' };
  const args = { project: 2, tag: 'v1', commit_sha: sha, environment: 'dev' as const };
  expect(await tool.guard!(args, { ...ctx, speakerIds: () => [] })).toMatchObject({ ok: false });
  expect(await tool.guard!({ ...args, commit_sha: 'b'.repeat(40) }, ctx)).toMatchObject({ ok: false });
  expect(api.findOrCreateRoleIssue).not.toHaveBeenCalled();
  const resolve = vi.spyOn(api, 'getProject');
  const application = await gitlab.getProject(2);
  resolve.mockImplementation(ref => ref === application.path_with_namespace ? Promise.resolve(application) : gitlab.getProject(ref));
  const first = await tool.execute({ ...args, project: application.path_with_namespace,
    handoff: { configuration_project: application.path_with_namespace, paths: ['deploy/values.yaml'], destination: 'dev / demo-api' } }, ctx);
  expect(await tool.execute(args, ctx)).toEqual(first);
  expect(await tool.guard!({ ...args, environment: 'prod' }, ctx).catch(() => false)).toBe(false);
  const dev = (await repo.getSessionByIssue(1, 101))!;
  const rollout = { ...ctx, session: dev, profileName: 'env-rollout', canCloseIssue: vi.fn(async () => ({ ok: true as const })) };
  await expect(tool.execute({ ...args, environment: 'pre', tag: 'other' }, rollout)).rejects.toThrow('下一环境');
  await expect(tool.execute({ ...args, environment: 'pre' }, { ...rollout, canCloseIssue: async () => ({ok: false, reason: '回调待验收'}) })).rejects.toThrow('回调待验收');
  await expect(tool.execute({ ...args, environment: 'prod' }, rollout)).rejects.toThrow('下一环境');
  await expect(tool.execute({ ...args, environment: 'pre', commit_sha: 'b'.repeat(40) }, rollout)).rejects.toThrow('下一环境');
  await tool.execute({ ...args, environment: 'pre' }, rollout);
  const pre = (await repo.getSessionByIssue(1, 102))!;
  const prod = { ...args, environment: 'prod' as const };
  const rejected = { ok: false as const, reason: '部署提交与配置 MR 不一致' };
  const verify = vi.fn().mockResolvedValueOnce(rejected).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(rejected);
  const fromPre = { ...rollout, session: pre, canCloseIssue: verify };
  expect(await tool.guard!(prod, fromPre)).toEqual(rejected);
  expect(await tool.guard!(prod, { ...fromPre, canCloseIssue: undefined })).toMatchObject({ ok: false });
  expect(await tool.guard!(prod, fromPre)).toEqual({ ok: true, policy: 'manual' });
  await expect(tool.execute(prod, fromPre)).rejects.toThrow(rejected.reason);
  expect(verify).toHaveBeenCalledWith({ session: pre, repo });
  expect(await repo.getSessionByIssue(1, 103)).toBeNull();
  await tool.execute({ ...args, environment: 'prod' }, { ...rollout, session: pre });
  expect(api.findOrCreateRoleIssue).toHaveBeenCalledTimes(3);
  for (const [iid, environment, handoff] of [
    [101, 'dev', '由本单派发 pre'], [102, 'pre', '由本单派发 prod'], [103, 'prod', '本工单为发布末站'],
  ] as const) {
    const child = (await repo.getSessionByIssue(1, iid))!;
    expect(child.sourceKey).toBe('project/2/rollout/' + release.id + '/' + sha + '/' + createHash('sha256').update('v1').digest('hex') + '/' + environment);
    const [queued] = await repo.drainSessionInbox(child.id);
    expect(queued.content).toContain(handoff);
    const payload = JSON.parse(queued.content.split('\n```json\n')[1].split('\n```')[0]);
    expect(payload).toMatchObject({ version: 1, application: { project: 2, path: application.path_with_namespace, tag: 'v1', sha },
      pipeline: { id: 7, url: 'https://git.test/pipeline/7' }, target: { environment } });
    if (environment === 'dev') expect(payload.target).toMatchObject({ destination: 'dev / demo-api',
      configuration: { project: 2, path: application.path_with_namespace, files: ['deploy/values.yaml'] } });
  }
});

it('resolves active owners through Hub refs and blocks invalid or production Bot assignments', async () => {
  const config = loadDeliveryConfig({});
  const users = await loadHubUsers({ getRepositoryFile: async () => JSON.stringify(hubUsers) }, 1, 'main');
  const parse = (name: string, tier: string, owner: string | string[]) => resolveJumpServerSettings({
    type: 'jumpserver', base_url: 'https://jms.test', auth: { token: 'token' },
    environments: { [name]: { match: ['web01'], approver_tier: tier, owner } },
  }, {}, config, { users });
  const refs = ['user:ops', 'group:team', 'role:prod_approver', 'bot'];
  expect(parse('pre', 'standard', refs)).toMatchObject({ config: { environments: {
    pre: { ownerRefs: refs, owners: ['sre', 'dev'], ownerBot: true },
  } } });
  expect(parse('pre', 'standard', 'role:prod_approver')).toMatchObject({ config: { environments: {
    pre: { owners: ['sre'], ownerBot: false },
  } } });
  for (const invalid of ['@sre', 'sre', []]) expect(parse('pre', 'standard', invalid)).toHaveProperty('setupHint');
  expect(parse('pre', 'standard', 'user:absent')).toEqual({ setupHint: expect.stringMatching(/users.json.*user:absent/) });
  for (const [name, tier] of [['PRODUCTION', 'standard'], ['staging', 'prod']])
    expect(parse(name, tier, ['user:ops', 'bot'])).toEqual({ setupHint: '生产环境严禁将 Bot 配置为环境负责人' });
});

it('records the Bot-owned merge and job automatically after checking paths, assets and the merge SHA', async () => {
  const { gitlab, notes, repo, config, deliveryConfig, client } = await deliveryFixture(['role::env-ops','env::pre']);
  const ledger = vi.spyOn(repo, 'recordAutoApproval');
  const { tracker, rows } = auditFixture();
  const bot = { id: 90, username: 'ci-user', name: 'CI' };
  deliveryConfig.environments = { pre: { match: ['web01'], approverTier: 'standard', ownerRefs: ['bot'] } };
  const sha = 'a'.repeat(40), merged = 'b'.repeat(40);
  const mr = { iid: 5, title: 'release', state: 'opened' as const, source_branch: 'release', target_branch: 'main',
    web_url: 'https://git.test/app/-/merge_requests/5', source_project_id: 2, target_project_id: 2, description: 'pre configuration', changes_count: '1', sha };
  gitlab.createMergeRequest.mockResolvedValue(mr);
  let oldPath = 'values-PRODUCTION.yaml';
  const api = { ...gitlab, getBotIdentity: () => bot, isBotUser: (id?: number) => id === bot.id, getMergeRequest: async () => mr,
    listPipelinesBySha: async () => [], listMergeRequestDiffs: async () => [{ old_path: oldPath, new_path: 'values-pre.yaml', diff: '' }],
    mergeMergeRequest: vi.fn(async () => Object.assign(mr, { state: 'merged' as const, merge_commit_sha: merged, sha })),
    awardIssueNoteEmoji: vi.fn(), getIssueNote: async (_p: number, _i: number, id: number) => ({ id, body: notes[id - 1] }) };
  client.getAsset = async id => ({ id, name: id, address: '192.0.2.1' });
  const pack = createJumpServerCapability('jumpserver', { client, config: deliveryConfig, tracker, gitlab: api });
  const run = async ({ gate, systemPrompt }: TurnInput) => {
    expect(systemPrompt).toContain('pre=@ci-user');
    await gate.invokeExtension('mcp__detent__detent_checkout_worktree', { project: 2, branch_name: 'release' });
    await gate.invokeExtension('mcp__detent__detent_create_mr', { project: 2, ...mr });
    const input = { project: 2, mr_iid: mr.iid, source_branch: mr.source_branch, target_branch: mr.target_branch, environment: 'pre' };
    expect(await gate.preflight('mcp__detent__detent_merge_mr', input)).toBe('manual');
    expect(api.mergeMergeRequest).not.toHaveBeenCalled();
    oldPath = 'values-pre.yaml';
    expect(await gate.invokeExtension('mcp__detent__detent_merge_mr', input)).toMatchObject({ mergeCommitSha: merged, mergedBy: bot.username });
    const job = { target_project_id: 2, mr_iid: mr.iid, environment: 'pre',
      playbook_path: 'deploy.yml', commit_sha: merged, asset_ids: ['web01'] };
    oldPath = 'values-PRODUCTION.yaml';
    expect(await gate.preflight('mcp__detent__jms_job', job)).toBe('manual');
    oldPath = 'values-pre.yaml';
    await gate.invokeExtension('mcp__detent__jms_job', job);
    return 'submitted';
  };
  const session = await repo.getOrCreateSession(1, issue.iid, issue.title);
  const profile = await createDeliveryTurnProfileResolver(deliveryConfig)({ session, repo, gitlab: api, capabilities: [pack] });
  for (const approvalType of ['PLAN', 'ASK_USER', 'TOOL_USE'] as const)
    expect(await profile.canApprove!({ approvalType, projectId: 1, userId: bot.id, username: bot.username,
      toolName: 'jms_job', toolInput: { environment: 'pre', asset_ids: ['web01'] } })).toBe(false);
  const worker = new SessionOrchestrator(config, repo, api, { run }, {
    capabilities: [pack], resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig),
  });
  await repo.updateSessionState(session.id, { permissionMode: 'default' });
  await worker.handleUserIntent(1, issue.iid, { type: 'PROMPT', comment: 'apply', username: developer.username, userId: developer.id });
  const decision = (await repo.getLatestApproval(session.id))!;
  expect(ledger.mock.calls.map(([, tool]) => tool)).toEqual(['detent_merge_mr', 'jms_job']);
  expect(decision, notes.join('\n')).toMatchObject({ toolName: 'jms_job', status: 'APPROVED', decidedBy: 'detent:auto', dispatchState: 'COMPLETED', gitlabNoteId: null });
  expect(await repo.getLatestPendingApproval(session.id)).toBeNull();
  expect(api.mergeMergeRequest).toHaveBeenCalledExactlyOnceWith(2, mr.iid, sha, expect.any(AbortSignal));
  expect(client.runAnsibleJob).toHaveBeenCalledTimes(1);
  expect(api.awardIssueNoteEmoji).not.toHaveBeenCalled();
  expect(rows).toMatchObject([{ approvalId: decision.id, commitSha: merged }]);
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  expect(await repo.listActiveWorktrees(session.id)).toEqual([]);
});

it('keeps the named owner card pending for another Maintainer and for an owner with out-of-scope assets', async () => {
  const { gitlab, repo, config, deliveryConfig, client, notes } = await deliveryFixture(['role::env-ops','env::prod']);
  const session = await repo.getOrCreateSession(1, issue.iid, issue.title);
  deliveryConfig.environments = { prod: { match: ['web01'], approverTier: 'prod', ownerRefs: ['group:team'] } };
  client.getAsset = async id => ({ id, name: id, address: 'host' });
  const pack = createJumpServerCapability('jumpserver', { client, config: deliveryConfig });
  const resolver = createDeliveryTurnProfileResolver(deliveryConfig);
  const worker = new SessionOrchestrator(config, repo, gitlab, { run: vi.fn() }, { capabilities: [pack], resolveTurnProfile: resolver });
  const toolInput = { asset_ids: ['web01'], environment: 'prod' };
  const card = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'jms_job', toolInput);
  await repo.updateSessionState(session.id, { status: 'WAITING_TOOL' });
  await worker.handleUserIntent(1, issue.iid, { type: 'APPROVE', userId: maintainer.id, username: maintainer.username });
  expect(notes.at(-1)).toMatch(/@sre 无权审批.*生产审批人.*环境负责人（@dev）/);
  expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ id: card.id });
  const profile = await resolver({ session, repo, gitlab, capabilities: [pack] });
  const vote = { ...card, projectId: 1, userId: developer.id, username: 'Dev' };
  for (const toolName of ['jms_job', 'jms_exec']) expect(await profile.canApprove!({ ...vote, toolName })).toBe(false);
  expect(await profile.canApprove!({ ...vote, toolInput: { ...toolInput, asset_ids: ['other'] } })).toBe(false);
});

it('creates an ordinary Hub Issue with the original GitLab fields and no implicit child session', async () => {
  const { repo, gitlab, config } = await deliveryFixture([]);
  const body = { title: 'Promote', description: 'Pre verified', labels: 'ops', assignee_ids: [7] };
  const posted: unknown[] = [];
  const api = { ...gitlab, apiScope: async () => ({ project: 1, parts: ['issues'] }),
    api: async (_method: string, _path: string, input?: unknown) => { posted.push(input); return { iid: 89 }; } };
  const session = await repo.getOrCreateSession(1, issue.iid, issue.title);
  const run = async ({ gate, prompt }: TurnInput) => {
    if (prompt.includes('请勿重复调用')) return 'Created';
    await gate.invokeExtension('mcp__detent__detent_gitlab_api', { method: 'POST', path: '/api/v4/projects/1/issues', body });
    return 'Created';
  };
  const worker = new SessionOrchestrator(config, repo, api, { run });
  await worker.handleUserIntent(1, issue.iid, { type: 'PROMPT', userId: 7, username: 'dev', comment: 'create issue' });
  const card = await repo.getLatestPendingApproval(session.id);
  expect(card?.toolName).toBe('detent_gitlab_api');
  await worker.handleUserIntent(1, issue.iid, { type: 'APPROVE', userId: 7, username: 'dev', targetNoteId: card!.gitlabNoteId! });
  expect(posted).toEqual([body]);
  expect(await repo.getSessionByIssue(1, 89)).toBeNull();
});
