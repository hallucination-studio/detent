import { encodeProjectRoleSourceKey, encodeRolloutSourceKey, nextRolloutStation, rolloutRootForNextStation, sourceHash } from '../orchestrator/source-key.js';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { configuredSecrets, workspacePathFilter, redactGitUrl, scrubJson } from '../gitlab/redact.js';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import { defineSandboxTool, defineExtensionTool, type ExtensionToolContext } from '../extensions.js';
import type { EphemeralSandbox, TurnSandbox } from './ephemeral-sandbox.js';

const project = z.number().int().positive();
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const projectRef = z.union([project, z.string().trim().min(1).max(255)]);
const handoffSchema = z.object({
  configuration_project: projectRef.optional(),
  paths: z.array(z.string().trim().min(1).max(255).refine(p => p.split('/').every(part => part && part !== '.' && part !== '..'))).max(8).optional(),
  destination: z.string().trim().min(1).max(256).optional(),
  acceptance_summary: z.string().trim().min(1).max(1000).optional(),
}).strict().refine(h => !h.paths?.length || h.configuration_project !== undefined, '配置路径须指明所属项目');
const station = z.enum(['dev', 'pre', 'prod']);
type Relay = { tag: string; project: number; commit_sha: string; environment: z.infer<typeof station> };

function nextStation(input: Relay, ctx: ExtensionToolContext) {
  const root = rolloutRootForNextStation(ctx.session, input);
  if (root) return root;
  throw Error('只能按当前发布链路的仓库、提交和下一环境派单');
}

