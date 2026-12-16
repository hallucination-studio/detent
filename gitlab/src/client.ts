import { z } from 'zod';
import { redactOutbound } from './redact.js';

const levels = ['public', 'internal', 'confidential', 'restricted'] as const;
export type Classification = typeof levels[number];
export interface GitLabOptions {
  baseUrl: string;
  collabToken: string;
  readToken: string;
  projectClassifications?: Record<number, Classification>;
  fetch?: typeof fetch;
}

export interface Topic { kind: 'issue' | 'mr'; iid: number }
interface Issue { iid: number; confidential: boolean; labels: string[]; web_url: string }
interface MergeRequest { iid: number; sha: string; state: string; target_branch: string }
interface Note { id: number; body: string; author: { id: number } }
interface Discussion { id: string; notes: Note[] }

const positive = z.int().positive();
function topicPath({ kind, iid }: Topic) {
  const resource = z.enum(['issue', 'mr']).parse(kind) === 'issue' ? '/issues/' : '/merge_requests/';
  return resource + positive.parse(iid);
}

export class GitLabClient {
  readonly #api: string;
  readonly #options: GitLabOptions;

  constructor(options: GitLabOptions) {
    this.#options = { ...options };
    this.#api = options.baseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects/';
  }

  async #request<T>(projectId: number, path: string, markdown?: string): Promise<T> {
    const { readToken, collabToken, fetch: send = fetch } = this.#options;
    const token = markdown === undefined ? readToken : collabToken;
    if (!token?.trim()) throw Error('MISSING_GITLAB_CREDENTIAL');
    const response = await send(this.#api + positive.parse(projectId) + path, {
      method: markdown === undefined ? 'GET' : 'POST',
      redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
      body: markdown === undefined ? undefined :
        JSON.stringify({ body: redactOutbound(markdown, [readToken, collabToken]) }),
    });
    if (!response.ok) throw Error('GITLAB_HTTP_' + response.status);
    return await response.json() as T;
  }

  getIssue(projectId: number, iid: number) {
    return this.#request<Issue>(projectId, topicPath({ kind: 'issue', iid }));
  }
  getMergeRequest(projectId: number, iid: number) {
    return this.#request<MergeRequest>(projectId, topicPath({ kind: 'mr', iid }));
  }
  createNote(projectId: number, topic: Topic, body: string) {
    return this.#request<Note>(projectId, topicPath(topic) + '/notes', body);
  }
  createDiscussion(projectId: number, topic: Topic, body: string) {
    return this.#request<Discussion>(projectId, topicPath(topic) + '/discussions', body);
  }
  replyDiscussion(projectId: number, topic: Topic, discussionId: string, body: string) {
    const id = z.string().regex(/^[\w-]+$/).parse(discussionId);
    return this.#request<Note>(projectId, topicPath(topic) + '/discussions/' + id + '/notes', body);
  }

  async checkSpeakerAccess(projectId: number, speakerId: number, minAccessLevel = 20) {
    try {
      const member = await this.#request<{ id: number; access_level: number; state: string; expires_at?: string | null }>(
        projectId, '/members/all/' + positive.parse(speakerId));
      return member.id === speakerId && member.state === 'active' && Number.isInteger(member.access_level) &&
        member.access_level >= positive.parse(minAccessLevel) &&
        (member.expires_at == null || Date.parse(member.expires_at) > Date.now());
    } catch { return false; }
  }

  // Only a ceiling for outbound content. Always check the speaker separately.
  async resolveAudience(projectId: number, topic: Topic): Promise<Classification> {
    try {
      const [project, item] = await Promise.all([
        this.#request<{ id: number; visibility: string }>(projectId, ''),
        this.#request<{ iid: number; confidential?: boolean }>(projectId, topicPath(topic)),
      ]);
      if (project.id !== projectId || item.iid !== topic.iid ||
          (topic.kind === 'issue' && typeof item.confidential !== 'boolean')) return 'public';
      const audience = project.visibility === 'private'
        ? (topic.kind === 'issue' && item.confidential ? 'restricted' : 'confidential')
        : project.visibility === 'internal' ? 'internal' : 'public';
      const cap = this.#options.projectClassifications?.[projectId] ?? audience;
      return levels[Math.min(levels.indexOf(cap), levels.indexOf(audience))] ?? 'public';
    } catch { return 'public'; }
  }
}
