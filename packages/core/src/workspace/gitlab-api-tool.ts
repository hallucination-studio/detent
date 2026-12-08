import { parseProjectRoleSourceKey } from '../orchestrator/source-key.js';
import { posix } from 'node:path';
import { z } from 'zod';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import { defineExtensionTool } from '../extensions.js';
import { gitlabApiResource, isManagedHookWrite, manualGitLabWrite } from '../gitlab/api-path.js';
import type { GitLabClient } from '../gitlab/client.js';
import { protectedRepositoryPath } from './hub-paths.js';

// The Files and Commits APIs have explicit path fields, including the source of a move.
function writesProtectedFile(path: string, body: unknown, hub: boolean) {
  const [pathname, query] = path.split(/\?(.*)/s);
  const route = decodeURIComponent(pathname.split('/').slice(5).join('/'));
  const file = /^repository\/files\/(.+)$/.exec(route)?.[1];
  if (!file && route !== 'repository/commits' && route !== 'repository/commits.json') return false;
  const protectedPath = (value: unknown) => typeof value === 'string' &&
    protectedRepositoryPath(posix.normalize('/' + value).slice(1), hub);
  if (file && (protectedPath(file) || protectedPath(file.replace(/\.json$/, '')))) return true;
  for (const [key, value] of new URLSearchParams(query)) {
    if (key === 'file_path' && protectedPath(value)) return true;
    if (key === 'actions' || key.startsWith('actions[')) return true; // Only accept structured JSON commit actions.
  }
  if (!body || typeof body !== 'object') return false;
  const hasProtectedPath = (action: unknown) => !!action && typeof action === 'object' &&
    (('file_path' in action && protectedPath(action.file_path)) || ('previous_path' in action && protectedPath(action.previous_path)));
  if (hasProtectedPath(body)) return true;
  return 'actions' in body && (!Array.isArray(body.actions) || body.actions.some(hasProtectedPath));
}

