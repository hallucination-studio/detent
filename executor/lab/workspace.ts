import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { installProfile } from '../../colleague/profile.ts';
import {
  ExecutionSshService,
  LinuxRootlessDriver,
  MacosSeatbeltDriver,
  RuntimeBridge,
  SessionStore,
  assertIsolationSatisfied,
  assertSupportedDriver,
  computeSessionKey,
  selectIsolationDriver,
  type ExecutionLease,
  type IsolationDriver,
  type IsolationLaunch,
  type SessionPartitionKey,
  type SessionWriterLeaseBackend,
} from '../../runtime/src/index.ts';
import { materializeReadOnlySnapshot, syncRepoMirror } from '../connectors/git.ts';
import { loadHubRepository, synthesizeHubReadAdapters, type HubProjectSpec, type HubSkill } from '../hub.ts';
import { isPermittedServiceOrigin, redactOutbound, visible, type Classification } from '../connectors/types.ts';
import type { ConnectionRegistry, ResolvedConnection } from '../exchange/envelope.ts';
import { createObserve, type WatchTools, type Sources } from '../observe.ts';
import { createModelProxy } from './model-proxy.ts';
import { digest } from '../seal.ts';
import { memoryPartition, type Principal } from './memory.ts';
import { stageHubSkills, stageSkills, type ApprovedHubSkill } from './skills.ts';
import type { ProposalTools } from '../proposals.ts';

const IMAGE_REF_RE = /^[a-zA-Z0-9][\w./:@-]*$/;
const SLUG_RE = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/;

/** Valid DSH non-escape lab tools allowed through `approval/request` inside the isolated sandbox. */
const LAB_ALLOWED_APPROVAL_TOOLS = new Set<string>([
  'bash', 'read', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  'grep', 'glob', 'ls', 'rg',
  'todo_write', 'skill', 'subagent', 'subagent_fork', 'subagent_wait', 'subagent_status',
  'ptc', 'workflow',
  'session_query', 'session_search', 'session_trace', 'session_event_read',
  'create_goal', 'get_goal', 'update_goal', 'disarm_goal',
  'schedule_create', 'schedule_list', 'schedule_delete',
  'experience_record', 'experience_revise',
  'prepare_workspace', 'register_watch', 'receipt_status',
]);

function isAllowedLabApprovalTool(toolName: string): boolean {
  return LAB_ALLOWED_APPROVAL_TOOLS.has(toolName) || toolName.startsWith('mcp__observe__');
}

interface RepoSnapshotSpec {
  readonly project: string;
  readonly role: string;
  readonly alias: string;
  readonly projectId: number | string;
  readonly binding?: string;
  readonly defaultBranch: string;
  readonly remoteUrl: string;
  readonly level?: Classification;
}

interface ResolvedRepoRemote {
  readonly remoteUrl: string;
  readonly defaultBranch?: string;
  readonly level?: Classification;
  readonly mirrorKey?: string;
  readonly readToken?: string;
  readonly authHeader?: string;
}

type RepoAccessCheck = (
  repoSpec: RepoSnapshotSpec,
  speakerId: string,
  audience: Classification,
) => Promise<boolean>;

type RepoRemoteResolver = (
  repo: {
    project: string;
    role: string;
    alias: string;
    projectId: number | string;
    binding?: string;
    defaultBranch: string;
    remoteUrl?: string;
    level?: Classification;
  },
  connection?: ResolvedConnection,
) => Promise<ResolvedRepoRemote | undefined>;

