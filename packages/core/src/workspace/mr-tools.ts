import { z } from 'zod';
import { configuredSecrets, logError, workspacePathFilter } from '../gitlab/redact.js';
import { defineExtensionTool } from '../extensions.js';
import { redactGitUrl, type GitLabClient, type LiveMr } from '../gitlab/client.js';
import type { SessionWorktreeRow } from '../types.js';
import { EphemeralSandbox, git, type TurnSandbox } from './ephemeral-sandbox.js';
import { hasUnsafeMergePaths } from './hub-paths.js';
import { composeOcrRules, loadHubGlobalOcrRules, loadHubProjectOcrRules, OcrSeveritySchema, readRepoOcrRules, runOcrReview } from '../workflows/ocr-runner.js';

const unsafeMerge = '涉及生产路径或生产分支，禁止 Bot 自动合并';
function unsafeTarget(branch: string, diffs: Awaited<ReturnType<GitLabClient['listMergeRequestDiffs']>>) {
  return /^(prod|production)$/i.test(branch) || hasUnsafeMergePaths(diffs);
}

export function createMrTools(gitlab: Pick<GitLabClient, 'listMergeRequestDiffs' | 'listMergeRequestDiscussions' | 'getMergeRequest' |
  'getRepositoryFile' | 'listOpenMergeRequests' | 'updateMergeRequest' | 'mergeMergeRequest'>,
  mr: LiveMr, host: EphemeralSandbox, sandbox: TurnSandbox, tree: SessionWorktreeRow) {
  const project = mr.target_project_id;
  const hubDefault = (branch: string) => project === host.config.gitlabHubProjectId && branch === host.config.gitlabHubDefaultBranch;
  const relative = workspacePathFilter(sandbox.workspaceRoot);
  const redact = (text: string) => redactGitUrl(text, configuredSecrets(host.config));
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
  return [
    defineExtensionTool({
      name: 'detent_ocr_review', description: '在当前 MR 工作树中按仓库及 Hub 规则审查提交差异。', policy: 'readonly',
      schema: { base_ref: z.string().optional(), head_ref: z.string().optional(), blocking_severities: z.array(OcrSeveritySchema).optional() },
      execute: (input, { signal }) => host.serialize(async () => {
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
          const hub = [gitlab, config.gitlabHubProjectId, config.gitlabHubDefaultBranch] as const;
          const [rawFiles, repoRules, hubProject, hubGlobal] = await Promise.all([
            git(['diff', '--name-only', '--no-renames', '-z', baseRef, headRef], repoDir, sandbox.agentHome, '', undefined, signal),
            readRepoOcrRules(repoDir), loadHubProjectOcrRules(...hub, target.path_with_namespace), loadHubGlobalOcrRules(...hub)]);
          const rules = composeOcrRules({ changedFiles: rawFiles.split('\0').filter(Boolean), repoRules, hubProject, hubGlobal });
          return runOcrReview({ ...rules, repoDir, scratchDir: sandbox.rootDir, baseRef, headRef, blockingSeverities: input.blocking_severities,
            signal, secrets, llmConfig: { apiKey: config.ocrApiKey || config.agentApiKey, model: config.agentModel || undefined, baseUrl: config.agentBaseUrl } });
        } catch (error) {
          return { status: 'ERROR', findings: [], blockingFindings: [], error: logError('mr-ocr', error, secrets) };
        }
      }),
    }),
    defineExtensionTool({
      name: 'detent_list_open_mrs', description: '按目标分支或标签列出当前项目中打开的 MR。', policy: 'readonly',
      schema: { target_branch: z.string().optional(), label: z.string().optional() },
      async execute({ target_branch, label }) {
        const rows = await gitlab.listOpenMergeRequests(project, { targetBranch: target_branch, labels: label });
        return rows.map(({ iid, title, source_branch, target_branch, labels, sha, web_url, author }) =>
          ({ iid, title, source_branch, target_branch, labels, sha, web_url, author }));
      },
    }),
    defineExtensionTool({
      name: 'detent_update_mr', description: '更新当前 MR 的标题、描述、标签或目标分支。', policy: 'workspace',
      schema: { title: z.string().optional(), description: z.string().optional(), add_labels: z.string().optional(),
        remove_labels: z.string().optional(), target_branch: z.string().optional() },
      async execute(input) {
        const updated = await gitlab.updateMergeRequest(project, mr.iid, { ...input, title: input.title && relative(input.title),
          description: input.description && relative(input.description) });
        mr.target_branch = updated.target_branch;
        return updated;
      },
    }),
    defineExtensionTool({
      name: 'detent_merge_mr', description: '核验当前 MR 的流水线与完整差异后合并当前提交。', policy: 'workspace',
      schema: { squash: z.boolean().optional(), should_remove_source_branch: z.boolean().optional(), squash_commit_message: z.string().max(4000).optional() },
      async guard() {
        const diffs = await gitlab.listMergeRequestDiffs(project, mr.iid);
        if (unsafeTarget(mr.target_branch, diffs)) return { ok: false, reason: unsafeMerge };
        return { ok: true, policy: hubDefault(mr.target_branch) ? 'manual' : undefined };
      },
      async execute(input, ctx) {
        const live = await gitlab.getMergeRequest(project, mr.iid);
        if (live.state !== 'opened' || live.draft || live.has_conflicts || !live.sha) throw Error('MR 未打开、为草稿、有冲突或缺少提交 SHA');
        if (live.head_pipeline && live.head_pipeline.status !== 'success') throw Error('MR 流水线未成功，禁止合并');
        const diffs = await gitlab.listMergeRequestDiffs(project, mr.iid);
        if (unsafeTarget(live.target_branch, diffs)) throw Error(unsafeMerge);
        if (hubDefault(live.target_branch) && !ctx.approvedBy) throw Error('合入 Hub 默认分支须人工批准');
        if (Number(live.changes_count) !== diffs.length) throw Error('无法核验完整的 MR 文件清单');
        const merged = await gitlab.mergeMergeRequest(project, mr.iid, { ...input, sha: live.sha,
          squash_commit_message: input.squash_commit_message && relative(input.squash_commit_message) });
        if (merged.state === 'merged') mr.state = 'merged';
        return merged;
      },
    }),
    defineExtensionTool({
      name: 'detent_get_mr_diff', description: '读取当前 MR 的文件差异。', policy: 'readonly', schema: {},
      async execute() {
        const diffs = await gitlab.listMergeRequestDiffs(project, mr.iid);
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
      name: 'detent_list_mr_discussions', description: '读取当前 MR 的评审讨论和行内位置。', policy: 'readonly', schema: {},
      async execute() {
        const threads = await gitlab.listMergeRequestDiscussions(project, mr.iid);
        return threads.map(({ id, notes }) => ({ id, notes: notes.map(note => ({
          id: note.id, author: note.author && { id: note.author.id, username: redact(note.author.username) }, body: redact(note.body), type: note.type,
          resolvable: note.resolvable, resolved: note.resolved, system: note.system,
          position: note.position && { ...note.position, old_path: note.position.old_path && redact(note.position.old_path),
            new_path: note.position.new_path && redact(note.position.new_path) },
        })) }));
      },
    }),
    defineExtensionTool({
      name: 'detent_sync_target_branch', description: '将目标分支合入当前 MR 的本地源分支并报告冲突。',
      policy: 'workspace', schema: {},
      execute: () => host.serialize(async () => {
        const dir = await host.projectDir(sandbox, tree.directoryName);
        const local = (...args: string[]) => git(args, dir, sandbox.agentHome);
        if ((await local('branch', '--show-current')).trim() !== mr.source_branch) throw Error('Expected MR source branch');
        const target = await host.gitlab.getProject(project);
        await fetchTarget(dir, target.http_url_to_repo, 'HEAD');
        const parent = (await local('rev-parse', 'FETCH_HEAD')).trim();
        const head = (await local('rev-parse', 'HEAD')).trim();
        try {
          await local('merge', '--no-edit', 'FETCH_HEAD');
          if ((await local('rev-parse', 'HEAD')).trim() !== head) sandbox.mrMergeParent = parent;
          return { merged: true };
        } catch (error) {
          const files = (await local('diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean);
          if (!files.length) throw error;
          sandbox.mrMergeParent = (await local('rev-parse', 'MERGE_HEAD')).trim();
          return { merged: false, conflictedFiles: files.map(redact) };
        }
      }),
    }),
  ];
}
