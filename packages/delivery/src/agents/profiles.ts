import {
  parseProjectRoleSourceKey, encodeProjectRoleSourceKey, sourceKeyKind, parseRolloutSourceKey, encodeEnvOpsSourceKey, parseEnvOpsSourceKey,
  isNativeTool, nativeRoleAllows, readonlyMayClose, rolloutRootForNextStation, mcpToolPolicy, hasUnsafeMergePaths, hubFrontmatter,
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

async function hubProfile(ctx: ResolverContext, capabilities: readonly DetentCapabilityPack[], ref: string): Promise<TurnProfile> {
  const { session, gitlab } = ctx;
  const issue = await gitlab.getIssue(session.hubProjectId, session.hubIssueIid);
  const labels = [...new Set(issue.labels.filter(label => label.startsWith('role::')).map(label => label.slice(6)))];
  const requested = labels[0] ?? 'code-delivery';
  const legacy = ['branch-promote', 'branch-sync', 'mr-assist', 'env-rollout', 'env-ops', 'release', 'onboarding'];
  const name = legacy.includes(requested) ? 'code-delivery' : requested;
  if (labels.length > 1 || !/^[a-z][a-z0-9-]{0,62}$/.test(name)) return blocked(name, '请为工单选择一个有效的 role:: 角色。');
  const kind = sourceKeyKind(session.sourceKey);
  if ((kind === 'rollout' || kind === 'env-ops') && name !== 'code-delivery')
    return blocked(name, '当前工单已绑定环境，请使用交付角色。');
  if (['promote-splitter', 'bug-fixer', 'code-reviewer'].includes(name)) return blocked(name, '该角色供晋级任务内部调用。');
  const file = '.claude/agents/' + name + '.md';
  const raw = await gitlab.getRepositoryFile?.(session.hubProjectId, file, ref);
  const doc = raw && hubFrontmatter(raw);
  if (!raw || !doc || doc.errors.length || doc.get('name') !== name) return blocked(name, '请检查 Hub 角色定义 ' + file);
  const spec = doc.toJS() as Record<string, unknown>;
  const list = (value: unknown) => {
    if (typeof value === 'string') value = value.split(',').map(word => word.trim()).filter(Boolean);
    return Array.isArray(value) && value.every((v): v is string => typeof v === 'string' && /^[A-Za-z0-9_.-]+$/.test(v)) ? value as string[] : undefined;
  };
  const native = list(spec.tools), extensions = list(spec.extension_tools ?? []);
  if (!native || !extensions || (spec.account !== undefined && (typeof spec.account !== 'string' || !spec.account.trim())))
    return blocked(name, '角色工具白名单或账号无效：' + file);
  const account = typeof spec.account === 'string' ? spec.account.trim() : undefined;
  const enabled = extensions.map(tool => tool.replace(/^mcp__detent__/, '').replace(/^mcp__/, ''));
  const rollout = parseRolloutSourceKey(session.sourceKey);
  const bound = parseEnvOpsSourceKey(session.sourceKey);
  const envLabels = issue.labels.filter(label => label.startsWith('env::')).map(label => label.slice(5));
  const label = envLabels[0];
  if (envLabels.length > 1 || label !== undefined && label !== 'dev' && label !== 'pre' && label !== 'prod')
    return blocked(name, '请选择一个环境标签 env::dev、env::pre 或 env::prod。');
  if ((kind === 'rollout' && !rollout) || (kind === 'env-ops' && (!bound || bound.sessionId !== session.id)) ||
      requested === 'env-rollout' && !rollout || requested === 'env-ops' && !bound && !label)
    return blocked(name, '环境工单缺少有效的环境登记。');
  const binding = rollout ?? bound;
  if (label && binding && binding.environment !== label || label && session.sourceKey && !binding)
    return blocked(name, '标签环境与工单登记不一致，请为新环境单独开单。');
  const environment = binding?.environment ?? label;
  if (name === 'code-delivery' && !binding && environment && session.lockedByPod) {
    const source = encodeEnvOpsSourceKey({ sessionId: session.id, environment });
    await ctx.repo.bindSourceKey(session.id, session.lockedByPod, source);
    session.sourceKey = source;
  }
  const bot = gitlab.getBotIdentity?.();
  const assignedToBot = issue.assignees?.some(user =>
    gitlab.isBotUser?.(user.id, user.username) ?? (user.id === bot?.id || user.username === bot?.username)) ?? false;
  return {
    name, issueLabels: issue.labels, issueAuthor: issue.author?.username, readonly: name === 'audit' || name === 'triage', disableBash: !native.includes('Bash'),
    enabledNativeTools: native, closePolicy: assignedToBot ? 'auto' : 'manual',
    workflow: account || environment ? { account, environment } : undefined,
    allowPlanCloseApproval: assignedToBot, assignedToBot, allowReadonlyClose: name === 'audit',
    ...(assignedToBot && {
      async canCloseIssue({ session: current }) {
        const latest = await gitlab.getIssue(current.hubProjectId, current.hubIssueIid);
        const stillAssigned = latest.assignees?.some(user =>
          gitlab.isBotUser?.(user.id, user.username) ?? (user.id === bot?.id || user.username === bot?.username)) ?? false;
        return stillAssigned ? { ok: true } : { ok: false, reason: '工单已移出 Bot 指派，禁止自动关闭' };
      },
    }),
    enabledMcpServers: capabilities.flatMap(pack => pack.enabled && pack.mcpServer && enabled.some(tool => tool.startsWith(pack.mcpServer!.name + '__')) ? [pack.mcpServer.name] : []),
    enabledExtensionTools: [...new Set(enabled)].filter(tool => tool !== 'jms_job' || !!environment),
    extraSystemPrompt: raw.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').trim(),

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
    const jobEnv = (a: Approval) => isJob(a) || a.toolName === 'detent_merge_mr' ? environmentConfig(environments, a.toolInput?.environment) : undefined;
    const botOwner = (name: unknown) => {
      const env = environmentConfig(environments, name);
      return !isProdEnv(name, env?.approverTier) && env?.ownerBot === true && !hasHumanOwners(env);
    };
    async function authorized({ approvalType, toolName, toolInput }: Approval) {
      if (approvalType !== 'TOOL_USE') return true;
      if (isNativeTool(toolName)) return nativeRoleAllows(selected, toolName);
      const enabled = selected.enabledExtensionTools?.includes(toolName);
      if (toolName === 'detent_merge_mr' && selected.workflow?.environment !== toolInput?.environment) return false;
      if (enabled === false) return false;
      if (toolName === 'detent_close_issue') return selected.readonly ? readonlyMayClose(selected)
        : selected.closePolicy === 'approve' || selected.closePolicy === 'auto';
      const remote = externalOwner(toolName)?.mcpServer;
      if (remote) return (!selected.readonly || mcpToolPolicy(remote, toolName) === 'readonly') &&
        (selected.enabledMcpServers?.includes(remote.name) ?? !selected.enabledExtensionTools);
      const pack = owners.get(toolName);
      if (!pack && capabilities.some(p => p.tools.some(t => t.name === toolName) || p.mcpServer && toolName.startsWith(p.mcpServer.name + '__'))) return false;
      if ((governedTools.has(toolName) || pack?.approverTier === 'prod') && !enabled) return false;
      const policy = pack?.tools.find(t => t.name === toolName)?.policy ?? await ctx.lookupCoreToolPolicy?.(toolName);
      if (!policy && ctx.lookupCoreToolPolicy) return false;
      if (!selected.readonly) return true;
      if (toolName === 'detent_gitlab_api') return toolInput?.method === 'GET';
      return policy === 'readonly' || policy === 'by_input';
    }
    async function approvalTier({ approvalType, toolName, toolInput }: Approval): Promise<WorkflowApproverTier> {
      if (approvalType !== 'TOOL_USE') return 'standard';
      if (isProdEnv(toolInput?.environment, environmentConfig(environments, toolInput?.environment)?.approverTier ?? 'standard')) return 'prod';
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
      if (isProdEnv(params.toolInput?.environment, environmentConfig(environments, params.toolInput?.environment)?.approverTier ?? 'standard') && !prodRoleUsers.length)
        return { refs: [], isProd: true, hint: '请在 Hub users.json 配置活跃的 prod_approver 生产审批人。' };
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
    if (ctx.purpose === 'approval' && ctx.approval && !await authorized(ctx.approval))
      return blocked(selected.name ?? 'unavailable', '该操作已不在当前流程的授权范围内。');
    const disabled = capabilities.filter(pack => !pack.enabled)
      .map(pack => pack.name + (pack.setupHint ? '（' + pack.setupHint + '）' : ''));
    return {
      ...selected,
      extraSystemPrompt: [selected.extraSystemPrompt, index.length && '已配置环境负责人：' + index.join('；'),
        'capabilities.json 和 users.json 由服务端托管，工作区不包含这些文件。' +
          (selected.workflow?.environment && !environmentConfig(environments, selected.workflow.environment)?.ownerRefs?.length
            ? selected.workflow.environment + ' 环境尚未配置负责人，沿用默认审批等级与人工合并。'
            : '未配置负责人的环境沿用默认审批等级与人工合并。'),
        disabled.length && '当前未开通的能力：' + disabled.join('、') + '。若任务需要其中一项，直接告知用户缺少的能力及配置位置，保留工单等待配置完成。',
        index.length && bot && `你使用 GitLab 账号 @${bot.username}。仅由本 Bot 负责的非生产环境在创建配置 MR 的同一轮调用 detent_merge_mr，用合并 SHA 提交执行审批。`,
      ].filter(Boolean).join('\n'),
      async canBotMergeMr({ diffs, environment, mr, approvedBy }) {
        if (selected.workflow?.environment !== environment) return { ok: false, reason: 'MR 环境与工单不符' };
        if (selected.blockedMessage || selected.readonly || !((!environment && ctx.session.sourceKey === encodeProjectRoleSourceKey({ project: mr.targetProjectId, role: 'branch-promote' }) && mr.targetBranch === (await ctx.gitlab.getProject?.(mr.targetProjectId))?.default_branch) || botOwner(environment) || !!approvedBy && !!environment && environment === selected.workflow?.environment))
          return { ok: false, reason: '请由目标环境负责人合并 MR' };
        if (hasUnsafeMergePaths(diffs) && !(approvedBy && isProdEnv(environment, 'standard') && hasHubUserRole(usersDoc.directory, approvedBy, 'prod_approver')))
          return { ok: false, reason: '差异为空或涉及生产文件，禁止 Bot 合并' };
        return selected.canBotMergeMr?.({ diffs, environment, mr }) ?? { ok: true };
      },
      async requiresHumanApproval(approval) {
        if (approval.toolName === 'detent_create_release' || (approval.toolName === 'detent_close_issue' && selected.closePolicy === 'approve')) return true;
        const name = approval.toolInput?.environment;
        if (approval.toolName === 'detent_spawn_issue' && (!botOwner(name) ||
            !rolloutRootForNextStation(ctx.session, approval.toolInput))) return true;
        if (approval.toolName === 'detent_merge_mr' && !botOwner(name) && !(name === undefined && parseProjectRoleSourceKey(ctx.session.sourceKey)?.role === 'branch-promote')) return true;
        if (approval.toolName === 'jms_job' && (!botOwner(name) || !await jobs?.validJobTargets?.(approval.toolInput))) return true;
        const env = environmentConfig(environments, name);
        if (env && isProdEnv(name, env.approverTier)) return true;
        return ((isJob(approval) || ['detent_spawn_issue', 'detent_merge_mr'].includes(approval.toolName)) && hasHumanOwners(env)) ||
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
        if (selected.blockedMessage || !await authorized(params)) return false;
        const { projectId, userId, username } = params;
        const env = jobEnv(params);
        if (ctx.gitlab.isBotUser?.(userId, username) ?? bot?.id === userId) return false;
        if (isProdEnv(params.toolInput?.environment, environmentConfig(environments, params.toolInput?.environment)?.approverTier ?? 'standard') &&
            (!hasHubUserRole(usersDoc.directory, username, 'prod_approver') ||
              isJob(params) && !await jobs?.validJobTargets?.(params.toolInput))) return false;
        if (env?.ownerRefs?.length) {
          if (hasHumanOwners(env) && !env.owners?.some(owner => owner.toLowerCase() === username.toLowerCase())) return false;
          if (isJob(params) && !await jobs?.validJobTargets?.(params.toolInput)) return false;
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
