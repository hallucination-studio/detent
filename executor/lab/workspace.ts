import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { installProfile } from '../../colleague/profile.ts';
import {
  RuntimeBridge,
  SessionStore,
  assertAllowedLabImage,
  assertSupportedDriver,
  computeSessionKey,
  computeThreadSessionKey,
  createSafeApprovalRequestHandler,
  selectIsolationDriver,
  validateArtifactProxySocket,
  type ActiveSessionLease,
  type IsolationDriver,
  type IsolationLaunch,
  type SessionPartitionKey,
  type SessionWriterLeaseBackend,
} from '../../runtime/src/index.ts';
import { git as runGit, materializeReadOnlySnapshot, syncRepoMirror } from '../connectors/git.ts';
import { loadHubRepository, synthesizeHubReadAdapters, type HubProjectSpec, type HubSkill } from '../hub.ts';
import { isPermittedServiceOrigin, redactOutbound, visible, type Classification } from '../connectors/types.ts';
import type { ConnectionRegistry, ResolvedConnection } from '../exchange/envelope.ts';
import { createObserve, type DeliveryTools, type WatchTools, type Sources } from '../observe.ts';
import { createModelProxy } from './model-proxy.ts';
import { digest } from '../seal.ts';
import { copyThreadSessions, memoryPartition, threadHistoryPartition, type Principal } from './memory.ts';
import { stageHubSkills, stageSkills, type ApprovedHubSkill } from './skills.ts';
import type { ProposalTools } from '../proposals.ts';

const SLUG_RE = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/;
const DEFAULT_LAB_TTL_MS = 15 * 60_000;
const MAX_LAB_TTL_MS = 4 * 3_600_000;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 60_000;
const MAX_SNAPSHOT_TIMEOUT_MS = 600_000;
const DEFAULT_MODEL_MAX_REQUESTS = 256;
const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_MODEL_MAX_TOTAL_OUTPUT_TOKENS = 524_288;
const AUDIENCE_LEVELS: readonly Classification[] = ['public', 'internal', 'confidential', 'restricted'];

function parsePositiveInt(raw: number | string | undefined, fallback: number, max: number, errorCode: string): number {
  if (raw === undefined || raw === '') return fallback;
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) throw Error(errorCode);
  return value;
}

export interface LabHistorySync {
  load(sessionKey: string, historyDir: string): Promise<void>;
  save(sessionKey: string, historyDir: string): Promise<void>;
}

export interface RepoSnapshotFailure {
  readonly alias: string;
  readonly project: string;
  readonly role: string;
  readonly projectId: number | string;
  readonly error: string;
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
  sharedThread?: boolean;
  /** Optional read-only team/hub-scoped experience store directory mounted alongside speaker partition. */
  sharedExperienceDir?: string;
  /** Optional explicit scope allowlist for `sharedExperienceDir` (defaults to caller domain/project/visible audience). */
  sharedExperienceAllowedScopes?: readonly string[];
  /** Optional cross-pod persistence hooks for stock DSH native `historyDir`. */
  historySync?: LabHistorySync;
  sessionId?: string;
  watchTools?: WatchTools;
  deliveryTools?: DeliveryTools;
  maxSnapshots?: number;
  /** Optional multi-repo snapshot clone/fetch timeout in ms (defaults to DETENT_SNAPSHOT_TIMEOUT_MS or 60_000). */
  snapshotTimeoutMs?: number;
  /** Optional per-project custom toolchain container image for Linux rootless execution. */
  labImage?: string;
  labResources?: { cpus: number; memoryMb: number; pidsLimit: number };
  /** Optional Lab TTL in ms (defaults to DETENT_LAB_TTL_MS or 15 minutes, max 4 hours). */
  labTtlMs?: number;
  /** Optional per-Lab Model Proxy request quota (defaults to DETENT_MODEL_MAX_REQUESTS or 256). */
  maxModelRequests?: number;
  /** Optional per-request Model Proxy max output tokens (defaults to DETENT_MODEL_MAX_OUTPUT_TOKENS_PER_REQUEST or 8192). */
  maxOutputTokensPerRequest?: number;
  /** Optional per-Lab Model Proxy total output token quota (defaults to DETENT_MODEL_MAX_TOTAL_OUTPUT_TOKENS or 524288). */
  maxTotalOutputTokens?: number;
  /** Optional host Unix domain socket relayed read-only as a fixed internal package-mirror endpoint. */
  artifactProxySocket?: string;
  /** Optional base URL for slug-based Git remotes when no binding connection supplies an origin. */
  gitRemoteBaseUrl?: string;
  /** Optional caller-supplied repository access predicate (replaces hardcoded VCS membership checks). */
  canAccessRepo?: RepoAccessCheck;
  /** Optional caller-supplied resolver turning project IDs/slugs into controlled Git clone URLs + metadata. */
  resolveRepoRemote?: RepoRemoteResolver;
  /** Optional durable session writer lease backend (e.g. hub-core MySQL `SessionWriterLeaseStore`). */
  sessionLeaseStore?: SessionWriterLeaseBackend;
  /** Optional caller-held active session lease verified without re-acquiring or releasing. */
  activeLease?: ActiveSessionLease;
  /** Optional shared SessionStore instance across turns/rooms. */
  sessionStore?: SessionStore;
  /** Writer identity string recorded on monotonic `session_writer_epoch` leases. */
  writerOwner?: string;
  /** Optional shared RuntimeBridge instance. */
  runtimeBridge?: RuntimeBridge;
  testDriver?: IsolationDriver;
}

