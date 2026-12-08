import { gitlabApiResource, isManagedHookWrite, manualGitLabWrite } from './api-path.js';
import { protectedRepositoryPath } from '../workspace/hub-paths.js';
import { DETENT_WEBHOOK_EVENTS } from './webhook.js';
import { renderNote } from './note-streamer.js';
import { configuredSecrets, formatHttpError, logError, redactGitUrl, scrubJson } from './redact.js';
import type { AppConfig } from '../config.js';
import type { GitLabUser, SessionStatus } from '../types.js';

interface Project {
  forked_from_project?: { id: number };
  id: number;
  web_url?: string;
  path_with_namespace: string;
  http_url_to_repo: string;
  default_branch: string;
}
type DirectoryUser = { id: number; username: string; bot?: boolean; public_email?: string; commit_email?: string; email?: string };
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
  internal?: boolean;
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
  assignees?: GitLabUser[];
}
export type LiveMr = Awaited<ReturnType<GitLabClient['getMergeRequest']>>;
interface Pipeline {
  iid?: number;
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
  mode?: string;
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
async function apiResponseText(response: Response, limit: number, snippet = false) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      if (!snippet) throw Error('GitLab 响应超过 1 MiB，请缩小查询范围或分页');
      chunks.push(value.subarray(0, limit - (size - value.length)));
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function redactApiField(key: string, value: unknown) {
  if (key.toLowerCase() === 'value' || /token|passw(?:or)?d|secret|credentials|authorization|custom_headers/i.test(key) ||
      /(?:api|private|access)[_-]?key/i.test(key)) return '***';
  if (typeof value === 'string' && /webhook/i.test(key) && /^https?:/i.test(value)) return '***';
  return value;
}

function apiRoute(path: string, body?: unknown) {
  const resource = decodeURI(gitlabApiResource(path, body).split('?')[0]).replace(/\.json$/, '');
  const [, kind, ref, ...encoded] = resource.split('/');
  // Preserve namespace and file identifiers. Policy checks see the same route segments as GitLab.
  const parts = encoded.flatMap(part => part.split(/%2f/i));
  return { resource, kind, ref, parts };
}

function projectReadLevel(parts: string[], hub: boolean) {
  const ordinary = !parts.length || /^(issues|merge_requests|repository|milestones|pipelines|jobs|releases|labels)$/.test(parts[0]);
  let level = ordinary ? 20 : 40;
  const [endpoint, item, sub] = parts;
  const basic = ['users', 'events', 'forks', 'badges', 'members'];
  const developer = ['protected_branches', 'protected_tags', 'environments', 'deployments', 'approvals', 'approval_rules'];
  const detail = parts.length === 1 || parts.length === 2 && /^\d+$/.test(item);
  if (basic.includes(endpoint) && (detail || endpoint === 'members' && item === 'all' &&
      (parts.length === 2 || parts.length === 3 && /^\d+$/.test(sub)))) level = 20;
  if (developer.includes(endpoint) && (detail || ['protected_branches', 'protected_tags'].includes(endpoint) && parts.length === 2))
    level = 30;
  if (parts.some(part => ['hooks', 'integrations', 'services', 'variables', 'access_tokens', 'deploy_tokens', 'deploy_keys',
    'runners', 'remote_mirrors', 'export'].includes(part))) level = 40;
  if (endpoint === 'repository' && item === 'files') {
    const file = parts.slice(2).join('/');
    if ([file, file + '.json'].some(name => protectedRepositoryPath(name, hub))) level = 40;
  }
  return level;
}

export class GitLabClient {
  private readonly secrets: string[];
  private identity?: GitLabUser;
  private readonly reads = new Map<string, { until: number; result: Promise<unknown> }>();
  private availableReads = 5;
  private readonly queue = new Set<() => void>();
  constructor(
    private config: AppConfig,
    private http: typeof fetch = fetch,
  ) { this.secrets = configuredSecrets(config); }
  private async read<T>(path: string, consume: (response: Response) => Promise<T>,
    options: { signal?: AbortSignal; generic?: boolean; optional?: boolean } = {}) {
    const timeout = AbortSignal.timeout(30000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    signal.throwIfAborted();
    if (this.availableReads > 0) this.availableReads--;
    else await new Promise<void>((resolve, reject) => {
      const grant = () => { signal.removeEventListener('abort', abort); resolve(); };
      const abort = () => { this.queue.delete(grant); reject(signal.reason); };
      this.queue.add(grant);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await consume(await this.request(path, 'GET', undefined, options.generic, signal, options.optional));
    } finally {
      const next = this.queue.values().next().value;
      if (next) { this.queue.delete(next); next(); }
      else this.availableReads++;
    }
  }
  private sharedRead<T>(path: string, read: () => Promise<T>, ttl = 0): Promise<T> {
    const existing = this.reads.get(path);
    if (existing && existing.until > Date.now()) return existing.result as Promise<T>;
    const result = read();
    const entry = { until: Infinity, result };
    if (this.reads.size >= 256) this.reads.delete(this.reads.keys().next().value!);
    this.reads.set(path, entry);
    const forget = () => { if (this.reads.get(path) === entry) this.reads.delete(path); };
    result.then(() => { if (ttl) entry.until = Date.now() + ttl; else forget(); }, forget);
    return result;
  }
  private async request(path: string, method = 'GET', body?: unknown, generic = false, signal?: AbortSignal, optional = false) {
    if (method !== 'GET') this.reads.clear();
    const response = await this.http(this.config.gitlabBaseUrl.replace(/\/$/, '') + '/api/v4' + path, {
      method,
      headers: { 'PRIVATE-TOKEN': this.config.gitlabToken, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      body: JSON.stringify(body),
    }).finally(() => { if (method !== 'GET') this.reads.clear(); }).catch(error => {
      signal?.throwIfAborted();
      throw Error(logError('gitlab', error, this.secrets, method + ' ' + path));
    });
    if (optional && response.status === 404) {
      await response.body?.cancel();
      throw new GitLabError(404);
    }
    if (!response.ok) {
      const context = method + ' ' + path + ' HTTP ' + response.status;
      if (generic) {
        const raw = await apiResponseText(response, 4096, true);
        let detail = 'GitLab 返回非结构化错误';
        if (response.headers.get('content-type')?.includes('json')) {
          try {
            const json = JSON.parse(raw, redactApiField);
            detail = JSON.stringify(json?.message ?? json?.error ?? detail);
          } catch (error) {
            // The bounded preview can end mid-document. Never log an unparsed secret-bearing payload.
            logError('gitlab-error-json', error instanceof SyntaxError ? error.name : error, this.secrets);
          }
        }
        logError('gitlab', formatHttpError('GitLab', response.status, detail, this.secrets), this.secrets, method + ' ' + path.split('?')[0]);
        throw new GitLabError(response.status, formatHttpError('GitLab', response.status, detail, this.secrets));
      }
      const raw = await response.text().catch(error => {
        logError('gitlab', error, this.secrets, context);
        return '';
      });
      logError('gitlab', context, this.secrets, raw);
      throw new GitLabError(response.status, formatHttpError('GitLab', response.status, raw, this.secrets));
    }
    return response;
  }
  private async json<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
    if (method === 'GET') return this.read(path, response => response.json(), { signal });
    return (await this.request(path, method, body, false, signal)).json();
  }
  private optionalJson<T>(path: string, signal?: AbortSignal) {
    return onNotFound(this.read(path, response => response.json() as Promise<T>, { signal, optional: true }), null);
  }
  async apiScope(method: string, path: string, body: unknown, actors: readonly (number | null)[], executing: boolean, hub: number) {
    const { resource, kind, ref, parts } = apiRoute(path, body);
    const ids = actors.filter((id): id is number => id !== null);
    if (!ids.length || ids.length !== actors.length) throw Error('请由已验证身份的项目成员发起 GitLab 请求');
    const write = method !== 'GET';
    const target = ref && decodeURIComponent(ref);
    let project: number | undefined;
    let permitted: (id: number) => Promise<boolean>;
    if (kind === 'projects' && target) {
      project = /^\d+$/.test(target) ? Number(target) : (await this.getProject(target)).id;
      let level = projectReadLevel(parts, project === hub);
      if (write) level = executing ? 30 : 20;
      if (write && executing && manualGitLabWrite(method, path, body)) level = 40;
      permitted = id => this.hasApprovalPermission(project!, id, level);
    } else if ((kind === 'groups' && target) || (resource === '/projects' && method === 'POST' && body && typeof body === 'object' && 'namespace_id' in body)) {
      const group = target || String((body as { namespace_id: unknown }).namespace_id);
      const level = write || (parts.length > 0 && parts[0] !== 'projects') ? 40 : 20;
      permitted = async id => {
        const member = await this.optionalJson<{ access_level: number }>('/groups/' + encodeURIComponent(group) + '/members/all/' + id);
        return !!member && member.access_level >= level;
      };
    } else if (resource === '/user' && !write) {
      permitted = id => this.hasApprovalPermission(hub, id);
    } else {
      // Global routes have no project ACL. Only a verified GitLab administrator may delegate them.
      permitted = async id => (await this.json<{ is_admin?: boolean }>('/users/' + id)).is_admin === true;
    }
    if (!(await Promise.all([...new Set(ids)].map(permitted))).every(Boolean)) throw Error('发言人缺少此 GitLab 资源的访问权限');
    return { project, parts };
  }
  async api(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) {
    let resource = gitlabApiResource(path, body);
    if (method !== 'GET') {
      const publish = (key: string, value: unknown) => /(?:^|\[)(?:title|body|description|note|name|message|\w+_message)\]?$/.test(key) && typeof value === 'string'
        ? renderNote(value, this.secrets) : value;
      if (body !== undefined) body = JSON.parse(JSON.stringify(body), publish);
      if (resource.includes('?')) {
        const [pathname, query] = resource.split(/\?(.*)/s);
        const params = new URLSearchParams(query);
        const clean = new URLSearchParams();
        for (const [key, value] of params) clean.append(key, String(publish(key, value)));
        resource = pathname + '?' + clean;
      }
    }
    if (method === 'GET' && body !== undefined) throw Error('GET 请求不能携带 body');
    // A managed hook can receive the server secret only at the configured callback URL.
    if (isManagedHookWrite(method, resource, body)) {
      if (!this.config.detentPublicUrl || !this.config.gitlabWebhookSecret) throw Error('请配置服务端 Webhook 地址与密钥');
      const push = (body as { push_events?: unknown }).push_events;
      body = { ...DETENT_WEBHOOK_EVENTS, ...(typeof push === 'boolean' && { push_events: push }), url: this.config.detentPublicUrl + '/webhooks/gitlab', token: this.config.gitlabWebhookSecret,
        enable_ssl_verification: true };
    }
    if (method === 'GET') return this.read(resource, res => this.apiResult(res, method, resource), { generic: true });
    return this.apiResult(await this.request(resource, method, body, true), method, resource);
  }
  private async apiResult(response: Response, method: string, resource: string) {
    if (!response.body) return null;
    const mime = response.headers.get('content-type')?.split(';')[0].toLowerCase();
    if (mime && !mime.includes('json') && !mime.startsWith('text/')) {
      await response.body.cancel();
      throw Error('GitLab API 仅返回 JSON 或文本内容');
    }
    const raw = await apiResponseText(response, 1024 * 1024);
    if (!raw) return null;
    const scrub = (value: string) => redactGitUrl(value, this.secrets)
      .replace(/https?:\/\/hooks\.slack(?:-gov)?\.com\/services\/[^\s<>"']+/gi, '***')
      .replace(/https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s<>"']+/gi, '***')
      .replace(/https?:\/\/[^/\s]+\/webhookb?2?\/[^\s<>"']+/gi, '***');
    const route = decodeURIComponent(resource.split('?')[0]);
    const integration = /\/(?:integrations|services)(?:[/.]|$)/i.test(route);
    if (!mime?.includes('json')) {
      if (integration) throw Error('集成信息仅接受结构化元数据');
      return scrub(raw);
    }
    let data;
    try { data = JSON.parse(raw, redactApiField); }
    catch (error) { throw Error('GitLab 返回无效 JSON', { cause: error }); }
    if (integration) {
      const metadata = (row: Record<string, unknown>) => ({ id: row?.id, slug: row?.slug, active: row?.active });
      return scrubJson(Array.isArray(data) ? data.map(metadata) : metadata(data), scrub);
    }
    if (/\/hooks(?:\/\d+)?(?:\.json)?$/.test(route)) {
      const hook = (row: Record<string, unknown>) => {
        const managed = row?.url === this.config.detentPublicUrl + '/webhooks/gitlab';
        return { id: row?.id, url: managed ? row.url : '***', ...Object.fromEntries(Object.entries(row ?? {})
          .filter(([key, value]) => key.endsWith('_events') && typeof value === 'boolean')) };
      };
      return scrubJson(Array.isArray(data) ? data.map(hook) : hook(data), scrub);
    }
    if (method === 'GET' && route.replace(/\.json$/, '') === '/user') return scrubJson({ id: data.id, username: data.username, name: data.name }, scrub);
    return scrubJson(data, scrub);
  }
  private project(id: string | number) {
    return '/projects/' + encodeURIComponent(id);
  }
  getBotUser() {
    return this.json<GitLabUser>('/user');
  }
  async findHumanUser(username: string) {
    const users = await this.json<DirectoryUser[]>('/users?humans=true&active=true&username=' + encodeURIComponent(username));
    return users.find(user => user.username.toLowerCase() === username.toLowerCase());
  }
  async commitUsername(email: string) {
    const users = await this.json<DirectoryUser[]>('/users?humans=true&active=true&search=' + encodeURIComponent(email));
    const found = users.filter(u => !u.bot && !this.isBotUser(u.id, u.username) &&
      [u.email, u.public_email, u.commit_email].some(value => value?.toLowerCase() === email.toLowerCase()));
    return found.length === 1 ? found[0].username : undefined;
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
      const access = await this.getProjectMemberAccess(project, user, true);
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
  createIssueNote(p: number, i: number, body: string, signal?: AbortSignal) {
    return this.createNote(this.notes(p, i), body, signal);
  }
  getIssueNote(p: number, i: number, noteId: number) {
    return this.json<IssueNote>(this.notes(p, i) + '/' + noteId);
  }
  async awardIssueNoteEmoji(project: number, iid: number, noteId: number, name: string) {
    await this.request(this.notes(project, iid) + '/' + noteId + '/award_emoji', 'POST', { name });
  }
  async updateIssueNote(p: number, i: number, n: number, body: string, signal?: AbortSignal) {
    await this.updateNote(this.notes(p, i), n, body, signal);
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
  getProject(p: string | number, usage: 'live' | 'metadata' = 'live') {
    const path = this.project(p);
    // Clone destinations, default-branch guards and path-based authorization use live metadata.
    return this.sharedRead(usage + ':' + path, () => this.json<Project>(path), usage === 'metadata' ? 5000 : 0);
  }
  private async pages<T>(resource: string, params: Record<string, string> = {}, optional = false) {
    const rows: T[] = [];
    let page = '1';
    while (page) {
      const query = new URLSearchParams({ ...params, per_page: '100', page });
      await this.read(resource + '?' + query, async res => {
        rows.push(...await res.json() as T[]);
        page = res.headers.get('x-next-page') ?? '';
      }, { optional });
    }
    return rows;
  }
  async getProjectMemberAccess(project: number, user: number, live = false) {
    const path = this.project(project) + '/members/all/' + user;
    const read = () => this.optionalJson<{ access_level: number }>(path);
    const member = live ? await read() : await this.sharedRead(path, read, 5000);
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
  private async inspectTree(id: number, ref: string) {
    const deadline = AbortSignal.timeout(30000);
    const root: TreeEntry[] = [];
    let ci = false, rulesDir = false, ocr = false;
    const readPage = (dir: string, page: string, limit: number) => {
      const query = new URLSearchParams({ ref, per_page: String(limit), page, ...(dir && { path: dir }) });
      return this.read(this.project(id) + '/repository/tree?' + query, async res => ({
        entries: await res.json() as TreeEntry[], next: res.headers.get('x-next-page') ?? '',
      }), { optional: true, signal: deadline });
    };
    // GitLab sorts directories before files. CI and OCR entries can both fall beyond the displayed page.
    const scan = async (dir: '' | '.opencodereview') => {
      let page = '1';
      while (page) {
        const { entries, next } = await readPage(dir, page, 100);
        for (const entry of entries) {
          if (dir === '.opencodereview') ocr ||= entry.name === 'rule.json' && entry.type === 'blob';
          else {
            if (root.length < 40) root.push(entry);
            ci ||= entry.name === '.gitlab-ci.yml' && entry.type === 'blob';
            rulesDir ||= entry.name === '.opencodereview' && entry.type === 'tree';
          }
        }
        if (dir ? ocr : ci && rulesDir && root.length === 40) break;
        page = next;
      }
    };
    if (ref) await onNotFound(scan(''), null);
    const dirs = [...new Set(root.filter(entry => entry.type === 'tree' && !entry.name.startsWith('.')).map(entry => entry.name))].slice(0, 6);
    const firstPages = dirs.map(async dir => {
      const page = await onNotFound(readPage(dir, '1', 20), null);
      return (page?.entries ?? []).slice(0, 20).map(entry => ({ path: entry.path ?? dir + '/' + entry.name, type: entry.type }));
    });
    const [children] = await Promise.all([Promise.all(firstPages), rulesDir && onNotFound(scan('.opencodereview'), null)]);
    return { root, ci, ocr, shallow: children.flat().slice(0, 60) };
  }
  async inspectProject(ref: string | number, actors: readonly (number | null)[]) {
    const project = await this.getProject(ref, 'metadata');
    const { id, default_branch, path_with_namespace } = project;
    const hub = this.config.gitlabHubProjectId;
    const branch = this.config.gitlabHubDefaultBranch;
    const bot = this.getBotIdentity();
    if (!bot) throw Error('GitLab Bot 身份未就绪');
    if (!actors.length || actors.includes(null)) throw Error('请由已验证身份的项目成员发起盘点');
    const [levels] = await Promise.all([Promise.all([...new Set(actors)].map(actor => this.getProjectMemberAccess(id, actor!, true))),
      id === hub ? undefined : this.apiScope('GET', '/api/v4/projects/' + hub + '/repository/files', undefined, actors, false, hub)]);
    if (levels.some(level => (level ?? 0) < Math.max(20, this.config.gitlabMinAccessLevel))) throw Error('发言人缺少目标项目的接入盘点权限');
    const canReadHooks = levels.every(level => (level ?? 0) >= 40);
    const base = this.project(id);
    const page = async <T>(route: string, count: number) => {
      const separator = route.includes('?') ? '&' : '?';
      const rows = await this.json<T[]>(base + '/' + route + separator + 'per_page=' + count);
      return rows.slice(0, count);
    };
    const [access, branches, hooks, events, conventions, head, tags, releases, pipelines, mrs, tree] = await Promise.all([
      this.getProjectMemberAccess(id, bot.id), page<{ name: string; protected: boolean }>('repository/branches', 40),
      canReadHooks ? this.listProjectHooks(id).catch(error => {
        if (error instanceof GitLabError && error.status === 403) return null;
        throw error;
      }) : null,
      this.getRepositoryFile(hub, 'skills/triage/SKILL.md', branch), this.getRepositoryFile(hub, 'projects/' + path_with_namespace + '.md', branch),
      default_branch ? this.getBranch(id, default_branch) : null, page<Tag>('repository/tags', 5), page<Release>('releases', 5),
      page<Pipeline>('pipelines', 3), page<MergeRequest>('merge_requests?state=opened', 10),
      this.inspectTree(id, default_branch),
    ]);
    const text = (value: string | null | undefined, limit = 200) => typeof value !== 'string' ? undefined :
      redactGitUrl(value, this.secrets).slice(0, limit);
    return { id, project: text(path_with_namespace), defaultBranch: text(default_branch), bot: text(bot.username), accessLevel: access ?? 0,
      branches: branches.map(b => ({ name: text(b.name), protected: b.protected })),
      hooks: hooks?.filter(h => h.url === this.config.detentPublicUrl + '/webhooks/gitlab').slice(0, 10).map(h => ({
        ...h, url: text(h.url, 512),
      })) ?? null, hasCI: tree.ci, hasOcrRules: tree.ocr,
      triageInstructions: events === null ? null : text(events, 2000), conventions: conventions === null ? null : text(conventions, 2000),
      head: head ? { sha: text(head.commit.id), title: text(head.commit.title) } : null,
      tags: tags.map(t => ({ name: text(t.name), sha: text(t.commit.id) })),
      releases: releases.map(r => ({ tag: text(r.tag_name), name: text(r.name) })),
      pipelines: pipelines.map(p => ({ id: p.id, status: text(p.status), ref: text(p.ref), sha: text(p.sha) })),
      openMergeRequests: mrs.map(m => ({ iid: m.iid, title: text(m.title), source: text(m.source_branch), target: text(m.target_branch) })),
      rootEntries: tree.root.map(r => ({ name: text(r.name), type: r.type })),
      shallowEntries: tree.shallow.map(r => ({ path: text(r.path), type: r.type })) };
  }
  async readRepoFiles(project: string | number, ref: string | undefined, paths: readonly string[],
    actors: readonly (number | null)[], boundProject?: number, signal?: AbortSignal) {
    if (!paths.length || paths.length > 8 || paths.some(p => !p || p.length > 512 ||
        p.split('/').some(part => !part || part === '..' || part === '.'))) throw Error('须提供 1 至 8 个仓库内相对文件路径');
    const target = await this.getProject(project, 'metadata');
    if (boundProject !== undefined && target.id !== boundProject) throw Error('晋级工单仅可查询登记的来源仓库');
    const resources = paths.map(p => this.project(target.id) + '/repository/files/' + encodeURIComponent(p));
    const level = Math.max(...resources.map(resource =>
      projectReadLevel(apiRoute('/api/v4' + resource).parts, target.id === this.config.gitlabHubProjectId)));
    const ids = [...new Set(actors)];
    if (!ids.length || ids.includes(null)) throw Error('请由已验证身份的项目成员发起 GitLab 请求');
    if (!(await Promise.all(ids.map(id => this.hasApprovalPermission(target.id, id!, level)))).every(Boolean))
      throw Error('发言人缺少此 GitLab 资源的访问权限');
    const revision = encodeURIComponent(ref ?? target.default_branch ?? 'HEAD');
    return Promise.all(resources.map(async (resource, index) => {
      const path = redactGitUrl(paths[index], this.secrets);
      // Read one extra byte to distinguish exact-size files. Omit over-limit data before redaction
      // so a secret split at the byte boundary can never be published as a partial credential.
      const content = await onNotFound(this.read(resource + '/raw?ref=' + revision, res => apiResponseText(res, 4097, true),
        { signal, generic: true, optional: true }), null);
      if (content === null) return { path, status: 'not_found' };
      if (Buffer.byteLength(content) > 4096) return { path, status: 'too_large', truncated: true };
      if (content.includes('\0')) return { path, status: 'binary' };
      const clean = redactGitUrl(content, this.secrets);
      return Buffer.byteLength(clean) <= 4096 ? { path, status: 'ok', content: clean } : { path, status: 'too_large', truncated: true };
    }));
  }
  async listProjects(search = '', limit = 25) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('项目查询 limit 须为 1 至 100 的整数');
    const query = new URLSearchParams({ membership: 'true', simple: 'true', search_namespaces: 'true', search,
      page: '1', per_page: String(limit) });
    const projects = await this.json<Pick<Project, 'id' | 'path_with_namespace' | 'default_branch' | 'web_url'>[]>('/projects?' + query);
    return projects.slice(0, limit);
  }
  listRepositoryTree(project: number, dirPath: string, ref: string, recursive = false): Promise<TreeEntry[]> {
    return onNotFound(this.pages<TreeEntry>(this.project(project) + '/repository/tree', {
      path: dirPath, ref, ...(recursive && { recursive: 'true' }),
    }, true), []);
  }
  async getRepositoryFile(project: number, filePath: string, ref: string) {
    const path = this.project(project) + '/repository/files/' + encodeURIComponent(filePath);
    const resource = path + '?ref=' + encodeURIComponent(ref);
    const file = await this.sharedRead(resource, () => this.optionalJson<{ content: string }>(resource));
    return file && Buffer.from(file.content, 'base64').toString('utf8');
  }
  listTags(project: number, search?: string) {
    const query = new URLSearchParams({ per_page: '100' });
    if (search) query.set('search', search);
    return this.json<Tag[]>(this.project(project) + '/repository/tags?' + query);
  }
  getTag(project: number, tagName: string) {
    return this.optionalJson<Tag>(this.project(project) + '/repository/tags/' + encodeURIComponent(tagName));
  }
  getBranch(project: number, name: string, signal?: AbortSignal) {
    return this.optionalJson<{ protected: boolean; commit: { id: string; title?: string } }>(this.project(project) + '/repository/branches/' + encodeURIComponent(name), signal);
  }
  getCommit(project: number, sha: string) {
    const path = this.project(project) + '/repository/commits/' + encodeURIComponent(sha);
    return this.optionalJson<{ id: string; title: string }>(path);
  }
  listPipelinesBySha(project: number, sha: string, ref?: string, signal?: AbortSignal) {
    const params = new URLSearchParams({ sha, order_by: 'id', sort: 'desc', ...(ref && { ref }) });
    return this.json<Pipeline[]>(this.project(project) + '/pipelines?' + params, 'GET', undefined, signal);
  }
  createTag(project: number, input: { tag_name: string; ref: string; message?: string }) {
    return this.json<Tag>(this.project(project) + '/repository/tags', 'POST', {
      ...input, message: input.message && renderNote(input.message, this.secrets),
    });
  }
  getRelease(project: number, tag: string) {
    return this.optionalJson<Release>(this.project(project) + '/releases/' + encodeURIComponent(tag));
  }
  createRelease(project: number, input: { tag_name: string; name?: string; description?: string }) {
    return this.json<Release>(this.project(project) + '/releases', 'POST', {
      ...input, name: input.name && renderNote(input.name, this.secrets),
      description: input.description && renderNote(input.description, this.secrets),
    });
  }
  private mrPath(project: number, iid: number) {
    return this.project(project) + '/merge_requests/' + iid;
  }
  getMergeRequest(project: number, mrIid: number, signal?: AbortSignal) {
    return this.json<MergeRequest & {
      description: string | null; draft?: boolean; source_project_id: number; target_project_id: number;
      sha?: string; merge_user?: GitLabUser; author?: GitLabUser; assignees?: GitLabUser[]; has_conflicts?: boolean;
      labels?: string[]; merge_status?: string; merge_commit_sha?: string | null; squash_commit_sha?: string | null;
      diff_refs?: { base_sha: string; head_sha: string } | null;
      detailed_merge_status?: string; head_pipeline?: Pipeline | null; changes_count?: string;
    }>(this.mrPath(project, mrIid), 'GET', undefined, signal);
  }
  updateMergeRequest(project: number, mrIid: number, input: {
    title?: string; description?: string; add_labels?: string; remove_labels?: string; target_branch?: string;
  }, signal?: AbortSignal) {
    return this.json<MergeRequest>(this.mrPath(project, mrIid), 'PUT', { ...input,
      title: input.title && renderNote(input.title, this.secrets),
      description: input.description && renderNote(input.description, this.secrets) }, signal);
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
  async mergeMergeRequest(project: number, mrIid: number, options: string | {
    sha: string; squash?: boolean; should_remove_source_branch?: boolean; squash_commit_message?: string;
  }, signal?: AbortSignal) {
    const body = typeof options === 'string' ? { sha: options } : { ...options,
      squash_commit_message: options.squash_commit_message && redactGitUrl(options.squash_commit_message, this.secrets) };
    try {
      return await this.json<{ state: string; merge_commit_sha: string | null; squash_commit_sha?: string | null; sha: string }>(this.mrPath(project, mrIid) + '/merge', 'PUT', body, signal);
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
  listOpenMergeRequests(project: number, options?: { targetBranch?: string; labels?: string }) {
    return this.pages<MergeRequest & { labels: string[]; sha: string; author: GitLabUser }>(this.project(project) + '/merge_requests', {
      scope: 'all', state: 'opened', ...(options?.targetBranch && { target_branch: options.targetBranch }),
      ...(options?.labels && { labels: options.labels }),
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
  private createNote(path: string, body: string, signal?: AbortSignal) {
    return this.json<{ id: number }>(path, 'POST', { body: renderNote(body, this.secrets) }, signal);
  }
  private async updateNote(path: string, noteId: number, body: string, signal?: AbortSignal) {
    await this.request(path + '/' + noteId, 'PUT', { body: renderNote(body, this.secrets) }, false, signal);
  }
  createMergeRequestNote(project: number, mrIid: number, body: string, signal?: AbortSignal) {
    return this.createNote(this.mrPath(project, mrIid) + '/notes', body, signal);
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
  async createCommitComment(project: number, sha: string, note: string, signal?: AbortSignal) {
    await this.request(this.project(project) + '/repository/commits/' + encodeURIComponent(sha) + '/comments',
      'POST', { note: renderNote(note, this.secrets) }, false, signal);
  }
  async findOrCreateRoleIssue(project: number, role: string, key: string, title: string, description: string, previousIid = 0, signal?: AbortSignal) {
    const bot = this.getBotIdentity();
    if (!bot) throw Error('Bot 身份未就绪');
    const marker = '<!-- detent-source:' + key + ' -->';
    const open = await this.pages<Issue>(this.project(project) + '/issues', {
      scope: 'all', state: 'opened', search: marker, in: 'description',
    });
    const existing = open.find(i => i.iid > previousIid && i.author?.id === bot.id && i.description?.includes(marker));
    if (existing) {
      const live = await this.getIssue(project, existing.iid);
      if (live.state === 'opened' && live.author?.id === bot.id && live.description?.includes(marker)) return live;
    }
    return this.createIssue(project, { title, description: description + '\n\n' + marker,
      labels: ['role::' + role], assignee_ids: [bot.id] }, signal);
  }
  createIssue(project: number, input: { title: string; description: string; labels?: readonly string[]; assignee_ids?: number[] }, signal?: AbortSignal) {
    return this.json<Issue & { web_url: string }>(this.project(project) + '/issues', 'POST', {
      title: renderNote(input.title, this.secrets), description: renderNote(input.description, this.secrets),
      labels: input.labels?.join(','), assignee_ids: input.assignee_ids,
    }, signal);
  }
  async createMergeRequest(
    p: number,
    input: { source_branch: string; target_branch: string; title: string; description: string; assignee_ids?: number[]; labels?: string; issueBacklink?: string }, signal?: AbortSignal,
  ) {
    const { source_branch, target_branch, title, description } = input;
    const resource = this.project(p) + '/merge_requests';
    try {
      return await this.json<MergeRequest>(resource, 'POST', {
        source_branch,
        target_branch,
        title: renderNote(title, this.secrets),
        description: renderNote(description, this.secrets),
        assignee_ids: input.assignee_ids, labels: input.labels,
      }, signal);
    } catch (error) {
      // GitLab may already have created the MR before the previous turn lost its response.
      if (!(error instanceof GitLabError) || error.status !== 409 || !input.issueBacklink || !this.identity) throw error;
      const matches = await this.pages<MergeRequest & { source_project_id: number; author?: GitLabUser; description?: string }>(resource, {
        scope: 'all',
        state: 'opened',
        source_branch,
        target_branch,
      });
      const existing = matches.find(
        (m) =>
          m.source_project_id === p && m.source_branch === source_branch && m.target_branch === target_branch &&
          m.author?.id === this.identity?.id && m.description?.split('\n').includes(input.issueBacklink!),
      );
      if (!existing) throw error;
      return existing;
    }
  }
  listPipelines(p: number, ref?: string | number, scope?: 'tags') {
    const path =
      typeof ref === 'number'
        ? '/merge_requests/' + ref + '/pipelines'
        : ref === undefined ? '/pipelines?order_by=id&sort=desc&per_page=20'
          : '/pipelines?ref=' + encodeURIComponent(ref) + (scope ? '&scope=tags&order_by=id&sort=desc&per_page=1' : '');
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
      await this.read(this.project(p) + '/jobs/' + id + '/trace', res => res.text()), this.secrets,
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
