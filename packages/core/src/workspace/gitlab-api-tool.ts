import { z } from 'zod';
import { escapeTableCell, renderApprovalCard } from '../gitlab/note-streamer.js';
import { defineExtensionTool } from '../extensions.js';
import { gitlabApiResource, manualGitLabWrite } from '../gitlab/api-path.js';
import type { GitLabClient } from '../gitlab/client.js';

const followupBody = z.object({
  title: z.string().trim().min(1).max(255), description: z.string().default(''), labels: z.string().optional(),
}).strict();

export function createGitLabApiTool(gitlab: Pick<GitLabClient, 'api' | 'apiScope'>,
  actors: () => readonly (number | null)[], followup: (input: z.infer<typeof followupBody>) => Promise<unknown>, publicUrl?: string) {
  return defineExtensionTool({
    name: 'detent_gitlab_api', policy: 'by_input',
    description: '调用 GitLab REST API v4。path 以 /api/v4/ 开头，写入时说明原因。' +
      (publicUrl ? '本服务托管的回调地址为 ' + publicUrl + '/webhooks/gitlab。' : ''),
    schema: { method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().max(4096),
      body: z.unknown().optional(), reason: z.string().max(500).optional() },
    async guard({ method, path, body }, ctx) {
      const { project, parts } = await gitlab.apiScope(method, path, body, actors(), !!ctx.approvalId, ctx.session.hubProjectId);
      if (method === 'GET') return body === undefined ? { ok: true, policy: 'readonly' } : { ok: false, reason: 'GET 请求不能携带 body' };
      const hub = project === ctx.session.hubProjectId;
      if (hub && parts[0] === 'issues' && Number(parts[1]) === ctx.session.hubIssueIid &&
          !(parts.length === 3 && parts[2] === 'notes' && method === 'POST'))
        return { ok: false, reason: '当前工单请通过会话指令处理，关闭须经过轮末验收' };
      const creatingFollowup = hub && parts.length === 1 && parts[0] === 'issues' && method === 'POST';
      return { ok: true, policy: (hub && !creatingFollowup) || manualGitLabWrite(method, path, body) ? 'manual' : undefined };
    },
    renderApprovalCard(approvalId, { method, path, body, reason }, ctx) {
      return renderApprovalCard({ icon: '🛡️', title: 'GitLab 变更审批', approvalId, approverHint: ctx.approverHint,
        rows: [['请求', escapeTableCell(method + ' ' + path, 'code')], ['原因', escapeTableCell(reason ?? '未填写')]],
        details: body === undefined ? undefined : { summary: '请求内容', content: JSON.stringify(body, null, 2).replace(/^/gm, '    ') } });
    },
    async execute({ method, path, body }, ctx) {
      if (method !== 'GET' && !ctx.approvalId) throw Error('GitLab 写操作缺少审批单');
      if (method === 'POST' && /^\/projects\/[^/]+\/issues(?:\.json)?$/.test(decodeURI(gitlabApiResource(path).split('?')[0]))) {
        const { project } = await gitlab.apiScope(method, path, body, actors(), true, ctx.session.hubProjectId);
        if (project === ctx.session.hubProjectId) {
          if (path.includes('?')) throw Error('创建 Hub 工单请使用 JSON body 传参');
          return followup(followupBody.parse(body));
        }
      }
      return gitlab.api(method, path, body);
    },
  });
}
