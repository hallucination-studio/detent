import { hasCompleteMergePaths, hasUnsafeMergePaths, parseRolloutSourceKey, sourceHash, sourceKeyKind } from '@detent/core';
import { defineExtensionTool, escapeMarkdownCell, logError, requiresShellApproval, scrubJson, type AnyDetentExtensionTool, type ExtensionToolContext, type DecisionClient, type GitLabClient, type DetentCapabilityPack } from '@detent/core';
import { z } from 'zod';
import { authSecrets, environmentConfig, hasHumanOwners, isProdEnv, mentionOwners, ownerSetupHint, redactSecrets, type DeliveryConfig } from '../config.js';
import { PreparationError, mapAssets, type JobResultResponse, type JumpServerAsset, type JumpServerClient } from './client.js';
import { validatePlaybookPath, validateShellCommands } from './guards.js';

export interface DeliveryExecutionRecord {
  sessionId: string;
  mrId: string | null;
  approvalId: string;
  agentProfile: string;
  jumpserverJobId: string;
  jumpserverJobUrl: string;
  playbookPath: string;
  commitSha: string;
  targetAssets: string[];
  status: JobResultResponse['status'] | 'UNCONFIRMED';
}
export interface DeliveryExecutionTracker {
  recordExecution(record: DeliveryExecutionRecord): Promise<void>;
  confirmSubmission?(sessionId: string, approvalId: string, job: { jobId: string; jobUrl: string; status: string }): Promise<void>;
  hasSessionJob(sessionId: string, jobId: string): Promise<boolean>;
  updateExecutionResult?(sessionId: string, jobId: string, status: DeliveryExecutionRecord['status'], outputSummary: string): Promise<void>;
}

const text = (max: number) => z.string().trim().min(1).max(max);
const assets = (max: number) => z.array(z.string().trim().min(1)).min(1).max(max);
const id = z.number().int().positive();
const releaseRef = z.object({ project: id, commit_sha: z.string().regex(/^[a-f0-9]{40}$/), tag: text(128) });
export function matchesRollout(source: string | null, environment: unknown, release: unknown): environment is string {
  const parsed = releaseRef.safeParse(release);
  if (!parsed.success || typeof environment !== 'string') return false;
  const key = parseRolloutSourceKey(source);
  return !!key && key.environment === environment && key.project === parsed.data.project &&
    key.sha === parsed.data.commit_sha && key.tagHash === sourceHash(parsed.data.tag);
}
const jobSchema = {
  release: releaseRef.optional().describe('env-rollout 必填上游应用项目、发布 Tag 和应用提交 SHA；commit_sha 顶层参数仍为配置 MR 的合并 SHA。'),
  environment: text(64).optional(),
  target_project_id: id, mr_iid: id, commit_sha: text(64).min(7), asset_ids: assets(100),
  playbook_path: text(255).optional(), command: z.string().max(1000).regex(/^[^\r\0]+$/).trim().min(1).optional(),
  extra_vars: z.record(z.string(), z.unknown()).optional().describe('JumpServer 作业参数。在 Playbook 中通过 jms_ 前缀读取，例如 version 对应 jms_version。'),
  reason: text(500).optional(),
};
type JobInput = z.infer<z.ZodObject<typeof jobSchema>>;
const deny = (reason: string) => ({ ok: false as const, reason });
const allow = { ok: true } as const;

type JobGitLab = {
  getMergeRequest(project: number, iid: number): Promise<Pick<Awaited<ReturnType<GitLabClient['getMergeRequest']>>,
    'changes_count' | 'state' | 'target_project_id' | 'iid' | 'merge_commit_sha' | 'head_pipeline' | 'web_url' | 'merge_user'> & { target_branch?: string }>;
  listMergeRequestDiffs?: GitLabClient['listMergeRequestDiffs'];
  getProject(project: number): Promise<{ path_with_namespace: string }>;
};

interface JumpServerOptions {
  client: JumpServerClient; config: DeliveryConfig; tracker?: DeliveryExecutionTracker; decision?: DecisionClient; defaultAccount?: string;
  gitlab?: JobGitLab;
  botUsername?: string;
  onTerminalResult?: (sessionId: string, jobId: string, result: JobResultResponse) => Promise<void>;
}

