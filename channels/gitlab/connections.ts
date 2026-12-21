import { resolveConnection, type HttpConnectionEnvelope, type ResolvedConnection } from '../../executor/exchange/envelope.ts';
import { classification } from '../../executor/connectors/types.ts';

const root = '/projects/{resource.projectId}';
const repo = root + '/repository';
const mr = root + '/merge_requests/{input.mrIid}';
const pipeline = root + '/pipelines/{input.pipelineId}';
type Operation = HttpConnectionEnvelope['operations'][number];
const read = (id: string, pathTemplate: string, ...allowedQuery: string[]): Operation =>
  ({ id, resourceType: 'project', effect: 'read', method: 'GET', pathTemplate, allowedQuery });
const list = (id: string, path: string, ...query: string[]) => read(id, path, 'page', 'per_page', ...query);
const write = (id: string, pathTemplate: string, method: 'POST' | 'PUT' | 'DELETE' = 'POST'): Operation =>
  ({ id, resourceType: 'project', effect: 'write', method, pathTemplate });

export function ensureGitLabConnection(connections: Map<string, ResolvedConnection>, env: NodeJS.ProcessEnv = process.env) {
  const base = env.GITLAB_BASE_URL || env.GITLAB_URL;
  if (connections.has('gitlab') || !base || !env.GITLAB_READ_TOKEN) return connections;
  const auth = { kind: 'header', headerName: 'PRIVATE-TOKEN' } as const;
  connections.set('gitlab', resolveConnection({
    binding: 'gitlab', carrier: 'http', origin: base.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4',
    level: classification.parse(env.DETENT_SOURCE_LEVEL ?? 'internal'),
    read: { ...auth, valueEnv: 'GITLAB_READ_TOKEN' }, write: { ...auth, valueEnv: 'GITLAB_WRITE_TOKEN' },
    secrets: { webhookSecret: env.GITLAB_WEBHOOK_SECRET ? 'GITLAB_WEBHOOK_SECRET' : 'GITLAB_WEBHOOK_TOKEN' },
    operations: [
      read('project', root), list('projects', '/projects', 'search'), list('groups', '/groups', 'search'), read('group', '/groups/{input.groupId}'),
      read('project_by_id', '/projects/{input.projectId}'),
      list('namespaces', '/namespaces', 'search'),
      list('members', root + '/members/all'), list('hooks', root + '/hooks'),
      list('branches', repo + '/branches', 'search'), read('branch', repo + '/branches/{input.branch}'),
      list('tags', repo + '/tags', 'search'), read('tag', repo + '/tags/{input.tag}'),
      list('releases', root + '/releases'), read('release', root + '/releases/{input.tag}'),
      list('tree', repo + '/tree', 'path', 'ref', 'recursive'), read('file', repo + '/files/{input.path}/raw', 'ref'),
      read('file_meta', repo + '/files/{input.path}', 'ref'),
      read('compare', repo + '/compare', 'from', 'to', 'straight'),
      list('merge_requests', root + '/merge_requests', 'state', 'source_branch', 'target_branch'),
      read('merge_request', mr), read('mr_changes', mr + '/changes'), read('mr_approvals', mr + '/approvals'),
      list('pipelines', root + '/pipelines', 'ref', 'sha', 'status'), read('pipeline', pipeline),
      list('pipeline_jobs', pipeline + '/jobs', 'include_retried'), list('pipeline_bridges', pipeline + '/bridges'), read('job_trace', root + '/jobs/{input.jobId}/trace'),
      read('commit', repo + '/commits/{input.commitSha}'), list('commits', repo + '/commits', 'ref_name', 'path'),
      read('commit_mrs', repo + '/commits/{input.commitSha}/merge_requests'),
      read('archive', repo + '/archive.zip', 'sha', 'path'), write('create_project', '/projects'),
      { ...write('create_hook', root + '/hooks'), allowedSecretInjections: ['/token'] },
      { ...write('update_hook', root + '/hooks/{input.hookId}', 'PUT'), allowedSecretInjections: ['/token'] },
      write('delete_hook', root + '/hooks/{input.hookId}', 'DELETE'),
      write('create_branch', repo + '/branches'), write('delete_branch', repo + '/branches/{input.branch}', 'DELETE'),
      write('create_commit', repo + '/commits'), write('commit_comment', repo + '/commits/{input.commitSha}/comments'),
      write('create_tag', repo + '/tags'), write('delete_tag', repo + '/tags/{input.tag}', 'DELETE'),
      write('create_release', root + '/releases'),
      write('retry_job', root + '/jobs/{input.jobId}/retry'), write('play_job', root + '/jobs/{input.jobId}/play'),
      write('trigger_pipeline', root + '/pipeline'), write('cancel_pipeline', pipeline + '/cancel'),
      write('update_issue', root + '/issues/{input.issueIid}', 'PUT'),
      write('create_mr', root + '/merge_requests'), write('update_mr', mr, 'PUT'), write('close_mr', mr, 'PUT'),
      write('merge_mr', mr + '/merge', 'PUT'),
    ],
  }, env));
  return connections;
}
