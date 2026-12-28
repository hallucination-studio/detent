import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { assemble, type OutboundPart } from './outbound.ts';

const levels = ['public', 'internal', 'confidential', 'restricted'] as const;
export type Classification = typeof levels[number];
export interface GitLabOptions {
  baseUrl: string;
  collabToken: string;
  readToken: string;
  projectClassifications?: Record<number, Classification>;
  fetch?: typeof fetch;
  readRetryDelaysMs?: readonly number[];
  internalNotesVerified?: boolean;
  secrets?: string[];
}

export interface Topic { kind: 'issue' | 'mr'; iid: number }
interface Item { project_id?: number; author?: { id: number }; title?: string; description?: string }
interface Issue extends Item { iid: number; confidential: boolean; labels: string[]; web_url: string }
interface MergeRequest extends Item {
  iid: number; sha: string; state: string; target_branch: string;
  source_branch?: string; source_project_id?: number; merge_commit_sha?: string | null;
  diff_refs?: { base_sha?: string; head_sha?: string } | null;
  head_pipeline?: { status?: string } | null;
  pipeline?: { status?: string } | null;
  changes_count?: string;
  changes?: { old_path?: string; new_path?: string; diff?: string }[];
  diff_stats?: { additions?: number; deletions?: number; files?: number };
  changed_paths?: string[];
  author?: { id: number; username?: string; bot?: boolean };
}
export interface MergeRequestApprovals {
  approved?: boolean;
  approved_by?: { user: { id: number; username?: string; bot?: boolean } }[];
}
export interface Note {
  created_at?: string; updated_at?: string;
  id: number; body: string; author: { id: number }; system?: boolean; internal?: boolean; confidential?: boolean;
  noteable_iid?: number; noteable_type?: string; project_id?: number; type?: string | null;
}
type Body = string | readonly OutboundPart[];
export class NotSent extends Error {}
const connectFailures = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']);
const transientCodes = new Set([...connectFailures, 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ECONNABORTED']);

export function gitlabTransientError() {
  return Object.assign(Error('GITLAB_TRANSIENT'), { code: 'GITLAB_TRANSIENT' as const });
}

export function isGitLabTransientError(error: unknown): boolean {
  if (error instanceof Error && (error.message === 'GITLAB_TRANSIENT' || error.message === 'GITLAB_CONNECT_FAILED' ||
      /^GITLAB_HTTP_(?:429|5\d\d)$/.test(error.message))) return true;
  const err = error as { name?: string; code?: string; cause?: { code?: string } } | null;
  return err?.code === 'GITLAB_TRANSIENT' || err?.name === 'TimeoutError' || err?.name === 'AbortError' ||
    transientCodes.has(err?.cause?.code ?? err?.code ?? '');
}

export type WriteAudience = { verified: true; level: Classification; internal: boolean } | { verified: false; reason: string };
export function internalNote(note: Pick<Note, 'internal' | 'confidential' | 'system'>) {
  if (note.internal === true || note.confidential === true) return true;
  if (note.internal === false || note.confidential === false) return false;
  throw Error('UNKNOWN_NOTE_VISIBILITY');
}
interface Account { id: number; state: string; bot?: boolean }
interface Discussion { id: string; individual_note?: boolean; notes: Note[] }

const positive = z.int().positive();
const shaPattern = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const projectSlug = z.string().min(1).max(256)
  .regex(/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/)
  .refine(value => !value.split('/').some(seg => seg === '.' || seg === '..'));
function projectSegment(projectId: number | string): string {
  if (typeof projectId === 'number') return String(positive.parse(projectId));
  return encodeURIComponent(projectSlug.parse(projectId));
}
function topicPath({ kind, iid }: Topic) {
  const resource = z.enum(['issue', 'mr']).parse(kind) === 'issue' ? '/issues/' : '/merge_requests/';
  return resource + positive.parse(iid);
}

export function isPermittedServiceOrigin(rawUrl: string): boolean {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password || /[?#\\\s\u0000-\u001f\u007f]/.test(rawUrl)) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname;
  if (['127.0.0.1', 'localhost', '[::1]'].includes(host) ||
    /^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(host)) return true;
  const configured = process.env.GITLAB_BASE_URL?.trim();
  return !!configured && URL.parse(configured)?.hostname === host;
}

export class GitLabClient {
  readonly baseUrl: string;
  readonly #api: string;
  readonly #options: GitLabOptions;

  constructor(options: GitLabOptions) {
    if (!isPermittedServiceOrigin(options.baseUrl)) throw Error('INVALID_GITLAB_ROOT');
    this.#options = { ...options };
    this.baseUrl = options.baseUrl.replace(/\/(?:api\/v4\/?)?$/, '');
    this.#api = this.baseUrl + '/api/v4/';
  }

  async #send(url: string, method: string, token: string, timeoutMs: number, body?: string) {
    const { fetch: send = fetch } = this.#options;
    const response = await send(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' }, body,
    }).catch(error => {
      if (connectFailures.has(error?.cause?.code ?? error?.code)) throw new NotSent('GITLAB_CONNECT_FAILED');
      throw error;
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => console.warn('GITLAB_RESPONSE_CANCEL_FAILED'));
      const code = 'GITLAB_HTTP_' + response.status;
      if (response.status === 401 || response.status === 403) throw new NotSent(code);
      throw Error(code);
    }
    return response;
  }

  async #get<T>(url: string, timeoutMs = 10_000): Promise<T> {
    const { readToken, readRetryDelaysMs = [200, 600] } = this.#options;
    if (!readToken?.trim()) throw new NotSent('MISSING_GITLAB_CREDENTIAL');
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.#send(url, 'GET', readToken, timeoutMs);
        return await response.json() as T;
      } catch (error) {
        if (attempt >= readRetryDelaysMs.length || !isGitLabTransientError(error)) throw error;
        await delay(readRetryDelaysMs[attempt]);
      }
    }
  }

  async #request<T>(projectId: number | string, path: string, content?: Body | { resolved: boolean } | { json: Record<string, unknown> },
    internal = false, method = 'POST', issue?: { title: string; confidential?: boolean }): Promise<T> {
    const url = this.#api + 'projects/' + projectSegment(projectId) + path;
    if (content === undefined) return this.#get<T>(url);
    const { readToken, collabToken } = this.#options;
    if (!collabToken?.trim()) throw new NotSent('MISSING_GITLAB_CREDENTIAL');
    let body: string;
    const resolving = typeof content === 'object' && 'resolved' in content;
    const rawJson = typeof content === 'object' && 'json' in content;
    if (resolving) body = JSON.stringify({ resolved: z.boolean().parse(content.resolved) });
    else if (rawJson) {
      const secrets = [readToken, collabToken, ...this.#options.secrets ?? []];
      const serialized = JSON.stringify(content.json);
      if (secrets.some(s => s && serialized.includes(s))) throw new NotSent('UNSAFE_REPLY');
      body = serialized;
    } else {
      try {
        const secrets = [readToken, collabToken, ...this.#options.secrets ?? []];
        const safe = assemble(content, secrets);
        body = JSON.stringify(issue ? { title: assemble(issue.title, secrets), description: safe,
          confidential: issue.confidential } : { body: safe, ...(internal && { internal: true }) });
      } catch { throw new NotSent('UNSAFE_REPLY'); }
    }
    const response = await this.#send(url, method, collabToken, 10_000, body);
    if (resolving) return await response.body?.cancel() as T;
    return await response.json() as T;
  }

  createIssue(projectId: number, input: { title: string; description: Body; confidential?: boolean }): Promise<Issue> {
    return this.#request<Issue>(projectId, '/issues', input.description, false, 'POST', input);
  }
  async getProject(projectId: number | string) {
    const project = z.object({
      id: positive, path_with_namespace: projectSlug,
      http_url_to_repo: z.string().optional(), default_branch: z.string().nullable().optional(),
    }).parse(await this.#request(projectId, ''));
    if (String(project.id) !== String(projectId) && project.path_with_namespace !== projectId)
      throw Error('PROJECT_CHANGED');
    return project;
  }
  getIssue(projectId: number, iid: number) {
    return this.#request<Issue>(projectId, topicPath({ kind: 'issue', iid }));
  }
  async updateIssueLabels(projectId: number, iid: number, labels: readonly string[]): Promise<Issue> {
    const safeLabels = labels.map(label => {
      if (typeof label !== 'string' || !label.trim() || /[\r\n\0,]/.test(label)) throw new NotSent('INVALID_LABEL');
      return label.trim();
    });
    return this.#request<Issue>(projectId, topicPath({ kind: 'issue', iid }), { json: { labels: safeLabels.join(',') } }, false, 'PUT');
  }
  getMergeRequest(projectId: number, iid: number) {
    return this.#request<MergeRequest>(projectId, topicPath({ kind: 'mr', iid }));
  }
  getMergeRequestApprovals(projectId: number | string, iid: number): Promise<MergeRequestApprovals> {
    return this.#request<MergeRequestApprovals>(projectId, topicPath({ kind: 'mr', iid }) + '/approvals');
  }
  async listMergedMergeRequestsForCommit(projectId: number | string, sha: string): Promise<MergeRequest[]> {
    const commitSha = shaPattern.parse(sha);
    const mrs = await this.#request<MergeRequest[]>(projectId, '/repository/commits/' + commitSha + '/merge_requests');
    return mrs.filter(mr => mr.state === 'merged');
  }
  listOpenMergeRequestsForBranch(projectId: number, sourceBranch: string) {
    return this.#request<MergeRequest[]>(projectId, '/merge_requests?state=opened&source_branch=' +
      encodeURIComponent(sourceBranch) + '&per_page=5');
  }
  getNote(projectId: number, topic: Topic, id: number) {
    return this.#request<Note>(projectId, topicPath(topic) + '/notes/' + positive.parse(id));
  }
  listNotes(projectId: number, topic: Topic, page = 1) {
    return this.#request<Note[]>(projectId, topicPath(topic) + '/notes?per_page=100&page=' + positive.parse(page));
  }
  getDiscussion(projectId: number, topic: Topic, discussionId: string) {
    return this.#request<Discussion>(projectId, topicPath(topic) + '/discussions/' + z.string().regex(/^[\w-]+$/).parse(discussionId));
  }
  async resolveDiscussion(projectId: number, topic: Topic, discussionId: string, resolved = true): Promise<void> {
    if (!discussionId || discussionId === '.' || discussionId === '..') throw Error('INVALID_DISCUSSION');
    await this.#request<void>(projectId, topicPath(topic) + '/discussions/' + encodeURIComponent(discussionId),
      { resolved }, false, 'PUT');
  }
  updateNote(projectId: number, topic: Topic, id: number, body: Body, internal = false, discussionId?: string) {
    const thread = discussionId ? '/discussions/' + z.string().regex(/^[\w-]+$/).parse(discussionId) : '';
    return this.#request<Note>(projectId, topicPath(topic) + thread + '/notes/' + positive.parse(id), body, internal, 'PUT');
  }
  createNote(projectId: number, topic: Topic, body: Body, internal = false) {
    return this.#request<Note>(projectId, topicPath(topic) + '/notes', body, internal);
  }
  createDiscussion(projectId: number, topic: Topic, body: Body, internal = false) {
    return this.#request<Discussion>(projectId, topicPath(topic) + '/discussions', body, internal);
  }
  listDiscussions(projectId: number, topic: Topic, page = 1) {
    return this.#request<Discussion[]>(projectId, topicPath(topic) + '/discussions?per_page=100&page=' + positive.parse(page));
  }
  replyDiscussion(projectId: number, topic: Topic, discussionId: string, body: Body, internal = false) {
    const id = z.string().regex(/^[\w-]+$/).parse(discussionId);
    return this.#request<Note>(projectId, topicPath(topic) + '/discussions/' + id + '/notes', body, internal);
  }

  async #activeMember(projectId: number | string, speakerId: number, minAccessLevel: number) {
    const member = await this.#request<Account & { access_level: number; expires_at?: string | null }>(
      projectId, '/members/all/' + positive.parse(speakerId));
    const expires = member.expires_at;
    if (member.id === speakerId && member.state === 'active' && Number.isInteger(member.access_level) &&
        member.access_level >= positive.parse(minAccessLevel) &&
        (expires === undefined || expires === null || Date.parse(expires) > Date.now())) return member;
  }

  async checkSpeakerAccess(projectId: number | string, speakerId: number, minAccessLevel = 20,
    opts?: { throwOnTransient?: boolean }) {
    try {
      return !!await this.#activeMember(projectId, speakerId, minAccessLevel);
    } catch (error) {
      if (opts?.throwOnTransient && isGitLabTransientError(error)) throw gitlabTransientError();
      return false;
    }
  }

  async humanMember(projectId: number | string, speakerId: number, minAccessLevel = 40) {
    z.int().min(30).max(50).parse(minAccessLevel);
    try {
      const member = await this.#activeMember(projectId, speakerId, minAccessLevel);
      if (!member) return false;
      if (member.bot !== undefined) return member.bot === false;
      const account = await this.#get<Account>(this.#api + 'users/' + member.id, 5000);
      return account.id === speakerId && account.state === 'active' && account.bot === false;
    } catch (error) {
      if (isGitLabTransientError(error)) throw gitlabTransientError();
      return false;
    }
  }

  async resolveWriteAudience(projectId: number, topic: Topic, options: {
    internal?: boolean; discussionId?: string; sourceNoteId?: number; speakerId?: number;
    internalCardOrigin?: { discussionId?: string; speakerId: number };
  } = {}): Promise<WriteAudience> {
    try {
      const [project, item] = await Promise.all([
        this.#request<{ id: number; visibility: string }>(projectId, ''),
        this.#request<{ iid: number; confidential?: boolean; project_id?: number }>(projectId, topicPath(topic)),
      ]);
      if (project.id !== projectId || item.iid !== topic.iid || (item.project_id != null && item.project_id !== projectId)
        || !['private', 'internal', 'public'].includes(project.visibility)
        || topic.kind === 'issue' && typeof item.confidential !== 'boolean') throw Error('UNKNOWN_TOPIC');
      const internal = options.internal === true;
      if (internal && (!this.#options.internalNotesVerified || !options.sourceNoteId))
        return { verified: false, reason: 'INTERNAL_NOT_VERIFIED' };
      let notes: Note[] = [];
      if (options.discussionId) {
        const discussion = await this.getDiscussion(projectId, topic, options.discussionId);
        if (discussion.id !== options.discussionId || !discussion.notes.length ||
            discussion.notes.some(n => internalNote(n) !== internal)) throw Error('THREAD_MISMATCH');
        notes = discussion.notes;
        // A new internal approval discussion and the originating human note are distinct.
        // Ordinary decisions still require the source to belong to the decision thread.
        if (options.internalCardOrigin) {
          if (!internal || !options.sourceNoteId || options.speakerId !== undefined) throw Error('SOURCE_MISMATCH');
          const origin = options.internalCardOrigin;
          if (origin.discussionId) {
            const original = await this.getDiscussion(projectId, topic, origin.discussionId);
            if (original.id !== origin.discussionId || original.notes.some(n => !internalNote(n))) throw Error('THREAD_MISMATCH');
            notes = original.notes;
          } else notes = [await this.getNote(projectId, topic, options.sourceNoteId)];
        }
      } else if (options.sourceNoteId) notes = [await this.getNote(projectId, topic, options.sourceNoteId)];
      if (options.sourceNoteId) {
        const source = notes.find(n => n.id === options.sourceNoteId);
        if (!source || source.system !== false || internalNote(source) !== internal ||
            internal && source.internal !== true && source.confidential !== true ||
            options.speakerId !== undefined && source.author.id !== options.speakerId ||
            options.internalCardOrigin && source.author.id !== options.internalCardOrigin.speakerId ||
            source.noteable_iid !== undefined && source.noteable_iid !== topic.iid ||
            source.project_id !== undefined && source.project_id !== projectId ||
            source.noteable_type !== undefined && source.noteable_type !== (topic.kind === 'issue' ? 'Issue' : 'MergeRequest'))
          throw Error('SOURCE_MISMATCH');
      }
      const audience = project.visibility === 'private'
        ? (topic.kind === 'issue' && item.confidential ? 'restricted' : 'confidential')
        : project.visibility === 'internal' ? 'internal' : 'public';
      const cap = this.#options.projectClassifications?.[projectId] ?? audience;
      const level = levels[Math.min(levels.indexOf(cap), levels.indexOf(audience))];
      if (!level) throw Error('UNKNOWN_CLASSIFICATION');
      return { verified: true, level, internal };
    } catch (error) {
      return { verified: false, reason: isGitLabTransientError(error) ? 'GITLAB_TRANSIENT' : 'AUDIENCE_UNKNOWN' };
    }
  }
}
