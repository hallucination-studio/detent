import { createHash } from 'node:crypto';
import type { Binding } from './auth.js';
import { labelChange, plain, redact, type Label } from './issue-ux.js';

export interface Project {
  id: number;
  web_url: string;
  default_branch: string;
  path_with_namespace: string;
}
interface Issue {
  iid: number;
  title: string;
  description: string | null;
  web_url: string;
  labels: string[];
  confidential: boolean;
  author: { id: number };
  assignees: { id: number }[];
}
export interface Note {
  id: number;
  body: string;
  system: boolean;
  author: { id: number };
}
interface User {
  id: number;
  username: string;
  state: string;
  bot: boolean;
}
type Key = Pick<Binding, 'projectId' | 'issueIid'>;
export function issuePath(k: Key) {
  return `/projects/${k.projectId}/issues/${k.issueIid}`;
}
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
class ApiError extends Error {
  constructor(readonly status: number) {
    super(`GitLab HTTP ${status}`);
  }
}

export class GitLab {
  constructor(
    readonly base: URL,
    private token: string,
    readonly botId: number,
    private mrToken = token,
    private transport: typeof fetch = fetch,
    private readToken = token,
    private triggerToken?: string,
  ) {}
  private async fetch(path: string, method = 'GET', data?: unknown, proposal = false) {
    const url = new URL(this.base.href.replace(/\/$/, '') + '/api/v4' + path);
    if (url.origin !== this.base.origin || !path.startsWith('/')) throw new Error('invalid GitLab resource');
    const response = await this.transport(url, {
      method,
      headers: {
        'PRIVATE-TOKEN': proposal ? this.mrToken : method === 'GET' ? this.readToken : this.token,
        'Content-Type': 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!response.ok) throw new ApiError(response.status);
    return response;
  }
  async api<T>(path: string, method = 'GET', data?: unknown, proposal = false): Promise<T> {
    const response = await this.fetch(path, method, data, proposal);
    return response.status === 204 ? (undefined as T) : response.json();
  }
  async list<T>(path: string): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const response = await this.fetch(
        path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
      );
      const rows = (await response.json()) as T[];
      result.push(...rows);
      if (rows.length < 100 || response.headers.get('x-next-page') === '') return result;
    }
    throw new Error('GitLab collection too large');
  }
  project(id: number) {
    return this.api<Project>('/projects/' + id);
  }
  issue(k: Key) {
    return this.api<Issue>(issuePath(k));
  }
  user(id: number) {
    return this.api<User>('/users/' + id);
  }
  async permits(speaker: number, project: number, write = false): Promise<boolean> {
    try {
      const [user, member] = await Promise.all([
        this.user(speaker),
        this.api<{ access_level: number; state: string }>(`/projects/${project}/members/all/${speaker}`),
      ]);
      return (
        user.id === speaker &&
        user.state === 'active' &&
        user.bot === false &&
        member.state === 'active' &&
        member.access_level >= (write ? 30 : 20)
      );
    } catch {
      return false;
    }
  }
  async actorPermitted(actor: Binding, write = false) {
    if (actor.speakerId === 0)
      return !write && ['pipeline_event', 'verification_result', 'rollback_alert'].includes(actor.eventKind);
    return this.permits(actor.speakerId, actor.projectId, write);
  }
  async launchPipeline(repo: number, ref: string, inputs: Record<string, string | number>) {
    if (!this.triggerToken) throw Error('pipeline trigger unavailable');
    return this.api<{ id: number; web_url: string }>('/projects/' + repo + '/trigger/pipeline', 'POST', {
      token: this.triggerToken,
      ref,
      inputs,
    });
  }
  notes(key: Key) {
    return this.list<Note>(issuePath(key) + '/notes?order_by=created_at&sort=desc');
  }
  async putNote(key: Key, marker: string, body: string) {
    const tag = `<!-- detent:${sha256(marker)} -->`;
    const existing = (await this.notes(key)).find((n) => n.author.id === this.botId && n.body.endsWith(tag));
    const text = redact(body).replace(/^\s*\/(?=[a-z])/gim, '&#47;') + '\n\n' + tag;
    if (existing?.body === text) return existing.id;
    const path = issuePath(key) + '/notes';
    const note = await this.api<Note>(existing ? path + '/' + existing.id : path, existing ? 'PUT' : 'POST', {
      body: text,
    });
    return note.id;
  }
  async state(key: Key, label: Label) {
    const issue = await this.issue(key);
    await this.api(issuePath(key), 'PUT', labelChange(label, issue.labels));
  }
  async eyes(key: Key, noteId?: number) {
    const path = issuePath(key) + (noteId ? '/notes/' + noteId : '') + '/award_emoji';
    try {
      await this.api(path, 'POST', { name: 'eyes' });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
    }
  }
  async candidate(
    repo: number,
    source: string,
    path: string,
    content: string,
    title: string,
    track: 'sop' | 'skills',
  ) {
    const rule =
      track === 'sop' ? /^sop\/(?:[\w-]+\/)*[\w-]+\.sop\.yml$/ : /^skills\/(?:[\w-]+\/)*[\w-]+\.md$/;
    if (!rule.test(path) || content !== redact(content)) throw new Error('invalid proposal path or secret');
    const project = await this.project(repo);
    const branch = 'detent/' + track + '-' + sha256(JSON.stringify([source, path, content])).slice(0, 32);
    const root = `/projects/${repo}`;
    const file = root + '/repository/files/' + encodeURIComponent(path);
    const at = (ref: string) => file + '?ref=' + encodeURIComponent(ref);
    const matches = async () => {
      try {
        const result = await this.api<{ content_sha256: string }>(at(branch));
        if (result.content_sha256 !== sha256(content)) throw new Error('candidate branch drifted');
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return false;
        throw e;
      }
    };
    if (!(await matches())) {
      let action = 'update';
      try {
        await this.api(at(project.default_branch));
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        action = 'create';
      }
      try {
        await this.api(
          root + '/repository/commits',
          'POST',
          {
            branch,
            start_branch: project.default_branch,
            commit_message: plain(title) + '\n\n' + source,
            actions: [{ action, file_path: path, content }],
          },
          true,
        );
      } catch (e) {
        if (!(await matches())) throw e;
      }
    }
    // Reusing a deterministic branch must never attach unrelated changes to a proposal.
    const head = await this.api<{ commit: { id: string; parent_ids: string[] } }>(
      root + '/repository/branches/' + encodeURIComponent(branch),
    );
    const { id: revision, parent_ids: parents } = head.commit;
    if (!/^[a-f0-9]{40}$/.test(revision) || parents.length !== 1 || !/^[a-f0-9]{40}$/.test(parents[0]))
      throw Error('invalid candidate ancestry');
    const base = await this.api<{ id: string }>(
      root +
        '/repository/merge_base?' +
        new URLSearchParams([
          ['refs[]', parents[0]],
          ['refs[]', project.default_branch],
        ]),
    );
    if (base.id !== parents[0]) throw Error('candidate base outside protected branch');
    const tree = async (ref: string) =>
      new Map(
        (
          await this.list<{ path: string; type: string; id: string; mode: string }>(
            root + '/repository/tree?recursive=true&ref=' + ref,
          )
        )
          .filter((entry) => entry.type !== 'tree')
          .map((entry) => [entry.path, entry.mode + ':' + entry.id]),
      );
    const [oldTree, newTree] = await Promise.all([tree(parents[0]), tree(revision)]);
    const changed = [...new Set([...oldTree.keys(), ...newTree.keys()])].filter(
      (key) => oldTree.get(key) !== newTree.get(key),
    );
    if (changed.length !== 1 || changed[0] !== path || !newTree.get(path)?.startsWith('100644:'))
      throw Error('candidate changes exceed allowed path');
    const blob = await this.api<{ content_sha256: string }>(at(revision));
    if (blob.content_sha256 !== sha256(content)) throw Error('candidate content drifted');
    const lookup = async () =>
      (
        await this.api<Array<{ web_url: string; state: string }>>(
          root +
            '/merge_requests?scope=all&source_branch=' +
            encodeURIComponent(branch) +
            '&target_branch=' +
            encodeURIComponent(project.default_branch),
        )
      )[0];
    const existing = await lookup();
    if (existing) return { url: existing.web_url, existed: true };
    try {
      const mr = await this.api<{ web_url: string }>(
        root + '/merge_requests',
        'POST',
        {
          source_branch: branch,
          target_branch: project.default_branch,
          title: plain(title),
          description: '来源工单 ' + source,
        },
        true,
      );
      return { url: mr.web_url, existed: false };
    } catch (e) {
      const mr = await lookup();
      if (!mr) throw e;
      return { url: mr.web_url, existed: true };
    }
  }
  async evidence(key: Key, url: string, trustedJobId?: number) {
    const project = await this.project(key.projectId);
    const prefix = project.web_url + '/-/';
    if (!url.startsWith(prefix)) throw new Error('unverifiable evidence');
    const tail = url.slice(prefix.length);
    const job = /^jobs\/(\d+)$/.exec(tail);
    const commit = /^commit\/([a-f0-9]{40})$/.exec(tail);
    const pipeline = /^pipelines\/(\d+)$/.exec(tail);
    const note = /^issues\/(\d+)#note_(\d+)$/.exec(tail);
    if (job) {
      if (trustedJobId && Number(job[1]) !== trustedJobId) throw new Error('execution mismatch');
      const obj = await this.api<{ web_url: string; status: string }>(
        `/projects/${key.projectId}/jobs/${job[1]}`,
      );
      if (obj.web_url === url && ['success', 'failed'].includes(obj.status)) return;
    } else if (commit || pipeline) {
      const path = commit ? 'repository/commits/' + commit[1] : 'pipelines/' + pipeline![1];
      const obj = await this.api<{ web_url: string }>(`/projects/${key.projectId}/${path}`);
      if (obj.web_url === url) return;
    } else if (note && Number(note[1]) === key.issueIid) {
      const obj = await this.api<Note>(issuePath(key) + '/notes/' + note[2]);
      if (
        obj.id === Number(note[2]) &&
        (obj.author.id === this.botId ||
          (obj.body.startsWith('### 发布验收 · ') && obj.body.includes('<!-- detent-verification:')))
      )
        return;
    }
    throw new Error('unverifiable evidence');
  }
}