export interface LabConfig {
  apiKey: string;
  baseUrl?: string;
  provider?: 'deepseek-official' | 'openai-compatible';
  model?: string;
  sources?: Sources;
  callerProjects?: string[];
  skillsDir?: string;
  memoryDir?: string;
  /** Optional read-only team/hub-scoped experience store directory mounted alongside speaker partition. */
  sharedExperienceDir?: string;
  sessionId?: string;
  watchTools?: WatchTools;
  maxSnapshots?: number;
  /** Optional per-project custom toolchain container image for Linux rootless execution. */
  labImage?: string;
  /** Optional base URL for slug-based Git remotes when no binding connection supplies an origin. */
  gitRemoteBaseUrl?: string;
  /** Optional caller-supplied repository access predicate (replaces hardcoded VCS membership checks). */
  canAccessRepo?: RepoAccessCheck;
  /** Optional caller-supplied resolver turning project IDs/slugs into controlled Git clone URLs + metadata. */
  resolveRepoRemote?: RepoRemoteResolver;
  /** Optional durable session writer lease backend (e.g. hub-core MySQL `SessionWriterLeaseStore`). */
  sessionLeaseStore?: SessionWriterLeaseBackend;
  /** Optional shared SessionStore instance across turns/rooms. */
  sessionStore?: SessionStore;
  /** Writer identity string recorded on monotonic `session_writer_epoch` leases. */
  writerOwner?: string;
  /** Optional shared RuntimeBridge instance. */
  runtimeBridge?: RuntimeBridge;
  /** Execution transport mode: direct OS isolation (default) or Zone 3 helper over ExecutionSshService + MuxSession. */
  executionMode?: 'direct' | 'ssh-helper';
  /** Zone 3 helper bundle overrides used when `executionMode === 'ssh-helper'`. */
  helperMuxEntry?: string;
  helperBundleDir?: string;
  helperHash?: string;
  testDriver?: IsolationDriver;
}

type LabIdentity = Omit<Principal, 'projectId' | 'internal'> & Partial<Pick<Principal, 'projectId' | 'internal'>> &
  { topic?: string; threadScope?: string };

interface RepoSnapshot {
  alias: string; project: string; role: string; projectId: number | string;
  defaultBranch: string; revision: string; path: string;
}

type HubRepoEntry = HubProjectSpec['repositories'][string] & { remoteUrl?: string; level?: Classification };
type HubProjectWithImage = HubProjectSpec & { labImage?: string };
type HubSkillWithFiles = HubSkill & { files?: Record<string, string> };

function validAlias(alias: string) {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(alias) && !['.', '..', '.git'].includes(alias.toLowerCase());
}

function validateLabImage(image: string | undefined): string | undefined {
  if (!image) return undefined;
  const trimmed = image.trim();
  if (!IMAGE_REF_RE.test(trimmed)) throw Error('UNSAFE_LAB_IMAGE');
  return trimmed;
}

function pickConnection(connections: ConnectionRegistry | undefined, binding?: string): ResolvedConnection | undefined {
  if (!connections) return undefined;
  if (binding) return connections.get(binding);
  return connections.get('git') ?? [...connections.values()].find(
    c => c.envelope.carrier === 'http' && c.envelope.operations.some(op => op.resourceType === 'project' || op.resourceType === 'repository'),
  );
}

function isAllowedRemoteUrl(raw: string): boolean {
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'file:') return !url.host;
  return isPermittedServiceOrigin(raw);
}

function deriveAuthFromConnection(conn?: ResolvedConnection): { readToken?: string; authHeader?: string } {
  if (!conn || conn.envelope.carrier !== 'http' || !conn.readAuth) return {};
  const token = conn.readAuth.value ?? conn.readAuth.token;
  if (!token) return {};
  const recipe = conn.envelope.read;
  if (recipe?.kind === 'header') {
    return { readToken: token, authHeader: `${recipe.headerName}: ${token}` };
  }
  if (recipe?.kind === 'bearer') {
    return { readToken: token, authHeader: `Authorization: Bearer ${token}` };
  }
  return { readToken: token };
}

function normalizeRemoteBase(origin: string): string {
  return origin.replace(/\/+$/, '').replace(/\/api\/v\d+$/, '');
}

function safeMirrorFileName(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
  if (!safe || safe === '.' || safe === '..') return 'repo-' + digest([key]).slice(0, 24) + '.git';
  return safe.endsWith('.git') ? safe : safe + '.git';
}

