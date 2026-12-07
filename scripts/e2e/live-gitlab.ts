import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { waitForGitLab } from '../bootstrap.js';
import { gitlabApi, projectActions, type E2EGitLabDriver } from './gitlab-driver.js';

const run = promisify(execFile);
const compose = fileURLToPath(new URL('./docker-compose.e2e.yml', import.meta.url));
// A Rails runner boots a second Rails application. Share one slot across all case processes.
const railsRunner = ['compose', '-f', compose, '-p', 'detent-e2e', 'exec', '-T', 'gitlab',
  'flock', '-w', '180', '/tmp/detent-e2e-rails.lock', 'gitlab-rails', 'runner'];
const pendingIdentities = new Map<string, Promise<{ id: number }>>();

const scheduledGroups = new Map<number, { namespace: string; verify: () => Promise<void> }>();

export async function purgeScheduledGroups() {
  const entries = [...scheduledGroups];
  if (!entries.length) return;
  const groups = entries.map(([id, { namespace }]) => ({ id, namespace }));
  const script = [
    'groups = JSON.parse(ARGV.fetch(0)).filter_map do |row|',
    '  g = Group.find_by(id: row.fetch("id")); next unless g',
    '  ns = row.fetch("namespace")',
    '  abort "unexpected group" unless g.parent_id.nil? && g.self_deletion_scheduled? &&',
    '    (g.full_path == ns || g.full_path.start_with?(ns + "-"))',
    '  g',
    'end',
    'groups.each do |g|',
    '  Groups::DestroyService.new(g, g.deletion_schedule.deleting_user).execute',
    '  abort "group retained" if Group.exists?(g.id)',
    'end',
  ].join('\n');
  await run('docker', [...railsRunner, script, JSON.stringify(groups)], { timeout: 360000 + 30000 * groups.length });
  for (const [id, { verify }] of entries) {
    await verify();
    scheduledGroups.delete(id);
  }
}

type Repo = keyof E2EGitLabDriver['targetProjects'];
const allRepos: Repo[] = ['web', 'api', 'ansible', 'helm'];
const caseRepos: Record<string, Repo[]> = {
  C1: ['api'], C2: ['web', 'api'], C3: ['ansible'], C4: ['web', 'helm'], C5: [],
  R1: ['ansible'], R2: ['helm'], R3: ['api'], R4: ['api'], R5: ['web', 'api'],
  S1: allRepos, S3: allRepos, L1: ['web', 'api'], E1: [], E2: ['web'],
  AUTO1: ['api'], AUTO2: ['web', 'api'], AUTO3: ['ansible'], AUTO4: ['api', 'ansible'], AUTO5: ['api'],
  P1: [], P2: [], P3: [], P4: [],
  sop1: ['api'], sop2: [], sop3: ['web', 'api'], sop4: ['ansible'], sop5: ['web'], sop6: [],
  sop7: ['helm'], sop8: [], sop9: [], sop10: ['web', 'helm'], sop11: ['web', 'helm'],
  sop12: ['web', 'helm'], sop13: ['web', 'helm'], sop15: [], sop16: ['web'],
};

export function caseRepositories(gl: E2EGitLabDriver, name: string) {
  const names = caseRepos[name];
  assert.ok(names, 'Missing GitLab fixture selection for ' + name);
  const paths = names.map(key => gl.targetProjects[key]);
  return { paths, async load() {
    const [hub, ...targets] = await Promise.all([gl.hubProjectPath, ...paths].map(gl.project));
    const byPath = new Map(targets.map(p => [p.path_with_namespace, p]));
    const slot = (key: Repo) => byPath.get(gl.targetProjects[key]) ?? { id: 0, path_with_namespace: '' };
    return { hub, targets, web: slot('web'), api: slot('api'), helm: slot('helm'), ansible: slot('ansible') };
  } };
}

