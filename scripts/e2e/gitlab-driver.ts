import { DETENT_WEBHOOK_EVENTS } from '../../packages/core/src/gitlab/webhook.js';
import { waitForGitLab } from '../bootstrap.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Actor } from './blackbox/types.js';

type Commit = { id: string; parent_ids: string[]; message: string; author_name: string; author_email: string };
type CommitAction = { action: 'create' | 'update'; file_path: string; content: string } | { action: 'delete'; file_path: string };
type Pipeline = { id: number; sha: string; status: string; ref: string; web_url: string };
type Issue = { created_at: string; title: string; iid: number; state: string; labels: string[]; description: string; web_url: string; author: { username: string } };
type HookEvents = Record<'push_events' | 'merge_requests_events' | 'pipeline_events' | 'deployment_events' | 'issues_events' | 'tag_push_events' | 'note_events' | 'emoji_events', boolean>;
type ProjectHook = HookEvents & { id: number; url: string };
type Note = { created_at: string; id: number; body: string; author: { username: string }; system: boolean; type?: string; resolvable?: boolean; resolved?: boolean };
type DiffRefs = { base_sha: string; start_sha: string; head_sha: string };
type InlinePosition = DiffRefs & { position_type: 'text'; old_path: string; new_path: string; new_line: number };
type MR = {
  title: string; labels: string[]; author: { username: string };
  iid: number; state: string; source_project_id: number; target_project_id: number; sha: string;
  source_branch: string; target_branch: string; assignees: { id: number; username: string }[]; diff_refs: DiffRefs | null;
  description: string; squash_commit_sha: string | null; merge_commit_sha: string; merge_user: { username: string } | null;
  created_at: string; merged_at: string | null; web_url: string;
};
type Discussion = { id: string; notes: Note[] };
type Project = { id: number; path_with_namespace: string };

function gitBlobSha(content: string): string {
  return createHash('sha1').update('blob ' + Buffer.byteLength(content, 'utf8') + '\0').update(content).digest('hex');
}

function seedPath(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  if (normalized.split('/').some(part => !part || part === '.' || part === '..' || part === '.git'))
    throw Error('Invalid fixture path: ' + path);
  return normalized;
}

function ancestors(path: string): string[] {
  const directories: string[] = [];
  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1))
    directories.push(path.slice(0, slash));
  return directories;
}

