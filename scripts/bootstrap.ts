import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, parseEnv, promisify } from 'node:util';

interface User { id: number; username: string }
interface Project { id: number; path_with_namespace: string; default_branch: string | null; web_url: string }
const list = (s = '') => s.split(',').map(v => v.trim()).filter(Boolean);

// Retry only explicit not-found responses during repository provisioning.
// Network failures can have an unknown write outcome and must reach the caller.
export async function waitForGitLab(request: () => Promise<Response>) {
  const deadline = Date.now() + 15000;
  let backoff = 200;
  for (;;) {
    const result = await request();
    const remaining = deadline - Date.now();
    if (result.status !== 404 || remaining <= 0) return result;
    await result.body?.cancel();
    await delay(Math.min(remaining, backoff));
    backoff = Math.min(2000, backoff * 2);
  }
}

export async function mergeTemplate(path: string, local: string, previous: string, upstream: string) {
  if (local === previous || local === upstream) return upstream;
  if (upstream === previous) return local;
  const [ours, base, theirs] = [local, previous, upstream].map(v => Buffer.from(v, 'base64'));
  // Independent additions after the last complete line of a Markdown document can both be retained.
  if (path.toLowerCase().endsWith('.md') && base.length && base.at(-1) === 10 &&
      ours.subarray(0, base.length).equals(base) && theirs.subarray(0, base.length).equals(base)) {
    if (theirs.subarray(0, ours.length).equals(ours)) return upstream;
    if (ours.subarray(0, theirs.length).equals(theirs)) return local;
    const separator = theirs.at(-1) === 10 ? Buffer.alloc(0) : Buffer.from('\n');
    return Buffer.concat([theirs, separator, ours.subarray(base.length)]).toString('base64');
  }
  const dir = await mkdtemp(resolve(tmpdir(), 'detent-template-'));
  try {
    const paths = ['local', 'previous', 'upstream'].map(name => resolve(dir, name));
    await Promise.all([ours, base, theirs].map((v, i) => writeFile(paths[i], v, { mode: 0o600 })));
    const { stdout } = await promisify(execFile)('git', ['merge-file', '-p', ...paths], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
    return stdout.toString('base64');
  } catch {
    throw Error('Cannot safely combine the local and official Hub template changes: ' + path);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function templateFiles(root: string, dir = ''): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await readdir(resolve(root, dir), { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === '.git' || entry.name === '.env' || entry.name.startsWith('.env.')) continue;
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...await templateFiles(root, path));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}

async function inBatches<T, R>(items: T[], apply: (item: T) => Promise<R>) {
  const values: R[] = [];
  for (let start = 0; start < items.length; start += 4) {
    const batch = await Promise.allSettled(items.slice(start, start + 4).map(apply));
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}

export async function bootstrap(env = process.env, args = process.argv.slice(2),
  options: { signal?: AbortSignal; log?: (line: string) => void } = {}) {
  const { DETENT_WEBHOOK_EVENTS } = await import('@detent/core');
  const { values } = parseArgs({ args, options: { 'env-out': { type: 'string' }, 'welcome-issue': { type: 'boolean' } } });
  const out = resolve(values['env-out'] ?? env.DETENT_ENV_OUT ?? '.env');
  await mkdir(dirname(out), { recursive: true });
  const previous = parseEnv(await readFile(out, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }));
  function serviceUrl(value: string | undefined, key: string) {
    if (!value) throw Error(key + ' is required');
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw Error('Invalid service URL for ' + key);
    return u.href.replace(/\/$/, '');
  }
  const base = serviceUrl(env.GITLAB_BASE_URL, 'GITLAB_BASE_URL');
  const saved = previous.GITLAB_BASE_URL === base ? previous : {};
  const publicUrl = serviceUrl(env.DETENT_PUBLIC_URL ?? saved.DETENT_PUBLIC_URL ?? 'http://127.0.0.1:3000', 'DETENT_PUBLIC_URL')
    .replace(/\/webhooks\/gitlab$/, '');
  const hookUrl = publicUrl + '/webhooks/gitlab';
  const ssl = env.DETENT_WEBHOOK_SSL_VERIFY ?? String(hookUrl.startsWith('https:'));
  if (!['true', 'false'].includes(ssl)) throw Error('DETENT_WEBHOOK_SSL_VERIFY must be true or false');
  const secret = env.GITLAB_WEBHOOK_SECRET || saved.GITLAB_WEBHOOK_SECRET || randomBytes(32).toString('hex');
  const username = env.DETENT_BOT_USERNAME ?? 'detent-bot';
  let token = env.GITLAB_TOKEN || saved.GITLAB_TOKEN;
  const admin = env.GITLAB_ADMIN_TOKEN;
  if (!admin && !token) throw Error('Set GITLAB_ADMIN_TOKEN or GITLAB_TOKEN');

  async function request(path: string, method = 'GET', body?: object, credential = admin || token) {
    const deadline = AbortSignal.timeout(30000);
    return fetch(base + '/api/v4' + path, {
      method, headers: { 'PRIVATE-TOKEN': credential!, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: options.signal ? AbortSignal.any([deadline, options.signal]) : deadline, redirect: 'error',
    });
  }
  function check(res: Response, path: string) {
    if (!res.ok) throw Error('GitLab HTTP ' + res.status + ' at ' + path.split('?')[0]);
  }
  async function json<T>(path: string, method = 'GET', body?: object, credential?: string): Promise<T> {
    const res = await request(path, method, body, credential);
    check(res, path);
    return res.json();
  }
  async function lookup<T>(path: string, credential?: string, knownPresent = false): Promise<T | undefined> {
    const get = () => request(path, 'GET', undefined, credential);
    const res = knownPresent ? await waitForGitLab(get) : await get();
    if (!knownPresent && res.status === 404) return;
    check(res, path);
    return res.json();
  }
  async function all<T>(path: string, credential?: string) {
    const items: T[] = [];
    let page = '1';
    while (page) {
      const res = await request(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page, 'GET', undefined, credential);
      check(res, path);
      items.push(...await res.json() as T[]);
      page = res.headers.get('x-next-page') ?? '';
    }
    return items;
  }
  const user = async (name: string) => (await json<User[]>('/users?username=' + encodeURIComponent(name)))[0];
  const groupIds = new Set<number>();
  for (const ref of list(env.DETENT_TARGET_GROUPS)) {
    const group = await json<{ id: number }>('/groups/' + encodeURIComponent(ref));
    groupIds.add(group.id);
  }
  let bot: User | undefined;
  if (token) {
    const res = await request('/user', 'GET', undefined, token);
    if (res.ok) {
      const identity: User = await res.json();
      if ((!admin && !env.DETENT_BOT_USERNAME) || identity.username === username) bot = identity;
      else if (!admin || env.GITLAB_TOKEN) throw Error('Supplied PAT belongs to a different bot username');
    } else if (res.status !== 401 || !admin || env.GITLAB_TOKEN) check(res, '/user');
  }
  if (!bot) {
    bot = await user(username) ?? await json<User>('/users', 'POST', {
      username, name: env.DETENT_BOT_NAME ?? 'Detent Bot', email: env.DETENT_BOT_EMAIL ?? 'detent-bot@detent.local',
      force_random_password: true, skip_confirmation: true,
    });
    const expiresAt = env.DETENT_BOT_TOKEN_EXPIRES_AT ?? new Date(Date.now() + 364 * 86_400_000).toISOString().slice(0, 10);
    const pat = await json<{ token: string }>('/users/' + bot.id + '/personal_access_tokens', 'POST', {
      name: 'Detent', scopes: ['api', 'read_repository', 'write_repository'], expires_at: expiresAt,
    });
    token = pat.token;
  }

  async function initializeRepository(p: Project) {
    const branch = p.default_branch || 'main';
    const file = '/projects/' + p.id + '/repository/files/README.md';
    const written = await waitForGitLab(() => request(file, 'POST', {
      branch, content: '# ' + p.path_with_namespace + '\n', commit_message: 'Initialize repository',
    }));
    if (!written.ok && (written.status !== 400 || !await lookup(file + '?ref=' + encodeURIComponent(branch)))) check(written, file);
    await written.body?.cancel();
    p.default_branch = branch;
  }
  const namespaces = new Map<string, Promise<{ id: number }>>();
  function namespace(fullPath: string, path: string, parent_id?: number) {
    let pending = namespaces.get(fullPath);
    if (!pending) {
      pending = lookup<{ id: number }>('/namespaces/' + encodeURIComponent(fullPath)).then(existing =>
        existing ?? json<{ id: number }>('/groups', 'POST', { name: path, path, parent_id }));
      namespaces.set(fullPath, pending);
    }
    return pending;
  }
  async function project(ref: string, initializeWithReadme: boolean) {
    const found = await lookup<Project & { empty_repo?: boolean }>('/projects/' + encodeURIComponent(ref));
    if (found) {
      const readmeInitialized = initializeWithReadme && (found.empty_repo === true || !found.default_branch);
      if (readmeInitialized) await initializeRepository(found);
      return { project: found, created: false, readmeInitialized };
    }
    const parts = ref.split('/');
    if (parts.length < 2 || parts.some(p => !/^[\w-][\w.-]*$/.test(p)))
      throw Error('Missing project. Creation requires a namespace/project path: ' + ref);
    const name = parts.pop()!;
    let parent: number | undefined;
    let groupPath = '';
    for (const path of parts) {
      groupPath = groupPath ? groupPath + '/' + path : path;
      parent = (await namespace(groupPath, path, parent)).id;
    }
    const created = await json<Project>('/projects', 'POST', {
      name, path: name, namespace_id: parent, initialize_with_readme: false,
    });
    if (initializeWithReadme) await initializeRepository(created);
    return { project: created, created: true, readmeInitialized: initializeWithReadme };
  }
  async function member(resource: string, u: User, level: number, reconcileGroup = false) {
    const path = resource + '/members';
    const effective = await lookup<{ access_level: number }>(path + '/all/' + u.id);
    const direct = effective && (reconcileGroup || effective.access_level < level)
      ? await lookup<{ access_level: number }>(path + '/' + u.id) : null;
    if (effective && effective.access_level >= level && !(reconcileGroup && direct?.access_level === 40)) return false;
    if (reconcileGroup && direct?.access_level === 40 && (!admin || admin === token))
      throw Error('将旧目标群组授权从 Maintainer 调整为 Developer 需要单独的 GITLAB_ADMIN_TOKEN 维护成员与 Webhook。');
    await json(direct ? path + '/' + u.id : path, direct ? 'PUT' : 'POST', { user_id: u.id, access_level: level });
    return true;
  }

  const { project: hub, created, readmeInitialized } = await project(env.GITLAB_HUB_PROJECT_ID || env.DETENT_HUB_PROJECT || 'ai/workspace-hub', true);
  const root = '/projects/' + hub.id;
  hub.default_branch ||= 'main';
  if (admin) {
    await member(root, bot, 50);
  } else {
    const access = await lookup<{ access_level: number }>(root + '/members/all/' + bot.id, token);
    if (!access || access.access_level < 40)
      throw Error('Grant @' + bot.username + ' Maintainer (40) or Owner (50) on the Hub project ' + hub.path_with_namespace + ' first');
  }
  const branch = root + '/repository/branches/' + encodeURIComponent(hub.default_branch);
  const ready = await waitForGitLab(() => request(branch, 'GET', undefined, token));
  check(ready, branch);
  const head = (await ready.json() as { commit?: { id: string } }).commit?.id;
  const templateDir = env.DETENT_HUB_TEMPLATE_DIR ?? fileURLToPath(new URL('../examples/hub-workspace', import.meta.url));
  const files = new Set(await templateFiles(templateDir));
  const templateInstructions = files.has('AGENTS.md') ? 'AGENTS.md' : 'AGENT.md';
  const hasLegacy = files.delete('AGENT.md');
  const override = env.DETENT_AGENTS_MD_FILE ?? env.DETENT_AGENT_MD_FILE;
  if (override || hasLegacy) files.add('AGENTS.md');
  const manifestPath = '.detent-template-baseline.json';
  files.delete(manifestPath);
  type RemoteFile = { content: string; last_commit_id: string };
  const at = head ?? hub.default_branch;
  const readAt = (path: string, ref: string) => lookup<RemoteFile>(root + '/repository/files/' +
    encodeURIComponent(path) + '?ref=' + encodeURIComponent(ref), token, readmeInitialized && path === 'README.md' && ref === at);
  const manifest = created ? null : await readAt(manifestPath, at);
  const previousTemplates = new Map<string, string>();
  if (manifest) {
    const data: unknown = JSON.parse(Buffer.from(manifest.content, 'base64').toString());
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid Hub template baseline');
    for (const [path, value] of Object.entries(data)) {
      if (typeof value !== 'string') throw Error('Invalid Hub template baseline entry');
      previousTemplates.set(path, value);
    }
  }
  const current = new Map<string, RemoteFile | null>();
  const official = new Map<string, string>();
  for (const path of [...files].sort()) {
    const existing = created && path !== 'README.md' ? null : await readAt(path, at);
    if (path === 'AGENTS.md' && !existing && !created && await readAt('AGENT.md', at)) continue;
    const source = path === 'AGENTS.md' ? override ?? resolve(templateDir, templateInstructions) : resolve(templateDir, path);
    current.set(path, existing ?? null);
    official.set(path, await readFile(source, 'base64'));
    if (manifest || created || !existing || !head) continue;
    // Older installations recorded the original published bytes in a seed commit.
    const history = await all<{ id: string; title: string }>(root + '/repository/commits?ref_name=' +
      encodeURIComponent(head) + '&path=' + encodeURIComponent(path), token);
    const seed = history.find(c => c.title === 'Seed Detent workspace templates');
    if (seed) {
      const original = await readAt(path, seed.id);
      if (original) previousTemplates.set(path, original.content.replace(/\s/g, ''));
    }
  }
  const upgrading = Boolean(manifest || previousTemplates.size);
  type Action = { action: 'delete'; content?: undefined; file_path: string; last_commit_id: string } | { action: 'create' | 'update'; file_path: string; content: string; encoding: 'base64'; last_commit_id?: string };
  const actions: Action[] = [];
  const next = new Map(previousTemplates);
  for (const [path, upstream] of official) {
    const file = current.get(path);
    const prior = previousTemplates.get(path);
    const local = file?.content.replace(/\s/g, '');
    if (file && prior === undefined && !(created && path === 'README.md')) continue;
    if (!file && prior !== undefined) continue; // Retain a team's intentional deletion.
    const merged = prior !== undefined && local !== undefined ? await mergeTemplate(path, local, prior, upstream) : upstream;
    next.set(path, upstream);
    if (merged !== local) actions.push({ action: file ? 'update' : 'create', file_path: path, content: merged,
      encoding: 'base64', ...(file && { last_commit_id: file.last_commit_id }) });
  }
  for (const [path, original] of previousTemplates) {
    if (files.has(path) || !path.startsWith('.claude/agents/') || !path.endsWith('.md')) continue;
    const file = await readAt(path, at);
    if (file && file.content.replace(/\s/g, '') === original)
      actions.push({ action: 'delete', file_path: path, last_commit_id: file.last_commit_id });
    next.delete(path);
  }
  const baseline = Buffer.from(JSON.stringify(Object.fromEntries(next), null, 2) + '\n').toString('base64');
  if (next.size && (manifest ? baseline !== manifest.content.replace(/\s/g, '') : actions.length)) {
    actions.push({ action: manifest ? 'update' : 'create', file_path: manifestPath, content: baseline,
      encoding: 'base64', ...(manifest && { last_commit_id: manifest.last_commit_id }) });
  }
  if (actions.length && upgrading) {
    if (!head) throw Error('Cannot upgrade templates without a pinned Hub revision');
    const digest = createHash('sha256').update(baseline).digest('hex').slice(0, 32);
    const source = 'detent/upgrade-' + digest;
    const ref = root + '/repository/branches/' + encodeURIComponent(source);
    async function verifyProposal() {
      const tip = await lookup<{ commit: { id: string; parent_ids: string[] } }>(ref, token);
      if (!tip) return false;
      if (tip.commit.parent_ids.length !== 1 || tip.commit.parent_ids[0] !== head) throw Error('Unexpected Hub upgrade branch parent');
      const diff = await all<{ new_path: string }>(root + '/repository/commits/' + tip.commit.id + '/diff', token);
      if (diff.length !== actions.length || diff.some(d => !actions.some(a => a.file_path === d.new_path)))
        throw Error('Unexpected files on Hub upgrade branch');
      for (const action of actions) {
        if ((await readAt(action.file_path, tip.commit.id))?.content.replace(/\s/g, '') !== action.content)
          throw Error('Unexpected Hub upgrade branch content: ' + action.file_path);
      }
      return true;
    }
    if (!await verifyProposal()) {
      const path = root + '/repository/commits';
      const result = await request(path, 'POST', { branch: source, start_sha: head,
        commit_message: 'Propose Detent workspace template upgrade', actions }, token);
      if (!result.ok && !await verifyProposal()) check(result, path);
      await result.body?.cancel();
    }
    const reviews = root + '/merge_requests';
    const existing = async () => (await all<{ source_project_id: number; target_project_id: number }>(
      reviews + '?state=opened&source_branch=' + encodeURIComponent(source) +
      '&target_branch=' + encodeURIComponent(hub.default_branch!), token))
      .filter(mr => mr.source_project_id === hub.id && mr.target_project_id === hub.id);
    if (!(await existing()).length) {
      const result = await request(reviews, 'POST', { source_branch: source, target_branch: hub.default_branch,
        title: '升级 Detent 工作区模板', description: '保留当前 Hub 的团队配置。请维护者评审模板和安装基线的变更。' }, token);
      if (!result.ok && !(await existing()).length) check(result, reviews);
      await result.body?.cancel();
    }
  } else if (actions.length) {
    const path = root + '/repository/commits';
    for (let start = 0; start < actions.length;) {
      const batch: Action[] = [];
      let bytes = 0;
      do {
        const action = actions[start++];
        batch.push(action);
        bytes += action.content?.length ?? 0;
      } while (start < actions.length && batch.length < 50 && bytes + (actions[start].content?.length ?? 0) <= 4 * 1024 * 1024);
      const result = await waitForGitLab(() => request(path, 'POST', {
        branch: hub.default_branch, commit_message: 'Seed Detent workspace templates', actions: batch,
      }, token));
      check(result, path);
      await result.body?.cancel();
    }
  }
  const labels = await all<{ name: string }>(root + '/labels', token);
  const palette: Record<string, string> = {
    'detent::planning': '#428BCA', 'detent::waiting-approval': '#E67E22', 'detent::coding': '#1F75CB',
    'detent::idle': '#7F8C8D', 'detent::failed': '#D9534F', 'detent::done': '#1AAA55',
  };
  await inBatches([...Object.keys(palette), 'role::audit', 'role::code-delivery', 'env::dev', 'env::pre', 'env::prod'], async name => {
    if (!labels.some(l => l.name === name)) await json(root + '/labels', 'POST', { name, color: palette[name] ?? '#6B4FBB' }, token);
  });
  for (const entry of list(env.DETENT_HUB_MEMBERS)) {
    const match = /^([^:]+):(10|15|20|30|40|50)$/.exec(entry);
    if (!match) throw Error('Expected username:access_level in DETENT_HUB_MEMBERS');
    const u = await user(match[1]);
    if (!u) throw Error('Unknown GitLab member ' + match[1]);
    await member(root, u, Number(match[2]));
  }

  const projects = new Map([[hub.id, hub]]);
  const targets = new Set<number>();
  function addTarget(p: Project) {
    projects.set(p.id, p);
    targets.add(p.id);
  }
  const refs = [...new Set(list(env.DETENT_TARGET_PROJECTS))];
  for (const result of await inBatches(refs, ref => project(ref, true))) addTarget(result.project);
  for (const id of groupIds) {
    const path = '/groups/' + id;
    await member(path, bot, 30, true);
    for (const p of await all<Project>(path + '/projects?include_subgroups=true&archived=false'))
      addTarget(p);
  }
  await inBatches([...projects.values()], async p => {
    const isHub = p.id === hub.id;
    if (!isHub) await member('/projects/' + p.id, bot, 30);
    const credential = isHub ? token : admin || token;
    const path = '/projects/' + p.id + '/hooks';
    const hook = (await all<{ id: number; url: string; push_events?: boolean }>(path, credential)).find(h => h.url === hookUrl);
    await json(hook ? path + '/' + hook.id : path, hook ? 'PUT' : 'POST', {
      ...DETENT_WEBHOOK_EVENTS, push_events: hook?.push_events ?? DETENT_WEBHOOK_EVENTS.push_events, url: hookUrl, token: secret, enable_ssl_verification: ssl === 'true',
    }, credential);
  });

  const template = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  const defaults = parseEnv(template);
  const output: Record<string, string> = Object.fromEntries(Object.entries(previous).filter((entry): entry is [string, string] => entry[1] !== undefined));
  for (const [, key] of template.matchAll(/^(?:# )?([A-Z][A-Z_0-9]*)=/gm)) {
    const value = key === 'DETENT_PUBLIC_URL' ? publicUrl : env[key] ?? previous[key] ?? defaults[key];
    if (value !== undefined) output[key] = value;
  }
  for (const [key, value] of Object.entries({ ...previous, ...env })) {
    if (/^DETENT_SECRET_[A-Z0-9_]+$/.test(key) && value?.trim()) output[key] = value;
  }
  Object.assign(output, { GITLAB_BASE_URL: base, GITLAB_TOKEN: token, GITLAB_WEBHOOK_SECRET: secret,
    GITLAB_HUB_PROJECT_ID: String(hub.id), GITLAB_HUB_DEFAULT_BRANCH: hub.default_branch });
  const lines = Object.entries(output).map(([key, value]) => {
    // Verify the exact dotenv representation, including whitespace, quotes and literal backslashes.
    if (/^[a-zA-Z0-9_./,:@%+=-]*$/.test(value)) return key + '=' + value;
    for (const quote of ["'", '"', '`', '']) {
      if (quote && value.includes(quote)) continue;
      const line = key + '=' + quote + value + quote;
      if (parseEnv(line)[key] === value) return line;
    }
    throw Error('Cannot encode ' + key + ' in a Node environment file');
  });
  const tmp = out + '.' + randomUUID();
  try {
    await writeFile(tmp, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    await rename(tmp, out);
  } finally {
    await rm(tmp, { force: true });
  }
  if (values['welcome-issue'] || env.DETENT_WELCOME_ISSUE === 'true') {
    const path = root + '/issues';
    if ((await json<unknown[]>(path + '?per_page=1', 'GET', undefined, token)).length === 0) {
      const names = [...projects.values()].filter(p => targets.has(p.id)).map(p => '- `' + p.path_with_namespace + '`');
      const description = [
        '你好，我是 @' + bot.username + '！在 [Hub 工单入口](' + hub.web_url + '/-/issues/new) 新建 Issue，选择模板，写下目标仓库和任务。',
        ['| 场景 | 模板或标签 | 适用说明 |', '| --- | --- | --- |',
          '| 巡检 | `audit` | 排查主机、进程或端口，获取诊断证据 |',
          '| 代码交付 | `code-delivery` | 修改一个或多个仓库，提交 MR 评审 |',
          '| 环境变更 | `env-ops` | 调参、部署或回退指定环境 |',
          '| 发布 | `release` | 锁定提交打 Tag，按需逐环境发布 |',
          '| 仓库接入 | `onboarding` | 检查权限，接入已有项目或新建仓库 |'].join('\n'),
        '在任务工单中发送 `/help` 请求帮助，使用 `/status` 查看进度。在审批卡上点 👍 同意或 👎 拒绝。',
        '需要评审代码时，把目标项目的 MR 分配给 @' + bot.username + '。',
        '**已接入的目标项目**\n' + (names.join('\n') || '尚未配置目标项目。'),
      ].join('\n\n');
      check(await request(path, 'POST', { title: '🎉 Detent 已就绪 — 1 分钟上手与接入自检', description }, token), path);
    }
  }
  const log = options.log ?? console.log;
  log('Bot @' + bot.username);
  for (const p of projects.values()) log(p.path_with_namespace + ' (#' + p.id + ') → ' + hookUrl);
  log('Environment written to ' + out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  bootstrap().catch(error => { console.error(error.message); process.exitCode = 1; });