export function createGitLabApiTool(gitlab: Pick<GitLabClient, 'api' | 'apiScope' | 'getProject'> & Partial<Pick<GitLabClient, 'getBranch' | 'getBotIdentity' | 'hasApprovalPermission'>>,
  actors: () => readonly (number | null)[], publicUrl?: string) {
  return defineExtensionTool({
    name: 'detent_gitlab_api', policy: 'by_input',
    description: '调用 GitLab REST API v4。path 以 /api/v4/ 开头。repository/files/<file_path> 中的文件路径作为一个参数编码，目录分隔符 / 写作 %2F。写入时说明原因。' +
      '创建或修复 Detent 托管项目回调时 body.url 填字面值 $detent_webhook。启用分支晋级时同时传入布尔 push_events: true。',
    schema: { method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().max(4096),
      body: z.unknown().optional(), reason: z.string().max(500).optional() },
    async guard({ method, path, body }, ctx) {
      const { project, parts } = await gitlab.apiScope(method, path, body, actors(), !!ctx.approvalId, ctx.session.hubProjectId);
      const binding = parseProjectRoleSourceKey(ctx.session.sourceKey);
      if (binding?.role === 'branch-promote' && (method !== 'GET' || String(binding.project) !== String(project)))
        return { ok: false, reason: '晋级工单仅可查询登记的来源仓库' };
      if (method === 'GET') return body === undefined ? { ok: true, policy: 'readonly' } : { ok: false, reason: 'GET 请求不能携带 body' };
      if (publicUrl && (method === 'POST' || method === 'PUT') && parts[0] === 'hooks' &&
        body && typeof body === 'object' && 'url' in body && body.url === publicUrl + '/webhooks/gitlab')
        return { ok: false, reason: '托管回调请在 body.url 填写 $detent_webhook，服务端会配置签名密钥与默认订阅。' };
      if (parts[0] === 'merge_requests' && parts[2] === 'merge' || parts[0] === 'releases' ||
          parts[0] === 'repository' && parts[1] === 'tags')
        return { ok: false, reason: '合并与发版须使用受守卫的专用工具' };
      const hub = project === ctx.session.hubProjectId;
      if (project && writesProtectedFile(path, body, hub)) return { ok: false, reason: '禁止通过 GitLab API 直接写入治理文件或使用未校验的提交路径' };
      if (project && parts[0] === 'repository' && ['files', 'commits'].includes(parts[1])) {
        const branch = body && typeof body === 'object' && 'branch' in body ? body.branch : undefined;
        const target = await gitlab.getProject(project);
        if (typeof branch !== 'string' || !branch || !gitlab.getBranch || branch === target.default_branch ||
            (await gitlab.getBranch(project, branch, ctx.signal))?.protected)
          return { ok: false, reason: '仓库内容变更需要明确且未受保护的候选分支。' };
        const bot = gitlab.getBotIdentity?.();
        if (target.forked_from_project && (!bot || !await gitlab.hasApprovalPermission?.(project, bot.id, 30)))
          return { ok: false, reason: '缺少 Fork 源仓 Developer 权限' };
      }
      if (hub && parts[0] === 'issues' && Number(parts[1]) === ctx.session.hubIssueIid)
        return { ok: false, reason: '回复当前工单请直接输出文本，勿调用 API 发评论' };
      return { ok: true, policy: manualGitLabWrite(method, path, body) ? 'manual' : undefined };
    },
    async describeApproval({ method, path, body, reason }, ctx) {
      const apiRoute = gitlabApiResource(path);
      const [pathname, query] = apiRoute.split(/\?(.*)/s);
      const [, kind, rawRef, ...route] = pathname.replace(/\.json$/, '').split('/');
      const ref = rawRef && decodeURIComponent(rawRef);
      const fields = body && typeof body === 'object' ? body as Record<string, unknown> : {};
      const params = new URLSearchParams(query);
      const field = (key: string) => fields[key] ?? params.get(key);
      const verb = { GET: '读取', POST: '创建', PUT: '更新', PATCH: '更新', DELETE: '删除' }[method];
      let scope = 'GitLab 实例';
      let action: string;
      if (kind === 'projects' && !ref && method === 'POST') {
        const namespace = field('namespace_id');
        scope = namespace === undefined || namespace === null ? 'GitLab 服务账号的个人命名空间' : z.object({ full_path: z.string().min(1) })
          .parse(await gitlab.api('GET', '/api/v4/namespaces/' + encodeURIComponent(String(namespace)))).full_path;
        action = '在 ' + scope + ' 创建 GitLab 仓库 ' + (field('path') ?? field('name') ?? '');
      } else {
        if (kind === 'projects' && ref) scope = /^\d+$/.test(ref) ? (await gitlab.getProject(Number(ref))).path_with_namespace : ref;
        if (kind === 'groups' && ref) scope = /^\d+$/.test(ref) ? z.object({ full_path: z.string() })
          .parse(await gitlab.api('GET', '/api/v4/groups/' + ref)).full_path : ref;
        const resource = route[0];
        const nouns: Record<string, string> = { members: '成员权限', protected_branches: '分支保护规则',
          deploy_keys: '部署密钥', access_tokens: '项目访问令牌', deploy_tokens: '部署令牌', tokens: '访问令牌', hooks: '事件回调' };
        if (isManagedHookWrite(method, apiRoute, body))
          action = '为 ' + scope + ' 配置 Detent 托管事件回调';
        else {
          const detail = resource === 'members' ? field('user_id') ?? route[1] : field('name') ?? field('title') ?? route.slice(1).join('/');
          if (nouns[resource]) action = verb + ' ' + scope + ' 的' + nouns[resource] + (detail ? '（' + detail + '）' : '');
          else if (kind === 'projects' || kind === 'groups') action = verb + ' ' + scope + (route.length ? ' 中的 ' + route.join('/') : '');
          else action = verb + ' GitLab 资源 ' + decodeURIComponent(pathname);
        }
      }
      const level = field('access_level');
      const roles: Record<string, string> = { '10': 'Guest', '15': 'Planner', '20': 'Reporter', '30': 'Developer', '40': 'Maintainer', '50': 'Owner' };
      return { icon: '🛡️', title: 'GitLab 变更审批', approverHint: ctx.approverHint,
        facts: [['批准后执行', escapeTableCell(action)], ['影响范围', escapeTableCell(scope)],
          ...(level !== undefined && level !== null ? [['授权级别', escapeTableCell(roles[String(level)] ?? String(level))] as const] : []),
          ['原因', escapeTableCell(reason || '未填写')]] };
    },
    async execute({ method, path, body }, ctx) {
      if (method !== 'GET' && !ctx.approvalId) throw Error('GitLab 写操作缺少审批单');
      return gitlab.api(method, path, body);
    },
  });
}

export function createInspectProjectTool(inspect: GitLabClient['inspectProject'], actors: () => readonly (number | null)[]) {
  return defineExtensionTool({
    name: 'detent_inspect_project', policy: 'readonly',
    description: '项目接入信息、默认分支 HEAD、近期 Tag、Release、流水线、开放 MR、根目录与浅层子目录概览。',
    schema: { project: z.union([z.string().min(1), z.number().int().positive()]) },
    execute: ({ project }) => inspect(project, actors()),
  });
}

export function createReadRepoFilesTool(read: GitLabClient['readRepoFiles'], actors: () => readonly (number | null)[]) {
  return defineExtensionTool({
    name: 'detent_read_repo_files', policy: 'readonly',
    description: '并发读取同一项目与 ref 的相对文件路径（原始路径，无需 URL 编码）。每次最多 8 个，每个最多 4 KiB。',
    schema: { project: z.union([z.string().trim().min(1).max(255), z.number().int().positive()]),
      ref: z.string().min(1).max(255).optional(), paths: z.array(z.string().min(1).max(512)).min(1).max(8) },
    execute: ({ project, ref, paths }, ctx) => {
      const source = parseProjectRoleSourceKey(ctx.session.sourceKey);
      return read(project, ref, paths, actors(), source?.role === 'branch-promote' ? source.project : undefined, ctx.signal);
    },
  });
}