type Asset = string | Pick<JumpServerAsset, 'id' | 'name' | 'address' | 'nodes' | 'labels'>;

export function matchAssets(assets: readonly Asset[], match: readonly string[]): string[] {
  const rules = match.map(rule => rule.trim().toLowerCase()).filter(Boolean);
  return assets.filter(asset => rules.some(rule => {
    if (typeof asset === 'string') return asset.trim().toLowerCase() === rule;
    if (rule.startsWith('label:')) return asset.labels?.some(label => label.trim().toLowerCase() === rule.slice(6));
    if (rule.startsWith('/')) return asset.nodes?.some(node => {
      const path = node.trim().toLowerCase();
      return path === rule || path.startsWith(rule + '/');
    });
    return [asset.id, asset.name, asset.address].some(value => value.trim().toLowerCase() === rule);
  })).map(asset => typeof asset === 'string' ? asset : asset.id);
}

async function resolveTargetAssets({ client, config, botUsername }: JumpServerOptions, assetIds: string[], role: 'readonly' | 'job', environment?: string, signal?: AbortSignal) {
  if (role === 'job') {
    for (const [name, env] of Object.entries(config.environments ?? {})) {
      const invalid = ownerSetupHint(name, env, botUsername);
      if (invalid) return deny(invalid);
    }
  }
  const scope = environmentConfig(config.environments, environment);
  if ((role === 'job' || environment) && config.environments && Object.keys(config.environments).length && !scope)
    return deny('请选择已配置的环境：' + Object.keys(config.environments).join('、'));
  const ids = [...new Set(assetIds)];
  let resolved: JumpServerAsset[] | undefined;
  if (client.getAsset) {
    const getAsset = client.getAsset.bind(client);
    const rows = await mapAssets(ids, id => getAsset(id, role === 'readonly' ? role : undefined, signal));
    resolved = [];
    for (const [i, asset] of rows.entries()) {
      if (!asset) return deny(redactSecrets('目标资产不存在或未授权：' + ids[i], config));
      if (asset.isActive === false) return deny(redactSecrets('目标资产已停用，禁止执行：' + asset.name + ' (' + asset.id + ')', config));
      resolved.push(asset);
    }
  }
  const blocked = matchAssets(resolved ?? ids, config.blockedAssets);
  if (blocked.length) return deny(redactSecrets('目标资产命中黑名单保护规则，禁止操作：' + blocked.join('、'), config));
  if (scope) {
    if (!resolved) return deny('无法实时核验目标资产的环境归属');
    const matched = new Set(matchAssets(resolved, scope.match));
    const outside = resolved.filter(a => !matched.has(a.id));
    if (outside.length) return deny(redactSecrets('资产不属于目标环境 ' + environment + '：' + outside.map(a => a.name + ' (' + a.id + ')').join('、'), config));
    if (role === 'job' && !isProdEnv(environment, scope.approverTier) && Object.entries(config.environments ?? {})
      .some(([name, other]) => isProdEnv(name, other.approverTier) && matchAssets(resolved, other.match).length))
      return deny('目标资产同时属于生产环境，请选择生产环境申请人工审批');
  }
  const manual = role === 'job' && (!scope || !(scope.ownerBot || scope.ownerRefs?.includes('bot')) || isProdEnv(environment, scope.approverTier) ||
    hasHumanOwners(scope));
  return { ok: true as const, resolved, policy: manual ? 'manual' as const : undefined };
}

export interface JumpServerCapability extends DetentCapabilityPack {
  environments: DeliveryConfig['environments'];
  validJobTargets(input?: Record<string, unknown>): Promise<boolean>;
}

export function createJumpServerCapability(name: string, options: JumpServerOptions): JumpServerCapability {
  return { name, enabled: true, tools: createJumpServerTools(options), environments: options.config.environments,
    async validJobTargets(input) {
      const env = typeof input?.environment === 'string' ? input.environment : undefined;
      const ids = jobSchema.asset_ids.safeParse(input?.asset_ids);
      if (!ids.success || !environmentConfig(options.config.environments, env)) return false;
      try {
        return (await resolveTargetAssets(options, ids.data, 'job', env)).ok;
      } catch (error) {
        logError('delivery-approval', error, authSecrets(options.config.jumpserverJobAuth));
        return false;
      }
    },
  };
}

