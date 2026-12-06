import { z } from 'zod';
import { defineExtensionTool, type AnyDetentExtensionTool, type DetentCapabilityPack } from '../extensions.js';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import { isTerminalPipeline, redactGitUrl, type GitLabClient } from '../gitlab/client.js';
import { logError } from '../gitlab/redact.js';

export type ReleaseGitLab = Pick<GitLabClient,
  'getProject' | 'listTags' | 'getCommit' | 'getTag' | 'listPipelinesBySha' | 'createTag' | 'createRelease' |
  'createPipeline'
>;
interface ReleaseOptions {
  gitlab: ReleaseGitLab;
  blockFailedPipeline?: boolean;
  approverTier?: DetentCapabilityPack['approverTier'];
}

const project = z.union([z.number().int().positive(), z.string().trim().min(1).max(255)]);
const pipelineRef = z.string().trim().min(1).max(255);
const pipelineVariables = z.record(z.string().max(255).regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(1000))
  .refine(vars => Object.keys(vars).length <= 20, '每次最多传入 20 个流水线变量');
const tagName = z.string().min(1).max(128).refine(name =>
  !/[\s\p{Cc}~^:?*\[\\]/u.test(name) && !name.includes('..') && !name.includes('@{') &&
  !name.endsWith('.') && name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')),
  '无效的 Tag 名称',
);
const commitSha = z.string().length(40).regex(/^[0-9a-f]{40}$/i).toLowerCase();
const releaseSchema = {
  project, tag_name: tagName, commit_sha: commitSha,
  release_name: z.string().max(255).optional(), release_notes: z.string().max(16000).optional(),
  tag_only: z.boolean().default(false),
};

export function createGitLabReleaseTools({ gitlab, blockFailedPipeline, approverTier = 'prod' }: ReleaseOptions): AnyDetentExtensionTool[] {
  return [
    defineExtensionTool({
      name: 'detent_list_tags', description: '列出目标仓库的 Git Tag 和对应的提交 SHA。', policy: 'readonly',
      schema: { project, search: z.string().trim().max(128).optional(), limit: z.number().int().positive().max(100).optional() },
      async execute({ project, search, limit }) {
        const p = await gitlab.getProject(project);
        const tags = await gitlab.listTags(p.id, search);
        return tags.slice(0, limit ?? 100).map(tag => ({ name: tag.name, commitSha: tag.commit.id, message: tag.message }));
      },
    }),
    defineExtensionTool({
      name: 'detent_create_release', description: '申请在完整提交 SHA 上创建 Git Tag 或 GitLab Release。',
      policy: 'write', approverTier, directExecuteOnApproval: 'resume', schema: releaseSchema,
      async guard(input) {
        if (!tagName.safeParse(input.tag_name).success) return { ok: false, reason: '无效的 Tag 名称' };
        const sha = commitSha.safeParse(input.commit_sha);
        if (!sha.success) return { ok: false, reason: '需要完整的 40 位 Commit SHA' };
        const p = await gitlab.getProject(input.project);
        if (!(await gitlab.getCommit(p.id, sha.data))) return { ok: false, reason: '目标仓库不存在该提交' };
        const existing = await gitlab.getTag(p.id, input.tag_name);
        if (existing && existing.commit.id.toLowerCase() !== sha.data) return { ok: false, reason: '目标 Tag 已存在且指向其他提交' };
        if (blockFailedPipeline !== false) {
          const pipelines = await gitlab.listPipelinesBySha(p.id, sha.data);
          const latest = [...pipelines].sort((a, b) => b.id - a.id)[0];
          if (latest?.status === 'failed') return { ok: false, reason: '目标提交的最新流水线失败' };
        }
        return { ok: true, policy: 'manual' };
      },
      async describeApproval(input, ctx) {
        const project = await gitlab.getProject(input.project);
        const notes = Array.from(redactGitUrl(input.release_notes ?? '').trim());
        const preview = notes.slice(0, 512).join('') + (notes.length > 512 ? '…' : '');
        const mode = input.tag_only ? '仅创建 Git Tag' : '创建 Git Tag + GitLab Release';
        const name = input.release_name;
        const rows: [string, string][] = [
          ['目标仓库', escapeTableCell(project.path_with_namespace, 'code')], ['Tag / 模式', escapeTableCell(input.tag_name, 'code') + '（' + mode + '）'],
          ['锁定提交', escapeTableCell(input.commit_sha.toLowerCase(), 'code')],
        ];
        if (!input.tag_only && name && name !== input.tag_name) rows.push(['Release 名称', escapeTableCell(name)]);
        return { icon: '🚀', title: 'GitLab 发布审批', facts: rows,
          approverHint: ctx.approverHint ?? (approverTier === 'prod' ? '生产审批人' : '项目成员'),
          details: preview ? { summary: 'Release Notes 预览', content: preview } : undefined };
      },
      async execute(input, ctx) {
        if (!ctx.approvalId) throw Error('发布缺少审批单');
        const p = await gitlab.getProject(input.project);
        const sha = commitSha.parse(input.commit_sha);
        const tag = { tag_name: input.tag_name, ref: sha };
        let releaseUrl: string | null = null;
        const locked = await gitlab.createTag(p.id, tag).catch(async error => {
          const existing = await gitlab.getTag(p.id, tag.tag_name);
          if (!existing) throw error;
          return existing;
        });
        if (locked.commit.id.toLowerCase() !== sha) throw Error('Tag 提交与审批 SHA 不一致');
        if (!input.tag_only) {
          const release = await gitlab.createRelease(p.id, {
            tag_name: tag.tag_name, name: input.release_name ?? tag.tag_name, description: input.release_notes ?? '',
          });
          // GitLab uses an existing tag if another writer creates it after the guard.
          if (release.commit && release.commit.id.toLowerCase() !== sha)
            throw Error('GitLab 已创建 Release，但返回的提交与审批 SHA 不一致，请核查目标 Tag。');
          releaseUrl = release._links?.self ?? null;
        }
        return {
          project: p.path_with_namespace, tagName: tag.tag_name, commitSha: sha,
          mode: input.tag_only ? 'tag' : 'release', releaseUrl,
        };
      },
    }),
    defineExtensionTool({
      name: 'detent_trigger_pipeline', description: '触发目标仓库流水线。未结束时自动登记终态回调。', policy: 'write', approverTier,
      schema: { project, ref: pipelineRef, variables: pipelineVariables.optional(), watch: z.boolean().default(true) },
      async execute({ project, ref, variables, watch = true }, ctx) {
        if (watch && !ctx.watchEngine) throw Error('未配置事件监听引擎，无法登记流水线回调。');
        const p = await gitlab.getProject(project);
        const pipeline = await gitlab.createPipeline(p.id, { ref, variables });
        const result = { pipelineId: pipeline.id, status: pipeline.status, webUrl: pipeline.web_url, ref: pipeline.ref };
        if (!watch || isTerminalPipeline(pipeline.status)) return result;
        try {
          const registered = await ctx.watchEngine!.registerWatches(ctx, { kind: 'pipeline', project: p.id,
            iid: pipeline.id, ref: pipeline.ref, reason: '等待流水线终态后核验执行结果。' });
          return { ...result, ...registered, asyncCallback: !!registered.watching };
        } catch (error) {
          // GitLab has already created the pipeline. Retry registration by ID, never the trigger.
          return { ...result, asyncCallback: false, watchError: logError('trigger-pipeline-watch', error),
            nextAction: '流水线已触发，请按返回的 pipelineId 调用 detent_watch 补登记监听。' };
        }
      },
    }),
  ];
}

export function createGitLabReleaseCapability(options: ReleaseOptions): DetentCapabilityPack {
  return { name: 'gitlab-release', enabled: true, approverTier: options.approverTier ?? 'prod', tools: createGitLabReleaseTools(options) };
}
