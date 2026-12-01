import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { PermissionGate } from '../agent/permission-gate.js';
import type { AgentRunner } from '../agent/runner.js';
import { GitLabError, type GitLabClient, type LiveMr } from '../gitlab/client.js';
import { configuredSecrets, logError, redactGitUrl } from '../gitlab/redact.js';
import { createMrChannel } from '../orchestrator/channel.js';
import type { IssueSessionRow, MrWorkflowRunRow } from '../types.js';
import { EphemeralSandbox, git, type TurnSandbox } from '../workspace/ephemeral-sandbox.js';
import { WorkspaceTools } from '../workspace/mcp-tools.js';
import { runBoundedProcess } from './bounded-process.js';
import { formatUserMentions, resolveUserRefs, type HubUsersDirectory } from './hub-users.js';
import type { MrWorkflowConfig } from './mr-workflows.js';
import { composeOcrRules, loadHubGlobalOcrRules, loadHubProjectOcrRules, readRepoOcrRules, runOcrReview } from './ocr-runner.js';

type Review = Awaited<ReturnType<typeof runOcrReview>>;
type Diffs = Awaited<ReturnType<GitLabClient['listMergeRequestDiffs']>>;
type Project = Awaited<ReturnType<GitLabClient['getProject']>>;

export class MrChecks {
  constructor(private host: EphemeralSandbox, private gitlab: GitLabClient, private runner: AgentRunner) {}

  private async review(mr: LiveMr, workflow: MrWorkflowConfig, project: Project, sandbox: TurnSandbox,
    repoDir: string, baseRef: string, diffs: Diffs, signal: AbortSignal) {
    const { config } = this.host;
    const hub = [this.gitlab, config.gitlabHubProjectId, config.gitlabHubDefaultBranch] as const;
    const [repoRules, hubProject, hubGlobal] = await Promise.all([readRepoOcrRules(repoDir),
      loadHubProjectOcrRules(...hub, project.path_with_namespace, workflow.ocr), loadHubGlobalOcrRules(...hub)]);
    const rules = composeOcrRules({ changedFiles: diffs.flatMap(d => [d.old_path, d.new_path]), repoRules, hubProject, hubGlobal });
    return runOcrReview({ ...rules, scratchDir: sandbox.rootDir, repoDir, baseRef, headRef: mr.sha!,
      timeoutMs: config.ocrTimeoutMs, ocrCommand: config.ocrCommand, secrets: configuredSecrets(config), signal,
      llmConfig: { apiKey: config.ocrApiKey || config.agentApiKey, baseUrl: config.ocrBaseUrl || config.agentBaseUrl,
        model: config.ocrModel || config.agentModel || undefined, provider: config.ocrProvider },
      blockingSeverities: workflow.ocr.blockingSeverities, effort: workflow.ocr.effort, timeoutMinutes: workflow.ocr.timeoutMinutes });
  }