type LabIdentity = Omit<Principal, 'projectId' | 'internal'> & Partial<Pick<Principal, 'projectId' | 'internal'>> &
  { topic?: string; threadScope?: string };

interface RepoSnapshot {
  alias: string; project: string; role: string; projectId: number | string;
  defaultBranch: string; revision: string; path: string;
}

type HubRepoEntry = HubProjectSpec['repositories'][string] & { remoteUrl?: string; level?: Classification };
type HubSkillWithFiles = HubSkill & { files?: Record<string, string> };

function validAlias(alias: string) {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(alias) && !['.', '..', '.git'].includes(alias.toLowerCase());
}

function validateLabImage(image: string | undefined): string | undefined {
  if (!image) return undefined;
  try {
    return assertAllowedLabImage(image);
  } catch (error) {
    if (error instanceof Error && error.message === 'LAB_IMAGE_NOT_ALLOWED') throw error;
    throw Error('UNSAFE_LAB_IMAGE');
  }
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
    // REST API headers such as PRIVATE-TOKEN are rejected by Git HTTP smart protocol;
    // omit authHeader so git() sends standard HTTP Basic (oauth2:<token>).
    return recipe.headerName.toLowerCase() === 'private-token'
      ? { readToken: token }
      : { readToken: token, authHeader: `${recipe.headerName}: ${token}` };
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

function scrubSecrets(raw: string, secrets: readonly string[]): string {
  return secrets.reduce((text, key) => key ? text.replaceAll(key, '[redacted]') : text, raw);
}

function formatSnapshotError(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return scrubSecrets(raw, secrets).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240) || 'UNKNOWN';
}

function deriveSharedExperienceScopes(identity: LabIdentity): string[] {
  const maxIdx = AUDIENCE_LEVELS.indexOf(identity.audience);
  const visibleAudiences = maxIdx >= 0 ? AUDIENCE_LEVELS.slice(0, maxIdx + 1) : ['public'];
  const proj = identity.projectId !== undefined ? String(identity.projectId) : 'hub';
  return [
    `domain:${identity.permissionDomain}`,
    `project:${proj}`,
    `${identity.permissionDomain}:${proj}`,
    ...visibleAudiences.flatMap(aud => [
      `domain:${identity.permissionDomain}:audience:${aud}`,
      `project:${proj}:audience:${aud}`,
      `${identity.permissionDomain}:${proj}:${aud}`,
    ]),
  ];
}

/**
 * Controlled multi-repo read-only snapshot sync for ANY Git remote (GitLab, GitHub, Gitea, bare/local Git repo).
 * Uses caller-supplied `resolveRepoRemote` and `canAccessRepo` predicates with zero vendor-specific REST calls.
 */
