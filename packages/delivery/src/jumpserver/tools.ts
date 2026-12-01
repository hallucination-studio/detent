import { defineExtensionTool, escapeMarkdownCell, logError, renderApprovalCard, type AnyDetentExtensionTool, type ExtensionToolContext, type DecisionClient, type DetentCapabilityPack } from '@detent/core';
import { z } from 'zod';
import { authSecrets, environmentConfig, isProdEnv, mentionOwners, ownerSetupHint, redactSecrets, type DeliveryConfig } from '../config.js';
import { mapAssets, type JobResultResponse, type JumpServerAsset, type JumpServerClient } from './client.js';
import { validatePlaybookPath, validateShellCommands } from './guards.js';

export interface DeliveryExecutionRecord {
  sessionId: string;
  mrId: string;
  approvalId: string;
  agentProfile: string;
  jumpserverJobId: string;
  jumpserverJobUrl: string;
  playbookPath: string;
  commitSha: string;
  targetAssets: string[];
  status: JobResultResponse['status'];
}
export interface DeliveryExecutionTracker {
  recordExecution(record: DeliveryExecutionRecord): Promise<void>;
  hasSessionJob(sessionId: string, jobId: string): Promise<boolean>;
  updateExecutionResult?(sessionId: string, jobId: string, status: JobResultResponse['status'], outputSummary: string): Promise<void>;
}

const text = (max: number) => z.string().trim().min(1).max(max);
const assets = (max: number) => z.array(z.string().trim().min(1)).min(1).max(max);
const id = z.number().int().positive();
const jobSchema = {
  environment: text(64).optional(),
  target_project_id: id, mr_iid: id, commit_sha: text(64).min(7), asset_ids: assets(100),
  playbook_path: text(255).optional(), command: z.string().max(1000).regex(/^[^\r\0]+$/).trim().min(1).optional(),
  extra_vars: z.record(z.string(), z.unknown()).optional().describe('JumpServer 作业参数。在 Playbook 中通过 jms_ 前缀读取，例如 version 对应 jms_version。'),
  reason: text(500).optional(),
};
type JobInput = z.infer<z.ZodObject<typeof jobSchema>>;
const deny = (reason: string) => ({ ok: false as const, reason });
const allow = { ok: true } as const;

async function verifyMerge(input: JobInput, ctx: ExtensionToolContext, blockFailedPipeline: boolean) {
  const rows = await ctx.repo.listSessionMergeRequests(ctx.session.id);
  const mr = rows.find(row => row.targetProjectId === input.target_project_id && row.mrIid === input.mr_iid);
  if (!mr) return deny('MR 不属于当前变更会话');
  if (mr.mrState !== 'merged') return deny('MR 尚未合并，禁止执行');
  if (!mr.mergeCommitSha?.trim() || mr.mergeCommitSha !== input.commit_sha) return deny('提交 SHA 与 MR 合并提交不一致');
  if (blockFailedPipeline && mr.latestPipelineStatus === 'failed') return deny('MR 最新流水线失败，禁止执行');
  return { ok: true as const, mr };
}

