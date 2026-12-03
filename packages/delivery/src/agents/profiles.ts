import {
  mcpToolPolicy, hasUnsafeMergePaths, hubFrontmatter,
  manualGitLabWrite, escapeMarkdownCell, formatUserMentions, hasHubUserRole, listActiveUsersByRole, loadHubUsers, logError,
  type DetentCapabilityPack, type TurnProfile, type TurnProfileResolver, type WorkflowApproverTier,
} from '@detent/core';
import { environmentConfig, hasHumanOwners, isBotName, isProdEnv, mentionOwners, resolveEnvironmentOwners, type DeliveryConfig } from '../config.js';
import type { JumpServerCapability } from '../jumpserver/tools.js';

const governedTools = new Set(['jms_job', 'detent_create_release', 'jms_exec']);

type ResolverContext = Parameters<TurnProfileResolver>[0];
interface ProfileOptions {
  hubDefaultBranch?: string;
  capabilities?: readonly DetentCapabilityPack[];
  resolveTurnProfile?: TurnProfileResolver;
  canCloseIssue?: TurnProfile['canCloseIssue'];
}

function blocked(name: string, blockedMessage: string): TurnProfile {
  return { name, blockedMessage, readonly: true, disableBash: true, enabledExtensionTools: [] };
}

async function flowAccount(ctx: ResolverContext, id: string, ref: string) {
  const file = 'skills/' + id + '/SKILL.md';
  const raw = await ctx.gitlab.getRepositoryFile?.(ctx.session.hubProjectId, file, ref);
  if (!raw) return;
  const doc = hubFrontmatter(raw);
  if (!doc && !/^\uFEFF?---[ \t]*(?:\r?\n|$)/.test(raw)) return;
  if (!doc || doc.errors.length) throw Error('Hub 流程配置无效：' + file);
  const value = doc.get('account');
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.trim()) throw Error('Hub 流程账号配置无效：' + file);
  return value.trim();
}

async function hubProfile(ctx: ResolverContext, capabilities: readonly DetentCapabilityPack[], ref: string): Promise<TurnProfile> {
  const { session, gitlab } = ctx;
  const issue = await gitlab.getIssue(session.hubProjectId, session.hubIssueIid);
  let account: string | undefined;
  if (capabilities.some(pack => pack.enabled && pack.tools.some(tool => tool.name === 'jms_job' || tool.name === 'jms_exec'))) {
    // The label identifies the skill. Only its published Hub configuration supplies the login account.
    const ids = issue.labels.map(label => /^delivery::([a-z0-9][a-z0-9._-]*)$/i.exec(label.trim())?.[1]?.toLowerCase())
      .filter((id): id is string => !!id);
    const accounts = new Set((await Promise.all([...new Set(ids)].map(id => flowAccount(ctx, id, ref)))).filter(value => value !== undefined));
    if (accounts.size > 1) return blocked('unified', '当前工单匹配了多个不同的流程账号，请确认要执行的流程。');
    [account] = accounts;
  }
  const bot = gitlab.getBotIdentity?.();
  const assignedToBot = issue.assignees?.some(user =>
    gitlab.isBotUser?.(user.id, user.username) ?? (user.id === bot?.id || user.username === bot?.username)) ?? false;
  return {
    name: 'unified', issueLabels: issue.labels, issueAuthor: issue.author?.username, readonly: false, disableBash: false, closePolicy: assignedToBot ? 'auto' : 'manual',
    workflow: account ? { account } : undefined,
    allowPlanCloseApproval: assignedToBot, assignedToBot,
    ...(assignedToBot && {
      async canCloseIssue({ session: current }) {
        const latest = await gitlab.getIssue(current.hubProjectId, current.hubIssueIid);
        const stillAssigned = latest.assignees?.some(user =>
          gitlab.isBotUser?.(user.id, user.username) ?? (user.id === bot?.id || user.username === bot?.username)) ?? false;
        return stillAssigned ? { ok: true } : { ok: false, reason: '工单已移出 Bot 指派，禁止自动关闭' };
      },
    }),
    enabledMcpServers: capabilities.flatMap(pack => pack.enabled && pack.mcpServer ? [pack.mcpServer.name] : []),
    enabledExtensionTools: [...new Set(capabilities.filter(pack => pack.enabled).flatMap(pack => pack.tools.map(tool => tool.name)))],
    extraSystemPrompt: '按需使用 Hub skills/ 下的技能。只读诊断直接报告证据，显式方案模式下调用 ExitPlanMode 提交方案。',
  };
}