export function createJumpServerTools(options: JumpServerOptions): AnyDetentExtensionTool[] {
  const { client, config, tracker, decision, defaultAccount, onTerminalResult } = options;
  const parameters = (input: unknown) => ({ summary: '调用参数',
    content: JSON.stringify(scrubJson(input, value => redactSecrets(value, config)), null, 2).replace(/^/gm, '    ') });
  async function verifyMerge(input: JobInput) {
    if (!options.gitlab) return deny('未配置 GitLab MR 校验');
    const mr = await options.gitlab.getMergeRequest(input.target_project_id, input.mr_iid);
    if (mr.target_project_id !== input.target_project_id || mr.iid !== input.mr_iid) return deny('MR 目标不匹配');
    if (mr.state !== 'merged') return deny('MR 尚未合并，禁止执行');
    if (mr.merge_commit_sha !== input.commit_sha) return deny('提交 SHA 与 MR 合并提交不一致');
    if (config.blockFailedPipeline && mr.head_pipeline?.status === 'failed') return deny('MR 最新流水线失败，禁止执行');
    return { ok: true as const, mr };
  }
  return [
    defineExtensionTool({
      name: 'jms_list_nodes', description: '查询当前凭证获授权的 JumpServer 资产节点树（按业务/环境层级定位目标节点）', policy: 'readonly',
      schema: { search: text(128).optional(), limit: id.max(200).optional() },
      execute: async input => client.listNodes ? client.listNodes({ search: input.search, limit: input.limit }) : [],
    }),
    defineExtensionTool({
      name: 'jms_list_assets', description: '查询凭证获授权的活跃资产，支持关键词、节点、标签及环境过滤，指定 environment 时仅返回匹配该环境且未命中黑名单的资产。', policy: 'readonly',
      schema: { environment: jobSchema.environment, search: text(128).optional(), node_id: text(128).optional(),
        labels: z.array(text(128)).max(20).optional(), limit: id.max(200).optional() },
      async guard(input) {
        if (!input.environment) return allow;
        if (!config.environments || !Object.keys(config.environments).length) return deny('尚未配置环境资产规则');
        return environmentConfig(config.environments, input.environment) ? allow :
          deny('请选择已配置的环境：' + Object.keys(config.environments).join('、'));
      },
      async execute(input) {
        const query = { search: input.search, nodeId: input.node_id, labels: input.labels, limit: input.limit };
        if (!input.environment) return client.listAssets(query);
        const limit = input.limit ?? 50;
        const rows = await client.listAssets({ ...query, limit: Math.max(limit, 200) });
        const scope = environmentConfig(config.environments, input.environment);
        const matched = new Set(matchAssets(rows, scope?.match ?? []));
        const blocked = new Set(matchAssets(rows, config.blockedAssets));
        return rows.filter(row => row.isActive !== false && matched.has(row.id) && !blocked.has(row.id)).slice(0, limit);
      },
    }),
    defineExtensionTool({
      name: 'jms_exec', askInManualMode: true, description: '在授权资产上执行命令。巡检和变更后的核验使用 intent=inspect，以系统自带的状态查询读取所需证据。批次中的命令须全部可只读核验，可将独立检查分开执行。实际请求的一次性维护使用 intent=change，按环境审批并记录审计。',
      policy: 'by_input', directExecuteOnApproval: 'resume',
      schema: {
        asset_ids: assets(50), commands: z.array(z.string().max(512).regex(/^[^\r\n\0]+$/).refine(cmd => !!cmd.trim())).min(1).max(10),
        environment: jobSchema.environment, reason: jobSchema.reason, intent: z.enum(['inspect', 'change']).optional(),
      },
      async guard(input, ctx) {
        if (input.intent === 'inspect') {
          if (!decision || input.commands.some(cmd => requiresShellApproval(cmd, true))) return deny('只读巡检无法核验该命令');
          const checked = await validateShellCommands(input.commands, decision, { signal: ctx.signal });
          if (!checked.ok) return checked;
          const targets = await resolveTargetAssets(options, input.asset_ids, 'readonly', input.environment, ctx.signal);
          return targets.ok ? { ok: true, policy: 'readonly' } : targets;
        }
        if (ctx.workflow?.environment && input.environment !== ctx.workflow.environment) return deny('当前工单仅可操作 ' + ctx.workflow.environment + ' 环境');
        if (ctx.profileName === 'audit' || ctx.profileName === 'code-delivery' && !ctx.workflow?.environment) return deny('当前角色仅允许只读主机巡检');
        if (!tracker?.updateExecutionResult) return deny('缺少交付执行审计仓储');
        const targets = await resolveTargetAssets(options, input.asset_ids, 'job', input.environment, ctx.signal);
        return targets.ok ? { ok: true, policy: 'manual' } : targets;
      },
      describeApproval(input, ctx) {
        const cell = (value: string) => escapeMarkdownCell(redactSecrets(value, config), 'code');
        return { icon: '⚠️', title: '非 GitOps 临时直执', badge: input.environment,
          approverHint: ctx.approverHint ?? '环境负责人', details: parameters(input), facts: [
            ['目标资产', input.asset_ids.map(cell).join('、')], ['执行命令', input.commands.map(cell).join('<br>')],
            ['原因', cell(input.reason ?? '未填写')],
          ] };
      },
      async execute(input, ctx) {
        const { approvalId } = ctx;
        const account = ctx.workflow?.account ?? defaultAccount;
        if (input.intent === 'inspect') {
          return client.runShell({ sessionId: ctx.session.id, assetIds: input.asset_ids, commands: input.commands,
            signal: ctx.signal, account: config.jumpserverReadonlyAccount ?? account });
        }
        if (!approvalId || ctx.readonlyExecution) throw Error('远端变更缺少人工审批单');
        if (!tracker?.updateExecutionResult) throw Error('缺少交付执行审计仓储');
        const execId = 'exec:' + approvalId;
        // Reserve the unique approval before sending commands, including across retries or a pod restart.
        await tracker.recordExecution({ sessionId: ctx.session.id, mrId: null, approvalId, agentProfile: ctx.profileName ?? 'unassigned',
          jumpserverJobId: execId, jumpserverJobUrl: '', playbookPath: '非 GitOps 临时直执', commitSha: '', targetAssets: input.asset_ids, status: 'UNCONFIRMED' });
        let result;
        try {
          result = await client.runShell({ sessionId: ctx.session.id, assetIds: input.asset_ids, commands: input.commands, account, signal: ctx.signal, write: true });
        } catch (error) {
          const detail = logError('jms-exec', error, [...authSecrets(config.jumpserverJobAuth), ...authSecrets(config.jumpserverReadonlyAuth)]);
          await tracker.updateExecutionResult(ctx.session.id, execId, error instanceof PreparationError ? 'FAILED' : 'UNCONFIRMED', detail);
          throw Error(detail, { cause: error });
        }
        await tracker.updateExecutionResult(ctx.session.id, execId, result.status, redactSecrets(result.outputSummary, config));
        if (result.status === 'FAILED') throw Error('远端命令执行失败：' + redactSecrets(result.outputSummary, config));
        return result;
      },
    }),
    defineExtensionTool({
      name: 'jms_job', description: '审批后在 JumpServer 异步执行指定已合并 MR的作业（Ansible 传 playbook_path，Helm 等仓库命令传 command），终态自动唤醒本会话', policy: 'write',
      schema: jobSchema,
      directExecuteOnApproval: 'handoff',
      rejectionMessage: '本次作业未执行，目标环境未做任何修改。请回复调整意见，或发送 /abort 结束本次处理。',
      formatDirectResult(result, input, ctx) {
        const { jobId, jobUrl } = z.object({ jobId: z.string(), jobUrl: z.string() }).parse(result);
        return redactSecrets(`✅ @${ctx.approvedBy} 已批准${input.environment ? ' [' + escapeMarkdownCell(input.environment) + ']' : ''} 环境作业。项目 #${input.target_project_id} 的 MR !${input.mr_iid} · \`${input.commit_sha.slice(0, 8)}\`\n\n[查看 JumpServer 任务 ${escapeMarkdownCell(jobId)}](<${jobUrl}>) · 等待异步执行完成后自动核验。`, config);
      },
      async guard(input, ctx) {
        if (ctx.workflow?.environment && input.environment !== ctx.workflow.environment) return deny('当前工单仅可操作 ' + ctx.workflow.environment + ' 环境');
        if (sourceKeyKind(ctx.session.sourceKey) === 'rollout' && !matchesRollout(ctx.session.sourceKey, input.environment, input.release))
          return deny('部署作业须绑定本工单登记的应用仓库、发布提交、Tag 和环境');
        if (!tracker?.confirmSubmission) return deny('未配置交付执行追踪仓储');
        if (Boolean(input.playbook_path) === Boolean(input.command)) return deny('playbook_path 与 command 必须且只能提供一项');
        if (input.playbook_path) {
          const path = validatePlaybookPath(input.playbook_path);
          if (!path.ok) return path;
        }
        const verified = await verifyMerge(input);
        if (!verified.ok) return verified;
        const targets = await resolveTargetAssets(options, input.asset_ids, 'job', input.environment, ctx.signal);
        if (!targets.ok || targets.policy === 'manual') return targets;
        const env = environmentConfig(config.environments, input.environment);
        if (env?.ownerBot || env?.ownerRefs?.includes('bot')) {
          const diffs = await options.gitlab?.listMergeRequestDiffs?.(input.target_project_id, input.mr_iid);
          if (!verified.mr.target_branch || /^(prod|production)$/i.test(verified.mr.target_branch) ||
              !diffs || !hasCompleteMergePaths(verified.mr.changes_count, diffs) || hasUnsafeMergePaths(diffs))
            return { ok: true, policy: 'manual' };
        }
        return targets;
      },
      async describeApproval(input, ctx) {
        const verified = await verifyMerge(input);
        if (!verified.ok) throw Error(verified.reason);
        const { mr } = verified;
        const url = new URL(mr.web_url);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('无效的 MR 链接');
        const cell = (value: string, format: 'text' | 'code' = 'text') =>
          escapeMarkdownCell(redactSecrets(value, config), format);
        const targets = await resolveTargetAssets(options, input.asset_ids, 'job', input.environment, ctx.signal);
        if (!targets.ok) throw Error(targets.reason);
        const hosts = targets.resolved;
        let targetCell;
        if (hosts) {
          const details = hosts.slice(0, 12).map(host => {
            const fields = [
              host.nodes?.length && '节点: ' + cell(host.nodes.join('、'), 'code'),
              host.labels?.length && '标签: ' + cell(host.labels.join('、'), 'code'),
              'ID: ' + cell(host.id, 'code'),
            ].filter(Boolean);
            return cell(host.name + ' (' + host.address + ')', 'code') + ' [' + fields.join(' · ') + ']';
          });
          if (hosts.length > 12) details.push('… 共 ' + hosts.length + ' 台');
          targetCell = '共 ' + hosts.length + ' 台：' + details.join('<br>');
        } else {
          targetCell = cell(JSON.stringify(input.asset_ids), 'code');
        }
        const { path_with_namespace: repository } = await options.gitlab!.getProject(input.target_project_id);
        const ref = cell(repository + '!' + mr.iid);
        const mergedBy = mr.merge_user ? '@' + mr.merge_user.username.replace(/^@/, '') : '未知';
        const rows: [string, string][] = [
          ['批准后执行', cell(input.reason ?? '在以下目标主机应用已合并的变更')],
          ['已合并 MR', '[' + ref + '](<' + url.href.replaceAll('|', '%7C') + '>)（由 ' + cell(mergedBy, 'code') + ' 合并）'],
          ['提交 SHA', cell(input.commit_sha, 'code')], ['目标资产', targetCell], ['目标仓库', cell(repository, 'code')],
        ];
        if (input.release) rows.push(['应用定版', cell('#' + input.release.project + ' ' + input.release.tag + ' @ ' + input.release.commit_sha, 'code')]);
        const env = environmentConfig(config.environments, input.environment);
        const production = isProdEnv(input.environment, env?.approverTier);
        let ownerHint: string | undefined;
        if (env?.owners?.length) ownerHint = '环境负责人 ' + mentionOwners(env.owners);
        else if (env?.ownerBot && !production) ownerHint = '项目成员';
        const title = production ? '生产变更执行审批' : '环境变更执行审批';
        return { icon: '🚀', title, badge: input.environment, facts: rows,
          details: parameters(input),
          approverHint: ctx.approverHint ?? ownerHint ?? (production ? '生产审批人' : '项目成员') };
      },
      async execute(input, ctx) {
        const { approvalId } = ctx;
        if (!tracker) throw Error('未配置交付执行追踪仓储');
        if (!approvalId) throw Error('生产变更缺少审批单');
        const verified = await verifyMerge(input);
        if (!verified.ok) throw Error(verified.reason);
        const [project, linked] = await Promise.all([options.gitlab!.getProject(input.target_project_id), ctx.repo.listSessionMergeRequests(ctx.session.id)]);
        const mrId = linked.find(row => row.targetProjectId === input.target_project_id && row.mrIid === input.mr_iid)?.id ?? null;
        if (sourceKeyKind(ctx.session.sourceKey) === 'rollout' && (!mrId || !matchesRollout(ctx.session.sourceKey, input.environment, input.release)))
          throw Error('部署工单需要对应的发布版本及已登记的配置 MR');
        const assetIds = [...new Set(input.asset_ids)];
        if (!tracker.confirmSubmission) throw Error('缺少作业派发审计仓储');
        ctx.signal?.throwIfAborted();
        const reservation = 'job:' + approvalId;
        await tracker.recordExecution({
          sessionId: ctx.session.id, mrId, approvalId, agentProfile: ctx.profileName ?? 'unassigned',
          jumpserverJobId: reservation, jumpserverJobUrl: '', playbookPath: input.playbook_path ?? ('cmd: ' + input.command!).slice(0, 255),
          commitSha: input.commit_sha, targetAssets: assetIds, status: 'UNCONFIRMED',
        });
        let job;
        try {
          job = await client.runAnsibleJob({
            account: ctx.workflow?.account ?? defaultAccount, assetIds, repository: project.path_with_namespace, playbookPath: input.playbook_path,
            command: input.command, commitSha: input.commit_sha, extraVars: input.extra_vars, signal: ctx.signal,
            comment: `Detent ${ctx.session.id} / ${project.path_with_namespace}!${input.mr_iid} / ${input.commit_sha} / ${approvalId}`,
          });
          await tracker.confirmSubmission(ctx.session.id, approvalId, job);
        } catch (error) {
          const detail = logError('delivery-submit', error, [...authSecrets(config.jumpserverJobAuth), ...authSecrets(config.jumpserverReadonlyAuth)]);
          if (error instanceof PreparationError) await tracker.updateExecutionResult?.(ctx.session.id, reservation, 'FAILED', detail);
          throw Error(redactSecrets(`审批单 ${approvalId}${job ? '，任务 ' + job.jobId + ' ' + job.jobUrl : ''}：${detail}。请查验执行账本。`, config), { cause: error });
        }
        return {
          jobId: job.jobId, status: job.status, approved: true, asyncCallback: true,
          nextAction: '任务已获批并在 JumpServer 后台异步执行。请简要告知用户任务链接后直接结束本轮，切勿轮询等待；任务到达终态后系统将自动回调唤醒本会话进行后续核验。',
          jobUrl: job.jobUrl, mrId, approvalId, commitSha: input.commit_sha,
        };
      },
    }),
    defineExtensionTool({
      name: 'jms_job_status', description: '查询当前会话已登记的任务结果', policy: 'readonly',
      schema: { job_id: text(128) },
      async guard(input, ctx) {
        if (!tracker) return deny('未配置交付执行追踪仓储，禁止查询任务结果');
        return await tracker.hasSessionJob(ctx.session.id, input.job_id)
          ? allow : deny('该 JumpServer 任务不属于当前变更会话，禁止查询');
      },
      async execute(input, ctx) {
        const result = await client.getJobResult(input.job_id);
        if (result.status === 'SUCCESS' || result.status === 'FAILED') {
          if (onTerminalResult) await onTerminalResult(ctx.session.id, input.job_id, result);
          else await tracker?.updateExecutionResult?.(ctx.session.id, input.job_id, result.status, result.outputSummary);
        }
        return result;
      },
    }),
  ];
}
