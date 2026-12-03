import { escapeTableCell } from '../gitlab/note-streamer.js';
import * as fs from 'node:fs/promises';
import { z } from 'zod';
import type { LiveMr } from '../gitlab/client.js';
import { configuredSecrets, logError, redactGitUrl, workspacePathFilter } from '../gitlab/redact.js';
import { recordMergedMr } from '../db/repository.js';
import { defineExtensionTool, type AnyDetentExtensionTool, type TurnProfile } from '../extensions.js';
import type { SessionWorktreeRow } from '../types.js';
import { EphemeralSandbox, git, type TurnSandbox } from './ephemeral-sandbox.js';

const name = z.string().trim().min(1).max(255);
const project = z.union([z.number().int().positive(), name]);
export type OnMrCreated = (mr: Pick<LiveMr, 'target_project_id' | 'iid' | 'title'>,
  speaker?: { id?: number; username?: string }) => Promise<void>;
export function createWorkspaceTools(
  host: EphemeralSandbox, sandbox: TurnSandbox, sessionId: string, readonly = false,
  { lockedWorktree, mr, canBotMergeMr, onMrCreated }: { lockedWorktree?: Pick<SessionWorktreeRow, 'directoryName' | 'branchName'>;
    mr?: LiveMr; canBotMergeMr?: TurnProfile['canBotMergeMr']; onMrCreated?: OnMrCreated } = {},
): AnyDetentExtensionTool[] {
  const { gitlab, repo } = host;
  async function tree(name: string) {
    const row = (await repo.listActiveWorktrees(sessionId)).find(
      (t) => t.directoryName === name,
    );
    if (!row) throw Error('Unknown active worktree');
    return row;
  }
  async function pushGuard(t: SessionWorktreeRow) {
    if (lockedWorktree) {
      if (lockedWorktree.directoryName !== t.directoryName || lockedWorktree.branchName !== t.branchName ||
          (mr && (mr.source_project_id !== t.targetProjectId || mr.source_branch !== t.branchName)))
        return { ok: false as const, reason: 'Push is restricted to the MR worktree' };
      if (mr) return { ok: true as const };
    }
    if (t.branchName === t.baseBranch || t.branchName === (await gitlab.getProject(t.targetProjectId)).default_branch)
      return { ok: false as const, reason: '禁止直接推送到基线分支 ' + t.branchName + '，请先检出特性分支。' };
    return { ok: true as const };
  }
  const tools = [
    defineExtensionTool({
      name: 'detent_list_projects', policy: 'readonly', description: '按关键词查找 Bot 可访问的 GitLab 项目。',
      schema: { search: z.string().optional() },
      execute: async ({ search }) => (await gitlab.listProjects(search)).map(({ id, path_with_namespace, default_branch, web_url }) =>
        ({ id, path_with_namespace, default_branch, web_url })),
    }),
    defineExtensionTool({
      name: 'detent_checkout_worktree', askInManualMode: true, policy: 'readonly', description: '检出仓库并返回 projects/ 下的目录名。方案或只读阶段仅可检出已有远端分支（如 main）阅读代码；编码阶段可创建本地特性分支。',
      schema: { project, branch_name: name, base_branch: name.optional() },
      execute: i => host.serialize(async () => {
        const row = await host.checkout(sandbox, sessionId, i.project, i.branch_name, i.base_branch, readonly);
        return row.directoryName;
      }),
    }),
    defineExtensionTool({
      name: 'detent_close_worktree', policy: 'workspace', description: '保存工作区改动并归档指定工作树。',
      schema: { directory_name: name },
      execute: i => host.serialize(async () => {
        const t = await tree(i.directory_name);
        await host.checkpointTree(sandbox, t);
        await repo.archiveWorktree(t.id);
        await fs.rm(await host.projectDir(sandbox, t.directoryName), {
          recursive: true,
          force: true,
        });
        return t.directoryName;
      }),
    }),
    defineExtensionTool({
      name: 'detent_git_integrate', policy: 'workspace', description: '在指定工作树本地拣选、合并或回退提交；refs 按执行顺序传入完整 SHA 或分支名。成功后用 detent_commit_and_push 推送。',
      schema: { directory_name: name, mode: z.enum(['cherry-pick', 'merge', 'revert']), refs: z.array(name).min(1).max(50),
        message: z.string().max(4000).optional() },
      execute: ({ directory_name, mode, refs, message }, { signal }) => host.serialize(async () => {
        const t = await tree(directory_name);
        const dir = await host.projectDir(sandbox, t.directoryName);
        const local = (...args: string[]) => git(args, dir, sandbox.agentHome, '', undefined, signal);
        // Only literal commit/branch names may enter a fetch refspec.
        await Promise.all(refs.map(ref => local('check-ref-format', 'refs/heads/' + ref)));
        const lookup = async (names: string[]) => (await git(['cat-file', '--batch-check=%(objectname)'], dir, sandbox.agentHome,
          names.map(ref => ref + '^{commit}\n').join(''), undefined, signal)).trimEnd().split('\n');
        const commits = await lookup(refs);
        const shallow = await fs.readFile(dir + '/.git/shallow', 'utf8').catch(error => {
          if (error.code === 'ENOENT') return '';
          throw error;
        });
        const boundary = new Set(shallow.trim().split('\n'));
        const missing = refs.flatMap((ref, index) => {
          const sha = commits[index];
          if (!sha.endsWith(' missing') && !boundary.has(sha)) return [];
          const dest = 'refs/detent/integrate/' + index;
          commits[index] = dest;
          return ['+' + (boundary.has(sha) ? sha : ref) + ':' + dest];
        });
        const unshallow = mode === 'merge' && shallow;
        if (missing.length || unshallow) {
          await host.remote(sandbox, dir, t.repoHttpUrl, ['fetch', '--no-tags',
            ...(unshallow ? ['--unshallow'] : shallow ? ['--deepen=1'] : []), '--', t.repoHttpUrl, ...missing], signal);
        }
        const shas = await lookup(commits);
        if (shas.some(sha => !/^[\da-f]{40,64}$/.test(sha))) throw Error('Expected a commit for every integration ref');
        try {
          if (mode === 'merge') await local('merge', '--no-ff', '-m', message || '[detent:sync] merge', shas[0]);
          else if (mode === 'cherry-pick') await local('cherry-pick', '-x', ...shas);
          else {
            await local('revert', '--no-commit', ...shas);
            await local('commit', '-m', message || '[detent:revert] revert');
          }
        } catch (error) {
          const files = (await local('diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean);
          if (!files.length) throw error;
          await local(mode, '--abort');
          const redact = (file: string) => redactGitUrl(file, configuredSecrets(host.config));
          return { ok: false, conflictedFiles: files.map(redact) };
        }
        const sha = (await local('rev-parse', 'HEAD')).trim();
        await repo.updateWorktreeCheckpoint(t.id, sha, null);
        return { ok: true, headSha: sha };
      }),
    }),
    defineExtensionTool({
      name: 'detent_commit_and_push', policy: 'workspace', description: '在指定工作树提交修改并推送到当前特性分支。',
      schema: { directory_name: name, commit_message: z.string().min(1) },
      async describeApproval(i) {
        const t = await tree(i.directory_name);
        return { title: '提交并推送修改', facts: [['仓库', escapeTableCell(t.targetProjectPath)],
          ['推送分支', escapeTableCell('本地 ' + t.branchName + ' → 远端 ' + t.branchName)],
          ['提交说明', escapeTableCell(i.commit_message)]] };
      },
      guard: async i => pushGuard(await tree(i.directory_name)),
      execute: i => host.serialize(async () => {
        const t = await tree(i.directory_name);
        const checked = await pushGuard(t);
        if (!checked.ok) throw Error(checked.reason);
        const dir = await host.projectDir(sandbox, t.directoryName);
        if (lockedWorktree && (await git(['branch', '--show-current'], dir, sandbox.agentHome)).trim() !== t.branchName)
          throw Error('Push is restricted to the MR source branch');
        await git(['add', '-A', '--', '.'], dir, sandbox.agentHome);
        if ((await git(['diff', '--cached', '--name-only'], dir, sandbox.agentHome)).trim() ||
            await fs.stat(dir + '/.git/MERGE_HEAD').then(() => true, error => {
              if (error.code === 'ENOENT') return false;
              throw error;
            }))
          await git(['commit', '-m', i.commit_message], dir, sandbox.agentHome);
        const sha = (await git(['rev-parse', 'HEAD'], dir, sandbox.agentHome)).trim();
        await host.remote(sandbox, dir, t.repoHttpUrl, ['push', t.repoHttpUrl, 'HEAD:refs/heads/' + t.branchName]);
        await git(['update-ref', 'refs/remotes/origin/' + t.branchName, sha], dir, sandbox.agentHome);
        sandbox.mrMergeParent = undefined;
        await host.repo.updateWorktreeCheckpoint(t.id, sha, null);
        return sha;
      }),
    }),
    defineExtensionTool({
      name: 'detent_create_mr', policy: 'workspace', description: '从已推送的源分支向目标分支创建 MR，并关联当前工单。',
      schema: {
        project,
        source_branch: name,
        target_branch: name,
        title: name,
        description: z.string().default(''),
        assignee_ids: z.array(z.number().int().positive()).optional(),
      },
      async describeApproval(i) {
        const p = await gitlab.getProject(i.project);
        return { title: '创建合并请求', facts: [['仓库', escapeTableCell(p.path_with_namespace)],
          ['分支', escapeTableCell(i.source_branch + ' → ' + i.target_branch)], ['标题', escapeTableCell(i.title)]] };
      },
      execute: i => host.serialize(async () => {
        const [p, session] = await Promise.all([gitlab.getProject(i.project), repo.getSession(sessionId)]);
        if (!session) throw Error('找不到来源工单');
        const local = p.id === session.hubProjectId;
        const hub = local ? p : await gitlab.getProject(session.hubProjectId);
        const ref = '#' + session.hubIssueIid;
        const qualified = hub.path_with_namespace + ref;
        const refs = [qualified, ...(hub.web_url ? [hub.web_url + '/-/issues/' + session.hubIssueIid] : []), ...(local ? [ref] : [])];
        const pattern = refs.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const backlink = new RegExp('(?<![\\w./-])(?:' + pattern + ')(?![\\w/-])');
        if (!backlink.test(i.description)) {
          // Normalize an old source footer without retargeting unrelated GitLab references.
          const sourceFooter = new RegExp('(?:^|\\n)(?:来源工单[：:]\\s*)?' + ref + '\\s*$');
          const body = local ? i.description : i.description.replace(sourceFooter, '').trimEnd();
          i.description = [body, '来源工单：' + (local ? ref : qualified)].filter(Boolean).join('\n\n');
        }
        const botId = gitlab.getBotIdentity?.()?.id;
        const relative = workspacePathFilter(sandbox.workspaceRoot);
        const assignee_ids = i.assignee_ids ?? (botId ? [botId] : undefined);
        const created = await gitlab.createMergeRequest(p.id, { ...i, title: relative(i.title), description: relative(i.description), assignee_ids });
        const tree = (await repo.listActiveWorktrees(sessionId)).find(
          (t) => t.targetProjectId === p.id && t.branchName === created.source_branch,
        );
        const row = await repo.upsertMergeRequest({
          sessionId,
          worktreeId: tree?.id ?? null,
          targetProjectId: p.id,
          targetProjectPath: p.path_with_namespace,
          mrIid: created.iid,
          mrTitle: created.title,
          mrWebUrl: created.web_url,
          mrState: created.state,
          sourceBranch: created.source_branch,
          targetBranch: created.target_branch,
          latestPipelineId: null,
          latestPipelineStatus: null,
        });
        let wakeWarning = '';
        if (botId && assignee_ids?.includes(botId) && (created.assignees?.some(a => a.id === botId) ?? true)) {
          try {
            await onMrCreated?.({ ...created, target_project_id: p.id });
          } catch (error) {
            logError('mr-auto-wake', error, configuredSecrets(host.config));
            wakeWarning = '（自动唤醒 MR 会话失败，请检查日志或手动触发）';
          }
        }
        return { ...row, hint: '若下一步依赖此 MR 合并或关闭，请调用 detent_watch 登记监听。' + wakeWarning };
      }),
    }),
    defineExtensionTool({
      name: 'detent_merge_mr', policy: 'write', description: '按当前流程授权合并本工单的 MR，返回部署所需的完整合并 SHA。',
      schema: { project, mr_iid: z.number().int().positive(), environment: z.string().trim().min(1).max(64).optional() },
      async describeApproval(i) {
        const [p, rows] = await Promise.all([gitlab.getProject(i.project), repo.listSessionMergeRequests(sessionId)]);
        const row = rows.find(mr => mr.targetProjectId === p.id && mr.mrIid === i.mr_iid && mr.mrState === 'opened');
        if (!row) throw Error('只能合并当前会话已登记且打开的 MR');
        return { title: '合并代码变更', facts: [['合并请求', escapeTableCell(p.path_with_namespace + '!' + i.mr_iid)],
          ['分支', escapeTableCell(row.sourceBranch + ' → ' + row.targetBranch)], ['标题', escapeTableCell(row.mrTitle)],
          ...(i.environment ? [['环境', escapeTableCell(i.environment)] as const] : [])] };
      },
      async guard(input, ctx) {
        const p = await gitlab.getProject(input.project);
        return { ok: true, policy: p.id === ctx.session.hubProjectId || /^(prod|production)$/i.test(input.environment ?? '') ? 'manual' : undefined };
      },
      execute: i => host.serialize(async () => {
        const { project, mr_iid, environment } = i;
        const p = await gitlab.getProject(project);
        const rows = await repo.listSessionMergeRequests(sessionId);
        const mr = rows.find(row => row.targetProjectId === p.id && row.mrIid === mr_iid && row.mrState === 'opened');
        if (!mr) throw Error('只能合并当前会话已登记且打开的 MR');
        const bot = gitlab.getBotIdentity?.();
        if (!canBotMergeMr || !bot || !gitlab.getMergeRequest || !gitlab.listMergeRequestDiffs || !gitlab.mergeMergeRequest || !gitlab.createIssueNote)
          throw Error('当前流程未授权 Bot 自动合并 MR，请等待负责人人工合并');
        const live = await gitlab.getMergeRequest(p.id, mr_iid);
        if (live.state !== 'opened' || live.draft || live.has_conflicts || !live.sha) throw Error('MR 未打开、为草稿、有冲突或缺少提交 SHA');
        if (live.head_pipeline?.status === 'failed') throw Error('MR 流水线失败，禁止合并');
        if (['running', 'pending', 'created'].includes(live.head_pipeline?.status ?? '')) throw Error('请等待 MR 流水线完成');
        const diffs = await gitlab.listMergeRequestDiffs(p.id, mr_iid);
        if (live.changes_count && Number(live.changes_count) !== diffs.length) throw Error('无法核验完整的 MR 文件清单');
        const checked = await canBotMergeMr({ mr, diffs, environment });
        if (!checked.ok) throw Error(checked.reason);
        const merged = await gitlab.mergeMergeRequest(p.id, mr_iid, live.sha);
        const mergeCommitSha = merged.merge_commit_sha || merged.sha;
        if (merged.state !== 'merged' || !mergeCommitSha) throw Error('GitLab 尚未确认合并结果');
        await recordMergedMr(repo, mr, mergeCommitSha, bot.username, rows);
        const s = (await repo.getSession(sessionId))!;
        try {
          await gitlab.createIssueNote(s.hubProjectId, s.hubIssueIid, `✅ @${bot.username} 已合并 [${mr.targetProjectPath}!${mr_iid}](<${mr.mrWebUrl}>) · \`${mergeCommitSha}\``);
        } catch (error) { logError('merged-mr-note', error, configuredSecrets(host.config)); }
        return { merged: true, mrIid: mr_iid, targetProjectPath: mr.targetProjectPath, mergeCommitSha, mergedBy: bot.username };
      }),
    }),
    defineExtensionTool({
      name: 'detent_get_pipeline_status', policy: 'readonly', description: '查询最新流水线与任务状态。MR 会话中的 ref_or_mr_iid 仅允许传当前 MR 的 IID 或源分支名。',
      schema: { project, ref_or_mr_iid: project },
      execute: async i => {
        const p = await gitlab.getProject(i.project);
        if (mr && !(p.id === mr.target_project_id && i.ref_or_mr_iid === mr.iid) &&
            !(p.id === mr.source_project_id && i.ref_or_mr_iid === mr.source_branch))
          throw Error('Pipeline is outside this MR');
        const [pipeline] = await gitlab.listPipelines(p.id, i.ref_or_mr_iid);
        return pipeline ? { pipeline, jobs: await gitlab.getPipelineJobs(pipeline.project_id ?? p.id, pipeline.id) } : null;
      },
    }),
    defineExtensionTool({
      name: 'detent_get_pipeline_job_log', policy: 'readonly', description: '读取指定项目中流水线任务的日志以定位失败原因。',
      schema: { project, job_id: z.number().int().positive() },
      execute: async i => {
        const p = await gitlab.getProject(i.project);
        return gitlab.getJobTrace(p.id, i.job_id, mr);
      },
    }),
  ];
  if (lockedWorktree) return tools.filter(tool => ['detent_commit_and_push', 'detent_get_pipeline_status', 'detent_get_pipeline_job_log'].includes(tool.name));
  return readonly ? tools.filter(tool => tool.name !== 'detent_merge_mr') : tools;
}