export function createRelayTools(host: EphemeralSandbox, sandbox: TurnSandbox | undefined) {
  const containsReleaseTag = async ({ project, tag, commit_sha }: Relay) =>
    (await host.gitlab.getTag?.(project, tag))?.commit.id === commit_sha;
  const tagMismatch = '请填写定版 Tag 所在的源项目及该 Tag 的完整提交 SHA。';
  const stationAcceptance = async (ctx: ExtensionToolContext) =>
    await ctx.canCloseIssue?.({ session: ctx.session, repo: host.repo }) ?? { ok: false as const, reason: '上一环境的交付验收记录不可用' };
  return [
    defineSandboxTool(sandbox, {
      name: 'detent_sync_branch', policy: 'write', description: '从项目受保护的默认分支回流至配置的开发分支；main_sha 为默认分支 SHA，develop_sha 为开发分支 SHA。',
      schema: { project, main_sha: commit, develop_sha: commit },
      async guard(input, ctx) {
        const source = ctx.session.sourceKey;
        if (source !== encodeProjectRoleSourceKey({ project: input.project, role: 'branch-sync' }) || input.project === ctx.session.hubProjectId)
          return { ok: false, reason: '回流仅允许已登记的目标项目和 branch-sync 工单' };
        return { ok: true, policy: 'manual' };
      },
      async describeApproval(input) {
        const project = await host.gitlab.getProject(input.project);
        return { title: '分支回流审批', summary: '将默认分支的指定提交合并并推送至开发分支。',
          facts: [['仓库', escapeTableCell(project.path_with_namespace)],
            ['来源分支与提交', escapeTableCell(project.default_branch) + ' · ' + input.main_sha],
            ['目标分支与当前提交', escapeTableCell(host.config.developmentBranch) + ' · ' + input.develop_sha]] };
      },
      execute: (input, { signal }, sandbox) => host.serialize(async () => {
        await host.requireProjectRead(input.project);
        const target = await host.gitlab.getProject(input.project);
        const base = target.default_branch, development = host.config.developmentBranch;
        if (!base || base === development) throw Error('回流需要不同的默认分支和开发分支');
        const sourceRef = 'refs/heads/' + base, destinationRef = 'refs/heads/' + development;
        const url = target.http_url_to_repo;
        const dir = await mkdtemp(path.join(sandbox.rootDir, 'sync-'));
        const git = async (...args: string[]) => (await host.local(sandbox, dir, args)).trim();
        try {
          await git('init', '--bare', '.');
          await Promise.all([sourceRef, destinationRef].map(ref => git('check-ref-format', ref)));
          await host.remote(sandbox, dir, url, ['fetch', '--no-tags', '--', url,
            sourceRef + ':' + sourceRef, destinationRef + ':' + destinationRef], signal);
          const source = await git('rev-parse', sourceRef);
          const destination = await git('rev-parse', destinationRef);
          if (source !== input.main_sha || destination !== input.develop_sha) throw Error('远端分支已移动，请重新核验双亲');
          if (await git('merge-base', source, destination) === source) return { sha: destination, changed: false };
          const tree = await git('merge-tree', '--write-tree', destination, source);
          const sha = await git('commit-tree', tree, '-p', destination, '-p', source, '-m', 'Sync ' + base + ' into ' + development);
          const [protection, destinationBranch] = await Promise.all([base, development].map(name => host.gitlab.getBranch?.(input.project, name, signal)));
          if (!destinationBranch || destinationBranch.protected) throw Error('回流目标必须是未受保护的开发分支');
          if (!protection?.protected) throw Error('回流需要受保护的默认分支');
          const tips = await host.remote(sandbox, dir, url, ['ls-remote', '--refs', '--', url, sourceRef, destinationRef], signal);
          if (!tips.split('\n').includes(source + '\t' + sourceRef) || !tips.split('\n').includes(destination + '\t' + destinationRef))
            throw Error('远端分支已移动，请重新核验双亲');
          await host.remote(sandbox, dir, url, ['push', '--force-with-lease=' + destinationRef + ':' + destination, '--', url, sha + ':' + destinationRef], signal);
          return { sha, changed: true };
        } finally { await rm(dir, { force: true, recursive: true }); }
      }),
    }),
    defineExtensionTool({
      name: 'detent_spawn_issue', policy: 'write', description: '将已定版交付移交给下一环境的一张独立 Hub 工单。project 是定版 Tag 所在的源项目 ID 或完整路径，handoff 交接已知的配置项目和路径、本站落点及上一站实测摘要。',
      schema: { project: projectRef, commit_sha: commit, environment: station, tag: z.string().trim().min(1).max(128),
        handoff: handoffSchema.optional() },
      async bindApprovalInput(input) {
        const source = await host.gitlab.getProject(input.project);
        const config = input.handoff?.configuration_project;
        if (config === undefined) return { ...input, project: source.id };
        const target = await host.gitlab.getProject(config);
        await host.requireProjectRead(target.id);
        return { ...input, project: source.id, handoff: { ...input.handoff, configuration_project: target.id } };
      },
      async guard(raw, ctx) {
        const input = { ...raw, project: (await host.gitlab.getProject(raw.project)).id };
        nextStation(input, ctx);
        await host.requireProjectRead(input.project);
        const speakers = ctx.speakerIds?.() ?? [];
        if (speakers.length !== 1 || !speakers[0]) return { ok: false, reason: '派单需要一位可核验的发起人，请由交付负责人单独确认。' };
        if (!await containsReleaseTag(input)) return { ok: false, reason: tagMismatch };
        if (input.environment !== 'dev') {
          const accepted = await stationAcceptance(ctx);
          if (!accepted.ok) return accepted;
        }
        return { ok: true, policy: input.environment === 'prod' ? 'manual' : undefined };
      },
      async describeApproval(input) {
        const source = await host.gitlab.getProject(input.project);
        return { title: '派发环境部署工单', summary: '按当前定版创建下一站的部署工单。',
          facts: [['源仓库', escapeTableCell(source.path_with_namespace)], ['目标环境', input.environment],
            ['发布 Tag', escapeTableCell(input.tag, 'code')], ['提交 SHA', input.commit_sha]] };
      },
      async execute(raw, ctx) {
        const application = await host.gitlab.getProject(raw.project);
        const input = { ...raw, project: application.id };
        await host.requireProjectRead(input.project);
        const root = nextStation(input, ctx);
        const actors = ctx.speakerIds?.() ?? [];
        const senderId = actors.length === 1 ? actors[0] : null;
        if (!senderId) throw Error('缺少可核验的派单发起人');
        const { gitlab, repo } = host;
        if (!gitlab.findOrCreateRoleIssue || !gitlab.getTag) throw Error('GitLab 派单接口不可用');
        if (!await containsReleaseTag(input)) throw Error(tagMismatch);
        const [latest] = await gitlab.listPipelines(input.project, input.tag, 'tags');
        let previousDeployment;
        if (input.environment === 'dev') {
          if (latest?.sha !== input.commit_sha || latest.ref !== input.tag || latest.status !== 'success')
            throw Error('等待当前 Tag 的产物流水线成功后再派发部署工单');
        } else {
          const accepted = await stationAcceptance(ctx);
          if (!accepted.ok) throw Error(accepted.reason);
          previousDeployment = accepted.deployment;
          if (previousDeployment) await host.requireProjectRead(previousDeployment.project);
        }
        const key = encodeRolloutSourceKey({ project: input.project, root, sha: input.commit_sha, tagHash: sourceHash(input.tag), environment: input.environment });
        const marker = sourceHash(key);
        const hub = await gitlab.getProject(ctx.session.hubProjectId);
        const next = nextRolloutStation[input.environment];
        const handoff = next ? '本工单的交接目标：验收通过后由本单派发 ' + next + ' 环境工单并登记链接。'
          : '本工单为发布末站，验收通过后记录结果并结单。';
        const configRef = input.handoff?.configuration_project;
        const config = configRef !== undefined ? await gitlab.getProject(configRef) : undefined;
        if (config) await host.requireProjectRead(config.id);
        const evidence = {
          version: 1, upstream: hub.path_with_namespace + '#' + ctx.session.hubIssueIid,
          application: { project: application.id, path: application.path_with_namespace, tag: input.tag, sha: input.commit_sha },
          pipeline: latest?.ref === input.tag && latest.sha === input.commit_sha && latest.status === 'success'
            ? { id: latest.id, url: latest.web_url, status: latest.status } : undefined,
          previousDeployment, upstreamReport: input.handoff?.acceptance_summary,
          target: { environment: input.environment, destination: input.handoff?.destination,
            configuration: config && { project: config.id, path: config.path_with_namespace, files: input.handoff?.paths } },
        };
        const clean = (text: string) => workspacePathFilter(sandbox?.workspaceRoot)(redactGitUrl(text, configuredSecrets(host.config)));
        const body = clean(['来源工单 #' + ctx.session.hubIssueIid, '来源工单完整引用 ' + hub.path_with_namespace + '#' + ctx.session.hubIssueIid,
          '项目 ' + input.project, '发布源仓库 ' + application.path_with_namespace, '提交 ' + input.commit_sha,
          'Tag ' + input.tag, '本工单部署环境 ' + input.environment, handoff, '', '```json', JSON.stringify(scrubJson(evidence, clean), null, 2), '```'].join('\n'));
        const open = gitlab.findOrCreateRoleIssue.bind(gitlab);
        const session = await repo.getOrCreateActiveIssue(ctx.session.hubProjectId, key, previous => open(ctx.session.hubProjectId,
          'code-delivery', marker, '[' + input.environment + '] ' + input.tag, body, previous, ctx.signal), marker);
        if (session.status !== 'DONE') {
          await repo.enqueueSessionInbox({ sessionId: session.id, eventId: marker, sourceKind: 'system', senderId, content: body });
          ctx.wakeQueuedIssue?.(session);
        }
        return { issueIid: session.hubIssueIid, project: input.project, environment: input.environment, sha: input.commit_sha };
      },
    }),
  ];
}
