import assert from 'node:assert/strict';

type Actor = 'dev' | 'sre' | 'reporter';
type Issue = { title: string; iid: number; state: string; labels: string[]; description: string; web_url: string; author: { username: string } };
type HookEvents = Record<'merge_requests_events' | 'pipeline_events' | 'deployment_events' | 'issues_events' | 'tag_push_events' | 'note_events' | 'emoji_events', boolean>;
type ProjectHook = HookEvents & { id: number; url: string };
type Note = { id: number; body: string; author: { username: string }; system: boolean; type?: string; resolvable?: boolean; resolved?: boolean };
type DiffRefs = { base_sha: string; start_sha: string; head_sha: string };
type InlinePosition = DiffRefs & { position_type: 'text'; old_path: string; new_path: string; new_line: number };
type MR = {
  title: string; labels: string[]; author: { username: string };
  iid: number; state: string; source_project_id: number; target_project_id: number; sha: string;
  source_branch: string; target_branch: string; assignees: { id: number; username: string }[]; diff_refs: DiffRefs | null;
  description: string; squash_commit_sha: string | null; merge_commit_sha: string; merge_user: { username: string } | null;
};
type Discussion = { id: string; notes: Note[] };
type Project = { id: number; path_with_namespace: string };

export function gitlabApi(baseUrl: string, adminToken: string) {
  async function request(path: string, method = 'GET', body?: object, token = adminToken, allow: number[] = []) {
    const res = await fetch(baseUrl + '/api/v4' + path, {
      method, headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30000),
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
    const res = await request(path, 'GET', undefined, adminToken, [404]);
    return res.ok ? res.json() : null;
  }
  return { request, json, all, lookup };
}

export function projectActions(api: ReturnType<typeof gitlabApi>, tokens: Record<Actor, string>) {
  const project = (id: number) => '/projects/' + id;
  const issues = (id: number, iid: number) => project(id) + '/issues/' + iid;
  const mr = (id: number, iid: number) => project(id) + '/merge_requests/' + iid;
  const file = (id: number, path: string) => project(id) + '/repository/files/' + encodeURIComponent(path);
  async function fileBytes(id: number, path: string, ref: string) {
    const data = await api.json<{ content: string }>(file(id, path) + '?ref=' + encodeURIComponent(ref));
    return Buffer.from(data.content, 'base64');
  }
  const branchPath = (id: number, branch: string) => project(id) + '/repository/branches/' + encodeURIComponent(branch);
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
      await api.request(project(id) + '/repository/branches', 'POST', { branch, ref }, tokens.dev);
    },
    async branchExists(id: number, branch: string) { return (await api.lookup(branchPath(id, branch))) !== null; },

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
    async seedFiles(id: number, files: { file_path: string; content: string }[]) {
      await api.request(project(id) + '/repository/commits', 'POST', {
        branch: 'main', commit_message: 'Import existing service configuration',
        actions: files.map(file => ({ action: 'create', ...file })),
      });
    },
    async upsertFile(id: number, path: string, content: string, message: string, branch = 'main', startBranch?: string, actor?: Actor) {
      const url = file(id, path);
      const existing = await api.lookup<{ content: string }>(url + '?ref=' + encodeURIComponent(startBranch ?? branch));
      if (!startBranch && existing && Buffer.from(existing.content, 'base64').toString('utf8') === content) return;
      await api.request(url, existing ? 'PUT' : 'POST', { branch, start_branch: startBranch, content, commit_message: message }, actor && tokens[actor]);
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
      assert.deepEqual(issue.labels, label ? [label] : []);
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
    discussions(id: number, iid: number) {
      type Positioned = Note & { position?: { new_path: string; new_line: number; head_sha: string } };
      return api.all<{ id: string; notes: Positioned[] }>(mr(id, iid) + '/discussions');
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
    async postNote(id: number, iid: number, body: string, actor: Actor = 'dev') {
      await api.request(issues(id, iid) + '/notes', 'POST', { body }, tokens[actor]);
    },
    getMr(id: number, iid: number) { return api.json<MR>(mr(id, iid)); },
    listMrs(id: number) { return api.all<Pick<MR, 'iid' | 'author'>>(project(id) + '/merge_requests?scope=all'); },
    mrDiffs(id: number, iid: number) {
      return api.all<{ old_path: string; new_path: string; new_file: boolean; deleted_file: boolean; diff: string }>(mr(id, iid) + '/diffs');
    },
    async openMr(id: number, branch: string, title: string, { target = 'main', description = '', labels, botId }: {
      target?: string; description?: string; labels?: string; botId?: number;
    } = {}) {
      // GitLab can return an empty diff head until asynchronous MR preparation finishes.
      const head = await this.headSha(id, branch);
      const created = await api.json<MR>(project(id) + '/merge_requests', 'POST', {
        source_branch: branch, target_branch: target, title, description, labels, assignee_ids: botId ? [botId] : [],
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
    async postMrNote(id: number, iid: number, body: string, actor: Actor) {
      return api.json<Note>(mr(id, iid) + '/notes', 'POST', { body }, tokens[actor]);
    },
    async resolveDiscussion(id: number, iid: number, discussion: string) {
      await api.request(mr(id, iid) + '/discussions/' + encodeURIComponent(discussion), 'PUT', { resolved: true }, tokens.sre);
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
      assert.equal(merged.merge_user?.username, 'e2e-sre');
      assert.match(merged.merge_commit_sha, /^[a-f0-9]{40}$/);
      return merged.merge_commit_sha;
    },
    getTag(id: number, tag: string) {
      return api.lookup<{ commit: { id: string } }>(project(id) + '/repository/tags/' + encodeURIComponent(tag));
    },
    async seedTag(id: number, tag: string, sha: string, actor?: Actor) {
      await api.request(project(id) + '/repository/tags', 'POST', { tag_name: tag, ref: sha }, actor && tokens[actor]);
    },
    getRelease(id: number, tag: string) {
      return api.lookup<{ tag_name: string; commit: { id: string } }>(project(id) + '/releases/' + encodeURIComponent(tag));
    },
    hooks(id: number) {
      return api.all<ProjectHook>(project(id) + '/hooks');
    },
    async setWebhookEvents(projectId: number, hookId: number, patch: Partial<HookEvents>) {
      const path = project(projectId) + '/hooks/' + hookId;
      const { url } = await api.json<ProjectHook>(path);
      return api.json<ProjectHook>(path, 'PUT', { url, ...patch });
    },
    async deliveredEvents(id: number, hook: number) {
      const events = await api.all<{ request_headers: Record<string, string>; request_data: { object_kind: string; object_attributes: { id: number; iid?: number; action?: string; awardable_id?: number } } }>(
        project(id) + '/hooks/' + hook + '/events?status=202', 20);
      return events.map(e => {
        const headers = new Headers(e.request_headers);
        return { ...e.request_data, deliveryKey: headers.get('idempotency-key') ?? headers.get('x-gitlab-event-uuid') };
      });
    },
    async auditNotes(id: number, check: (body: string, location: string, note: Note) => void) {
      let count = 0;
      for (const resource of ['issues', 'merge_requests']) {
        const path = project(id) + '/' + resource;
        for (const { iid } of await api.all<{ iid: number }>(path + '?scope=all')) {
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
  readonly hubProjectPath: string;
  readonly groupPath: string;
  readonly targetProjects: { web: string; api: string; ansible: string; helm: string };
  readonly credentials: readonly string[];
  detentPublicUrl(port: number): string;
  ensureUsers(sreAccess?: 30 | 40): Promise<{ botId: number; botToken: string }>;
  createUnhookedProject(name: string, botId: number): Promise<Project>;
  listProjects(): Promise<Project[]>;
  close(): Promise<void>;
}