  private async publishReview(run: MrWorkflowRunRow, review: Review, diffs: Diffs, mentions: string) {
    const { targetProjectId: project, mrIid: iid, headSha } = run;
    const summary = ['### OCR · ' + review.status + ' · `' + headSha + '`', review.status === 'ERROR' && review.error,
      ...review.findings.map(f => `- **${f.severity}** ${f.file ?? ''}${f.line ? ':' + f.line : ''} ${f.message}`),
      review.status !== 'PASSED' && mentions].filter(Boolean).join('\n');
    const note = run.summaryNoteId ? await this.gitlab.updateMergeRequestNote(project, iid, run.summaryNoteId, summary)
      : await this.gitlab.createMergeRequestNote(project, iid, summary);
    await this.host.repo.updateMrWorkflowRun(run.id, { summaryNoteId: note?.id ?? run.summaryNoteId,
      ocrSummary: summary, ocrStatus: review.status, ocrBlockingCount: review.blockingFindings.length });
    if (run.blockingDiscussionIds.length) {
      const existing = await this.gitlab.listMergeRequestDiscussions(project, iid);
      const stale = existing.filter(t => run.blockingDiscussionIds.includes(t.id) &&
        t.notes.some(n => n.resolvable && !n.resolved) && t.notes.every(n => n.system || this.gitlab.isBotUser(n.author?.id, n.author?.username)));
      await Promise.all(stale.map(t => this.gitlab.resolveMergeRequestDiscussion(project, iid, t.id)));
    }
    if (!review.blockingFindings.length) {
      if (run.blockingDiscussionIds.length) await this.host.repo.updateMrWorkflowRun(run.id, { blockingDiscussionIds: [] });
      return;
    }
    const versions = await this.gitlab.getMergeRequestVersions(project, iid);
    const version = versions.find(v => v.head_commit_sha === headSha);
    if (!version) return;
    const ids: string[] = [];
    // Limit concurrent discussions. Each successful batch is durable even if the next fails.
    for (let i = 0; i < review.blockingFindings.length; i += 5) {
      const results = await Promise.allSettled(review.blockingFindings.slice(i, i + 5).map(async f => {
        const file = diffs.find(d => d.new_path === f.file);
        if (!file || !f.line) return;
        try {
          return (await this.gitlab.createMergeRequestDiffDiscussion(project, iid, { body: `**OCR · ${f.severity}** ${f.message}`,
            position: { position_type: 'text', base_sha: version.base_commit_sha, start_sha: version.start_commit_sha,
              head_sha: headSha, old_path: file.old_path, new_path: file.new_path, new_line: f.line } })).id;
        } catch (error) {
          if (!(error instanceof GitLabError && error.status === 400)) throw error;
          logError('mr-ocr-position', error, configuredSecrets(this.host.config));
        }
      }));
      for (const r of results) if (r.status === 'fulfilled' && r.value) ids.push(r.value);
      await this.host.repo.updateMrWorkflowRun(run.id, { blockingDiscussionIds: ids });
      const failure = results.find(r => r.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }
  }

  private async steps(workflow: MrWorkflowConfig, sandbox: TurnSandbox, repoDir: string, session: IssueSessionRow,
    controller: AbortController) {
    const { config, repo } = this.host;
    const secrets = configuredSecrets(config);
    const summary = [];
    for (const step of workflow.steps) {
      try {
        controller.signal.throwIfAborted();
        let detail: string;
        if (step.type === 'command') {
          const result = await runBoundedProcess('/bin/sh', ['-c', step.command], { cwd: repoDir,
            env: { PATH: process.env.PATH, HOME: sandbox.agentHome, TMPDIR: sandbox.rootDir,
              GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(step.timeout_ms ?? 120_000, 2147483647))]) });
          detail = redactGitUrl([result.stdout, result.stderr].join('\n').trim(), secrets).slice(-2000);
          if (result.code !== 0) throw Error('exit ' + result.code + ' ' + detail);
        } else {
          const stepController = new AbortController();
          const abortStep = () => stepController.abort(controller.signal.reason);
          controller.signal.addEventListener('abort', abortStep, { once: true });
          const timer = setTimeout(() => stepController.abort(Error('MR workflow agent step timed out')),
            Math.min(config.agentTurnTimeoutMs || 300_000, 2147483647));
          try {
            const gate = new PermissionGate({ session, config, repo, workspaceRoot: sandbox.workspaceRoot, controller: stepController,
              allowedWorkspaceTools: [], profile: { readonly: true, disableBash: true },
              channel: createMrChannel(this.gitlab, session.hubProjectId, session.hubIssueIid),
              checkpoint: async () => { throw Error('Unattended review requires a verdict'); } });
            const answer = await this.runner.run({ session: { ...session, agentSessionId: randomUUID() }, sandbox, controller: stepController,
              prompt: redactGitUrl(step.prompt, secrets), systemPrompt: 'Review repo/ read-only. Return one JSON object with status (PASSED or BLOCKED) and a summary string.',
              gate, tools: new WorkspaceTools(this.host, sandbox, session.id, true), allowedWorkspaceTools: [], resume: false, progress() {} });
            const verdict = z.object({ status: z.enum(['PASSED', 'BLOCKED']), summary: z.string() }).parse(JSON.parse(answer));
            if (verdict.status !== 'PASSED') throw Error(verdict.summary);
            detail = redactGitUrl(verdict.summary, secrets).slice(0, 2000);
          } finally {
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', abortStep);
          }
        }
        summary.push(redactGitUrl(step.name, secrets) + ' · PASSED ' + detail);
      } catch (error) {
        summary.push(redactGitUrl(step.name, secrets) + ' · FAILED ' + logError('mr-workflow-step', error, secrets));
        return { stepsStatus: 'FAILED' as const, stepsSummary: summary.join('\n') };
      }
    }
    return { stepsStatus: workflow.steps.length ? 'PASSED' as const : 'SKIPPED' as const, stepsSummary: summary.join('\n') || null };
  }

  private async checkout(mr: LiveMr, project: Project, sandbox: TurnSandbox, repoDir: string, review: boolean, signal: AbortSignal) {
    const url = project.http_url_to_repo;
    await this.host.clone(sandbox, url, mr.target_branch, repoDir, signal);
    const local = (...args: string[]) => git(args, repoDir, sandbox.agentHome, '', undefined, signal);
    const head = mr.source_project_id === project.id ? 'refs/heads/' + mr.source_branch : 'refs/merge-requests/' + mr.iid + '/head';
    await local('check-ref-format', head);
    const refs = [head + ':refs/detent/head', 'refs/heads/' + mr.target_branch + ':refs/detent/base'];
    const fetch = (depth: string) => this.host.remote(sandbox, repoDir, url, ['fetch', '--no-tags', depth, '--', url, ...refs], signal);
    await fetch(review ? '--depth=32' : '--depth=1');
    await local('checkout', '--detach', 'refs/detent/head');
    if ((await local('rev-parse', 'HEAD')).trim() !== mr.sha) throw Error('MR head changed during checkout');
    if (!review) return;
    try {
      return (await local('merge-base', 'refs/detent/base', 'HEAD')).trim();
    } catch (error) {
      // Older branches may diverge beyond the shallow boundary.
      logError('mr-merge-base', error, configuredSecrets(this.host.config));
      await fetch('--unshallow');
      return (await local('merge-base', 'refs/detent/base', 'HEAD')).trim();
    }
  }

  async execute(run: MrWorkflowRunRow, mr: LiveMr, project: Project, workflow: MrWorkflowConfig,
    directory: HubUsersDirectory, session: IssueSessionRow, controller: AbortController) {
    const { config, repo } = this.host;
    const mentions = formatUserMentions([...(mr.author ? [{ gitlab: mr.author }] : []), ...resolveUserRefs(directory, workflow.notifyUsers).users]);
    await mkdir(config.ephemeralRoot, { recursive: true });
    const rootDir = await mkdtemp(path.join(await realpath(config.ephemeralRoot), 'mr-check-'));
    try {
      const sandbox = { rootDir, workspaceRoot: path.join(rootDir, 'workspace'), agentHome: path.join(rootDir, 'home') };
      await mkdir(sandbox.workspaceRoot);
      await mkdir(sandbox.agentHome, { mode: 0o700 });
      const repoDir = path.join(sandbox.workspaceRoot, 'repo');
      const checkoutSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
      const baseRef = await this.checkout(mr, project, sandbox, repoDir, workflow.ocr.enabled, checkoutSignal);
      if (baseRef) {
        let diffs: Diffs = [];
        let review: Review;
        try {
          diffs = await this.gitlab.listMergeRequestDiffs(project.id, mr.iid);
          review = await this.review(mr, workflow, project, sandbox, repoDir, baseRef, diffs, controller.signal);
        } catch (error) {
          review = { status: 'ERROR', findings: [], blockingFindings: [], error: logError('mr-ocr', error, configuredSecrets(config)) };
        }
        controller.signal.throwIfAborted();
        const live = await this.gitlab.getMergeRequest(project.id, mr.iid);
        if (live.sha !== run.headSha) {
          await repo.updateMrWorkflowRun(run.id, { status: 'SUPERSEDED' });
          return;
        }
        await this.publishReview(run, review, diffs, mentions);
      } else await repo.updateMrWorkflowRun(run.id, { ocrStatus: 'SKIPPED' });
      const steps = await this.steps(workflow, sandbox, repoDir, session, controller);
      controller.signal.throwIfAborted();
      await repo.updateMrWorkflowRun(run.id, steps);
      if (steps.stepsStatus === 'FAILED')
        await this.gitlab.createMergeRequestNote(project.id, mr.iid, [steps.stepsSummary, mentions].join('\n'));
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  }
}
