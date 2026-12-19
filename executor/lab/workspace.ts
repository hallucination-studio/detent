import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { installProfile } from '../../colleague/profile.ts';
import { assertSupportedDriver, selectIsolationDriver, type IsolationDriver, type IsolationLaunch } from '../../runtime/src/index.ts';
import { materializeReadOnlySnapshot, syncRepoMirror } from '../connectors/git.ts';
import { loadHubRepository, synthesizeHubReadAdapters, type HubProjectSpec } from '../hub.ts';
import { isPermittedServiceOrigin, responseBytes, visible, redactOutbound } from '../connectors/types.ts';
import { applyAuthRecipe } from '../exchange/auth-recipes.ts';
import type { ResolvedConnection } from '../exchange/envelope.ts';
import { createObserve, type WatchTools, type Sources } from '../observe.ts';
import { createModelProxy } from './model-proxy.ts';
import { digest } from '../seal.ts';
import { memoryPartition, type Principal } from './memory.ts';
import { stageSkills, type SkillContracts } from './skills.ts';
import type { ProposalTools } from '../proposals.ts';

export interface LabConfig {
  apiKey: string;
  baseUrl?: string;
  provider?: 'deepseek-official' | 'openai-compatible';
  model?: string;
  sources?: Sources;
  callerProjects?: string[];
  skillsDir?: string;
  memoryDir?: string;
  sessionId?: string;
  watchTools?: WatchTools;
  skillContracts?: SkillContracts;
  maxSnapshots?: number;
  testDriver?: IsolationDriver;
}

type LabIdentity = Omit<Principal, 'projectId' | 'internal'> & Partial<Pick<Principal, 'projectId' | 'internal'>> &
  { topic?: string; threadScope?: string };

interface RepoSnapshot {
  alias: string; project: string; role: string; projectId: number | string;
  defaultBranch: string; revision: string; path: string;
}

function validAlias(alias: string) {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(alias) && !['.', '..', '.git'].includes(alias.toLowerCase());
}

