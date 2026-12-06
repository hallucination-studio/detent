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

export function liveGitLab(baseUrl: string, adminToken: string): E2EGitLabDriver {
  const url = baseUrl.replace(/\/$/, '');
  const api = gitlabApi(url, adminToken);
  const namespace = 'e2e-' + randomUUID();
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
    await api.request(path, 'DELETE', undefined, adminToken, [404]);
    // GitLab CE 18.3's REST API only schedules top-level groups for deletion.
    // Complete the scheduled deletion in the same Compose stack and verify
    // both the ID and the run-specific namespace before invoking GitLab's service.
    await run('docker', [...railsRunner,
      'g = Group.find_by(id: ARGV[0]); exit unless g; ' +
      'abort "unexpected group" unless g.parent_id.nil? && g.self_deletion_scheduled? && ' +
      '(g.full_path == ARGV[1] || g.full_path.start_with?(ARGV[1] + "-")); ' +
      'Groups::DestroyService.new(g, g.deletion_schedule.deleting_user).execute; ' +
      'abort "group retained" if Group.exists?(ARGV[0])',
      String(id), namespace], { timeout: 360000 });
    assert.equal(await api.lookup(path), null, 'GitLab retained the run group after deletion');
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
    ...projectActions(api, tokens),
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
        const user = await identity('e2e-' + actor);
        const members = '/groups/' + group.id + '/members';
        const member: { access_level: number } = await api.lookup<{ access_level: number }>(members + '/' + user.id) ??
          await api.json(members, 'POST', { user_id: user.id, access_level: roles[actor] });
        assert.equal(member.access_level, roles[actor]);
        if (actor !== 'reporter') humanMembers.set(user.id, roles[actor]);
        tokens[actor] = await createPat(user.id);
      }
      if (!botCredentials) {
        const bot = await identity('detent-bot');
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