export async function syncHubProjectSnapshots(
  config: Pick<LabConfig, 'memoryDir' | 'callerProjects' | 'sources' | 'maxSnapshots' | 'snapshotTimeoutMs' | 'gitRemoteBaseUrl' | 'canAccessRepo' | 'resolveRepoRemote'>,
  identity: LabIdentity,
  root: string,
  projects: readonly HubProjectSpec[],
  connectionsOrSingle?: ConnectionRegistry | ResolvedConnection,
  onSnapshotError?: (failure: RepoSnapshotFailure) => void,
): Promise<RepoSnapshot[]> {
  const repoSnapshots: RepoSnapshot[] = [];
  const timeoutMs = parsePositiveInt(
    config.snapshotTimeoutMs ?? process.env.DETENT_SNAPSHOT_TIMEOUT_MS,
    DEFAULT_SNAPSHOT_TIMEOUT_MS,
    MAX_SNAPSHOT_TIMEOUT_MS,
    'INVALID_SNAPSHOT_TIMEOUT',
  );
  const reportFailure = (failure: RepoSnapshotFailure) => {
    console.warn('REPO_SNAPSHOT_FAILED', JSON.stringify(failure));
    onSnapshotError?.(failure);
  };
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
  } catch (err) {
    reportFailure({ alias: '*', project: '*', role: '*', projectId: '*', error: formatSnapshotError(err, []) });
    return repoSnapshots;
  }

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

    let readToken = config.sources?.git?.readToken;
    let authHeader: string | undefined;
    try {
      const defaultBranch = repo.defaultBranch || 'main';
      let remoteUrl = repo.remoteUrl;
      let level: Classification = repo.level ?? conn?.envelope.level ?? 'confidential';
      let branchRef = defaultBranch;
      let mirrorKey: string | undefined;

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
        if (resolved.readToken !== undefined) {
          readToken = resolved.readToken;
          authHeader = resolved.authHeader;
        } else if (resolved.authHeader !== undefined) {
          authHeader = resolved.authHeader;
        }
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
        timeoutMs,
        includeRefs: true,
      });
      const dir = join(reposDir, alias);
      mkdirSync(dir, { mode: 0o700 });
      try {
        materializeReadOnlySnapshot(mirror, dir, revision, { includeRefs: true });
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        reportFailure({
          alias,
          project: project.id,
          role,
          projectId: repo.projectId,
          error: formatSnapshotError(err, [readToken ?? '', authHeader ?? '']),
        });
        continue;
      }
      repoSnapshots.push({
        alias,
        project: project.id,
        role,
        projectId: repo.projectId,
        defaultBranch: branchRef,
        revision,
        path: '../repos/' + alias,
      });
    } catch (err) {
      reportFailure({
        alias,
        project: project.id,
        role,
        projectId: repo.projectId,
        error: formatSnapshotError(err, [readToken ?? '', authHeader ?? '']),
      });
    }
  }
  return repoSnapshots;
}