interface ExecutionHelperConfig {
  readonly workspace: string;
  readonly leaseId?: string;
  readonly labImage?: string;
  readonly readonlyPaths?: string[];
  readonly helperMuxEntry?: string;
  readonly helperBundleDir?: string;
  readonly helperHash?: string;
  readonly requestTimeoutMs?: number;
}

function selectExecutionDriver(
  platform: NodeJS.Platform = process.platform,
  config: { labImage?: string; helperMuxEntry?: string; helperBundleDir?: string } = {},
): LinuxRootlessDriver | MacosSeatbeltDriver {
  const require = createRequire(import.meta.url);
  const helperMuxEntry = config.helperMuxEntry ?? resolve(dirname(require.resolve('@deepseek-ai/dsh-ssh/helper')), '../../../../dist/runtime/src/helper/main.js');
  const helperDir = config.helperBundleDir ?? dirname(dirname(helperMuxEntry));
  const repoRoot = resolve(helperDir, '../../..');
  switch (platform) {
    case 'linux':
      return new LinuxRootlessDriver({
        image: validateLabImage(config.labImage ?? process.env.DETENT_LINUX_DSH_IMAGE) ?? 'detent-dsh:0.3.0-rc.4',
        dockerBin: process.env.DETENT_LINUX_DOCKER_BIN || undefined,
        helperBundleDir: config.helperBundleDir,
        helperMuxEntry: config.helperMuxEntry,
      });
    case 'darwin':
      return new MacosSeatbeltDriver({
        helperMuxEntry,
        helperDir,
        repoRoot: existsSync(join(repoRoot, 'package.json')) ? repoRoot : undefined,
      });
    default:
      throw Error('UNSUPPORTED_ISOLATION_PLATFORM');
  }
}

/**
 * Allocate an isolated Zone 3 execution lease (`linux-rootless` or `macos-seatbelt`)
 * and attach `ExecutionSshService` + `MuxSession` over the single stdio carrier stream.
 */
async function openExecutionHelper(config: ExecutionHelperConfig): Promise<{
  ctx: Context;
  ssh: ExecutionSshService;
  lease: ExecutionLease;
  close(): Promise<void>;
}> {
  const require = createRequire(import.meta.url);
  const helperEntry = require.resolve('@deepseek-ai/dsh-ssh/helper');
  const helperHash = config.helperHash ?? createHash('sha256').update(readFileSync(helperEntry)).digest('hex');
  const driver = selectExecutionDriver(process.platform, {
    labImage: config.labImage,
    helperMuxEntry: config.helperMuxEntry,
    helperBundleDir: config.helperBundleDir,
  });
  const lease = await driver.allocate({
    leaseId: config.leaseId ?? randomUUID(),
    level: 'strict-ephemeral',
    workspace: config.workspace,
    readonlyPaths: config.readonlyPaths,
    helper: {
      kind: 'node-script',
      node: process.platform === 'linux' && config.helperBundleDir ? join(config.helperBundleDir, 'bin/node') : process.execPath,
      helperPath: helperEntry,
      helperHash,
    },
  });
  if (process.platform === 'linux') {
    assertIsolationSatisfied({ requestedLevel: 'strict-ephemeral', candidate: lease.isolation });
  }
  const ctx = new Context();
  try {
    const fiber = await ctx.plugin(ExecutionSshService, {
      carrier: lease.transport.stream,
      workspace: lease.workspace,
      helperHash,
      requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
      leaseMs: 30_000,
    });
    await fiber.await();
    const ssh = ctx.get('ssh') as unknown as ExecutionSshService;
    return {
      ctx,
      ssh,
      lease,
      close: async () => {
        try { await fiber.dispose(); }
        finally { await lease.destroy(); }
      },
    };
  } catch (error) {
    await lease.destroy();
    throw error;
  }
}