export function gitlabApi(baseUrl: string, defaultToken: string, activeSignal?: () => AbortSignal | undefined) {
  async function request(path: string, method = 'GET', body?: object, token = defaultToken, allow: number[] = []) {
    const timeout = AbortSignal.timeout(30000);
    const signal = activeSignal?.();
    const res = await fetch(baseUrl + '/api/v4' + path, {
      method, headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!res.ok && !allow.includes(res.status)) throw Error(method + ' ' + path + ' returned HTTP ' + res.status);
    return res;
  }
  async function json<T>(path: string, method = 'GET', body?: object, token?: string): Promise<T> {
    return (await request(path, method, body, token)).json();
  }
  async function all<T>(path: string, perPage = 100): Promise<T[]> {
    const items: T[] = [];
    let page = '1';
    while (page) {
      const res = await request(path + (path.includes('?') ? '&' : '?') + 'per_page=' + perPage + '&page=' + page);
      items.push(...await res.json() as T[]);
      page = res.headers.get('x-next-page') ?? '';
    }
    return items;
  }
  async function lookup<T>(path: string): Promise<T | null> {
    const res = await request(path, 'GET', undefined, undefined, [404]);
    return res.ok ? res.json() : null;
  }
  return { request, json, all, lookup };
}

export function projectActions(api: ReturnType<typeof gitlabApi>, tokens: Record<Actor, string>, sreUsername: string) {
  const project = (id: number) => '/projects/' + id;
  const issues = (id: number, iid: number) => project(id) + '/issues/' + iid;
  const mr = (id: number, iid: number) => project(id) + '/merge_requests/' + iid;
  const file = (id: number, path: string) => project(id) + '/repository/files/' + encodeURIComponent(path);
  async function fileBytes(id: number, path: string, ref: string) {
    const data = await api.json<{ content: string }>(file(id, path) + '?ref=' + encodeURIComponent(ref));
    return Buffer.from(data.content, 'base64');
  }
  const branchPath = (id: number, branch: string) => project(id) + '/repository/branches/' + encodeURIComponent(branch);
  async function readyResponse(path: string, actor?: Actor, method = 'GET', body?: object) {
    const result = await waitForGitLab(() => api.request(path, method, body, actor && tokens[actor], [404]));
    if (!result.ok) {
      await result.body?.cancel();
      throw Error(method + ' ' + path + ' returned HTTP ' + result.status);
    }
    return result;
  }
  async function ready(path: string, actor?: Actor, method = 'GET', body?: object) {
    const result = await readyResponse(path, actor, method, body);
    await result.body?.cancel();
  }
  async function optionalFile(id: number, path: string) {
    const data = await api.lookup<{ content: string }>(file(id, path) + '?ref=main');
    return data === null ? null : Buffer.from(data.content, 'base64').toString('utf8');
  }
  return {
    fileBytes,
    // Restore a fixture in one commit, including deleting files absent at entry.
    async snapshotFiles(id: number, paths: string[]) {
      const originals = await Promise.all(paths.map(path => optionalFile(id, path)));
      return async () => {
        const current = await Promise.all(paths.map(path => optionalFile(id, path)));
        const actions = paths.flatMap((file_path, i) => {
          const content = originals[i];
          if (content === current[i]) return [];
          return [content === null ? { action: 'delete', file_path } :
            { action: current[i] === null ? 'create' : 'update', file_path, content }];
        });
        if (actions.length) await api.request(project(id) + '/repository/commits', 'POST', {
          branch: 'main', commit_message: 'Restore E2E fixture files', actions,
        });
      };
    },
    async createBranch(id: number, branch: string, ref = 'main') {
      await ready(branchPath(id, ref), 'dev');
      await ready(project(id) + '/repository/branches', 'dev', 'POST', { branch, ref });
      await ready(branchPath(id, branch), 'dev');
    },
    async branchExists(id: number, branch: string) { return (await api.lookup(branchPath(id, branch))) !== null; },
    getBranch(id: number, branch: string) {
      return api.json<{ name: string; protected: boolean; commit: Commit }>(branchPath(id, branch));
    },
    listProtectedBranches(id: number) {
      return api.all<{ name: string }>(project(id) + '/protected_branches');
    },
    async pushCommits(id: number, branch: string, commits: { commit_message: string; actions: CommitAction[] }[], actor: 'dev' | 'dev2') {
      const pushed: Commit[] = [];
      const path = project(id) + '/repository/commits';
      // Preserve order and distinct push webhooks, including consecutive edits to the same file.
      for (const commit of commits) {
        const deadline = Date.now() + 15000;
        for (;;) {
          const res = await api.request(path, 'POST', { branch, ...commit }, tokens[actor], [400]);
          if (res.ok) {
            pushed.push(await res.json() as Commit);
            break;
          }
          // GitLab 18.3 may reject the first write even after GET branches returns the newly created ref.
          const { message } = await res.json() as { message: string };
          if (message !== 'You can only create or edit files when you are on a branch' || Date.now() >= deadline)
            throw Error('POST ' + path + ' as e2e-' + actor + ' on ' + branch + ' returned HTTP 400: ' + message);
          await delay(750);
        }
      }
      return pushed;
    },
    listCommits(id: number, ref: string, since?: string) {
      const query = new URLSearchParams({ ref_name: ref, ...(since && { since }) });
      return api.all<Commit>(project(id) + '/repository/commits?' + query);
    },
    async latestPipeline(id: number, ref: string, sha?: string) {
      const query = new URLSearchParams({ ref, ...(sha && { sha }), per_page: '1', order_by: 'id', sort: 'desc' });
      return (await api.json<Pipeline[]>(project(id) + '/pipelines?' + query)).at(0);
    },
    pipelineJobs(id: number, pipeline: number) {
      return api.all<{ name: string; status: string; runner: { id: number; runner_type: string } | null; artifacts_file?: { size: number } }>(project(id) + '/pipelines/' + pipeline + '/jobs');
    },
    projectEvents(id: number) {
      return api.all<{ id: number; author_username: string; push_data?: { ref: string; commit_to: string } }>(project(id) + '/events');
    },

    async projectVisibleTo(id: number, actor: Actor) {
      const res = await api.request(project(id), 'GET', undefined, tokens[actor], [404]);
      await res.body?.cancel();
      return res.ok;
    },
    project(path: string) { return api.json<Project>('/projects/' + encodeURIComponent(path)); },
    lookupProject(path: string) { return api.lookup<Project>('/projects/' + encodeURIComponent(path)); },
    listTree(id: number, ref = 'main') {
      return api.all<{ path: string; type: string; mode: string; id: string }>(
        project(id) + '/repository/tree?recursive=true&ref=' + encodeURIComponent(ref));
    },
    async seedFiles(id: number, files: readonly { file_path: string; content: string }[],
      commitMessage = 'Import existing service configuration') {
      if (!files.length) return;
      const contents = new Map<string, string>();
      for (const file of files) {
        const path = seedPath(file.file_path);
        if (contents.has(path)) throw Error('Duplicate fixture path: ' + path);
        contents.set(path, file.content);
      }
      const paths = [...contents.keys()].sort();
      for (const path of paths) {
        const parent = ancestors(path).find(dir => contents.has(dir));
        if (parent) throw Error('Fixture file ' + parent + ' is a parent of ' + path);
      }

      const branch = await readyResponse(branchPath(id, 'main'));
      const { commit } = await branch.json() as { commit?: { id?: string } };
      const head = commit?.id;
      assert.ok(head, 'Missing commit ID for main in project ' + id);
      const existingBlobs = new Map<string, string>();
      const existingDirs = new Set<string>();
      let page = '1';
      while (page) {
        const query = new URLSearchParams({ ref: head, recursive: 'true', per_page: '100', page });
        const response = await readyResponse(project(id) + '/repository/tree?' + query);
        const entries = await response.json() as { type: string; path: string; id: string }[];
        for (const entry of entries) {
          if (entry.type === 'blob') existingBlobs.set(entry.path, entry.id);
          if (entry.type === 'tree') existingDirs.add(entry.path);
          for (const dir of ancestors(entry.path)) existingDirs.add(dir);
        }
        page = response.headers.get('x-next-page') ?? '';
      }

      const actions: CommitAction[] = [];
      for (const file_path of paths) {
        if (existingDirs.has(file_path)) throw Error('Fixture file would overwrite directory: ' + file_path);
        const parent = ancestors(file_path).find(dir => existingBlobs.has(dir));
        if (parent) throw Error('Fixture path ' + file_path + ' is under existing file ' + parent);
        const content = contents.get(file_path)!;
        const blob = existingBlobs.get(file_path);
        if (blob === undefined) actions.push({ action: 'create', file_path, content });
        else if (blob !== gitBlobSha(content)) actions.push({ action: 'update', file_path, content });
      }
      if (actions.length) await ready(project(id) + '/repository/commits', undefined, 'POST', {
        branch: 'main', commit_message: commitMessage, actions,
      });
    },
    async upsertFile(id: number, path: string, content: string, message: string,
      ref: string | { branch?: string; executeFilemode?: boolean } = 'main', startBranch?: string, actor?: Actor) {
      const { branch = 'main', executeFilemode } = typeof ref === 'string' ? { branch: ref } : ref;
      const url = file(id, path);
      await ready(branchPath(id, startBranch ?? branch), actor);
      const existing = await api.lookup<{ content: string; execute_filemode: boolean }>(url + '?ref=' + encodeURIComponent(startBranch ?? branch));
      if (!startBranch && existing && (executeFilemode === undefined || executeFilemode === existing.execute_filemode) &&
          Buffer.from(existing.content, 'base64').toString('utf8') === content) return;
      await ready(url, actor, existing ? 'PUT' : 'POST', { branch, start_branch: startBranch, content, commit_message: message, execute_filemode: executeFilemode });
    },
    async getFile(id: number, path: string, ref = 'main') {
      return (await fileBytes(id, path, ref)).toString('utf8');
    },
    async headSha(id: number, branch = 'main') {
      const commit = await api.json<{ id: string }>(project(id) + '/repository/commits/' + encodeURIComponent(branch));
      assert.match(commit.id, /^[a-f0-9]{40}$/);
      return commit.id;
    },
    async openIssue(id: number, title: string, description: string, label?: string, assigneeIds?: number[], actor: Actor = 'dev') {
      const issue = await api.json<Issue>(project(id) + '/issues', 'POST', { title, description, labels: label ?? '', assignee_ids: assigneeIds }, tokens[actor]);
      assert.equal(issue.state, 'opened');
      assert.deepEqual([...issue.labels].sort(), label ? label.split(',').sort() : []);
      return issue.iid;
    },
    async assignIssue(projectId: number, iid: number, assigneeIds: number[]) {
      await api.request(issues(projectId, iid), 'PUT', { assignee_ids: assigneeIds }, tokens.dev);
    },
    listIssues(id: number) { return api.all<Issue>(project(id) + '/issues?scope=all'); },
    async createLabel(id: number, name: string) {
      await api.request(project(id) + '/labels', 'POST', { name, color: '#428BCA' });
    },
    async awardThumbsDown(id: number, iid: number, noteId: number, actor: Actor) {
      await api.request(issues(id, iid) + '/notes/' + noteId + '/award_emoji', 'POST', { name: 'thumbsdown' }, tokens[actor]);
    },
    async closeMr(id: number, iid: number) {
      return api.json<MR>(mr(id, iid), 'PUT', { state_event: 'close' }, tokens.sre);
    },
    getIssue(id: number, iid: number) { return api.json<Issue>(issues(id, iid)); },
    getIssueNote(id: number, iid: number, noteId: number) { return api.json<Note>(issues(id, iid) + '/notes/' + noteId); },
    listIssueNotes(id: number, iid: number) { return api.all<Note>(issues(id, iid) + '/notes?order_by=created_at&sort=desc'); },
    noteAwards(id: number, iid: number, note: number) {
      return api.all<{ name: string; user: { username: string } }>(issues(id, iid) + '/notes/' + note + '/award_emoji');
    },
    async awardThumbsUp(id: number, iid: number, noteId: number, actor: Actor) {
      await api.request(issues(id, iid) + '/notes/' + noteId + '/award_emoji', 'POST', { name: 'thumbsup' }, tokens[actor]);
    },
    postNote(id: number, iid: number, body: string, actor: Actor = 'dev') {
      return api.json<Note>(issues(id, iid) + '/notes', 'POST', { body }, tokens[actor]);
    },
    getMr(id: number, iid: number) { return api.json<MR>(mr(id, iid)); },
    listMrs(id: number) { return api.all<Omit<MR, 'diff_refs'>>(project(id) + '/merge_requests?scope=all'); },
    mrCommits(id: number, iid: number) { return api.all<Commit>(mr(id, iid) + '/commits'); },
    postMrNote(id: number, iid: number, body: string, actor: Actor) {
      return api.json<Note>(mr(id, iid) + '/notes', 'POST', { body }, tokens[actor]);
    },
    mrDiffs(id: number, iid: number) {
      return api.all<{ old_path: string; new_path: string; new_file: boolean; deleted_file: boolean; diff: string }>(mr(id, iid) + '/diffs');
    },
    async openMr(id: number, branch: string, title: string, botId?: number) {
      // GitLab can return an empty diff head until asynchronous MR preparation finishes.
      const head = await this.headSha(id, branch);
      const created = await api.json<MR>(project(id) + '/merge_requests', 'POST', {
        source_branch: branch, target_branch: 'main', title, assignee_ids: botId ? [botId] : [],
      }, tokens.dev);
      if (created.sha) assert.equal(created.sha, head, 'MR was opened on a different commit');
      return { ...created, sha: head };
    },
    async cleanupBranches(id: number, branches: string[]) {
      const results = await Promise.allSettled(branches.map(async branch => {
        const open = await api.all<MR>(project(id) + '/merge_requests?state=opened&source_branch=' + encodeURIComponent(branch));
        for (const item of open) await api.request(mr(id, item.iid), 'PUT', { state_event: 'close' }, tokens.sre);
        await api.request(branchPath(id, branch), 'DELETE', undefined, tokens.sre, [404]);
      }));
      const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'Cleaning up branches in project ' + id);
    },
    listMrNotes(id: number, iid: number) { return api.all<Note>(mr(id, iid) + '/notes'); },
    openDiscussion(id: number, iid: number, body: string, position: InlinePosition) {
      return api.json<Discussion>(mr(id, iid) + '/discussions', 'POST', { body, position }, tokens.sre);
    },
    getDiscussion(id: number, iid: number, discussion: string) {
      return api.json<Discussion>(mr(id, iid) + '/discussions/' + encodeURIComponent(discussion));
    },
    async tryMerge(id: number, iid: number, sha?: string) {
      const res = await api.request(mr(id, iid) + '/merge', 'PUT', { should_remove_source_branch: false, sha },
        tokens.sre, sha ? [405, 422] : [405, 409, 422]);
      if (!res.ok) return;
      const merged: MR = await res.json();
      assert.equal(merged.state, 'merged');
      assert.equal(merged.merge_user?.username, sreUsername);
      assert.match(merged.merge_commit_sha, /^[a-f0-9]{40}$/);
      return merged.merge_commit_sha;
    },
    getTag(id: number, tag: string) {
      return api.lookup<{ commit: { id: string } }>(project(id) + '/repository/tags/' + encodeURIComponent(tag));
    },
    async seedTag(id: number, tag: string, sha: string, actor?: Actor) {
      await ready(project(id) + '/repository/commits/' + encodeURIComponent(sha), actor);
      await ready(project(id) + '/repository/tags', actor, 'POST', { tag_name: tag, ref: sha });
    },
    getRelease(id: number, tag: string) {
      return api.lookup<{ tag_name: string; commit: { id: string } }>(project(id) + '/releases/' + encodeURIComponent(tag));
    },
    hooks(id: number) {
      return api.all<ProjectHook>(project(id) + '/hooks');
    },
    async protectDevelopmentBranch(id: number) {
      if (!(await api.lookup(project(id) + '/protected_branches/develop')))
        await api.request(project(id) + '/protected_branches', 'POST', { name: 'develop', push_access_level: 30, merge_access_level: 40 });
    },
    async configurePromotionProject(id: number, url: string, token: string) {
      if (!(await api.lookup(project(id) + '/protected_branches/main')))
        await api.request(project(id) + '/protected_branches', 'POST', { name: 'main', push_access_level: 0, merge_access_level: 40 });
      await api.request(project(id) + '/hooks', 'POST', { ...DETENT_WEBHOOK_EVENTS, push_events: true, url, token, enable_ssl_verification: true });
    },
    async setWebhookEvents(projectId: number, hookId: number, patch: Partial<HookEvents>) {
      const path = project(projectId) + '/hooks/' + hookId;
      const { url } = await api.json<ProjectHook>(path);
      return api.json<ProjectHook>(path, 'PUT', { url, ...patch });
    },
    async deliveredEvents(id: number, hook: number) {
      const events = await api.all<{ request_headers: Record<string, string>; request_data: { object_kind: string; ref?: string; object_attributes: { id: number; iid?: number; action?: string; awardable_id?: number } } }>(
        project(id) + '/hooks/' + hook + '/events?status=202', 20);
      return events.map(e => {
        const headers = new Headers(e.request_headers);
        return { ...e.request_data, deliveryKey: headers.get('idempotency-key') ?? headers.get('x-gitlab-event-uuid') };
      });
    },
    async auditNotes(id: number, check: (body: string, location: string, note: Note) => void, hubIssues?: { iid: number }[]) {
      let count = 0;
      for (const resource of hubIssues ? ['issues'] : ['issues', 'merge_requests']) {
        const path = project(id) + '/' + resource;
        for (const { iid } of hubIssues ?? await api.all<{ iid: number }>(path + '?scope=all')) {
          const ref = path + '/' + iid;
          const notes = await api.all<Note>(ref + '/notes');
          const seen = new Set<number>();
          function inspect(note: Note) {
            if (seen.has(note.id)) return;
            check(note.body, ref + ' note ' + note.id, note);
            seen.add(note.id);
            count++;
          }
          notes.forEach(inspect);
          for (const thread of await api.all<Discussion>(ref + '/discussions')) thread.notes.forEach(inspect);
        }
      }
      return count;
    },
  };
}

export interface E2EGitLabDriver extends ReturnType<typeof projectActions> {
  readonly accounts: Readonly<Record<Actor | 'bot', string>>;
  readonly hubProjectPath: string;
  readonly groupPath: string;
  readonly targetProjects: { web: string; api: string; ansible: string; helm: string };
  readonly credentials: readonly string[];
  ensureUsers(): Promise<void>;
  provisionTargetRepos(names: string[], hookUrl: string, hookSecret: string, botId: number): Promise<void>;
  createUnhookedProject(name: string, botId: number): Promise<Project>;
  listProjects(): Promise<Project[]>;
  close(options?: { keepGroup?: boolean }): Promise<void>;
}
