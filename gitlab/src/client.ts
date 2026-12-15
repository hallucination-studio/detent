import { z } from 'zod';
import { classificationSchema, type Classification } from '../../effects/src/index.js';
import { redactOutbound } from './projector.js';

export const overviewMarker = '<!-- detent:overview:v1 -->';
export const coarseLabels = ['bot::working', 'bot::waiting-approval', 'bot::deploying', 'bot::done', 'bot::blocked'] as const;
export type CoarseLabel = typeof coarseLabels[number];
const positive = z.int().positive();
const name = z.string().regex(/^(|[a-z][a-z0-9_-]{0,62})$/);
const reference = z.string().regex(/^[A-Za-z0-9_./#:-]{0,256}$/);
export const pipelineInputs = z.strictObject({
  purpose: z.enum(['default', 'verify', 'execute', 'reconcile', 'evolution_gate']),
  issue_ref: reference.optional(), unit_id: reference.optional(), grant_id: reference.optional(),
  resource_scope: z.string().regex(/^(|[a-z][a-z0-9_/-]{0,126})$/).optional(),
  change_digest: z.string().regex(/^(|[a-f0-9]{64})$/).optional(),
  mr_iid: z.int().nonnegative().optional(), service: name.optional(), target_env: name.optional(),
}).superRefine((input, ctx) => {
  const required = (keys: (keyof typeof input)[]) => {
    for (const key of keys) if (!input[key]) ctx.addIssue({ code: 'custom', message: 'Missing ' + key });
  };
  if (input.purpose === 'verify' || input.purpose === 'execute')
    required(['issue_ref', 'unit_id', 'resource_scope', 'change_digest']);
  if (input.purpose === 'execute') required(['grant_id']);
  if (input.purpose === 'evolution_gate') required(['mr_iid', 'change_digest']);
});
export type PipelineInputs = z.infer<typeof pipelineInputs>;

export interface GitLabOptions {
  baseUrl: string;
  botUserId: number;
  protectedDefaultBranch: string;
  collabToken: string;
  readToken: string;
  pipelineToken: string;
  projectClassifications?: Record<number, Classification>;
  fetch?: typeof fetch;
}
interface Issue { iid: number; confidential: boolean; labels: string[]; web_url: string }
interface Note { id: number; body: string; author: { id: number }; pinned?: boolean; resolvable?: boolean }
interface Discussion { id: string; notes: Note[] }
interface Pipeline { id: number; ref: string; status: string; web_url: string }
const segment = (value: string) => encodeURIComponent(z.string().regex(/^[\w-]+$/).parse(value));
const issuePath = (iid: number) => '/issues/' + positive.parse(iid);

export class GitLabClient {
  readonly #api: string;
  readonly #options: GitLabOptions;
  readonly protectedDefaultBranch: string;
  constructor(options: GitLabOptions) {
    this.#options = { ...options };
    this.#api = options.baseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4';
    this.protectedDefaultBranch = z.string().min(1).parse(options.protectedDefaultBranch);
    positive.parse(options.botUserId);
  }

  async #fetch(url: string, token: string, method: string, body?: unknown) {
    if (!token) throw Error('MISSING_GITLAB_CREDENTIAL');
    const response = await (this.#options.fetch ?? fetch)(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw Error('GITLAB_HTTP_' + response.status);
    return response;
  }
  async #request<T>(url: string, token: string, method: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(url, token, method, body);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  #project(id: number) { return this.#api + '/projects/' + positive.parse(id); }
  #read<T>(id: number, path: string) {
    return this.#request<T>(this.#project(id) + path, this.#options.readToken, 'GET');
  }
  #write<T>(id: number, path: string, method: 'POST' | 'PUT', data: object) {
    return this.#request<T>(this.#project(id) + path, this.#options.collabToken, method, data);
  }
  #clean(body: string) {
    const { readToken, pipelineToken, collabToken } = this.#options;
    return redactOutbound(body, [readToken, pipelineToken, collabToken]);
  }

  async checkSpeakerAccess(projectId: number, speakerId: number, minAccessLevel = 20) {
    try {
      const member = await this.#read<{ id: number; access_level: number; state: string; expires_at?: string }>(
        projectId, '/members/all/' + positive.parse(speakerId));
      return member.id === speakerId && member.state === 'active' && Number.isInteger(member.access_level) &&
        member.access_level >= positive.parse(minAccessLevel) && (!member.expires_at || Date.parse(member.expires_at) > Date.now());
    } catch { return false; }
  }

  getIssue(projectId: number, issueIid: number) { return this.#read<Issue>(projectId, issuePath(issueIid)); }
  getMergeRequest(projectId: number, mrIid: number) {
    return this.#read<{ iid: number; sha: string; state: string; target_branch: string }>(
      projectId, '/merge_requests/' + positive.parse(mrIid));
  }
  getPipeline(projectId: number, pipelineId: number) {
    return this.#read<Pipeline>(projectId, '/pipelines/' + positive.parse(pipelineId));
  }
  async getJobArtifact(projectId: number, jobId: number, path: string) {
    const parts = path.split('/');
    if (parts.some(p => !p || p === '.' || p === '..')) throw Error('INVALID_ARTIFACT_PATH');
    const url = this.#project(projectId) + '/jobs/' + positive.parse(jobId) + '/artifacts/' +
      parts.map(encodeURIComponent).join('/');
    return (await this.#fetch(url, this.#options.readToken, 'GET')).arrayBuffer();
  }
  async resolveIssueAudience(projectId: number, issueIid: number): Promise<Classification> {
    try {
      const [project, issue] = await Promise.all([
        this.#read<{ visibility: string }>(projectId, ''), this.getIssue(projectId, issueIid),
      ]);
      if (typeof issue.confidential !== 'boolean' || issue.iid !== issueIid) return 'public';
      const audience = project.visibility === 'private' ? (issue.confidential ? 'restricted' : 'confidential')
        : project.visibility === 'internal' ? 'internal' : 'public';
      const cap = classificationSchema.parse(this.#options.projectClassifications?.[projectId] ?? audience);
      const levels = classificationSchema.options;
      return levels[Math.min(levels.indexOf(cap), levels.indexOf(audience))];
    } catch { return 'public'; }
  }

  async probeCapabilities(projectId: number) {
    const probe = <T>(path: string) => this.#read<T>(projectId, path).catch(() => undefined);
    const [environments, rules, branch, issues] = await Promise.all([
      probe<unknown[]>('/protected_environments'), probe<unknown[]>('/approval_rules'),
      probe<{ code_owner_approval_required?: boolean }>('/protected_branches/' + encodeURIComponent(this.protectedDefaultBranch)),
      probe<Issue[]>('/issues?per_page=1'),
    ]);
    const iid = issues?.[0]?.iid;
    const threads = positive.safeParse(iid).success ? await probe<Discussion[]>(issuePath(iid!) + '/discussions') : undefined;
    const notes = Array.isArray(threads) ? threads.flatMap(d => d.notes ?? []) : [];
    return {
      protectedEnvironments: Array.isArray(environments), multiApproverRules: Array.isArray(rules),
      codeowners: typeof branch?.code_owner_approval_required === 'boolean',
      pinnableNotes: notes.some(n => typeof n.pinned === 'boolean'),
      resolvableDiscussions: notes.some(n => n.resolvable === true),
    };
  }

  async getBotOverviewNote(projectId: number, issueIid: number) {
    const path = issuePath(issueIid) + '/notes';
    for (let page = 1; ; page++) {
      const notes = await this.#read<Note[]>(projectId, path + '?per_page=100&sort=asc&page=' + page);
      const note = notes.find(n => n.author.id === this.#options.botUserId && n.body.startsWith(overviewMarker));
      if (note || notes.length < 100) return note;
    }
  }
  async upsertBotOverviewNote(projectId: number, issueIid: number, markdown: string,
    existing?: Pick<Note, 'id' | 'body'> | null): Promise<Pick<Note, 'id' | 'body'> & { author?: Note['author'] }> {
    const path = issuePath(issueIid) + '/notes';
    const body = this.#clean(markdown.startsWith(overviewMarker) ? markdown : overviewMarker + '\n' + markdown);
    const note = existing === undefined ? await this.getBotOverviewNote(projectId, issueIid) : existing;
    if (!note) return this.#write<Note>(projectId, path, 'POST', { body });
    if (note.body === body) return note;
    try {
      return await this.#write<Note>(projectId, path + '/' + positive.parse(note.id), 'PUT', { body });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'GITLAB_HTTP_404') throw error;
      const replacement = await this.getBotOverviewNote(projectId, issueIid);
      if (!replacement) return this.#write<Note>(projectId, path, 'POST', { body });
      return replacement.body === body ? replacement :
        this.#write<Note>(projectId, path + '/' + positive.parse(replacement.id), 'PUT', { body });
    }
  }
  createDiscussion(projectId: number, issueIid: number, body: string) {
    return this.#write<Discussion>(projectId, issuePath(issueIid) + '/discussions', 'POST', { body: this.#clean(body) });
  }
  async findBotDiscussion(projectId: number, issueIid: number, noteId: number) {
    const path = issuePath(issueIid) + '/discussions?per_page=100&page=';
    for (let page = 1; ; page++) {
      const threads = await this.#read<Discussion[]>(projectId, path + page);
      const thread = threads.find(t => t.notes[0]?.id === noteId && t.notes[0].author.id === this.#options.botUserId);
      if (thread || threads.length < 100) return thread?.id;
    }
  }
  replyDiscussion(projectId: number, issueIid: number, discussionId: string, body: string) {
    const path = issuePath(issueIid) + '/discussions/' + segment(discussionId) + '/notes';
    return this.#write<Note>(projectId, path, 'POST', { body: this.#clean(body) });
  }
  async resolveDiscussion(projectId: number, issueIid: number, discussionId: string) {
    // REST's thread-level PUT is MR-specific. Resolve Issue threads by their GitLab global ID.
    const path = issuePath(issueIid) + '/discussions/' + segment(discussionId);
    const thread = await this.#read<Discussion>(projectId, path);
    if (thread.id !== discussionId || thread.notes[0]?.author.id !== this.#options.botUserId)
      throw Error('DISCUSSION_CONTEXT_MISMATCH');
    if (!thread.notes.some(n => n.resolvable)) return false;
    const result = await this.#request<{ data?: { discussionToggleResolve?: { discussion?: { resolved: boolean } } } }>(
      this.#api.slice(0, -3) + '/graphql', this.#options.collabToken, 'POST', {
        query: 'mutation($id: DiscussionID!) { discussionToggleResolve(input: {id: $id, resolve: true}) { discussion { resolved } errors } }',
        variables: { id: 'gid://gitlab/Discussion/' + discussionId },
      });
    return result.data?.discussionToggleResolve?.discussion?.resolved === true;
  }
  addReaction(projectId: number, issueIid: number, name: string, noteId?: number) {
    const target = issuePath(issueIid) + (noteId === undefined ? '' : '/notes/' + positive.parse(noteId));
    return this.#write(projectId, target + '/award_emoji', 'POST', { name: segment(name) });
  }
  async setCoarseStateLabel(projectId: number, issueIid: number, label: CoarseLabel) {
    z.enum(coarseLabels).parse(label);
    const current = (await this.getIssue(projectId, issueIid)).labels.filter(s => s.startsWith('bot::'));
    if (current.length === 1 && current[0] === label) return;
    // GitLab's atomic label delta preserves the human description and concurrent non-bot labels.
    await this.#write(projectId, issuePath(issueIid), 'PUT', {
      add_labels: label, remove_labels: current.filter(s => s !== label && !s.includes(',')).join(','),
    });
  }
  async triggerProtectedPipeline(input: { projectId: number; ref: string; inputs: PipelineInputs }) {
    if (input.ref !== this.protectedDefaultBranch) throw Error('UNPROTECTED_REF_DENIED');
    const { projectId, ref, inputs } = z.strictObject({
      projectId: positive, ref: z.string(), inputs: pipelineInputs,
    }).parse(input);
    return this.#request<Pipeline>(this.#project(projectId) + '/pipeline', this.#options.pipelineToken, 'POST', { ref, inputs });
  }
}