/**
 * Controlled multi-repo read-only snapshot sync for ANY Git remote (GitLab, GitHub, Gitea, bare/local Git repo).
 * Uses caller-supplied `resolveRepoRemote` and `canAccessRepo` predicates with zero vendor-specific REST calls.
 */
export async function syncHubProjectSnapshots(
  config: Pick<LabConfig, 'memoryDir' | 'callerProjects' | 'sources' | 'maxSnapshots' | 'gitRemoteBaseUrl' | 'canAccessRepo' | 'resolveRepoRemote'>,
  identity: LabIdentity,
  root: string,
  projects: readonly HubProjectSpec[],
  connectionsOrSingle?: ConnectionRegistry | ResolvedConnection,
): Promise<RepoSnapshot[]> {
  const repoSnapshots: RepoSnapshot[] = [];
  const connections: ConnectionRegistry | undefined = connectionsOrSingle === undefined
    ? undefined
    : 'envelope' in connectionsOrSingle
      ? new Map([[connectionsOrSingle.envelope.binding, connectionsOrSingle]])
      : connectionsOrSingle;

  const caller = identity.projectId === undefined ? undefined : String(identity.projectId);
  const selected = caller === undefined || config.callerProjects?.includes(caller) ? projects :
    projects.filter(project => Object.values(project.repositories).some(repo => String(repo.projectId) === caller));
  if (!selected.length) return repoSnapshots;

  const reposDir = join(root, 'repos');
  let mirrorRoot: string;
  try {
    mirrorRoot = config.memoryDir ? join(realpathSync(config.memoryDir), '.repo-mirrors') : join(root, 'mirrors');
    mkdirSync(mirrorRoot, { recursive: true, mode: 0o700 });
    mkdirSync(reposDir, { mode: 0o700 });
  } catch { return repoSnapshots; }

  const entries = selected.flatMap(project =>
    Object.entries(project.repositories).map(([role, repo]) => ({ project, role, repo: repo as HubRepoEntry })),
  );
  const maxSnapshots = config.maxSnapshots ?? 64;
  if (entries.length > maxSnapshots) {
    throw Error(`SNAPSHOT_LIMIT_EXCEEDED: ${entries.length} > ${maxSnapshots}`);
  }

  for (const { project, role, repo } of entries) {
    const alias = selected.length === 1 ? role : project.id + '--' + role;
    if (!validAlias(alias)) continue;
    const conn = pickConnection(connections, repo.binding);
    if (repo.binding && conn && conn.envelope.binding !== repo.binding) continue;
    if (conn?.envelope.level && !visible(conn.envelope.level, identity.audience)) continue;

    try {
      const defaultBranch = repo.defaultBranch || 'main';
      let remoteUrl = repo.remoteUrl;
      let level: Classification = repo.level ?? conn?.envelope.level ?? 'confidential';
      let branchRef = defaultBranch;
      let mirrorKey: string | undefined;
      let readToken = config.sources?.git?.readToken;
      let authHeader: string | undefined;

      if (conn) {
        const derived = deriveAuthFromConnection(conn);
        if (derived.readToken) readToken = derived.readToken;
        if (derived.authHeader) authHeader = derived.authHeader;
      }

      if (config.resolveRepoRemote) {
        const resolved = await config.resolveRepoRemote({
          project: project.id,
          role,
          alias,
          projectId: repo.projectId,
          binding: repo.binding,
          defaultBranch,
          remoteUrl: repo.remoteUrl,
          level: repo.level,
        }, conn);
        if (!resolved) continue;
        remoteUrl = resolved.remoteUrl;
        branchRef = resolved.defaultBranch || branchRef;
        level = resolved.level ?? level;
        mirrorKey = resolved.mirrorKey;
        if (resolved.readToken !== undefined) readToken = resolved.readToken;
        if (resolved.authHeader !== undefined) authHeader = resolved.authHeader;
      } else if (!remoteUrl) {
        const idStr = String(repo.projectId).trim();
        if (isAllowedRemoteUrl(idStr)) {
          remoteUrl = idStr;
        } else if (SLUG_RE.test(idStr)) {
          const origin = conn?.envelope.carrier === 'http' ? conn.envelope.origin : config.gitRemoteBaseUrl;
          if (!origin || !isPermittedServiceOrigin(origin)) continue;
          const cleanSlug = idStr.replace(/^\/+/, '').replace(/\.git$/, '');
          if (cleanSlug.split('/').some(part => !part || part === '.' || part === '..')) continue;
          remoteUrl = `${normalizeRemoteBase(origin)}/${cleanSlug}.git`;
        } else {
          continue;
        }
      }

      if (!remoteUrl || !isAllowedRemoteUrl(remoteUrl)) continue;
      if (!visible(level, identity.audience)) continue;

      const snapshotSpec: RepoSnapshotSpec = {
        project: project.id,
        role,
        alias,
        projectId: repo.projectId,
        binding: repo.binding ?? conn?.envelope.binding,
        defaultBranch: branchRef,
        remoteUrl,
        level,
      };
      if (config.canAccessRepo) {
        if (!await config.canAccessRepo(snapshotSpec, identity.speakerId, identity.audience)) continue;
      } else if (level === 'confidential' && identity.channel !== 'cli' &&
          caller !== undefined && String(repo.projectId) !== caller && !config.callerProjects?.includes(caller)) {
        continue;
      }

      const isLocal = remoteUrl.startsWith('file:');
      const mirror = join(mirrorRoot, mirrorKey ? safeMirrorFileName(mirrorKey) : 'repo-' + digest([remoteUrl]).slice(0, 24) + '.git');
      const revision = syncRepoMirror(mirror, {
        remoteUrl,
        ref: branchRef,
        readToken: isLocal ? undefined : readToken,
        authHeader: isLocal ? undefined : authHeader,
        timeoutMs: 8000,
      });
      const dir = join(reposDir, alias);
      mkdirSync(dir, { mode: 0o700 });
      try { materializeReadOnlySnapshot(mirror, dir, revision); }
      catch { rmSync(dir, { recursive: true, force: true }); continue; }
      repoSnapshots.push({
        alias,
        project: project.id,
        role,
        projectId: repo.projectId,
        defaultBranch: branchRef,
        revision,
        path: '../repos/' + alias,
      });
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
  let sharedExperienceDir: string | undefined;
  if (config.sharedExperienceDir) {
    const st = lstatSync(config.sharedExperienceDir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw Error('UNSAFE_SHARED_EXPERIENCE');
    sharedExperienceDir = realpathSync(config.sharedExperienceDir);
    if (memory && ((sharedExperienceDir + sep).startsWith(memory.root + sep) || (memory.root + sep).startsWith(sharedExperienceDir + sep))) {
      throw Error('OVERLAPPING_SHARED_EXPERIENCE');
    }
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
  const cleanup: (() => void | Promise<void>)[] = [() => rmSync(root, { recursive: true, force: true })];
  let harness: DeepSeekHarness | undefined;
  let launch: IsolationLaunch | undefined;
  const writerOwner = config.writerOwner ?? 'detent-lab-' + randomUUID();
  const bridge = config.runtimeBridge ?? new RuntimeBridge(writerOwner, 60_000);
  const sessionStore = config.sessionStore ?? new SessionStore(config.sessionLeaseStore);
  const seenDeliveries = new Set<string>();
  const partitionKey: SessionPartitionKey = {
    channel: identity.channel,
    permissionDomain: identity.permissionDomain,
    projectId: identity.projectId ?? 'hub',
    topic: identity.topic ?? sessionId,
    threadScope: identity.threadScope ?? 'default',
    speakerId: identity.speakerId,
    audience: identity.audience,
    internal: identity.internal ?? false,
  };
  const sessionKey = computeSessionKey(partitionKey);
  let lastWriterEpoch = 0;

  async function close() {
    closed = true;
    try { await harness?.close(); }
    finally {
      for (const dispose of cleanup.splice(0).reverse()) {
        await dispose();
      }
    }
  }
  try {
    const [workspace, sessionHome, tmpDir, plugins] = ['workspace', 'home', 'tmp', 'plugins'].map(name => {
      const path = join(root, name);
      mkdirSync(path, { mode: 0o700 });
      return path;
    });
    const roomSkills = join(root, 'skills');
    stageSkills(roomSkills, memory?.catalog);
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

    const matchedProject = hub?.hubProjects.find(project =>
      identity.projectId !== undefined &&
      Object.values(project.repositories).some(repo => String(repo.projectId) === String(identity.projectId)),
    ) ?? (hub?.hubProjects.length === 1 ? hub.hubProjects[0] : undefined);
    const labImage = validateLabImage(config.labImage ?? (matchedProject as HubProjectWithImage | undefined)?.labImage);

    // Stage hub skills through the single `registerHubSkillProvider`-backed loader (supports nested files).
    if (hub?.hubSkills.length) {
      const approvedSkills: ApprovedHubSkill[] = hub.hubSkills.map(skill => {
        const extended = skill as HubSkillWithFiles;
        return {
          name: extended.name,
          markdown: extended.markdown,
          ...(extended.scripts ? { scripts: extended.scripts } : {}),
          ...(extended.files ? { files: extended.files } : {}),
        };
      });
      stageHubSkills(roomSkills, approvedSkills);
    }

    const snapshots: string[] = [];
    const revisions: Record<string, string> | undefined = configured.repos && Object.create(null);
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

    const hasSnapshotSource = Boolean(
      config.canAccessRepo || config.resolveRepoRemote || config.gitRemoteBaseUrl ||
      sources.connections?.size ||
      hub?.hubProjects.some(p => Object.values(p.repositories).some(r => Boolean((r as HubRepoEntry).remoteUrl))),
    );
    const repoSnapshots = !configured.repos && hub?.hubProjects.length && hasSnapshotSource
      ? await syncHubProjectSnapshots(config, identity, root, hub.hubProjects, sources.connections) : [];
    if (repoSnapshots.length) {
      const reposDir = join(root, 'repos');
      snapshots.push(reposDir, ...repoSnapshots.map(repo => join(reposDir, repo.alias)));
    }
    if (sharedExperienceDir) snapshots.push(sharedExperienceDir);

    const executionMode = config.executionMode ?? (process.env.DETENT_EXECUTION_MODE === 'ssh-helper' ? 'ssh-helper' : 'direct');
    let executionHelper: Awaited<ReturnType<typeof openExecutionHelper>> | undefined;
    if (executionMode === 'ssh-helper') {
      executionHelper = await openExecutionHelper({
        workspace,
        leaseId: sessionId,
        labImage,
        readonlyPaths: [...snapshots, roomSkills, ...(config.skillsDir ? [config.skillsDir] : [])],
        helperMuxEntry: config.helperMuxEntry,
        helperBundleDir: config.helperBundleDir,
        helperHash: config.helperHash,
      });
      cleanup.push(() => executionHelper!.close());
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
    cleanup.push(() => { inference.revoke(); }, () => { reads.revoke(); });
    credentials.push(inference.token);
    const clean = (raw: string) => redactOutbound(raw, credentials, true);
    const context = join(root, 'context.json');
    function updateContext(commitments: string[]) {
      const serialized = JSON.stringify({
        channel: identity.channel, speakerId: identity.speakerId,
        audience: identity.audience, revision, revisions,
        ...(labImage ? { labImage } : {}),
        capabilities: observe.capabilities(identity.audience),
        ...(repoSnapshots.length > 0 && { repoSnapshots }),
        time: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(), commitments,
      });
      writeFileSync(context, serialized, { mode: 0o400 });
      return serialized;
    }
    updateContext([]);
    launch = driver.prepareLaunch({
      workspace, sessionHome, tmpDir, instructions: context,
      memory: memory && { root: memory.root, history: memory.history, origin: memory.origin },
      // DSH rewrites cordis.yml at boot. Protect the profile inputs individually.
      patches: [],
      readonlyPaths: [...snapshots, plugins, policy, roomSkills, join(profile, 'package.json'), join(profile, 'cordis.patch.yml')],
      skillsDir: config.skillsDir,
      labImage,
      allowedEndpoints: [proxy, observe].map(({ port }) => ({ host: '127.0.0.1', port })),
    });
    cleanup.push(launch.cleanup);
    const env = {
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', LANG: 'en_US.UTF-8', HOME: sessionHome, TMPDIR: tmpDir,
      DSH_TELEMETRY_DISABLED: '1', DETENT_CONTEXT_FILE: context, DETENT_SKILLS_DIR: config.skillsDir,
      DETENT_HISTORY_DIR: memory?.history,
      ...(sharedExperienceDir ? { DETENT_SHARED_EXPERIENCE_DIR: sharedExperienceDir } : {}),
      DETENT_ROOM_SKILLS: roomSkills,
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
      outcome: method === 'approval/request' && isAllowedLabApprovalTool(String(args.toolName))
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
    return {
      sessionId,
      sessionKey,
      workspace,
      sessionHome,
      tmpDir,
      expiresAt,
      revision,
      revisions,
      repoSnapshots,
      labImage,
      executionMode,
      ...(executionHelper ? { executionHelper } : {}),
      writerEpoch: () => lastWriterEpoch,
      close,
      clean,
      usage: inference.usage,
      isolation: launch.describe(),
      async run(input: string, commitments: string[] = [], deliveryId?: string) {
        if (!await eligible()) throw Error('ACCESS_DENIED');
        let nextContext = '';
        chmodSync(context, 0o600);
        try { nextContext = updateContext(commitments); } finally { chmodSync(context, 0o400); }
        await launch?.syncContext?.(nextContext);
        const safe = credentials.reduce((raw, key) => key ? raw.replaceAll(key, '[redacted]') : raw, input);
        const turnDeliveryId = deliveryId ?? randomUUID();
        let result: Awaited<ReturnType<DeepSeekHarness['run']>> | undefined;
        let currentEpoch = 0;
        const admitted = await bridge.admitWithFlush({
          acquireSessionLease: async (sk, owner, leaseMs) => {
            const lease = await sessionStore.acquireLease(sk, owner, leaseMs);
            currentEpoch = lease.sessionWriterEpoch;
            lastWriterEpoch = lease.sessionWriterEpoch;
            return lease;
          },
          releaseSessionLease: (sk, owner, epoch) => sessionStore.releaseLease(sk, owner, epoch),
          hasMessage: async (_sid, mid) => deliveryId !== undefined && seenDeliveries.has(mid),
          admitMessage: async (sid, mid, payload) => {
            result = await dsh.run(payload, { sessionId: sid });
            if (deliveryId !== undefined) seenDeliveries.add(mid);
          },
          flushSession: async (sid) => {
            if (!await eligible()) throw Error('ACCESS_DENIED');
            await launch?.syncHistory?.();
            if (result) {
              const record = Buffer.from(JSON.stringify({
                sessionId: sid,
                finishReason: result.finishReason,
                updatedAt: new Date().toISOString(),
              }), 'utf8');
              const leaseOk = await sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch);
              if (leaseOk) sessionStore.save(partitionKey, currentEpoch, record);
            }
          },
          markAdmitted: async () => undefined,
        }, { sessionKey, sessionId, deliveryId: turnDeliveryId, payload: safe });
        if (!result) {
          if (admitted.deduplicated) throw Error('DUPLICATE_DELIVERY');
          throw Error('RUN_MISSING_RESULT');
        }
        return result;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
