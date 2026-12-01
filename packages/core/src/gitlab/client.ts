import { renderNote } from './note-streamer.js';
import { configuredSecrets, formatHttpError, logError, redactGitUrl } from './redact.js';
import type { AppConfig } from '../config.js';
import type { GitLabUser, SessionStatus } from '../types.js';

interface Project {
  id: number;
  web_url?: string;
  path_with_namespace: string;
  http_url_to_repo: string;
  default_branch: string;
}
interface ProjectHook {
  id: number;
  url: string;
  issues_events: boolean;
  note_events: boolean;
  emoji_events: boolean;
  merge_requests_events: boolean;
  pipeline_events: boolean;
  deployment_events: boolean;
  tag_push_events?: boolean;
}
interface Issue {
  id: number;
  author?: GitLabUser;
  assignees?: GitLabUser[];
  iid: number;
  title: string;
  description: string | null;
  labels: string[];
  state: 'opened' | 'closed';
}
export interface IssueNote {
  id: number;
  body: string;
  system?: boolean;
  author?: { id: number; username: string };
}
export interface MergeRequestNote extends IssueNote {
  type?: string | null;
  resolvable?: boolean;
  resolved?: boolean;
  position?: { old_path?: string; new_path?: string; old_line?: number | null; new_line?: number | null };
}
export interface MergeRequestDiscussion {
  id: string;
  notes: MergeRequestNote[];
}
interface MergeRequest {
  iid: number;
  title: string;
  web_url: string;
  source_branch: string;
  target_branch: string;
  state: 'opened' | 'closed' | 'merged';
}
export type LiveMr = Awaited<ReturnType<GitLabClient['getMergeRequest']>>;
interface Pipeline {
  sha?: string;
  project_id?: number;
  web_url?: string;
  id: number;
  ref: string;
  status: string;
}
export const isTerminalPipeline = (status: string) => ['success', 'failed', 'canceled', 'skipped'].includes(status);
interface Deployment {
  id: number;
  status: string;
  environment: { name: string };
}
interface TreeEntry {
  id: string;
  name: string;
  type: 'blob' | 'tree';
  path: string;
}
interface Tag {
  name: string;
  message: string | null;
  commit: { id: string; title?: string };
}
interface Release {
  tag_name: string;
  name: string;
  description: string;
  commit?: { id: string };
  _links?: { self?: string };
}
const labels: Record<SessionStatus, string> = {
  PLANNING: 'detent::planning',
  WAITING_PLAN: 'detent::waiting-approval',
  WAITING_TOOL: 'detent::waiting-approval',
  CODING: 'detent::coding',
  IDLE: 'detent::idle',
  DONE: 'detent::done',
  FAILED: 'detent::failed',
};
export { redactGitUrl };
export class GitLabError extends Error {
  constructor(readonly status: number, detail = 'GitLab HTTP ' + status) {
    super(detail);
  }
}
async function onNotFound<T, F>(request: Promise<T>, fallback: F): Promise<T | F> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof GitLabError && error.status === 404) return fallback;
    throw error;
  }
}
export class GitLabClient {
  private readonly secrets: string[];
  private identity?: GitLabUser;
  constructor(
    private config: AppConfig,
    private http: typeof fetch = fetch,
  ) { this.secrets = configuredSecrets(config); }
  private async request(path: string, method = 'GET', body?: object) {
    const response = await this.http(this.config.gitlabBaseUrl.replace(/\/$/, '') + '/api/v4' + path, {
      method,
      headers: { 'PRIVATE-TOKEN': this.config.gitlabToken, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      body: body && JSON.stringify(body),
    }).catch(error => {
      throw Error(logError('gitlab', error, this.secrets, method + ' ' + path));
    });
    if (!response.ok) {
      const context = method + ' ' + path + ' HTTP ' + response.status;
      const raw = await response.text().catch(error => {
        logError('gitlab', error, this.secrets, context);
        return '';
      });
      logError('gitlab', context, this.secrets, raw);
      throw new GitLabError(response.status, formatHttpError('GitLab', response.status, raw, this.secrets));
    }
    return response;
  }
  private async json<T>(path: string, method = 'GET', body?: object): Promise<T> {
    return (await this.request(path, method, body)).json();
  }
  private project(id: string | number) {
    return '/projects/' + encodeURIComponent(id);
  }
  getBotUser() {
    return this.json<GitLabUser>('/user');
  }
  async findHumanUser(username: string) {
    const users = await this.json<{ id: number; username: string; bot?: boolean }[]>('/users?humans=true&active=true&username=' + encodeURIComponent(username));
    return users.find(user => user.username.toLowerCase() === username.toLowerCase());
  }
  async initBotIdentity() {
    this.identity = await this.getBotUser();
  }
  getBotIdentity() {
    return this.identity;
  }
  isBotUser(id?: number, name?: string) {
    return Boolean(this.identity && (id === this.identity.id || name === this.identity.username));
  }
  async hasApprovalPermission(project: number, user: number, minAccessLevel = this.config.gitlabMinAccessLevel): Promise<boolean> {
    try {
      const access = await this.getProjectMemberAccess(project, user);
      return access !== null && access >= minAccessLevel;
    } catch (error) {
      if (error instanceof GitLabError && error.status === 403) return false;
      throw error;
    }
  }
  private notes(p: number, i: number) {
    return this.project(p) + '/issues/' + i + '/notes';
  }
  getIssue(project: number, iid: number) {
    return this.json<Issue>(this.project(project) + '/issues/' + iid);
  }
  async closeIssue(project: number, iid: number): Promise<void> {
    await this.request(this.project(project) + '/issues/' + iid, 'PUT', { state_event: 'close' });
  }
  async listIssueNotes(project: number, iid: number, limit = 20): Promise<IssueNote[]> {
    const perPage = Number.isNaN(limit) ? 20 : Math.min(100, Math.max(1, Math.trunc(limit)));
    const query = new URLSearchParams({ sort: 'desc', per_page: String(perPage) });
    const notes = await this.json<IssueNote[]>(this.notes(project, iid) + '?' + query);
    return notes.slice(0, perPage).reverse();
  }
  createIssueNote(p: number, i: number, body: string) {
    return this.createNote(this.notes(p, i), body);
  }
  getIssueNote(p: number, i: number, noteId: number) {
    return this.json<IssueNote>(this.notes(p, i) + '/' + noteId);
  }
  async awardIssueNoteEmoji(project: number, iid: number, noteId: number, name: string) {
    await this.request(this.notes(project, iid) + '/' + noteId + '/award_emoji', 'POST', { name });
  }
  async updateIssueNote(p: number, i: number, n: number, body: string) {
    await this.updateNote(this.notes(p, i), n, body);
  }
  async updateIssueLabels(project: number, iid: number, changes: { add?: readonly string[]; remove?: readonly string[] }): Promise<void> {
    const clean = (values: readonly string[] = []) => [...new Set(values.map(label => label.trim()).filter(Boolean))];
    const add = clean(changes.add);
    const remove = clean(changes.remove);
    if (!add.length && !remove.length) return;
    await this.request(this.project(project) + '/issues/' + iid, 'PUT', {
      ...(add.length && { add_labels: add.join(',') }),
      ...(remove.length && { remove_labels: remove.join(',') }),
    });
  }
  async syncIssueStatusLabel(p: number, i: number, status: SessionStatus) {
    const label = labels[status];
    await this.updateIssueLabels(p, i, {
      add: [label],
      remove: Object.values(labels).filter(l => l !== label),
    });
  }
  getProject(p: string | number) {
    return this.json<Project>(this.project(p));
  }
  createProject(input: {
    namespace_id: number; name: string; path: string; description?: string; visibility?: 'private' | 'internal';
    initialize_with_readme?: boolean; default_branch?: string;
  }) {
    return this.json<Project & { web_url?: string }>('/projects', 'POST', {
      ...input, description: input.description && renderNote(input.description, this.secrets),
      visibility: input.visibility ?? 'private', initialize_with_readme: input.initialize_with_readme ?? true,
      default_branch: input.default_branch ?? 'main',
    });
  }
  private async pages<T>(resource: string, params: Record<string, string> = {}) {
    const rows: T[] = [];
    let page = '1';
    while (page) {
      const query = new URLSearchParams({ ...params, per_page: '100', page });
      const res = await this.request(resource + '?' + query);
      const batch: T[] = await res.json();
      rows.push(...batch);
      page = res.headers.get('x-next-page') ?? '';
    }
    return rows;
  }
  getGroup(ref: number | string) {
    return this.json<{ id: number; full_path: string }>('/groups/' + encodeURIComponent(ref));
  }
  async getGroupMemberAccess(group: number, user: number) {
    const member = await onNotFound(this.json<{ access_level: number }>('/groups/' + group + '/members/all/' + user), null);
    return member?.access_level ?? null;
  }
  listGroupProjects(groupId: number) {
    return this.pages<Project>('/groups/' + groupId + '/projects', { include_subgroups: 'true', archived: 'false', with_shared: 'false' });
  }
  async getProjectMemberAccess(project: number, user: number) {
    const member = await onNotFound(this.json<{ access_level: number }>(this.project(project) + '/members/all/' + user), null);
    return member?.access_level ?? null;
  }
  async listProjectApprovers(project: number, minAccessLevel: number, limit = 10): Promise<string[]> {
    const members = await this.json<{ id: number; username?: string; access_level: number; state?: string; bot?: boolean }[]>(
      this.project(project) + '/members/all?per_page=100',
    );
    const names = members.filter(member => member.access_level >= minAccessLevel && member.state !== 'blocked' &&
      member.bot !== true && !this.isBotUser(member.id, member.username))
      .map(member => member.username?.trim()).filter((name): name is string => !!name);
    return [...new Set(names)].slice(0, Math.max(0, limit));
  }
  async listProjectHooks(project: number): Promise<(Pick<ProjectHook, 'id' | 'url'> & Partial<Record<`${string}_events`, boolean>>)[]> {
    const hooks = await this.pages<ProjectHook>(this.project(project) + '/hooks');
    // Expose subscription flags for arbitrary webhook kinds without returning tokens or custom headers.
    return hooks.map(h => ({ id: h.id, url: h.url, ...Object.fromEntries(Object.entries(h)
      .filter(([key, value]) => key.endsWith('_events') && typeof value === 'boolean')) }));
  }
  async upsertProjectHook(project: number, hook: Omit<ProjectHook, 'id'> & {
    token: string; enable_ssl_verification: boolean; push_events: boolean;
  }) {
    const path = this.project(project) + '/hooks';
    const prior = (await this.listProjectHooks(project)).find(row => row.url === hook.url);
    const { id, url } = await this.json<ProjectHook>(prior ? path + '/' + prior.id : path, prior ? 'PUT' : 'POST', hook);
    return { id, url, action: prior ? 'updated' as const : 'created' as const };
  }
  listProjects(search = '') {
    return this.pages<Project>('/projects', { membership: 'true', search });
  }
  listRepositoryTree(project: number, dirPath: string, ref: string, recursive = false): Promise<TreeEntry[]> {
    return onNotFound(this.pages<TreeEntry>(this.project(project) + '/repository/tree', {
      path: dirPath, ref, ...(recursive && { recursive: 'true' }),
    }), []);
  }
  async getRepositoryFile(project: number, filePath: string, ref: string) {
    const path = this.project(project) + '/repository/files/' + encodeURIComponent(filePath);
    const file = await onNotFound(this.json<{ content: string }>(path + '?ref=' + encodeURIComponent(ref)), null);
    return file && Buffer.from(file.content, 'base64').toString('utf8');
  }
  listTags(project: number, search?: string) {
    const query = new URLSearchParams({ per_page: '100' });
    if (search) query.set('search', search);
    return this.json<Tag[]>(this.project(project) + '/repository/tags?' + query);
  }
  getTag(project: number, tagName: string) {
    return onNotFound(this.json<Tag>(this.project(project) + '/repository/tags/' + encodeURIComponent(tagName)), null);
  }
  getCommit(project: number, sha: string) {
    const path = this.project(project) + '/repository/commits/' + encodeURIComponent(sha);
    return onNotFound(this.json<{ id: string; title: string }>(path), null);
  }
  listPipelinesBySha(project: number, sha: string) {
    return this.json<Pipeline[]>(this.project(project) + '/pipelines?sha=' + encodeURIComponent(sha));
  }
  createTag(project: number, input: { tag_name: string; ref: string; message?: string }) {
    return this.json<Tag>(this.project(project) + '/repository/tags', 'POST', {
      ...input, message: input.message && renderNote(input.message, this.secrets),
    });
  }
  createRelease(project: number, input: { tag_name: string; ref: string; name?: string; description?: string }) {
    return this.json<Release>(this.project(project) + '/releases', 'POST', {
      ...input, name: input.name && renderNote(input.name, this.secrets),
      description: input.description && renderNote(input.description, this.secrets),
    });
  }
  private mrPath(project: number, iid: number) {
    return this.project(project) + '/merge_requests/' + iid;
  }
  getMergeRequest(project: number, mrIid: number) {
    return this.json<MergeRequest & {
      description: string | null; draft?: boolean; source_project_id: number; target_project_id: number;
      sha?: string; merge_user?: GitLabUser; author?: GitLabUser; assignees?: GitLabUser[]; has_conflicts?: boolean;
      labels?: string[]; merge_status?: string; merge_commit_sha?: string | null; squash_commit_sha?: string | null;
      detailed_merge_status?: string; head_pipeline?: Pipeline | null; changes_count?: string;
    }>(this.mrPath(project, mrIid));
  }
  updateMergeRequest(project: number, mrIid: number, input: { title?: string; description?: string; add_labels?: string; remove_labels?: string }) {
    return this.json<MergeRequest>(this.mrPath(project, mrIid), 'PUT', { ...input,
      title: input.title && renderNote(input.title, this.secrets),
      description: input.description && renderNote(input.description, this.secrets) });
  }
  createMergeRequestDiffDiscussion(project: number, mrIid: number, input: { body: string; position: {
    position_type: 'text'; base_sha: string; start_sha: string; head_sha: string; old_path?: string; new_path: string; new_line: number;
  } }) {
    return this.json<{ id: string }>(this.mrPath(project, mrIid) + '/discussions', 'POST',
      { position: input.position, body: renderNote(input.body, this.secrets) });
  }
  async resolveMergeRequestDiscussion(project: number, iid: number, discussionId: string) {
    await this.request(this.mrPath(project, iid) + '/discussions/' + encodeURIComponent(discussionId), 'PUT', { resolved: true });
  }
  listMergeRequestCommits(project: number, mrIid: number) {
    return this.pages<{ id: string; short_id?: string; title: string; message?: string }>(this.mrPath(project, mrIid) + '/commits');
  }
  getMergeRequestVersions(project: number, mrIid: number) {
    return this.pages<{ id: number; head_commit_sha: string; base_commit_sha: string; start_commit_sha: string }>(
      this.mrPath(project, mrIid) + '/versions');
  }
  async getMergeRequestApprovals(project: number, mrIid: number) {
    try {
      return await this.json<{ approved?: boolean; approvals_left?: number; approved_by?: { user: { id: number; username: string; bot?: boolean } }[] }>(
        this.mrPath(project, mrIid) + '/approvals');
    } catch (error) {
      if (error instanceof GitLabError && [403, 404].includes(error.status)) return null;
      throw error;
    }
  }
  async listProjectBranches(project: number, limit = 20) {
    const perPage = Math.min(100, Math.max(0, Math.trunc(limit)));
    if (!perPage) return [];
    const branches = await this.json<{ name: string; default?: boolean; protected?: boolean }[]>(this.project(project) + '/repository/branches?per_page=' + perPage);
    return branches.slice(0, perPage);
  }
  async mergeMergeRequest(project: number, mrIid: number, options?: string | {
    sha?: string; squash?: boolean; should_remove_source_branch?: boolean; squash_commit_message?: string;
  }) {
    const body = typeof options === 'string' ? { sha: options } : { ...options,
      squash_commit_message: options?.squash_commit_message && redactGitUrl(options.squash_commit_message, this.secrets) };
    try {
      return await this.json<{ state: string; merge_commit_sha: string | null; squash_commit_sha?: string | null; sha: string }>(this.mrPath(project, mrIid) + '/merge', 'PUT', body);
    } catch (error) {
      if (error instanceof GitLabError && [403, 405].includes(error.status))
        throw Error('GitLab 未允许本次合并，请检查合并条件和 Bot 的合并权限，或由负责人人工合并。', { cause: error });
      throw error;
    }
  }
  listOpenMergeRequestsByBranch(project: number, sourceBranch: string) {
    return this.pages<MergeRequest>(this.project(project) + '/merge_requests', {
      scope: 'all', state: 'opened', source_branch: sourceBranch,
    });
  }
  listMergeRequestDiffs(project: number, mrIid: number) {
    return this.pages<{ old_path: string; new_path: string; diff: string }>(this.mrPath(project, mrIid) + '/diffs');
  }
  listMergeRequestDiscussions(project: number, mrIid: number) {
    return this.pages<MergeRequestDiscussion>(this.mrPath(project, mrIid) + '/discussions');
  }
  private discussionNotes(project: number, mrIid: number, discussionId: string) {
    return this.mrPath(project, mrIid) + '/discussions/' + encodeURIComponent(discussionId) + '/notes';
  }
  private createNote(path: string, body: string) {
    return this.json<{ id: number }>(path, 'POST', { body: renderNote(body, this.secrets) });
  }
  private async updateNote(path: string, noteId: number, body: string) {
    await this.request(path + '/' + noteId, 'PUT', { body: renderNote(body, this.secrets) });
  }
  createMergeRequestNote(project: number, mrIid: number, body: string) {
    return this.createNote(this.mrPath(project, mrIid) + '/notes', body);
  }
  getMergeRequestNote(project: number, mrIid: number, noteId: number) {
    return this.json<MergeRequestNote>(this.mrPath(project, mrIid) + '/notes/' + noteId);
  }
  updateMergeRequestNote(project: number, mrIid: number, noteId: number, body: string) {
    return this.updateNote(this.mrPath(project, mrIid) + '/notes', noteId, body);
  }
  createMergeRequestDiscussionNote(project: number, mrIid: number, discussionId: string, body: string) {
    return this.createNote(this.discussionNotes(project, mrIid, discussionId), body);
  }
  updateMergeRequestDiscussionNote(project: number, mrIid: number, discussionId: string, noteId: number, body: string) {
    return this.updateNote(this.discussionNotes(project, mrIid, discussionId), noteId, body);
  }
  async createCommitComment(project: number, sha: string, note: string) {
    await this.request(this.project(project) + '/repository/commits/' + encodeURIComponent(sha) + '/comments',
      'POST', { note: renderNote(note, this.secrets) });
  }
  createIssue(project: number, input: { title: string; description: string; labels?: readonly string[] }) {
    return this.json<Issue & { web_url: string }>(this.project(project) + '/issues', 'POST', {
      title: renderNote(input.title, this.secrets), description: renderNote(input.description, this.secrets),
      labels: input.labels?.join(','),
    });
  }
  async findFollowupIssue(project: number, marker: string) {
    const matches = await this.pages<Issue & { web_url: string }>(this.project(project) + '/issues', { scope: 'all', in: 'description', search: marker });
    return matches.find(issue => issue.description?.includes(marker) && this.isBotUser(issue.author?.id));
  }
  async createMergeRequest(
    p: number,
    input: { source_branch: string; target_branch: string; title: string; description: string; assignee_ids?: number[] },
  ) {
    const { source_branch, target_branch, title, description } = input;
    const resource = this.project(p) + '/merge_requests';
    try {
      return await this.json<MergeRequest>(resource, 'POST', {
        source_branch,
        target_branch,
        title: renderNote(title, this.secrets),
        description: renderNote(description, this.secrets),
        assignee_ids: input.assignee_ids,
      });
    } catch (error) {
      // GitLab may already have created the MR before the previous turn lost its response.
      if (!(error instanceof GitLabError) || ![400, 409].includes(error.status)) throw error;
      const matches = await this.pages<MergeRequest & { source_project_id: number }>(resource, {
        scope: 'all',
        state: 'opened',
        source_branch,
        target_branch,
      });
      const existing = matches.find(
        (m) =>
          m.source_project_id === p && m.source_branch === source_branch && m.target_branch === target_branch,
      );
      if (!existing) throw error;
      return existing;
    }
  }
  listPipelines(p: number, ref: string | number) {
    const path =
      typeof ref === 'number'
        ? '/merge_requests/' + ref + '/pipelines'
        : '/pipelines?ref=' + encodeURIComponent(ref);
    return this.json<Pipeline[]>(this.project(p) + path);
  }
  createPipeline(project: number, { ref, variables }: { ref: string; variables?: Record<string, string> }) {
    return this.json<Pipeline>(this.project(project) + '/pipeline', 'POST', {
      ref, variables: variables && Object.entries(variables).map(([key, value]) => ({ key, value })),
    });
  }
  listDeployments(project: number, options?: { environment?: string }) {
    const query = new URLSearchParams({ order_by: 'id', sort: 'desc' });
    if (options?.environment) query.set('environment', options.environment);
    return this.json<Deployment[]>(this.project(project) + '/deployments?' + query);
  }
  getDeployment(project: number, id: number) {
    return this.json<Deployment>(this.project(project) + '/deployments/' + id);
  }
  getPipeline(project: number, pipelineId: number) {
    return this.json<Pipeline>(this.project(project) + '/pipelines/' + pipelineId);
  }
  getPipelineJobs(p: number, id: number) {
    return this.pages<{ id: number; name: string; status: string }>(
      this.project(p) + '/pipelines/' + id + '/jobs',
    );
  }
  async getJobTrace(p: number, id: number, mr?: LiveMr) {
    if (mr) {
      if (![mr.target_project_id, mr.source_project_id].includes(p)) throw Error('Project is outside this MR');
      const job = await this.json<{ pipeline: Pipeline }>(this.project(p) + '/jobs/' + id);
      if (p !== mr.source_project_id || job.pipeline.ref !== mr.source_branch) {
        const pipelines = await this.listPipelines(mr.target_project_id, mr.iid);
        if (!pipelines.some(pipe => pipe.id === job.pipeline.id && (pipe.project_id ?? p) === p))
          throw Error('Job is outside this MR');
      }
    }
    return redactGitUrl(
      await (await this.request(this.project(p) + '/jobs/' + id + '/trace')).text(), this.secrets,
    ).slice(-16000);
  }
  buildAuthenticatedCloneUrl(httpUrl: string) {
    const url = new URL(httpUrl);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.origin !== new URL(this.config.gitlabBaseUrl).origin ||
      url.username ||
      url.password
    )
      throw Error('Unexpected GitLab clone origin');
    url.username = 'oauth2';
    url.password = this.config.gitlabToken;
    return url.href;
  }
}