interface JumpServerOptions {
  client: JumpServerClient; config: DeliveryConfig; tracker?: DeliveryExecutionTracker; decision?: DecisionClient; defaultAccount?: string;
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
  if (role === 'job' && config.environments && Object.keys(config.environments).length && !scope)
    return deny('请选择已配置的环境：' + Object.keys(config.environments).join('、'));
  const ids = [...new Set(assetIds)];
  let resolved: JumpServerAsset[] | undefined;
  if (client.getAsset) {
    const getAsset = client.getAsset.bind(client);
    const rows = await mapAssets(ids, id => role === 'readonly' ? getAsset(id, role, signal) : getAsset(id));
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
  }
  return { ok: true as const, resolved };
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
  return [
    defineExtensionTool({
      name: 'jms_list_nodes', description: '查询当前凭证获授权的 JumpServer 资产节点树（按业务/环境层级定位目标节点）', policy: 'readonly',
      schema: { search: text(128).optional(), limit: id.max(200).optional() },
      execute: async input => client.listNodes ? client.listNodes({ search: input.search, limit: input.limit }) : [],
    }),
    defineExtensionTool({
      name: 'jms_list_assets', description: '查询当前凭证获授权的活跃 JumpServer 资产，支持按关键词、节点 ID（node_id）与标签（labels，如 ["env:prod"]）筛选', policy: 'readonly',
      schema: { search: text(128).optional(), node_id: text(128).optional(), labels: z.array(text(128)).max(20).optional(), limit: id.max(200).optional() },
      execute: input => client.listAssets({ search: input.search, nodeId: input.node_id, labels: input.labels, limit: input.limit }),
    }),
    defineExtensionTool({
      name: 'jms_shell', description: '在授权资产上批量执行只读巡检命令（一次可传入多条命令合并执行）', policy: 'readonly',
      // Preserve the exact command text that the guard evaluates.
      schema: {
        asset_ids: assets(50),
        commands: z.array(z.string().max(512).regex(/^[^\r\n\0]+$/).min(1)).min(1).max(10)
          .describe('待执行的只读命令列表（每项为单条非交互式只读命令，如 ps/ss/df/uptime/free，勿用 top/htop 等终端交互程序；多条命令请拆成数组元素，勿用 ; 或 && 拼接）'),
      },
      async guard(input, ctx) {
        const targets = await resolveTargetAssets(options, input.asset_ids, 'readonly', undefined, ctx.signal);
        if (!targets.ok) return targets;
        const checked = await validateShellCommands(input.commands, config.blockedCommands, decision);
        return checked.ok ? allow : deny(redactSecrets(checked.reason, config));
      },
      execute(input, ctx) {
        return client.runShell({
          assetIds: input.asset_ids, commands: input.commands, signal: ctx.signal,
          account: ctx.workflow?.account ?? defaultAccount ?? config.jumpserverReadonlyAccount,
        });
      },
    }),
    defineExtensionTool({
      name: 'jms_job', description: '审批后在 JumpServer 异步执行当前会话已合并仓库的作业（Ansible 传 playbook_path，Helm 等仓库命令传 command），终态自动唤醒本会话', policy: 'always_approve',
      schema: jobSchema,
      directExecuteOnApproval: 'handoff',
      formatDirectResult(result, input, ctx) {
        const { jobId, jobUrl } = z.object({ jobId: z.string(), jobUrl: z.string() }).parse(result);
        return redactSecrets(`✅ @${ctx.approvedBy} 已批准${input.environment ? ' [' + escapeMarkdownCell(input.environment) + ']' : ''} 环境作业。项目 #${input.target_project_id} 的 MR !${input.mr_iid} · \`${input.commit_sha.slice(0, 8)}\`\n\n[查看 JumpServer 任务 ${escapeMarkdownCell(jobId)}](<${jobUrl}>) · 等待异步执行完成后自动核验。`, config);
      },
      async guard(input, ctx) {
        if (!tracker) return deny('未配置交付执行追踪仓储');
        if (Boolean(input.playbook_path) === Boolean(input.command)) return deny('playbook_path 与 command 必须且只能提供一项');
        if (input.playbook_path) {
          const path = validatePlaybookPath(input.playbook_path);
          if (!path.ok) return path;
        }
        const verified = await verifyMerge(input, ctx, config.blockFailedPipeline);
        if (!verified.ok) return verified;
        const targets = await resolveTargetAssets(options, input.asset_ids, 'job', input.environment);
        return targets.ok ? allow : targets;
      },
      async renderApprovalCard(approvalId, input, ctx) {
        const verified = await verifyMerge(input, ctx, config.blockFailedPipeline);
        if (!verified.ok) throw Error(verified.reason);
        const { mr } = verified;
        const url = new URL(mr.mrWebUrl);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('无效的 MR 链接');
        const cell = (value: string, format: 'text' | 'code' = 'text') =>
          escapeMarkdownCell(redactSecrets(value, config), format);
        const targets = await resolveTargetAssets(options, input.asset_ids, 'job', input.environment);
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
        const ref = cell(mr.targetProjectPath + '!' + mr.mrIid);
        const mergedBy = mr.mergedBy ? '@' + mr.mergedBy.replace(/^@/, '') : '未知';
        const rows: [string, string][] = [
          ['已合并 MR', '[' + ref + '](<' + url.href.replaceAll('|', '%7C') + '>)（由 ' + cell(mergedBy, 'code') + ' 合并）'],
          ['提交 SHA', cell(input.commit_sha, 'code')], ['目标资产', targetCell], ['目标仓库', cell(mr.targetProjectPath, 'code')],
          input.playbook_path ? ['Playbook', cell(input.playbook_path, 'code')] : ['作业命令', input.command!.split('\n').map(line => cell(line, 'code')).join('<br>')],
        ];
        if (input.extra_vars) rows.push(['变更变量', cell(JSON.stringify(input.extra_vars), 'code')]);
        rows.push(['变更原因', cell(input.reason ?? '未提供')]);
        const env = environmentConfig(config.environments, input.environment);
        const production = ctx.workflow?.approverTier === 'prod' || isProdEnv(input.environment, env?.approverTier);
        const ownerHint = env?.ownerBot && !production ? 'Bot' : env?.owners?.length ? '环境负责人 ' + mentionOwners(env.owners) : undefined;
        const title = production ? '生产变更执行审批' : '环境变更执行审批';
        return redactSecrets(renderApprovalCard({ icon: '🚀', title, badge: input.environment, rows, approvalId,
          approverHint: ctx.approverHint ?? ownerHint ?? (production ? '生产审批人' : '项目成员') }), config);
      },
      async execute(input, ctx) {
        const { approvalId } = ctx;
        if (!tracker) throw Error('未配置交付执行追踪仓储');
        if (!approvalId) throw Error('生产变更缺少审批单');
        const verified = await verifyMerge(input, ctx, config.blockFailedPipeline);
        if (!verified.ok) throw Error(verified.reason);
        const { mr } = verified;
        const assetIds = [...new Set(input.asset_ids)];
        const job = await client.runAnsibleJob({
          account: ctx.workflow?.account ?? defaultAccount, assetIds, repository: mr.targetProjectPath, playbookPath: input.playbook_path,
          command: input.command, commitSha: input.commit_sha, extraVars: input.extra_vars,
          comment: `Detent ${ctx.session.id} / ${mr.targetProjectPath}!${mr.mrIid} / ${input.commit_sha} / ${approvalId}`,
        });
        try {
          await tracker.recordExecution({
            sessionId: ctx.session.id, mrId: mr.id, approvalId, agentProfile: ctx.profileName ?? 'unified',
            jumpserverJobId: job.jobId, jumpserverJobUrl: job.jobUrl,
            playbookPath: input.playbook_path ?? ('cmd: ' + input.command!).slice(0, 255),
            commitSha: input.commit_sha, targetAssets: assetIds,
            status: job.status === 'PENDING' ? 'PENDING' : 'RUNNING',
          });
        } catch (error) {
          const detail = logError('delivery-audit', error, [...authSecrets(config.jumpserverJobAuth), ...authSecrets(config.jumpserverReadonlyAuth)]);
          throw Error(redactSecrets(`任务 ${job.jobId} 已提交（${job.jobUrl}），审批单 ${approvalId} 的追踪记录写入失败：${detail}。请核对已有任务，避免重复提交。`, config));
        }
        return {
          jobId: job.jobId, status: job.status, approved: true, asyncCallback: true,
          nextAction: '任务已获批并在 JumpServer 后台异步执行。请简要告知用户任务链接后直接结束本轮，切勿轮询等待；任务到达终态后系统将自动回调唤醒本会话进行后续核验。',
          jobUrl: job.jobUrl, mrId: mr.id, approvalId, commitSha: input.commit_sha,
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