export function createDeliveryTurnProfileResolver(config: DeliveryConfig, options: ProfileOptions = {}): TurnProfileResolver {
  const { canCloseIssue } = options;
  return async ctx => {
    const packs = new Map<string, DetentCapabilityPack>();
    for (const pack of [...(options.capabilities ?? []), ...(ctx.capabilities ?? [])]) {
      const name = pack.name.trim().toLowerCase();
      if (!packs.has(name)) packs.set(name, pack);
    }
    const capabilities = [...packs.values()];
    const [selected, usersDoc] = await Promise.all([
      options.resolveTurnProfile ? options.resolveTurnProfile({ ...ctx, capabilities }) : hubProfile(ctx, capabilities, options.hubDefaultBranch ?? 'main'),
      loadHubUsers(ctx.gitlab, ctx.session.hubProjectId, options.hubDefaultBranch ?? 'main'),
    ]);
    if (usersDoc.invalid) return blocked(selected.name ?? 'unavailable', usersDoc.error ?? 'Hub users.json 格式无效');
    const prodRoleUsers = listActiveUsersByRole(usersDoc.directory, 'prod_approver');
    function canApproveProd(projectId: number, userId: number, username: string) {
      if (prodRoleUsers.length)
        return hasHubUserRole(usersDoc.directory, username, 'prod_approver') && ctx.gitlab.hasApprovalPermission(projectId, userId);
      return ctx.gitlab.hasApprovalPermission(projectId, userId, config.prodMinAccessLevel);
    }
    const owners = new Map(capabilities.filter(pack => pack.enabled).flatMap(pack => pack.tools.map(tool => [tool.name, pack] as const)));
    const externalOwner = (name: string) => capabilities.find(pack => pack.enabled && pack.mcpServer && mcpToolPolicy(pack.mcpServer, name));
    const jobs = owners.get('jms_job') as Partial<JumpServerCapability> | undefined;
    const bot = ctx.gitlab.getBotIdentity?.();
    const resolved = resolveEnvironmentOwners(jobs && ('environments' in jobs ? jobs.environments : config.environments),
      usersDoc.directory, bot?.username);
    if ('setupHint' in resolved) return blocked(selected.name ?? 'unavailable', resolved.setupHint);
    const { environments } = resolved;
    const index = Object.entries(environments ?? {}).filter(([, env]) => env.ownerRefs?.length)
      .map(([name, env]) => name + '=' + ([mentionOwners(env.owners ?? []), env.ownerBot && (bot ? '@' + bot.username : 'Bot')]
        .filter(Boolean).join('、') || '无活跃负责人'));
    type Approval = NonNullable<ResolverContext['approval']>;
    const isJob = (a: Approval) => a.approvalType === 'TOOL_USE' && ['jms_job', 'jms_exec'].includes(a.toolName);
    const jobEnv = (a: Approval) => isJob(a) ? environmentConfig(environments, a.toolInput?.environment) : undefined;
    const botOwner = (name: unknown) => {
      const env = environmentConfig(environments, name);
      return !isProdEnv(name, env?.approverTier) && env?.ownerBot === true;
    };
    function authorized({ approvalType, toolName, toolInput }: Approval) {
      if (approvalType !== 'TOOL_USE') return true;
      if (toolName === 'detent_close_issue') return !selected.readonly && (selected.closePolicy === 'approve' || selected.closePolicy === 'auto');
      if (toolName === 'Bash') return !selected.readonly && !selected.disableBash;
      if (['Read', 'Glob', 'Grep', 'detent_list_projects', 'detent_checkout_worktree', 'detent_watch', 'detent_unwatch',
        'detent_get_pipeline_status', 'detent_get_pipeline_job_log'].includes(toolName)) return true;
      if (toolName === 'detent_gitlab_api') return toolInput?.method === 'GET' || !selected.readonly;
      if (['Edit', 'MultiEdit', 'Write', 'Agent', 'Skill', 'TodoWrite', 'detent_close_worktree',
        'detent_git_integrate', 'detent_commit_and_push', 'detent_create_mr', 'detent_merge_mr'].includes(toolName)) return !selected.readonly;
      const remote = externalOwner(toolName)?.mcpServer;
      if (remote) return (!selected.readonly || mcpToolPolicy(remote, toolName) === 'readonly') &&
        (selected.enabledMcpServers?.includes(remote.name) ?? !selected.enabledExtensionTools);
      const enabled = selected.enabledExtensionTools?.includes(toolName);
      if (governedTools.has(toolName) || owners.get(toolName)?.approverTier === 'prod') return !selected.readonly && enabled === true;
      return enabled !== false;
    }
    async function approvalTier({ approvalType, toolName, toolInput }: Approval): Promise<WorkflowApproverTier> {
      if (approvalType !== 'TOOL_USE') return 'standard';
      const pack = owners.get(toolName) ?? externalOwner(toolName);
      if (owners.get(toolName)?.tools.find(tool => tool.name === toolName)?.approverTier === 'prod' || pack?.approverTier === 'prod') return 'prod';
      if (toolName === 'detent_create_release') return pack?.approverTier ?? 'prod';
      if (toolName === 'detent_gitlab_api' && manualGitLabWrite(toolInput?.method, toolInput?.path, toolInput?.body)) return 'prod';
      if (toolName === 'jms_job' || toolName === 'jms_exec') {
        const env = environmentConfig(environments, toolInput?.environment);
        if (isProdEnv(toolInput?.environment, env?.approverTier)) return 'prod';
        if (env?.ownerRefs?.length) return 'standard'; // Membership and assets are checked in canApprove.
        if (!isProdEnv(toolInput?.environment, env?.approverTier) && await jobs?.validJobTargets?.(toolInput)) return 'standard';
        return 'prod';
      }
      return governedTools.has(toolName) ? 'prod' : 'standard';
    }
    async function approverMessage(params: Approval & { projectId: number }, username?: string) {
      const denial = username === undefined ? undefined : '> 🔒 @' + escapeMarkdownCell(username.trim().replace(/^@+/, '')) + ' 无权审批';
      const targetEnv = jobEnv(params);
      const requiresProd = await approvalTier(params) === 'prod';
      let ownerRequirement = '';
      if (targetEnv && hasHumanOwners(targetEnv)) {
        if (!targetEnv.owners?.length) return { hint: (denial ? denial + '，' : '') + '请在 Hub users.json 中配置活跃的环境负责人。', refs: [] };
        const mentions = mentionOwners(targetEnv.owners);
        const env = params.toolInput?.environment;
        const envLabel = typeof env === 'string' && env ? ' [' + escapeMarkdownCell(env) + ']' : '';
        if (!requiresProd) return { refs: targetEnv.ownerRefs?.filter(ref => ref.toLowerCase() !== 'bot'), hint: denial
          ? denial + envLabel + ' 环境作业，需要环境负责人（' + mentions + '）在审批卡上点 👍 放行。'
          : '环境负责人 ' + mentions };
        ownerRequirement = '，同时须为' + envLabel + ' 环境负责人（' + mentions + '）';
      }
      if (!requiresProd) return undefined;

      const { projectId } = params;
      let projectPath = '项目 #' + projectId;
      try {
        projectPath = (await ctx.gitlab.getProject?.(projectId))?.path_with_namespace || projectPath;
      } catch (error) {
        logError('approval-project', error, undefined, 'project=' + projectId);
      }
      const hubPath = escapeMarkdownCell(projectPath, 'code');
      const hub = 'Hub 仓库 ' + hubPath;
      if (prodRoleUsers.length) {
        const mentions = formatUserMentions(prodRoleUsers);
        const role = 'Hub users.json 的 prod_approver 角色';
        const refs = targetEnv && hasHumanOwners(targetEnv) ? prodRoleUsers
          .filter(u => targetEnv.owners?.some(name => name.toLowerCase() === u.gitlab.username.toLowerCase())).map(u => 'user:' + u.id)
          : ['role:prod_approver'];
        return { refs, isProd: true, hint: denial
          ? denial + '该操作，需要指定生产审批人（' + role + '：' + mentions + '，且为 ' + hub + ' 成员' + ownerRequirement + '）在审批卡上点 👍 放行。'
          : '生产审批人（' + role + '：' + mentions + '，需为 ' + hub + ' 成员' + ownerRequirement + '）' };
      }

      const level = config.prodMinAccessLevel;
      const role = level >= 50 ? 'Owner' : level >= 40 ? 'Maintainer' : 'Developer';
      let approvers: string[] = [];
      try {
        const members = await ctx.gitlab.listProjectApprovers?.(projectId, level);
        approvers = members?.filter(name => !isBotName(name, bot?.username)) ?? [];
      } catch (error) {
        logError('approval-members', error, undefined, 'project=' + projectId);
      }
      const scope = hub + '（或其父群组）的 ' + role;
      const required = scope + '（' + level + '）及以上成员' + ownerRequirement;
      const mentions = mentionOwners(approvers);
      const guidance = '当前未查到非 Bot 成员，请在 ' + hubPath + ' 或其父群组添加 ' + role + ' 成员，或在 Hub users.json 配置 prod_approver 角色';
      const refs = usersDoc.directory.users.filter(u => u.active && approvers.some(name => name.toLowerCase() === u.gitlab.username.toLowerCase()) &&
        (!hasHumanOwners(targetEnv) || targetEnv?.owners?.some(name => name.toLowerCase() === u.gitlab.username.toLowerCase())))
        .map(u => 'user:' + u.id);
      if (!denial) return { refs, isProd: true, hint: mentions ? scope + ' 及以上成员（' + mentions + '）' + ownerRequirement : required + '（' + guidance + '）。' };
      return { hint: denial + '该操作：需要 ' + required + '审批' + (mentions
        ? '。请 ' + mentions + ' 在审批卡上点 👍 放行。' : '（' + guidance + '）。') };
    }
    // A removed tool cannot be approved by any member. Keep stale cards silent.
    if (ctx.purpose === 'approval' && ctx.approval && !authorized(ctx.approval))
      return blocked(selected.name ?? 'unavailable', '该操作已不在当前流程的授权范围内。');
    return {
      ...selected,
      extraSystemPrompt: [selected.extraSystemPrompt, index.length && '已配置环境负责人：' + index.join('；'),
        index.length && bot && `你使用 GitLab 账号 @${bot.username}。由本 Bot 负责的非生产环境在创建配置 MR 的同一轮调用 detent_merge_mr，用合并 SHA 提交执行审批。`,
      ].filter(Boolean).join('\n'),
      async canBotMergeMr({ diffs, environment, mr }) {
        if (selected.blockedMessage || selected.readonly || !botOwner(environment))
          return { ok: false, reason: '请由目标环境负责人合并 MR' };
        if (hasUnsafeMergePaths(diffs))
          return { ok: false, reason: '差异为空或涉及生产文件，禁止 Bot 合并' };
        return selected.canBotMergeMr?.({ diffs, environment, mr }) ?? { ok: true };
      },
      async requiresHumanApproval(approval) {
        if (approval.toolName === 'detent_create_release' || (approval.toolName === 'detent_close_issue' && selected.closePolicy === 'approve')) return true;
        const name = approval.toolInput?.environment;
        const env = environmentConfig(environments, name);
        if (env && isProdEnv(name, env.approverTier)) return true;
        return (isJob(approval) && hasHumanOwners(env)) ||
          await approvalTier(approval) === 'prod' || !!await selected.requiresHumanApproval?.(approval);
      },
      async resolveApproverHint(params) {
        return await approverMessage(params) ?? selected.resolveApproverHint?.(params);
      },
      async formatApprovalDenial(params) {
        return (await approverMessage(params, params.username))?.hint ?? selected.formatApprovalDenial?.(params);
      },
      ...(!selected.blockedMessage && canCloseIssue && {
        async canCloseIssue(context) {
          const checked = await canCloseIssue(context);
          if (!checked.ok) return checked;
          return selected.canCloseIssue?.(context) ?? checked;
        },
      }),
      async canApprove(params) {
        if (selected.blockedMessage || !authorized(params)) return false;
        const { projectId, userId, username } = params;
        const env = jobEnv(params);
        if (ctx.gitlab.isBotUser?.(userId, username) ?? bot?.id === userId) return false;
        if (env?.ownerRefs?.length) {
          if (hasHumanOwners(env) && !env.owners?.some(owner => owner.toLowerCase() === username.toLowerCase())) return false;
          if (!await jobs?.validJobTargets?.(params.toolInput)) return false;
        }
        const tier = await approvalTier(params);
        const permitted = tier === 'prod'
          ? await canApproveProd(projectId, userId, username)
          : await ctx.gitlab.hasApprovalPermission(projectId, userId);
        return permitted && (selected.canApprove?.(params) ?? true);
      },
    };
  };
}