export async function openLab(config: LabConfig, identity: LabIdentity,
  verify: () => Promise<boolean>, tools?: ProposalTools) {
  const { testDriver } = config;
  if (testDriver !== undefined && process.env.VITEST !== 'true') throw Error('TEST_DRIVER_DISABLED');
  if (!await verify()) throw Error('ACCESS_DENIED');
  const shared = config.sharedThread === true;
  const sessionId = config.sessionId ?? 'session-' + randomUUID().replaceAll('-', '');
  const partitionKey: SessionPartitionKey = {
    channel: identity.channel, permissionDomain: identity.permissionDomain,
    projectId: identity.projectId ?? 'hub', topic: identity.topic ?? sessionId,
    threadScope: identity.threadScope ?? 'default', speakerId: identity.speakerId,
    audience: identity.audience, internal: identity.internal ?? false,
  };
  const sessionKey = shared ? computeThreadSessionKey(partitionKey) : computeSessionKey(partitionKey);
  const partition = (path: string) => shared
    ? threadHistoryPartition(path, partitionKey) : memoryPartition(path, identity);
  const memory = config.memoryDir ? partition(config.memoryDir) : undefined;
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
  const artifactProxyRaw = config.artifactProxySocket ?? (process.env.DETENT_ARTIFACT_PROXY_SOCKET?.trim() || undefined);
  const artifactProxySocket = artifactProxyRaw ? validateArtifactProxySocket(artifactProxyRaw) : undefined;
  const ttlMs = parsePositiveInt(
    config.labTtlMs ?? process.env.DETENT_LAB_TTL_MS,
    DEFAULT_LAB_TTL_MS,
    MAX_LAB_TTL_MS,
    'INVALID_LAB_TTL',
  );
  const maxModelRequests = parsePositiveInt(
    config.maxModelRequests ?? process.env.DETENT_MODEL_MAX_REQUESTS,
    DEFAULT_MODEL_MAX_REQUESTS,
    100_000,
    'INVALID_MODEL_MAX_REQUESTS',
  );
  const maxOutputTokensPerRequest = parsePositiveInt(
    config.maxOutputTokensPerRequest ?? process.env.DETENT_MODEL_MAX_OUTPUT_TOKENS_PER_REQUEST,
    DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
    1_000_000,
    'INVALID_MODEL_MAX_OUTPUT_TOKENS',
  );
  const maxTotalOutputTokens = parsePositiveInt(
    config.maxTotalOutputTokens ?? process.env.DETENT_MODEL_MAX_TOTAL_OUTPUT_TOKENS,
    DEFAULT_MODEL_MAX_TOTAL_OUTPUT_TOKENS,
    100_000_000,
    'INVALID_MODEL_MAX_TOTAL_OUTPUT_TOKENS',
  );
  if (!testDriver) assertSupportedDriver();
  const driver = testDriver ?? selectIsolationDriver();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-lab-')));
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
  const writerOwner = config.writerOwner ?? config.activeLease?.writerOwner ?? 'detent-lab-' + randomUUID();
  const bridge = config.runtimeBridge ?? new RuntimeBridge(writerOwner, 60_000);
  const sessionStore = config.sessionStore ?? new SessionStore(config.sessionLeaseStore);
  const seenDeliveries = new Set<string>();
  let lastWriterEpoch = config.activeLease?.epoch ?? 0;

  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= dispose();
  }
  async function dispose() {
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
    const revision = git && visible(git.level, identity.audience)
      ? syncRepoMirror(git.repo, git.remoteUrl ? { ...git, includeRefs: true } : git) : undefined;
    // A standalone application checkout is also a valid Lab source. Only a hub can publish registries or skills.
    const pinned = git && revision ? { ...configured, git: { ...git, ref: revision } } : configured;
    const hub = git && revision && runGit(git.repo, ['ls-tree', '-z', '--name-only', revision,
      '--', 'projects', 'audiences', 'policies', 'adapters', 'skills', 'plans', 'rootOwners.yml', 'rootOwners.yaml', 'rootOwners.json'])
      ? loadHubRepository(git.repo, revision, pinned) : undefined;
    const sources = { ...hub?.sources ?? pinned };
    if (hub && configured.connections) {
      const reads = synthesizeHubReadAdapters(hub, configured.connections, { callerProjects: config.callerProjects,
        defaultLevel: git?.level });
      sources.adapters = [...sources.adapters ?? [], ...reads];
    }
    if (sources.adapters && identity.projectId !== undefined) sources.adapters = sources.adapters.filter(a =>
      a.callerProjects ? a.callerProjects.includes(String(identity.projectId)) : !a.projectId || a.projectId === String(identity.projectId));

    const scopedProject = hub?.hubProjects.find(project => identity.projectId !== undefined &&
      (project.id === String(identity.projectId) ||
       Object.values(project.repositories).some(repo => String(repo.projectId) === String(identity.projectId))));
    const matchedProject = scopedProject ?? (hub?.hubProjects.length === 1 ? hub.hubProjects[0] : undefined);
    const labImage = validateLabImage(config.labImage ?? matchedProject?.labImage);

    // Stage hub skills through the single `registerHubSkillProvider`-backed loader (supports nested files).
    if (hub?.hubSkills.length) {
      const skills = hub.hubSkills.filter(skill => !skill.project || skill.project === scopedProject?.id);
      const approvedSkills: ApprovedHubSkill[] = skills.map(skill => {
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
        const sha = syncRepoMirror(source.repo, { ...source, includeRefs: true });
        const dir = join(workspace, alias);
        mkdirSync(dir, { mode: 0o700 });
        revisions[alias] = materializeReadOnlySnapshot(source.repo, dir, sha, { includeRefs: true });
        sources.repos[alias] = { ...source, ref: sha };
        snapshots.push(dir);
      }
    } else if (git && revision) materializeReadOnlySnapshot(git.repo, workspace, revision, { includeRefs: true });

    const hasSnapshotSource = Boolean(
      config.canAccessRepo || config.resolveRepoRemote || config.gitRemoteBaseUrl ||
      sources.connections?.size ||
      hub?.hubProjects.some(p => Object.values(p.repositories).some(r => Boolean((r as HubRepoEntry).remoteUrl))),
    );
    const repoSnapshotFailures: RepoSnapshotFailure[] = [];
    const repoSnapshots = !configured.repos && hub?.hubProjects.length && hasSnapshotSource
      ? await syncHubProjectSnapshots(
        config,
        identity,
        root,
        hub.hubProjects,
        sources.connections,
        failure => repoSnapshotFailures.push(failure),
      )
      : [];
    if (repoSnapshots.length) {
      const reposDir = join(root, 'repos');
      snapshots.push(reposDir, ...repoSnapshots.map(repo => join(reposDir, repo.alias)));
    }
    if (sharedExperienceDir) snapshots.push(sharedExperienceDir);

    const profile = installProfile(sessionHome, plugins, !testDriver && driver.platform === 'linux');
    // PTC cannot nest Seatbelt. Only the outer-driver launch receives this overlay.
    const policy = join(root, 'isolation.patch.yml');
    writeFileSync(policy, [
      '- id: sandbox-policy', '  config:', '    mode: danger-full-access', '    workspaceRoot: !!js process.cwd()',
      '- id: approval', '  config:', '    policy: ask',
      ...(shared ? ['- id: session-persistence-jsonl', '  config:', '    compression: none',
        '    root: !!js "process.env.DETENT_HISTORY_DIR ? process.env.DETENT_HISTORY_DIR + \'/sessions\' : dshHomePath(\'sessions\')"'] : []),
    ].join('\n'), { mode: 0o400 });
    const observe = await createObserve(sources, eligible, tools, config.watchTools, config.deliveryTools);
    cleanup.push(observe.close);
    const reads = observe.issue({ ...identity, sessionId, expiresAt });
    const credentials = [config.apiKey, reads.token, git?.readToken ?? '', process.env.DETENT_WORKER_SECRET ?? '',
      ...[...sources.connections?.values() ?? []].flatMap(c => [...c.allSecrets, ...Object.values(c.secrets)]),
      ...hub?.extraSecrets ?? [], ...(configured.http ?? []).map(source => source.readToken ?? ''),
      ...Object.values(configured.repos ?? {}).map(source => source.readToken ?? '')];
    const proxy = await createModelProxy({ apiKey: config.apiKey, baseUrl: config.baseUrl, provider, eligible, secrets: credentials });
    cleanup.push(proxy.close);
    const inference = proxy.issue({
      sessionId,
      allowedModels: [model],
      maxRequests: maxModelRequests,
      maxOutputTokensPerRequest,
      maxTotalOutputTokens,
      ttlMs,
    });
    cleanup.push(() => { inference.revoke(); }, () => { reads.revoke(); });
    credentials.push(inference.token);
    const clean = (raw: string) => redactOutbound(raw, credentials, true);
    const context = join(root, 'context.json');
    function updateContext(commitments: readonly string[]) {
      const safeCommitments = commitments.map(entry => scrubSecrets(entry, credentials));
      const serialized = JSON.stringify({
        channel: identity.channel,
        permissionDomain: identity.permissionDomain,
        projectId: identity.projectId !== undefined ? String(identity.projectId) : 'hub',
        speakerId: identity.speakerId,
        audience: identity.audience,
        revision,
        revisions,
        ...(labImage ? { labImage } : {}),
        capabilities: observe.capabilities(identity.audience),
        ...(repoSnapshots.length > 0 && { repoSnapshots }),
        ...(repoSnapshotFailures.length > 0 && { repoSnapshotFailures }),
        time: new Date().toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        commitments: safeCommitments,
      });
      writeFileSync(context, serialized, { mode: 0o400 });
      return serialized;
    }
    updateContext([]);
    // Restore cross-pod stock DSH native history before launch/resumeSession and re-validate directory safety.
    if (memory && config.historySync) {
      await config.historySync.load(sessionKey, memory.history);
      partition(config.memoryDir!);
    }
    const history = shared && memory ? join(root, 'history') : memory?.history;
    if (shared && memory && history) {
      mkdirSync(history, { mode: 0o700 });
      copyThreadSessions(memory.history, history);
    }
    launch = driver.prepareLaunch({
      workspace, sessionHome, tmpDir, instructions: context,
      memory: memory && history ? { root: memory.root, history, origin: memory.origin } : undefined,
      // DSH rewrites cordis.yml at boot. Protect the profile inputs individually.
      patches: [],
      readonlyPaths: [...snapshots, plugins, policy, roomSkills, join(profile, 'package.json'), join(profile, 'cordis.patch.yml')],
      skillsDir: config.skillsDir,
      labImage,
      labResources: config.labResources ?? matchedProject?.labResources,
      ...(artifactProxySocket ? { artifactProxySocket } : {}),
      allowedEndpoints: [proxy, observe].map(({ port }) => ({ host: '127.0.0.1', port })),
    });
    cleanup.push(launch.cleanup);
    const sharedExperienceAllowedScopes = sharedExperienceDir
      ? config.sharedExperienceAllowedScopes !== undefined
        ? config.sharedExperienceAllowedScopes.join(',')
        : process.env.DETENT_EXPERIENCE_ALLOWED_SCOPES !== undefined
          ? process.env.DETENT_EXPERIENCE_ALLOWED_SCOPES
          : deriveSharedExperienceScopes(identity).join(',')
      : undefined;
    const env = {
      ...(process.platform === 'linux' ? {} : {
        PATH: '/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      }),
      LANG: 'en_US.UTF-8', HOME: sessionHome, TMPDIR: tmpDir,
      DSH_TELEMETRY_DISABLED: '1', DETENT_CONTEXT_FILE: context, DETENT_SKILLS_DIR: config.skillsDir,
      DETENT_HISTORY_DIR: history,
      ...(sharedExperienceDir ? {
        DETENT_SHARED_EXPERIENCE_DIR: sharedExperienceDir,
        DETENT_EXPERIENCE_ALLOWED_SCOPES: sharedExperienceAllowedScopes,
      } : {}),
      DETENT_ROOM_SKILLS: roomSkills,
      DETENT_ROOM_STORAGE: history && join(history, 'rooms', digest([identity.topic, identity.threadScope])),
      DETENT_MODEL_PROXY_URL: proxy.url, DETENT_MODEL_SESSION_TOKEN: inference.token,
      DETENT_MODEL_PROVIDER: provider, DETENT_MODEL_NAME: model,
      DETENT_OBSERVE_URL: observe.url + '/mcp', DETENT_OBSERVE_TOKEN: reads.token,
    };
    const dsh = harness = new DeepSeekHarness({ profile: 'colleague', dshHome: sessionHome, dshBin: launch.dshBin,
      processCwd: workspace, cwd: memory?.origin ?? workspace, patches: [policy, ...launch.extraPatches], env, provider,
      model, maxTokens: maxOutputTokensPerRequest, initializeTimeoutMs: 20000, disposeEofGraceMs: 15000, approvalRequests: true,
      onUserQuestion: async () => ({ cancelled: true }) });
    dsh.client.start();
    dsh.client.onRequest(createSafeApprovalRequestHandler(eligible));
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
      repoSnapshotFailures,
      labImage,
      writerEpoch: () => lastWriterEpoch,
      close,
      clean,
      usage: inference.usage,
      isolation: launch.describe(),
      async run(input: string, commitments: readonly string[] = [], deliveryId?: string, activeLease?: ActiveSessionLease,
        signal?: AbortSignal) {
        const checkAbort = () => { if (signal?.aborted) throw signal.reason ?? Error('ABORTED'); };
        checkAbort();
        if (!await eligible()) throw Error('ACCESS_DENIED');
        checkAbort();
        let nextContext = '';
        chmodSync(context, 0o600);
        try { nextContext = updateContext(commitments); } finally { chmodSync(context, 0o400); }
        await launch?.syncContext?.(nextContext);
        const safe = scrubSecrets(input, credentials);
        const turnDeliveryId = deliveryId ?? randomUUID();
        const turnLease = activeLease ?? config.activeLease;
        let result: Awaited<ReturnType<DeepSeekHarness['run']>> | undefined;
        let currentEpoch = turnLease?.epoch ?? 0;
        const admitted = await bridge.admitWithFlush({
          acquireSessionLease: async (sk, owner, leaseMs) => {
            const lease = await sessionStore.acquireLease(sk, owner, leaseMs);
            currentEpoch = lease.sessionWriterEpoch;
            lastWriterEpoch = lease.sessionWriterEpoch;
            return lease;
          },
          verifySessionLease: async (sk, owner, epoch) => {
            const ok = await sessionStore.adoptVerifiedLease(sk, owner, epoch);
            if (ok) {
              currentEpoch = epoch;
              lastWriterEpoch = epoch;
            }
            return ok;
          },
          releaseSessionLease: (sk, owner, epoch) => sessionStore.releaseLease(sk, owner, epoch),
          hasMessage: async (_sid, mid) => deliveryId !== undefined && seenDeliveries.has(mid),
          admitMessage: async (sid, mid, payload) => {
            checkAbort();
            if (!signal) result = await dsh.run(payload, { sessionId: sid });
            else {
              const stopped = Promise.withResolvers<never>();
              const abort = () => {
                stopped.reject(signal.reason ?? Error('ABORTED'));
                void close().catch(() => undefined);
              };
              signal.addEventListener('abort', abort, { once: true });
              try {
                result = await Promise.race([dsh.run(payload, { sessionId: sid }), stopped.promise]);
                checkAbort();
              } finally {
                signal.removeEventListener('abort', abort);
              }
            }
            if (Date.now() >= expiresAt) throw Error('LAB_EXPIRED');
            if (deliveryId !== undefined) seenDeliveries.add(mid);
          },
          flushSession: async (sid) => {
            checkAbort();
            if (!await eligible()) throw Error('ACCESS_DENIED');
            checkAbort();
            await launch?.syncHistory?.();
            checkAbort();
            if (memory && history && (shared || config.historySync)) {
              const leaseOk = await sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch);
              if (!leaseOk) throw Error('STALE_SESSION_LEASE');
              checkAbort();
              if (shared) copyThreadSessions(history, memory.history, [reads.token, inference.token]);
              await config.historySync?.save(sessionKey, memory.history);
            }
            if (result) {
              const record = Buffer.from(JSON.stringify({
                sessionId: sid,
                finishReason: result.finishReason,
                updatedAt: new Date().toISOString(),
              }), 'utf8');
              const leaseOk = await sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch);
              checkAbort();
              if (leaseOk && shared) sessionStore.saveThread(partitionKey, currentEpoch, record);
              else if (leaseOk) sessionStore.save(partitionKey, currentEpoch, record);
              else if (turnLease) throw Error('STALE_SESSION_LEASE');
            }
          },
          markAdmitted: async () => undefined,
        }, {
          sessionKey,
          sessionId,
          deliveryId: turnDeliveryId,
          payload: safe,
          ...(turnLease ? { activeLease: turnLease } : {}),
        });
        checkAbort();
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
