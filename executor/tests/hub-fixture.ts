import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GitLabClient, type Note } from '../../gitlab/src/index.ts';
import type { Policy } from '../connectors/registry.ts';
import { jsonBody, listen } from '../server.ts';
import { scratch } from './delivery-fixture.ts';
import { using } from './fixture.ts';

export const policy: Policy = { action: { kind: 'git', base: 'main', paths: ['projects/', 'adapters/', 'skills/'] },
  project: '1', operation: 'propose', target: 'hub', domain: 'ops', level: 'internal', resourceScope: 'hub',
  budgetKey: 'hub-review', ttlSeconds: 600, approvers: ['gitlab:7'], unknowns: '合入时间和实际观测覆盖' };

export function repository() {
  const repo = scratch();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Trial',
    '-c', 'user.email=trial@example.org', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q', '--template=', '-b', 'main');
  function commit(files: Record<string, string>, subject = 'trial') {
    for (const [file, data] of Object.entries(files)) {
      if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(file) || file.split('/').includes('..')) throw Error('UNSAFE_FILE');
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), data);
    }
    git('add', '--all');
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  }
  const sha = commit({ 'README.md': 'Hub repository\n' });
  return { repo, git, commit, sha };
}

export async function gitlab(title: string) {
  const { repo, git, commit, sha } = repository();
  const readToken = randomUUID(), collabToken = randomUUID(), writeToken = randomUUID(), reader = randomUUID();
  const thread: Note[] = [], timeline: Note[] = [];
  const mr: { state: string; source_branch: string; target_branch: string; title: string; description: string }[] = [];
  const actions: { action: string; file_path: string; content: string }[] = [];
  const state = { commits: 0, writes: 0, drop: false, drift: false, held: false, wrongAuth: 0, base: sha };
  const calls: string[] = [];
  const gitlab = using(await listen(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v4\/projects\/1(?=\/|$)/, '');
    const read = req.method === 'GET';
    const target = path.startsWith('/repository/') || path === '/merge_requests';
    const token = target ? read ? reader : writeToken : read ? readToken : collabToken;
    if (req.headers['private-token'] !== token) {
      state.wrongAuth++;
      res.writeHead(403).end();
      return;
    }
    calls.push(req.method + ' ' + path);
    const reply = (body: unknown, status = 200) => { res.writeHead(status).end(JSON.stringify(body)); };
    const unknown = () => reply({}, 404);
    if (path.startsWith('/repository/branches/') && read) {
      const ref = decodeURIComponent(path.split('/').at(-1)!);
      if (ref === 'main') return reply({ commit: { id: state.base } });
      if (!git('branch', '--list', ref)) return unknown();
      return reply({ commit: { id: git('rev-parse', ref), message: git('show', '-s', '--format=%B', ref) } });
    }
    if (path.startsWith('/repository/files/') && read) {
      if (state.drift) state.base = 'a'.repeat(40);
      const file = decodeURIComponent(path.split('/').at(-1)!);
      if (!git('ls-tree', url.searchParams.get('ref')!, '--', file)) return unknown();
      return reply({ file_path: file });
    }
    if (path === '/repository/commits' && req.method === 'POST') {
      const body = await jsonBody(req) as { branch: string; start_sha: string; actions: typeof actions; commit_message: string };
      if (body.start_sha !== sha || !/^detent\/[a-f0-9]{20}$/.test(body.branch)) return reply({}, 400);
      state.commits++;
      actions.push(...body.actions);
      git('checkout', '-qb', body.branch, body.start_sha);
      const id = commit(Object.fromEntries(body.actions.map(a => [a.file_path, a.content])), body.commit_message);
      git('checkout', '-q', 'main');
      if (state.drop) return reply({ error: writeToken }, 503);
      return reply({ id }, 201);
    }
    if (path === '/merge_requests') {
      if (read) return reply(mr.filter(m => !url.searchParams.has('source_branch') ||
        url.searchParams.get('source_branch') === m.source_branch && url.searchParams.get('target_branch') === m.target_branch));
      const data = await jsonBody(req) as typeof mr[number];
      if (data.target_branch !== 'main' || !git('branch', '--list', data.source_branch)) return reply({}, 400);
      mr.push({ ...data, state: 'opened' });
      state.writes++;
      return reply(mr[0], 201);
    }
    const id = Number(path.split('/').at(-1));
    const discussion = { id: 'decision', individual_note: false, notes: thread };
    const found = [...thread, ...timeline].find(n => n.id === id);
    if (read) {
      if (!path) return reply({ id: 1, visibility: 'private' });
      if (path.startsWith('/members/all/')) return reply({ id, bot: false, access_level: 40, state: 'active' });
      if (path === '/issues/2') return reply({ iid: 2, author: { id: 7 }, title, confidential: false });
      if (path.endsWith('/discussions')) return reply(thread.length ? [discussion] : []);
      if (path.endsWith('/decision')) return reply(discussion);
      if (path.endsWith('/notes')) return reply(timeline);
      return found ? reply(found) : unknown();
    }
    if (!path.startsWith('/issues/2/')) return unknown();
    const { body } = await jsonBody(req) as { body: string };
    if (req.method === 'PUT' && found) { found.body = body; return reply(found); }
    const n = { id: 10 + thread.length + timeline.length, author: { id: 88 }, system: false, body };
    if (path.endsWith('/discussions')) { thread.push(n); return reply(discussion); }
    timeline.push(n);
    return reply(n);
  }));
  const client = new GitLabClient({ baseUrl: gitlab.url, readToken, collabToken });
  const settings = { projectId: 1, client, botId: 88, permissionDomain: 'ops', secret: randomUUID(),
    cardKey: randomUUID(), signingKey: randomUUID(), receiptDir: scratch() };
  const stop = { async assertNotHeld() { if (state.held) throw Error('PROTECTION_HELD'); return 0; } };
  const options = { policy, baseUrl: gitlab.url, projectId: 1, readToken: reader, writeToken,
    stop, stateDir: scratch(), signingKey: randomUUID() };
  const secrets = [readToken, collabToken, reader, writeToken, options.signingKey, settings.secret, settings.cardKey, settings.signingKey];
  function merge() {
    git('merge', '-q', '--ff-only', mr[0].source_branch);
    mr[0].state = 'merged';
    state.base = git('rev-parse', 'HEAD');
    git('branch', '-d', mr[0].source_branch);
  }
  return { repo, sha, git, mr, thread, timeline, settings, options, secrets, merge, calls, actions, state };
}
