import { setTimeout as delay } from 'node:timers/promises';
import { parseProjectRoleSourceKey } from '../orchestrator/source-key.js';
import { ToolDenied } from '../agent/permission-gate.js';
import { z } from 'zod';
import { configuredSecrets, logError, redactGitUrl } from '../gitlab/redact.js';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import { recordMergedMr } from '../db/repository.js';
import { defineSandboxTool, defineExtensionTool, type ExtensionToolContext, type TurnProfile } from '../extensions.js';
import type { SessionMergeRequestRow } from '../types.js';
import { EphemeralSandbox, git, type TurnSandbox } from './ephemeral-sandbox.js';
import { hasCompleteMergePaths, hasUnsafeMergePaths } from './hub-paths.js';
import { reviewGitRange } from './review-range.js';
import { OcrSeveritySchema } from '../workflows/ocr-runner.js';

const target = { project: z.union([z.number().int().positive(), z.string().min(1)]), mr_iid: z.number().int().positive() };
const branches = { source_branch: z.string().min(1), target_branch: z.string().min(1) };
type Snapshot = { source_branch: string; target_branch: string; environment?: string };

async function verifyAndMergeMr(host: EphemeralSandbox, row: SessionMergeRequestRow, snapshot: Snapshot,
  authorize: TurnProfile['canBotMergeMr'], ctx: ExtensionToolContext) {
  const { gitlab, repo } = host;
  const { signal, approvedBy } = ctx;
  const bot = gitlab.getBotIdentity?.();
  if (!authorize || !bot || !gitlab.getMergeRequest || !gitlab.listMergeRequestDiffs ||
      !gitlab.listPipelinesBySha || !gitlab.mergeMergeRequest) throw new ToolDenied('当前流程未授权 Bot 合并 MR');
  const project = row.targetProjectId, iid = row.mrIid;
  const live = await gitlab.getMergeRequest(project, iid);
  if (row.sourceBranch !== snapshot.source_branch || row.targetBranch !== snapshot.target_branch ||
      live.source_branch !== snapshot.source_branch || live.target_branch !== snapshot.target_branch ||
      live.target_project_id !== project) throw new ToolDenied('MR 源或目标分支与审批快照不一致');
  if (live.state !== 'opened' || live.draft || live.has_conflicts || !live.sha) throw new ToolDenied('MR 未打开、为草稿、有冲突或缺少提交 SHA');
  const diffs = await gitlab.listMergeRequestDiffs(project, iid);
  if (!hasCompleteMergePaths(live.changes_count, diffs))
    throw new ToolDenied('无法核验完整的 MR 文件清单');
  const production = /^(prod|production)$/i;
  if ((production.test(live.target_branch) || hasUnsafeMergePaths(diffs)) && !(approvedBy && production.test(snapshot.environment ?? '')))
    throw new ToolDenied('涉及生产文件或生产分支，请人工合并');
  const pipelineProject = live.head_pipeline?.project_id ?? live.source_project_id ?? project;
  const requirePipeline = parseProjectRoleSourceKey(ctx.session.sourceKey)?.role === 'branch-promote';
  const running = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running'];
  const getMr = gitlab.getMergeRequest.bind(gitlab);
  const listPipelines = gitlab.listPipelinesBySha.bind(gitlab);
  const sha = live.sha;
  async function readMr(probeSignal?: AbortSignal) {
    const current = await getMr(project, iid, probeSignal);
    if (current.sha !== sha || current.source_branch !== live.source_branch || current.target_branch !== live.target_branch ||
        current.source_project_id !== live.source_project_id || current.target_project_id !== project || current.state !== 'opened' ||
        current.draft || current.has_conflicts || (current.head_pipeline?.project_id ?? pipelineProject) !== pipelineProject)
      throw new ToolDenied('MR 在核验期间发生变化，请重新审批');
    return current;
  }
  async function pendingPipeline(current: typeof live, observed: boolean, probeSignal?: AbortSignal) {
    const pipelines = await listPipelines(pipelineProject, sha, undefined, probeSignal);
    const latest = [...pipelines].sort((a, b) => b.id - a.id)[0];
    const head = current.head_pipeline;
    if ((head && head.sha !== sha) || (latest && latest.sha !== sha) || ((head || requirePipeline || observed) && !latest))
      throw new ToolDenied('当前提交流水线的 SHA 或记录不完整');
    const blocked = [head, latest].find(p => p && p.status !== 'success' && !running.includes(p.status));
    if (blocked) throw new ToolDenied('当前提交流水线状态：' + blocked.status);
    return [latest, head].find(p => p && p.status !== 'success');
  }
  let pending = await pendingPipeline(live, false, signal);
  if (pending) {
    if (!snapshot.environment || production.test(snapshot.environment) || production.test(live.target_branch) || hasUnsafeMergePaths(diffs))
      throw new ToolDenied('等待当前 SHA 的 MR 流水线成功');
    const deadline = AbortSignal.timeout(6000);
    const probeSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    try {
      for (let probe = 0; pending && probe < 5; probe++) {
        await delay(1000, undefined, { signal: probeSignal });
        pending = await pendingPipeline(await readMr(probeSignal), true, probeSignal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!deadline.aborted || !(error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw error;
    }
    if (pending) {
      if (!ctx.watchEngine) throw new ToolDenied('等待当前 SHA 的 MR 流水线成功');
      const checked = await authorize({ mr: row, diffs, environment: snapshot.environment, approvedBy });
      if (!checked.ok) throw new ToolDenied(checked.reason);
      await host.requireProjectRead(pipelineProject);
      signal?.throwIfAborted();
      const watch = await ctx.watchEngine.registerWatches(ctx, { kind: 'pipeline', project: pipelineProject,
        iid: pending.id, reason: '等待配置 MR 当前提交的流水线完成后继续合并与部署。' });
      if (!watch.alreadySatisfied) return { merged: false, pendingPipelineId: pending.id, status: pending.status,
        watching: !!watch.watching, asyncCallback: true, nextAction: watch.nextAction };
      if (await pendingPipeline(await readMr(signal), true, signal)) throw new ToolDenied('等待当前 SHA 的 MR 流水线成功');
    }
  }
  const checked = await authorize({ mr: row, diffs, environment: snapshot.environment, approvedBy });
  if (!checked.ok) throw new ToolDenied(checked.reason);
  const final = await readMr(signal);
  if (final.head_pipeline && (final.head_pipeline.sha !== sha || final.head_pipeline.status !== 'success'))
    throw new ToolDenied('MR 在核验期间发生变化，请重新审批');
  signal?.throwIfAborted();
  const merged = await gitlab.mergeMergeRequest(project, iid, live.sha, signal);
  const mergeCommitSha = merged.merge_commit_sha || merged.squash_commit_sha || merged.sha;
  if (merged.state !== 'merged' || !mergeCommitSha) throw Error('GitLab 尚未确认合并结果');
  await recordMergedMr(repo, row, mergeCommitSha, bot.username);
  return { merged: true, mrIid: iid, targetProjectPath: row.targetProjectPath, mergeCommitSha, mergedBy: bot.username };
}

export function createMrTools(host: EphemeralSandbox, sandbox: TurnSandbox | undefined, sessionId: string, authorize?: TurnProfile['canBotMergeMr']) {
  const { gitlab, repo } = host;
  const redact = (text: string) => redactGitUrl(text, configuredSecrets(host.config));
  async function linked(input: { project: string | number; mr_iid: number }) {
    const p = await gitlab.getProject(input.project);
    await host.requireProjectRead(p.id);
    const row = (await repo.listSessionMergeRequests(sessionId)).find(m => m.targetProjectId === p.id && m.mrIid === input.mr_iid);
    if (!row) throw Error('只能访问本工单已登记的 MR');
    return row;
  }
  async function openMr(input: { project: string | number; mr_iid: number }) {
    const row = await linked(input);
    const live = await gitlab.getMergeRequest?.(row.targetProjectId, row.mrIid);
    if (row.mrState !== 'opened' || live?.state !== 'opened') throw new ToolDenied('只能更新本工单已登记的开放 MR');
    return row;
  }
  async function mrEditGuard(input: { project: string | number; mr_iid: number }) {
    await openMr(input);
    return { ok: true as const };
  }
  return [
    defineExtensionTool({
      name: 'detent_merge_mr', policy: 'write', description: '核验已登记 MR 的分支快照、提交、流水线和完整文件清单后合并。',
      schema: { ...target, ...branches, environment: z.string().min(1).max(64).optional() },
      async guard(input, ctx) {
        const row = await linked(input);
        if (ctx.workflow?.environment && ctx.workflow.environment !== input.environment) return { ok: false, reason: 'MR 环境与工单不符' };
        if (!authorize || row.mrState !== 'opened' || row.sourceBranch !== input.source_branch || row.targetBranch !== input.target_branch)
          return { ok: false, reason: '当前流程未授权合并或分支与登记快照不一致' };
        const prod = /^(prod|production)$/i;
        if (row.targetProjectId === ctx.session.hubProjectId || prod.test(input.environment ?? '') || prod.test(row.targetBranch))
          return { ok: true, policy: 'manual' };
        const [live, diffs] = await Promise.all([gitlab.getMergeRequest?.(row.targetProjectId, row.mrIid),
          gitlab.listMergeRequestDiffs?.(row.targetProjectId, row.mrIid)]);
        if (!diffs || !hasCompleteMergePaths(live?.changes_count, diffs) || hasUnsafeMergePaths(diffs))
          return { ok: true, policy: 'manual' };
        return { ok: true };
      },
      async describeApproval(input) {
        const row = await linked(input);
        return { title: '合并代码变更', facts: [['仓库', escapeTableCell(row.targetProjectPath + '!' + row.mrIid)],
          ['分支', escapeTableCell(input.source_branch) + ' → ' + escapeTableCell(input.target_branch)]] };
      },
      async execute(input, ctx) {
        const row = await linked(input);
        return host.serialize(() => verifyAndMergeMr(host, row, input, authorize, ctx));
      },
    }),
    defineExtensionTool({
      name: 'detent_update_mr', policy: 'workspace', guard: mrEditGuard, description: '更新本工单已登记 MR 的标题与标签。',
      schema: { ...target, title: z.string().trim().min(1).max(255).optional(), add_labels: z.string().max(255).optional(), remove_labels: z.string().max(255).optional() },
      async execute(input, { signal }) {
        const row = await openMr(input);
        if (!gitlab.updateMergeRequest) throw Error('GitLab MR 更新接口不可用');
        const { title, add_labels, remove_labels } = input;
        const result = await gitlab.updateMergeRequest(row.targetProjectId, row.mrIid, { title, add_labels, remove_labels }, signal);
        return { iid: result.iid, title: redact(result.title) };
      },
    }),
    defineExtensionTool({
      name: 'detent_reply_mr_discussion', policy: 'workspace', guard: mrEditGuard, schema: { ...target, discussion_id: z.string().min(1), body: z.string().trim().min(1).max(16000) },
      description: '在本工单已登记 MR 的原评审讨论串回复。',
      async describeApproval(input) {
        const row = await linked(input);
        return { title: '回复合并请求评审', facts: [['合并请求', escapeTableCell(row.targetProjectPath + '!' + row.mrIid)],
          ['回复预览', escapeTableCell(input.body.slice(0, 350), 'code')]], summary: '在原评审讨论串发布回复。' };
      },
      async execute(input) {
        const row = await openMr(input);
        if (!gitlab.createMergeRequestDiscussionNote) throw Error('GitLab 讨论接口不可用');
        return gitlab.createMergeRequestDiscussionNote(row.targetProjectId, row.mrIid, input.discussion_id, input.body);
      },
    }),
    defineExtensionTool({
      name: 'detent_get_mr_diff', policy: 'readonly', description: '读取本工单已登记 MR 的差异。', schema: target,
      async execute(input) {
        const row = await linked(input);
        if (!gitlab.listMergeRequestDiffs) throw Error('GitLab 差异接口不可用');
        const diffs = await gitlab.listMergeRequestDiffs(row.targetProjectId, row.mrIid);
        const chunks: string[] = [];
        let remaining = 32 * 1024 - 32;
        for (const file of diffs) {
          const chunk = Buffer.from(redact(`--- ${file.old_path}\n+++ ${file.new_path}\n${file.diff}\n`));
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining).toString(), '\n[diff truncated]');
            break;
          }
          remaining -= chunk.length;
          chunks.push(chunk.toString());
        }
        return chunks.join('');
      },
    }),
    defineExtensionTool({
      name: 'detent_list_mr_discussions', policy: 'readonly', description: '列出本工单 MR 的讨论串和行内评审位置。', schema: target,
      async execute(input) {
        const row = await linked(input);
        if (!gitlab.listMergeRequestDiscussions) throw Error('GitLab 讨论接口不可用');
        const threads = await gitlab.listMergeRequestDiscussions(row.targetProjectId, row.mrIid);
        return threads.map(({ id, notes }) => ({ id, notes: notes.map(note => ({
          id: note.id, author: note.author && { id: note.author.id, username: redact(note.author.username) }, body: redact(note.body), type: note.type,
          resolvable: note.resolvable, resolved: note.resolved, system: note.system,
          position: note.position && { ...note.position, old_path: note.position.old_path && redact(note.position.old_path),
            new_path: note.position.new_path && redact(note.position.new_path) },
        })) }));
      },
    }),
    defineSandboxTool(sandbox, {
      name: 'detent_ocr_review', description: '在已登记 MR 的源工作树运行原生 OCR，合并目标和 Hub 规则。', policy: 'readonly',
      schema: { ...target, base_ref: z.string().optional(), head_ref: z.string().optional(), blocking_severities: z.array(OcrSeveritySchema).optional() },
      execute: (input, { signal }, sandbox) => host.serialize(async () => {
        const row = await linked(input);
        const project = row.targetProjectId;
        if (!gitlab.getMergeRequest) throw Error('GitLab MR 接口不可用');
        const mr = await gitlab.getMergeRequest(project, row.mrIid);
        const tree = await host.checkout(sandbox, sessionId, mr.source_project_id, mr.source_branch, mr.target_branch, true);
        async function fetchTarget(dir: string, url: string, head: string, signal?: AbortSignal) {
          const local = (...args: string[]) => git(args, dir, sandbox.agentHome, '', undefined, signal);
          const ref = 'refs/heads/' + mr.target_branch;
          await local('check-ref-format', ref);
          const fetch = (...options: string[]) => host.remote(sandbox, dir, url, ['fetch', '--no-tags', ...options, '--', url, ref], signal);
          const shallow = (await local('rev-parse', '--is-shallow-repository')).trim() === 'true';
          await fetch(...(shallow ? ['--depth=1'] : []));
          if (shallow && !await local('merge-base', head, 'FETCH_HEAD').then(() => true, () => false)) {
            await host.remote(sandbox, dir, tree.repoHttpUrl,
              ['fetch', '--no-tags', '--unshallow', '--', tree.repoHttpUrl, 'refs/heads/' + tree.branchName], signal);
            // A fork may not contain the target tip. Deepen its remaining shallow boundary from the target remote.
            await fetch(...((await local('rev-parse', '--is-shallow-repository')).trim() === 'true' ? ['--unshallow'] : []));
          }
        }
        const { config } = host;
        const secrets = configuredSecrets(config);
        try {
          const repoDir = await host.projectDir(sandbox, tree.directoryName);
          const local = async (...args: string[]) => (await git(args, repoDir, sandbox.agentHome, '', undefined, signal)).trim();
          const commit = (ref: string) => local('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
          const target = await host.gitlab.getProject(project);
          const headRef = await commit(input.head_ref ?? 'HEAD');
          let baseRef: string;
          if (input.base_ref !== undefined) baseRef = await commit(input.base_ref);
          else {
            const base = project === tree.targetProjectId && await local('merge-base', 'refs/remotes/origin/' + mr.target_branch, headRef)
              .catch(() => undefined); // Single-branch clones may lack the target or its ancestry.
            if (!base) await fetchTarget(repoDir, target.http_url_to_repo, headRef, signal);
            baseRef = base || await local('merge-base', 'FETCH_HEAD', headRef);
          }
          return reviewGitRange(config, gitlab, target.path_with_namespace, sandbox, repoDir, baseRef, headRef, signal, input.blocking_severities);
        } catch (error) {
          return { status: 'ERROR', findings: [], blockingFindings: [], error: logError('mr-ocr', error, secrets) };
        }
      }),
    }),
  ];
}