export function liveGitLab(baseUrl: string, adminToken: string, caseId?: string): E2EGitLabDriver {
  const url = baseUrl.replace(/\/$/, '');
  const api = gitlabApi(url, adminToken);
  const namespace = 'e2e-' + randomUUID();
  const prefix = caseId ? 'e2e-' + caseId + '-' : 'e2e-';
  const accounts = { dev: prefix + 'dev', dev2: prefix + 'dev2', sre: prefix + 'sre', reporter: prefix + 'reporter',
    bot: caseId ? prefix + 'bot' : 'detent-bot' };
  const tokens = { dev: '', dev2: '', sre: '', reporter: '' };
  const humanMembers = new Map<number, number>();
  const pats = new Map<number, string>();
  let group: { id: number } | undefined;
  let started = false;
  let botCredentials: { botId: number; botToken: string } | undefined;

  function identity(username: string) {
    const key = baseUrl + '/' + username;
    const pending = pendingIdentities.get(key);
    if (pending) return pending;
    const user = provisionIdentity(username).finally(() => pendingIdentities.delete(key));
    pendingIdentities.set(key, user);
    return user;
  }

  async function provisionIdentity(username: string) {
    const path = '/users?username=' + encodeURIComponent(username);
    const found = (await api.json<{ id: number }[]>(path))[0];
    if (found) return found;
    // Another isolated run can have created this shared identity after our lookup.
    const res = await api.request('/users', 'POST', {
      username, name: username, email: username + '@detent.local', force_random_password: true, skip_confirmation: true,
    }, adminToken, [409]);
    if (res.ok) return await res.json() as { id: number };
    const winner = (await api.json<{ id: number }[]>(path))[0];
    assert.ok(winner, 'Could not provision ' + username);
    return winner;
  }

  async function createPat(userId: number) {
    const pat = await api.json<{ id: number; token: string }>('/users/' + userId + '/personal_access_tokens', 'POST', {
      name: namespace, scopes: ['api', 'read_repository', 'write_repository'],
      expires_at: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    });
    pats.set(pat.id, pat.token);
    return pat.token;
  }

  async function deleteGroup(id: number) {
    const path = '/groups/' + id;
    const owned = await api.lookup<{ id: number; full_path: string; parent_id: number | null }>(path);
    if (!owned) return;
    assert.ok(owned.id === id && owned.parent_id === null && owned.full_path === namespace, 'Unexpected case group');
    const membersOfCase = new Set(Object.values(accounts));
    const members = async (resource: string) =>
      (await api.all<{ id: number; username: string }>(resource)).filter(user => membersOfCase.has(user.username));
    const remove = async (resource: string, user: number) => {
      await api.request(resource + '/members/' + user + '?skip_subresources=false', 'DELETE', undefined, adminToken, [404]);
    };
    try {
      // The next case issues fresh tokens for the same accounts. A scheduled group
      // still has effective members until they are removed or the Rails purge runs.
      for (const user of await members(path + '/members')) await remove(path, user.id);
      assert.equal((await members(path + '/members/all')).length, 0, 'Shared account retained access to group ' + id);
      const projects = await api.all<{ id: number; path_with_namespace: string }>(path + '/projects?with_shared=false&include_subgroups=true');
      for (const project of projects) {
        assert.ok(project.path_with_namespace.startsWith(namespace + '/'), 'Unexpected project in case group');
        const resource = '/projects/' + project.id;
        const remaining = await members(resource + '/members/all');
        if (!remaining.length) continue;
        for (const user of remaining) await remove(resource, user.id);
        assert.equal((await members(resource + '/members/all')).length, 0, 'Shared account retained access to project ' + project.id);
      }
    } finally {
      await api.request(path, 'DELETE', undefined, adminToken, [404]);
      scheduledGroups.set(id, { namespace, verify: async () => {
        assert.equal(await api.lookup(path), null, 'GitLab retained group ' + id + ' after deletion');
      } });
    }
  }

  async function syncProjectMembers(projectId: number, botId: number) {
    const path = '/projects/' + projectId + '/members';
    await Promise.all([...humanMembers].map(async ([user_id, access_level]) => {
      const res = await api.request(path, 'POST', { user_id, access_level }, adminToken, [409]);
      const member = res.ok ? await res.json() : await api.json<{ access_level: number }>(path + '/' + user_id);
      assert.ok(member.access_level >= access_level, 'Insufficient project access for user ' + user_id + ' on project ' + projectId);
    }));
    const branch = '/projects/' + projectId + '/repository/branches/main';
    const unreadable = async () => (await Promise.all(Object.entries(tokens).map(async ([actor, token]) => {
      const result = await waitForGitLab(() => api.request(branch, 'GET', undefined, token, [404]));
      await result.body?.cancel();
      return result.ok ? undefined : 'e2e-' + actor + ' HTTP ' + result.status;
    }))).filter(Boolean);
    if ((await unreadable()).length) {
      // CE asynchronously derives project authorizations from the recorded memberships.
      // Refresh only this run's fixture, then verify the real actors can read the branch.
      await run('docker', [...railsRunner,
        'project = Project.find(ARGV[1]); abort "unexpected namespace" unless project.namespace.full_path == ARGV[0]; ' +
        'abort "project authorization refresh failed" unless AuthorizedProjectUpdate::ProjectRecalculateService.new(project).execute.success?',
        namespace, String(projectId)], { timeout: 360000 });
      const missing = await unreadable();
      assert.equal(missing.length, 0, 'Project ' + projectId + ' main readiness: ' + missing.join(', '));
    }
    // The bot inherits Maintainer from the run group. Adding it directly emits a project join event.
    const bot = await api.json<{ access_level: number }>(path + '/all/' + botId);
    assert.ok(bot.access_level >= 40, 'Missing inherited bot access on project ' + projectId);
  }

  return {
    ...projectActions(api, tokens, accounts.sre), accounts,
    groupPath: namespace,
    get groupId() { assert.ok(group); return group.id; },
    hubProjectPath: namespace + '/workspace-hub',
    targetProjects: { web: namespace + '/web', api: namespace + '/api', ansible: namespace + '/ansible-infra', helm: namespace + '/helm-charts' },
    get credentials() { return [...pats.values()]; },
    detentPublicUrl: port => (process.env.E2E_DETENT_PUBLIC_URL || 'http://host.docker.internal:' + port)
      .replace(/\/+$/, '').replace(/\/webhooks\/gitlab$/, ''),
    async ensureUsers(sreAccess = 40) {
      started = true;
      group ??= await api.lookup<{ id: number }>('/groups/' + namespace) ??
        await api.json<{ id: number }>('/groups', 'POST', { name: namespace, path: namespace, visibility: 'private' });
      const roles = { dev: 30, dev2: 30, sre: sreAccess, reporter: 20 } as const;
      for (const actor of ['dev', 'dev2', 'sre', 'reporter'] as const) {
        if (tokens[actor]) continue;
        const user = await identity(accounts[actor]);
        const members = '/groups/' + group.id + '/members';
        const member: { access_level: number } = await api.lookup<{ access_level: number }>(members + '/' + user.id) ??
          await api.json(members, 'POST', { user_id: user.id, access_level: roles[actor] });
        assert.equal(member.access_level, roles[actor]);
        if (actor !== 'reporter') humanMembers.set(user.id, roles[actor]);
        tokens[actor] = await createPat(user.id);
      }
      if (!botCredentials) {
        const bot = await identity(accounts.bot);
        const members = '/groups/' + group.id + '/members';
        const member = await api.lookup<{ access_level: number }>(members + '/' + bot.id) ??
          await api.json<{ access_level: number }>(members, 'POST', { user_id: bot.id, access_level: 40 });
        assert.equal(member.access_level, 40);
        // Track the token even when bootstrap fails before writing --env-out.
        botCredentials = { botId: bot.id, botToken: await createPat(bot.id) };
      }
      return botCredentials;
    },
    syncProjectMembers,
    async createUnhookedProject(name, botId) {
      assert.ok(group);
      const project = await api.json<{ id: number; path_with_namespace: string }>('/projects', 'POST', {
        namespace_id: group.id, name, path: name, initialize_with_readme: false,
      });
      const path = '/projects/' + project.id + '/repository/files/README.md';
      const commit = await waitForGitLab(() => api.request(path, 'POST', {
        branch: 'main', content: '# ' + name + '\n', commit_message: 'Initialize repository',
      }, adminToken, [404]));
      await commit.body?.cancel();
      assert.ok(commit.ok, 'Could not initialize ' + project.path_with_namespace + ': HTTP ' + commit.status);
      await syncProjectMembers(project.id, botId);
      return project;
    },
    async listProjects() {
      if (!group) return [];
      return api.all<{ id: number; path_with_namespace: string }>('/groups/' + group.id + '/projects?with_shared=false');
    },
    async close() {
      if (!started) return;
      const errors: unknown[] = [];
      // A timed-out POST may already have committed. Recover only resources
      // bearing this run's UUID before revoking credentials and removing the group.
      const ids = new Set(pats.keys());
      try {
        const active = await api.all<{ id: number; name: string }>('/personal_access_tokens?state=active&search=' + namespace);
        for (const pat of active) if (pat.name === namespace) ids.add(pat.id);
      } catch (error) { errors.push(error); }
      for (const id of ids) {
        try {
          await api.request('/personal_access_tokens/' + id, 'DELETE', undefined, adminToken, [404]);
          pats.delete(id);
        } catch (error) { errors.push(error); }
      }
      try {
        const created = group ?? await api.lookup<{ id: number }>('/groups/' + namespace);
        if (created) await deleteGroup(created.id);
        group = undefined;
      } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'GitLab cleanup failed');
    },
  };
}
