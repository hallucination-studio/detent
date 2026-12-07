import { parseProjectRoleSourceKey } from '../orchestrator/source-key.js';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import * as fs from 'node:fs/promises';
import { z } from 'zod';
import { createMrTools } from './mr-tools.js';
import { createRelayTools } from './relay-tools.js';
import { configuredSecrets, redactGitUrl, workspacePathFilter } from '../gitlab/redact.js';
import { defineSandboxTool, defineExtensionTool, type AnyDetentExtensionTool, type TurnProfile } from '../extensions.js';
import type { SessionWorktreeRow } from '../types.js';
import { EphemeralSandbox, git, type TurnSandbox } from './ephemeral-sandbox.js';

const name = z.string().trim().min(1).max(255);
const project = z.union([z.number().int().positive(), name]);
export function createWorkspaceTools(
  host: EphemeralSandbox, sandbox: TurnSandbox | undefined, sessionId: string, readonly = false,
  { canBotMergeMr }: { canBotMergeMr?: TurnProfile['canBotMergeMr'] } = {},
): AnyDetentExtensionTool[] {
  const { gitlab, repo } = host;
  async function tree(name: string) {
    const row = (await repo.listActiveWorktrees(sessionId)).find(
      (t) => t.directoryName === name,
    );
    if (!row) throw Error('Unknown active worktree');
    return row;
  }
  async function pushGuard(t: SessionWorktreeRow, sourceKey: string | null) {
    const source = parseProjectRoleSourceKey(sourceKey);
    if (source?.role === 'mr-assist') {
      const rows = await repo.listSessionMergeRequests(sessionId);
      const bot = gitlab.getBotIdentity?.();
      let permitted = false;
      for (const row of rows.filter(row => row.targetProjectId === source.project && String(row.mrIid) === source.scope && row.mrState === 'opened' && row.sourceBranch === t.branchName)) {
        const live = await gitlab.getMergeRequest?.(row.targetProjectId, row.mrIid);
        if (live?.state === 'opened' && live.source_project_id === t.targetProjectId && live.source_branch === t.branchName &&
            bot && await gitlab.hasApprovalPermission?.(t.targetProjectId, bot.id, 30)) {
          permitted = true;
          break;
        }
      }
      if (!permitted) return { ok: false as const, reason: 'MR 源分支或源仓 Developer 权限未核验' };
    }
    const project = await gitlab.getProject(t.targetProjectId);
    if (project.forked_from_project) {
      const bot = gitlab.getBotIdentity?.();
      if (!bot || !await gitlab.hasApprovalPermission?.(project.id, bot.id, 30))
        return { ok: false as const, reason: '缺少 Fork 源仓 Developer 权限' };
    }
    if (!gitlab.getBranch) return { ok: false as const, reason: '无法核验远端分支保护状态' };
    if (t.branchName === project.default_branch || (source?.role !== 'mr-assist' && t.branchName === t.baseBranch) ||
        (await gitlab.getBranch(t.targetProjectId, t.branchName))?.protected)
      return { ok: false as const, reason: '禁止直接推送到基线分支 ' + t.branchName + '，请先检出特性分支。' };
    return { ok: true as const };
  }
  const tools = [
    defineExtensionTool({
      name: 'detent_list_projects', policy: 'readonly', description: '按仓库名或命名空间查找当前发言人与 Bot 均可读取的 GitLab 项目。',
      schema: { search: z.string().optional(), limit: z.number().int().min(1).max(100).default(25) },
      async execute({ search, limit = 25 }) {
        const visible = [];
        const candidates = await gitlab.listProjects(search, limit);
        const projects = [...new Map(candidates.slice(0, limit).map(p => [p.id, p])).values()];
        for (let start = 0; start < projects.length; start += 8) {
          const batch = projects.slice(start, start + 8);
          const allowed = await Promise.all(batch.map(project => host.canReadProject(project.id)));
          for (const [i, { id, path_with_namespace, default_branch, web_url }] of batch.entries())
            if (allowed[i]) visible.push({ id, path_with_namespace, default_branch, web_url });
        }
        return visible;
      },
    }),
    defineExtensionTool({
      name: 'detent_read_hub_issue', policy: 'readonly', description: '读取同一 Hub 中被明确引用的其他工单的正文、状态及近期公开评论。使用交接或评论给出的上游编号，当前工单的任务已载入会话。变更须依当前工单授权。',
      schema: { issue_iid: z.number().int().positive() },
      async execute({ issue_iid }, ctx) {
        const project = ctx.session.hubProjectId;
        const speakers = ctx.speakerIds?.();
        if (!speakers?.length) throw Error('跨工单读取需要可核验的发言人');
        await host.requireProjectRead(project);
        if (!gitlab.getIssue || !gitlab.listIssueNotes) throw Error('Hub 工单读取接口不可用');
        const [issue, notes] = await Promise.all([gitlab.getIssue(project, issue_iid), gitlab.listIssueNotes(project, issue_iid, 12)]);
        const relative = workspacePathFilter(sandbox?.workspaceRoot);
        const secrets = configuredSecrets(host.config);
        const clean = (text: string) => relative(redactGitUrl(text, secrets));
        return { iid: issue.iid, title: clean(issue.title), state: issue.state, description: clean(issue.description ?? '').slice(0, 4000),
          notes: notes.filter(note => !note.system && !note.internal).map(note => ({
            id: note.id, author: note.author?.username, body: clean(note.body.split('<details>')[0]).slice(0, 1500),
          })) };
      },
    }),
    defineSandboxTool(sandbox, {
      name: 'detent_checkout_worktree', askInManualMode: true, policy: 'readonly', description: '检出仓库并返回 projects/ 下的目录名。方案或只读阶段仅可检出已有远端分支（如 main）阅读代码；编码阶段传入新分支名及基线即可创建本地特性分支。include_revision 返回远端分支快照，尚未推送时 commitSha 为 null。',
      schema: { project, branch_name: name, base_branch: name.optional(), include_revision: z.boolean().optional() },
      execute: (i, _ctx, sandbox) => host.serialize(async () => {
        const row = await host.checkout(sandbox, sessionId, i.project, i.branch_name, i.base_branch, readonly);
        if (i.include_revision) {
          if (!gitlab.getBranch) throw Error('无法取得远端分支快照');
          const branch = await gitlab.getBranch(row.targetProjectId, row.branchName, host.signal);
          if (!branch && readonly) throw Error('找不到只读检出的远端分支');
          return { directoryName: row.directoryName, commitSha: branch?.commit.id ?? null, protected: branch?.protected ?? null };
        }
        return row.directoryName;
      }),
    }),
    defineSandboxTool(sandbox, {
      name: 'detent_close_worktree', policy: 'workspace', description: '保存工作区改动并归档指定工作树。',
      schema: { directory_name: name },
      execute: (i, _ctx, sandbox) => host.serialize(async () => {
        const t = await tree(i.directory_name);
        await host.checkpointTree(sandbox, t);
        await repo.archiveWorktree(t.id, sandbox.leaseOwner ?? null);
        await fs.rm(await host.projectDir(sandbox, t.directoryName), {
          recursive: true,
          force: true,
        });
        return t.directoryName;
      }),
    }),
    defineSandboxTool(sandbox, {
      name: 'detent_git_integrate', policy: 'workspace', description: '在指定工作树本地拣选、合并或回退提交；refs 按执行顺序传入完整 SHA 或分支名。成功后用 detent_commit_and_push 推送。',
      schema: { directory_name: name, mode: z.enum(['cherry-pick', 'merge', 'revert']), refs: z.array(name).min(1).max(50),
        message: z.string().max(4000).optional() },
      execute: ({ directory_name, mode, refs, message }, { signal }, sandbox) => host.serialize(async () => {
        if (mode === 'merge' && refs.length !== 1) throw Error('merge 只接受一个 ref');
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
        await host.checkpointTree(sandbox, t);
        return { ok: true, headSha: sha };
      }),
    }),
    defineSandboxTool(sandbox, {
      name: 'detent_commit_and_push', policy: 'workspace', description: '在指定工作树提交修改并推送到当前特性分支。',
      schema: { directory_name: name, commit_message: z.string().min(1) },
      async describeApproval(i) {
        const t = await tree(i.directory_name);
        return { title: '提交并推送修改', facts: [['仓库', escapeTableCell(t.targetProjectPath)],
          ['推送分支', escapeTableCell('本地 ' + t.branchName + ' → 远端 ' + t.branchName)],
          ['提交说明', escapeTableCell(i.commit_message)]] };
      },
      guard: async (i, ctx) => pushGuard(await tree(i.directory_name), ctx.session.sourceKey),
      execute: (i, ctx, sandbox) => host.serialize(async () => {
        const t = await tree(i.directory_name);
        const checked = await pushGuard(t, ctx.session.sourceKey);
        if (!checked.ok) throw Error(checked.reason);
        const dir = await host.projectDir(sandbox, t.directoryName);
        const branch = (await host.local(sandbox, dir, ['symbolic-ref', '--short', 'HEAD'])).trim();
        if (branch !== t.branchName) throw Error('当前工作树分支已变更，请重新检出登记分支');
        await host.local(sandbox, dir, ['add', '-A', '--', '.']);
        if ((await host.local(sandbox, dir, ['diff', '--cached', '--name-only'])).trim() ||
            await fs.stat(dir + '/.git/MERGE_HEAD').then(() => true, error => {
              if (error.code === 'ENOENT') return false;
              throw error;
            }))
          await host.local(sandbox, dir, ['commit', '-m', i.commit_message]);
        const sha = (await host.local(sandbox, dir, ['rev-parse', 'HEAD'])).trim();
        await host.remote(sandbox, dir, t.repoHttpUrl, ['push', '--', t.repoHttpUrl, sha + ':refs/heads/' + t.branchName]);
        await host.local(sandbox, dir, ['update-ref', 'refs/remotes/origin/' + t.branchName, sha]);
        await host.repo.updateWorktreeCheckpoint(t.id, sha, null, sandbox.leaseOwner ?? null);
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
      execute: (i, ctx) => host.serialize(async () => {
        const [p, session] = await Promise.all([gitlab.getProject(i.project), repo.getSession(sessionId)]);
        if (!session) throw Error('找不到来源工单');
        const local = p.id === session.hubProjectId;
        const hub = local ? p : await gitlab.getProject(session.hubProjectId);
        const ref = '#' + session.hubIssueIid;
        const qualified = hub.path_with_namespace + ref;
        const linkedHubIssue = hub.web_url ? hub.web_url + '/-/issues/' + session.hubIssueIid : qualified;
        const refs = local ? [ref, qualified, linkedHubIssue] : [linkedHubIssue];
        const pattern = refs.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const backlink = new RegExp('(?<![\\w./-])(?:' + pattern + ')(?![\\w/-])');
        if (!backlink.test(i.description)) {
          // Normalize an old source footer without retargeting unrelated GitLab references.
          const sourceFooter = new RegExp('(?:^|\\n)(?:来源工单[：:]\\s*)?' + ref + '\\s*$');
          const body = local ? i.description : i.description.replace(sourceFooter, '').trimEnd();
          i.description = [body, '来源工单：' + (local ? ref : linkedHubIssue)].filter(Boolean).join('\n\n');
        }
        const botId = gitlab.getBotIdentity?.()?.id;
        const relative = workspacePathFilter(sandbox?.workspaceRoot);
        const assignee_ids = i.assignee_ids ?? (botId ? [botId] : undefined);
        const issueBacklink = '<!-- detent-issue:' + qualified + ' -->';
        const created = await gitlab.createMergeRequest(p.id, { ...i, title: relative(i.title), description: relative(i.description) + '\n\n' + issueBacklink, issueBacklink, assignee_ids });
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
        }, ctx.session.lockedByPod);
        return { ...row, linkedHubIssue, hint: '若下一步依赖此 MR 合并或关闭，请调用 detent_watch 登记监听。' };
      }),
    }),
    ...createMrTools(host, sandbox, sessionId, canBotMergeMr),
    ...createRelayTools(host, sandbox),
    defineExtensionTool({
      name: 'detent_get_pipeline_status', policy: 'readonly', description: '按源分支、数字 MR IID 或完整提交 SHA 查询最新流水线及任务。监听使用返回的 pipelineId，读取任务日志用 jobs[].id。',
      schema: { project, ref_or_mr_iid: project.optional(), sha: z.string().regex(/^[a-f0-9]{40}$/i).optional() },
      execute: async i => {
        const p = await gitlab.getProject(i.project);
        await host.requireProjectRead(p.id);
        const ref = i.ref_or_mr_iid;
        const sha = i.sha ?? (typeof ref === 'string' && /^[a-f0-9]{40}$/i.test(ref) ? ref : undefined);
        if (i.sha && ref !== undefined && ref !== i.sha) throw Error('请按 sha 或 ref_or_mr_iid 选择单个查询条件。');
        if (!sha && ref === undefined) throw Error('请填写分支名、MR IID 或完整提交 SHA。');
        if (sha && !gitlab.listPipelinesBySha) throw Error('当前连接缺少提交 SHA 查询接口。');
        const [pipeline] = sha ? await gitlab.listPipelinesBySha!(p.id, sha.toLowerCase()) : await gitlab.listPipelines(p.id, ref!);
        if (pipeline?.project_id) await host.requireProjectRead(pipeline.project_id);
        return pipeline ? { pipelineId: pipeline.id, pipeline, jobs: await gitlab.getPipelineJobs(pipeline.project_id ?? p.id, pipeline.id) } : null;
      },
    }),
    defineExtensionTool({
      name: 'detent_get_pipeline_job_log', policy: 'readonly', description: '读取指定项目中流水线任务的日志以定位失败原因。',
      schema: { project, job_id: z.number().int().positive() },
      execute: async (i, ctx) => {
        const p = await gitlab.getProject(i.project);
        await host.requireProjectRead(p.id);
        if (parseProjectRoleSourceKey(ctx.session.sourceKey)?.role === 'mr-assist') {
          const [linked] = await repo.listSessionMergeRequests(sessionId);
          const mr = linked && await gitlab.getMergeRequest?.(linked.targetProjectId, linked.mrIid);
          if (!mr) throw Error('无法核验本工单的 MR 流水线');
          return gitlab.getJobTrace(p.id, i.job_id, mr);
        }
        return gitlab.getJobTrace(p.id, i.job_id);
      },
    }),
  ];
  return readonly ? tools.filter(tool => tool.name !== 'detent_merge_mr') : tools;
}