export async function syncHubProjectSnapshots(config: Pick<LabConfig, 'memoryDir' | 'callerProjects' | 'sources' | 'maxSnapshots'>,
  identity: LabIdentity, root: string, projects: readonly HubProjectSpec[], gitlabConn: ResolvedConnection) {
  const repoSnapshots: RepoSnapshot[] = [];
  const { envelope, readAuth } = gitlabConn;
  if (envelope.carrier !== 'http' || !envelope.read || !readAuth || !isPermittedServiceOrigin(envelope.origin) ||
      envelope.level && !visible(envelope.level, identity.audience)) return repoSnapshots;
  const readToken = readAuth.value ?? readAuth.token ?? config.sources?.git?.readToken;
  if (!readToken) return repoSnapshots;
  const caller = identity.projectId === undefined ? undefined : String(identity.projectId);
  const selected = caller === undefined || config.callerProjects?.includes(caller) ? projects :
    projects.filter(project => Object.values(project.repositories).some(repo => String(repo.projectId) === caller));
  if (!selected.length) return repoSnapshots;
  const base = envelope.origin.replace(/\/+$/, '').replace(/\/api\/v4$/, '');
  const reposDir = join(root, 'repos');
  let mirrorRoot: string;
  try {
    mirrorRoot = config.memoryDir ? join(realpathSync(config.memoryDir), '.repo-mirrors') : join(root, 'mirrors');
    mkdirSync(mirrorRoot, { recursive: true, mode: 0o700 });
    mkdirSync(reposDir, { mode: 0o700 });
  } catch { return repoSnapshots; }

  const entries = selected.flatMap(project => Object.entries(project.repositories).map(([role, repo]) => ({ project, role, repo })));
  const maxSnapshots = config.maxSnapshots ?? 64;
  if (entries.length > maxSnapshots) {
    throw Error(`SNAPSHOT_LIMIT_EXCEEDED: ${entries.length} > ${maxSnapshots}`);
  }
  for (const { project, role, repo } of entries) {
    const alias = selected.length === 1 ? role : project.id + '--' + role;
    if (!validAlias(alias) || repo.binding && repo.binding !== envelope.binding) continue;
    try {
      const url = new URL(base + '/api/v4/projects/' + encodeURIComponent(String(repo.projectId)));
      const headers = applyAuthRecipe(envelope.read, readAuth, { method: 'GET', pathWithQuery: url.pathname });
      const response = await (gitlabConn.fetch ?? fetch)(url.href,
        { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) { await response.body?.cancel(); continue; }
      const { id, visibility, path_with_namespace, default_branch, empty_repo } =
        JSON.parse((await responseBytes(response, 2 << 20)).toString());
      const level = visibility === 'public' ? 'public' : visibility === 'internal' ? 'internal' : 'confidential';
      if (!visible(level, identity.audience) || empty_repo === true || !Number.isSafeInteger(Number(id)) || Number(id) <= 0 ||
          typeof path_with_namespace !== 'string' || !/^[\w./-]+$/.test(path_with_namespace)) continue;
      if (identity.channel === 'gitlab' && level === 'confidential') {
        const speakerId = Number(identity.speakerId);
        if (!Number.isSafeInteger(speakerId) || speakerId <= 0) continue;
        const memberUrl = new URL(base + '/api/v4/projects/' + Number(id) + '/members/all/' + speakerId);
        const memberHeaders = applyAuthRecipe(envelope.read, readAuth, { method: 'GET', pathWithQuery: memberUrl.pathname });
        const memberRes = await (gitlabConn.fetch ?? fetch)(memberUrl.href,
          { method: 'GET', headers: memberHeaders, redirect: 'error', signal: AbortSignal.timeout(5000) }).catch(() => undefined);
        if (!memberRes?.ok) { await memberRes?.body?.cancel(); continue; }
        const member = JSON.parse((await responseBytes(memberRes, 256 << 10)).toString()) as {
          id?: number; state?: string; access_level?: number; expires_at?: string | null;
        };
        const minAccess = identity.internal ? 30 : 20;
        if (member.id !== speakerId || member.state !== 'active' || !Number.isInteger(member.access_level) ||
            member.access_level! < minAccess || (member.expires_at != null && !(Date.parse(member.expires_at) > Date.now()))) continue;
      }
      const namespace = path_with_namespace.replace(/^\/+/, '').replace(/\.git$/, '');
      if (namespace.split('/').some(part => !part || part === '.' || part === '..')) continue;
      const remoteUrl = base + '/' + namespace + '.git';
      const defaultBranch = repo.defaultBranch || default_branch || 'main';
      const mirror = join(mirrorRoot, 'gitlab-' + Number(id) + '.git');
      const revision = syncRepoMirror(mirror, { remoteUrl, ref: defaultBranch, readToken, timeoutMs: 8000 });
      const dir = join(reposDir, alias);
      mkdirSync(dir, { mode: 0o700 });
      try { materializeReadOnlySnapshot(mirror, dir, revision); }
      catch { rmSync(dir, { recursive: true, force: true }); continue; }
      repoSnapshots.push({ alias, project: project.id, role, projectId: repo.projectId, defaultBranch, revision,
        path: '../repos/' + alias });
    } catch { continue; }
  }
  return repoSnapshots;
}

export async function openLab(config: LabConfig, identity: LabIdentity,
  verify: () => Promise<boolean>, tools?: ProposalTools) {
  const { testDriver } = config;
  if (testDriver !== undefined && process.env.VITEST !== 'true') throw Error('TEST_DRIVER_DISABLED');
  if (!await verify()) throw Error('ACCESS_DENIED');
  const memory = config.memoryDir ? memoryPartition(config.memoryDir, identity) : undefined;
  if (memory && config.skillsDir) {
    const skills = realpathSync(config.skillsDir);
    if ((skills + sep).startsWith(memory.root + sep) || (memory.root + sep).startsWith(skills + sep))
      throw Error('OVERLAPPING_SKILLS');
  }
  if (!testDriver) assertSupportedDriver();
  const driver = testDriver ?? selectIsolationDriver();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-lab-')));
  const ttlMs = 15 * 60_000;
  const sessionId = config.sessionId ?? 'session-' + randomUUID().replaceAll('-', '');
  const expiresAt = Date.now() + ttlMs;
  let closed = false;
  const active = () => !closed && Date.now() < expiresAt;
  const eligible = async () => active() && await verify() && active();
  const configured = config.sources ?? {};
  const provider = config.provider ?? 'deepseek-official';
  const model = config.model ?? 'deepseek-flash';
  const cleanup: (() => void)[] = [() => rmSync(root, { recursive: true, force: true })];
  let harness: DeepSeekHarness | undefined;
  let launch: IsolationLaunch | undefined;
  async function close() {
    closed = true;
    try { await harness?.close(); }
    finally { for (const dispose of cleanup.splice(0).reverse()) dispose(); }
  }
  try {
    const [workspace, sessionHome, tmpDir, plugins] = ['workspace', 'home', 'tmp', 'plugins'].map(name => {
      const path = join(root, name);
      mkdirSync(path, { mode: 0o700 });
      return path;
    });
    const roomSkills = join(root, 'skills');
    stageSkills(roomSkills, memory?.catalog, config.skillContracts);
    const git = configured.git;
    const revision = git && visible(git.level, identity.audience) ? syncRepoMirror(git.repo, git) : undefined;
    const hub = git && revision ? loadHubRepository(git.repo, revision, { ...configured, git: { ...git, ref: revision } }) : undefined;
    const sources = { ...hub?.sources ?? configured };
    if (hub && configured.connections) {
      const reads = synthesizeHubReadAdapters(hub, configured.connections, { callerProjects: config.callerProjects,
        defaultLevel: git?.level });
      sources.adapters = [...sources.adapters ?? [], ...reads];
    }
    if (sources.adapters && identity.projectId !== undefined) sources.adapters = sources.adapters.filter(a =>
      a.callerProjects ? a.callerProjects.includes(String(identity.projectId)) : !a.projectId || a.projectId === String(identity.projectId));
    const snapshots: string[] = [];
    const revisions: Record<string, string> | undefined = configured.repos && Object.create(null);
    for (const skill of hub?.hubSkills ?? []) {
      const dir = join(roomSkills, skill.name);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, 'SKILL.md'), skill.markdown, { mode: 0o400, flag: 'wx' });
      if (skill.scripts) {
        const scripts = join(dir, 'scripts');
        mkdirSync(scripts, { mode: 0o700 });
        for (const [name, body] of Object.entries(skill.scripts))
          writeFileSync(join(scripts, name), body, { mode: 0o400, flag: 'wx' });
      }
    }
    if (configured.repos && revisions) {
      sources.repos = { ...configured.repos };
      if (git && revision && !Object.hasOwn(configured.repos, 'hub'))
        sources.repos.hub = { ...git, ref: revision, remoteUrl: undefined };
      for (const [alias, source] of Object.entries(sources.repos)) {
        if (!visible(source.level, identity.audience)) continue;
        if (!validAlias(alias)) throw Error('INVALID_REPO_ALIAS');
        const sha = syncRepoMirror(source.repo, source);
        const dir = join(workspace, alias);
        mkdirSync(dir, { mode: 0o700 });
        revisions[alias] = materializeReadOnlySnapshot(source.repo, dir, sha);
        sources.repos[alias] = { ...source, ref: sha };
        snapshots.push(dir);
      }
    } else if (git && revision) materializeReadOnlySnapshot(git.repo, workspace, revision);
    const gitlabConn = sources.connections?.get('gitlab');
    const repoSnapshots = !configured.repos && hub?.hubProjects.length && gitlabConn
      ? await syncHubProjectSnapshots(config, identity, root, hub.hubProjects, gitlabConn) : [];
    if (repoSnapshots.length) {
      const reposDir = join(root, 'repos');
      snapshots.push(reposDir, ...repoSnapshots.map(repo => join(reposDir, repo.alias)));
    }
    const profile = installProfile(sessionHome, plugins, !testDriver && driver.platform === 'linux');
    // PTC cannot nest Seatbelt. Only the outer-driver launch receives this overlay.
    const policy = join(root, 'isolation.patch.yml');
    writeFileSync(policy, [
      '- id: sandbox-policy', '  config:', '    mode: danger-full-access', '    workspaceRoot: !!js process.cwd()',
      '- id: approval', '  config:', '    policy: ask',
    ].join('\n'), { mode: 0o400 });
    const observe = await createObserve(sources, eligible, tools, config.watchTools);
    cleanup.push(observe.close);
    const reads = observe.issue({ ...identity, sessionId, expiresAt });
    const credentials = [config.apiKey, reads.token, git?.readToken ?? '', process.env.DETENT_WORKER_SECRET ?? '',
      ...[...sources.connections?.values() ?? []].flatMap(c => [...c.allSecrets, ...Object.values(c.secrets)]),
      ...hub?.extraSecrets ?? [], ...(configured.http ?? []).map(source => source.readToken ?? ''),
      ...Object.values(configured.repos ?? {}).map(source => source.readToken ?? '')];
    const proxy = await createModelProxy({ apiKey: config.apiKey, baseUrl: config.baseUrl, provider, eligible, secrets: credentials });
    cleanup.push(proxy.close);
    const inference = proxy.issue({ sessionId, allowedModels: [model], maxRequests: 256,
      maxOutputTokensPerRequest: 8192, maxTotalOutputTokens: 524288, ttlMs });
    cleanup.push(inference.revoke, reads.revoke);
    credentials.push(inference.token);
    const clean = (raw: string) => redactOutbound(raw, credentials, true);
    const context = join(root, 'context.json');
    function updateContext(commitments: string[]) {
      const serialized = JSON.stringify({ channel: identity.channel, speakerId: identity.speakerId,
        audience: identity.audience, revision, revisions, capabilities: observe.capabilities(identity.audience),
        ...(repoSnapshots.length > 0 && { repoSnapshots }),
        time: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(), commitments });
      writeFileSync(context, serialized, { mode: 0o400 });
      return serialized;
    }
    updateContext([]);
    launch = driver.prepareLaunch({ workspace, sessionHome, tmpDir, instructions: context,
      memory: memory && { root: memory.root, history: memory.history, origin: memory.origin },
      // DSH rewrites cordis.yml at boot. Protect the profile inputs individually.
      patches: [], readonlyPaths: [...snapshots, plugins, policy, roomSkills, join(profile, 'package.json'), join(profile, 'cordis.patch.yml')],
      skillsDir: config.skillsDir,
      allowedEndpoints: [proxy, observe].map(({ port }) => ({ host: '127.0.0.1', port })) });
    cleanup.push(launch.cleanup);
    const env = {
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', LANG: 'en_US.UTF-8', HOME: sessionHome, TMPDIR: tmpDir,
      DSH_TELEMETRY_DISABLED: '1', DETENT_CONTEXT_FILE: context, DETENT_SKILLS_DIR: config.skillsDir,
      DETENT_HISTORY_DIR: memory?.history, DETENT_ROOM_SKILLS: roomSkills,
      DETENT_ROOM_STORAGE: memory && join(memory.history, 'rooms', digest([identity.topic, identity.threadScope])),
      DETENT_MODEL_PROXY_URL: proxy.url, DETENT_MODEL_SESSION_TOKEN: inference.token,
      DETENT_MODEL_PROVIDER: provider, DETENT_MODEL_NAME: model,
      DETENT_OBSERVE_URL: observe.url + '/mcp', DETENT_OBSERVE_TOKEN: reads.token,
    };
    const dsh = harness = new DeepSeekHarness({ profile: 'colleague', dshHome: sessionHome, dshBin: launch.dshBin,
      processCwd: workspace, cwd: memory?.origin ?? workspace, patches: [policy, ...launch.extraPatches], env, provider,
      model, maxTokens: 8192, initializeTimeoutMs: 20000, disposeEofGraceMs: 15000, approvalRequests: true,
      onUserQuestion: async () => ({ cancelled: true }) });
    dsh.client.start();
    dsh.client.onRequest(async (method, args) => ({
      outcome: method === 'approval/request' && ['bash', 'write', 'edit', 'read'].includes(String(args.toolName))
        && await eligible() ? 'allowed-once' : 'rejected',
    }));
    await dsh.start();
    if (memory && config.sessionId) {
      // A working-directory request creates an unknown session. Restore first so
      // it cannot shadow the existing history after a Lab has been discarded.
      try { await dsh.resumeSession(sessionId); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'session "' + sessionId + '" not found') throw error;
      }
    }
    // Native session_search compares header.cwd. Keep that origin stable while
    // every command, edit and child starts in a fresh, disposable checkout.
    if (memory && await dsh.session(sessionId).setWorkingDirectory(workspace) !== workspace)
      throw Error('WORKSPACE_MISMATCH');
    return { sessionId, workspace, sessionHome, tmpDir, expiresAt, revision, revisions, repoSnapshots, close, clean, usage: inference.usage, isolation: launch.describe(),
      async run(input: string, commitments: string[] = []) {
        if (!await eligible()) throw Error('ACCESS_DENIED');
        let nextContext = '';
        chmodSync(context, 0o600);
        try { nextContext = updateContext(commitments); } finally { chmodSync(context, 0o400); }
        await launch?.syncContext?.(nextContext);
        const safe = credentials.reduce((raw, key) => key ? raw.replaceAll(key, '[redacted]') : raw, input);
        const result = await dsh.run(safe, { sessionId });
        if (!await eligible()) throw Error('ACCESS_DENIED');
        await launch?.syncHistory?.();
        return result;
      } };
  } catch (error) {
    await close();
    throw error;
  }
}
