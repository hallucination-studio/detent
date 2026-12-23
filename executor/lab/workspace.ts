import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import { publicServiceSummary } from '../../colleague/engineering/context.ts';
import { installProfile } from '../../colleague/profile.ts';
import {
  RuntimeBridge,
  SessionStore,
  assertAllowedLabImage,
  assertSupportedDriver,
  buildZone2RuntimeEnv,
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
import { EMPTY_REPO_REVISION, maxClassification, visible, type Classification, type HubGovernance,
  type HubSnapshot, type ServiceSummary } from '../contracts.ts';
import { materializeReadOnlySnapshot, syncRepoMirror } from '../connectors/git.ts';
import { discoverHubSkills, loadHubSnapshot, materializeHubSnapshot } from '../hub/index.ts';
import { isPermittedServiceOrigin, redactOutbound } from '../connectors/types.ts';
import { createModelProxy } from './model-proxy.ts';
import { startArtifactProxy } from './artifact-proxy.ts';
import { digest } from '../seal.ts';
import { copyThreadSessions, memoryPartition, threadHistoryPartition, type Principal } from './memory.ts';
import { stageHubSkills, stageSkills } from './skills.ts';

export type ArtifactProxy = Awaited<ReturnType<typeof startArtifactProxy>>;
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
    defaultBranch: string;
    remoteUrl?: string;
    level?: Classification;
  },
) => Promise<ResolvedRepoRemote | undefined>;

export interface LabConfig {
  apiKey: string;
  runtimeMode?: 'inproc' | 'zone2';
  baseUrl?: string;
  provider?: 'deepseek-official' | 'anthropic' | 'openai-compatible';
  model?: string;
  hubRepo?: { path: string; revision: string; bootstrapOwners: readonly string[] };
  hubSnapshot?: HubSnapshot;
  gatewaySocket?: string;
  gatewayToken?: string;
  serviceSummaries?: readonly ServiceSummary[];
  artifactCacheDir?: string;
  artifactInternalOrigins?: readonly string[];
  artifactInitiallyLocked?: boolean;
  artifactAllowedOrigins?: readonly string[];
  onArtifactProxyCreated?: (proxy: ArtifactProxy) => void;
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
  maxTotalInputTokens?: number;
  /** Optional host Unix domain socket relayed read-only as a fixed internal package-mirror endpoint. */
  artifactProxySocket?: string;
  /** Host-only read credentials for exact origins of the per-Lab proxy. */
  artifactProxyOriginHeaders?: Readonly<Record<string, Readonly<Record<string, string>>>>;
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

function validateLabImage(image: string | undefined): string | undefined {
  if (!image) return undefined;
  try {
    return assertAllowedLabImage(image);
  } catch (error) {
    if (error instanceof Error && error.message === 'LAB_IMAGE_NOT_ALLOWED') throw error;
    throw Error('UNSAFE_LAB_IMAGE');
  }
}

function isAllowedRemoteUrl(raw: string): boolean {
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'file:') return !url.host;
  return isPermittedServiceOrigin(raw);
}

function scrubSecrets(raw: string, secrets: readonly string[]): string {
  return secrets.reduce((text, key) => key ? text.replaceAll(key, '[redacted]') : text, raw);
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

// Governance names repositories. Only the trusted resolver can supply a transport or credentials.
export async function syncHubProjectSnapshots(
  config: Pick<LabConfig, 'memoryDir' | 'maxSnapshots' | 'snapshotTimeoutMs' | 'canAccessRepo' | 'resolveRepoRemote'>,
  identity: LabIdentity,
  root: string,
  projects: HubGovernance['projects'],
  onSnapshotError?: (failure: RepoSnapshotFailure) => void,
): Promise<RepoSnapshot[]> {
  const snapshots: RepoSnapshot[] = [];
  if (!config.resolveRepoRemote || !config.canAccessRepo) return snapshots;
  const timeoutMs = parsePositiveInt(config.snapshotTimeoutMs ?? process.env.DETENT_SNAPSHOT_TIMEOUT_MS,
    DEFAULT_SNAPSHOT_TIMEOUT_MS, MAX_SNAPSHOT_TIMEOUT_MS, 'INVALID_SNAPSHOT_TIMEOUT');
  const reposDir = join(root, 'repos');
  const mirrorRoot = config.memoryDir ? join(realpathSync(config.memoryDir), '.repo-mirrors') : join(root, 'mirrors');
  mkdirSync(mirrorRoot, { recursive: true, mode: 0o700 });
  mkdirSync(reposDir, { mode: 0o700 });
  const aliases = new Set<string>();
  for (const [project, governance] of Object.entries(projects)) {
    if (!visible(governance.audience, identity.audience)) continue;
    for (const projectId of new Set(governance.repos)) {
      if (config.maxSnapshots !== undefined && snapshots.length >= config.maxSnapshots) return snapshots;
      const slug = String(projectId).split('/').at(-1)!.replace(/\.git$/, '');
      const role = /^[a-zA-Z0-9_-][\w.-]{0,95}$/.test(slug) ? slug : 'repo';
      let alias = role;
      for (let i = 1; aliases.has(alias.toLowerCase()); i++) alias = role + '-' + i;
      aliases.add(alias.toLowerCase());
      const info = { project, projectId, alias, role };
      const dir = join(reposDir, alias);
      try {
        const remote = await config.resolveRepoRemote({ ...info, defaultBranch: 'HEAD', level: governance.audience });
        if (!remote || !isAllowedRemoteUrl(remote.remoteUrl)) continue;
        const level = maxClassification(governance.audience, remote.level ?? governance.audience);
        const { remoteUrl, readToken, authHeader, defaultBranch = 'HEAD' } = remote;
        if (!visible(level, identity.audience) || !await config.canAccessRepo(
          { ...info, defaultBranch, remoteUrl, level }, identity.speakerId, identity.audience)) continue;
        const key = digest([identity.channel, identity.permissionDomain, identity.speakerId, identity.audience,
          identity.internal, remote.mirrorKey, remoteUrl]);
        const mirror = join(mirrorRoot, key + '.git');
        const revision = syncRepoMirror(mirror, { remoteUrl, ref: defaultBranch, readToken, authHeader, timeoutMs, includeRefs: true });
        mkdirSync(dir, { mode: 0o700 });
        materializeReadOnlySnapshot(mirror, dir, revision, { includeRefs: true });
        snapshots.push({ ...info, defaultBranch, revision, path: '../repos/' + alias });
      } catch {
        rmSync(dir, { recursive: true, force: true });
        onSnapshotError?.({ ...info, error: 'REPO_SNAPSHOT_FAILED' });
      }
    }
  }
  return snapshots;
}

// Share only the runtime modules with the confined process. The profile staging
// directory already resolves the SDK from the platform's read-only DSH installation.
function stageRuntime(plugins: string, container: boolean) {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  const root = new URL('../../', import.meta.url);
  const entry = 'runtime/src/runtime/main';
  for (const file of [entry, 'runtime/src/runtime/bridge', 'runtime/src/runtime/colleague',
    'runtime/src/execution/session-store', 'runtime/src/execution/types', 'colleague/profile']) {
    const path = join(plugins, file + ext);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    copyFileSync(new URL(file + ext, root), path);
  }
  writeFileSync(join(plugins, 'package.json'), '{"type":"module"}', { mode: 0o400 });
  const args: string[] = [], readonlyPaths: string[] = [];
  if (ext === '.ts') {
    const loader = import.meta.resolve('tsx');
    args.push('--import', loader);
    if (container) {
      const modules = dirname(dirname(dirname(fileURLToPath(loader))));
      readonlyPaths.push(...['tsx', 'esbuild', '@esbuild'].map(pkg => join(modules, pkg)));
    }
  }
  return { args: [...args, join(plugins, entry + ext), '--lab'], readonlyPaths };
}

function zone2Client(launch: IsolationLaunch, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  eligible: () => Promise<boolean>, expiresAt: number) {
  const child = spawn(process.execPath, [launch.dshBin, ...args], {
    cwd, env: buildZone2RuntimeEnv(env), stdio: ['pipe', 'pipe', 'ignore'],
  });
  type Reply = Record<string, unknown>;
  let sequence = 0, stopped = false, buffer = '';
  const pending = new Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void }>();
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  function fail() {
    if (stopped) return;
    stopped = true;
    for (const call of pending.values()) call.reject(Error('ZONE2_RUNTIME_FAILED'));
    pending.clear();
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }
  child.once('error', fail);
  child.once('close', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  const limit = 16 * 1024 * 1024;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > limit) return fail();
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const reply = JSON.parse(line);
        if (reply.jsonrpc !== '2.0') return fail();
        if (reply.method === 'runtime/eligible' && typeof reply.id === 'string') {
          void eligible().catch(() => false).then(result => {
            if (!stopped) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reply.id, result }) + '\n');
          });
          continue;
        }
        const call = pending.get(reply.id);
        if (!call || reply.error || reply.result?.ok !== true) return fail();
        pending.delete(reply.id);
        call.resolve(reply.result);
      } catch { return fail(); }
    }
  });
  async function rpc(method: string, params: object = {}, timeout = 30_000) {
    if (stopped) throw Error('ZONE2_RUNTIME_FAILED');
    const id = ++sequence;
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    if (Buffer.byteLength(frame) > limit) throw Error('ZONE2_FRAME_LIMIT');
    const response = Promise.withResolvers<Reply>();
    pending.set(id, response);
    const timer = setTimeout(fail, timeout);
    try {
      child.stdin.write(frame + '\n');
      return await response.promise;
    } finally { clearTimeout(timer); }
  }
  return {
    async start(logicalCwd: string, sessionId: string, memory: boolean, restore: boolean) {
      const health = await rpc('runtime/health', { start: true });
      if (health.sessionReady !== true || health.logicalCwd !== logicalCwd) throw Error('ZONE2_BOOT_FAILED');
      if (memory) await rpc('runtime/resume', { sessionId, restore });
    },
    async run(input: string, sessionId: string, sessionKey: string, deliveryId: string, dshMessageId: string): Promise<RunResult> {
      const reply = await rpc('runtime/run', { input, sessionId, sessionKey, deliveryId, dshMessageId },
        Math.max(1, expiresAt - Date.now()));
      if (reply.deduplicated) throw Error('DUPLICATE_DELIVERY');
      const outcome = reply.outcome as { kind?: unknown; body?: unknown } | undefined;
      const { finishReason } = reply;
      if (reply.dshMessageId !== dshMessageId || !outcome ||
          !(finishReason === null || typeof finishReason === 'string') ||
          (outcome.kind === 'completed' && (finishReason !== 'completed' || typeof outcome.body !== 'string')))
        throw Error('ZONE2_INVALID_RESULT');
      // Raw DSH events and tool output stay in the Lab.
      return { sessionId, finishReason, finalResponse: outcome.kind === 'completed' ? String(outcome.body) : '',
        events: [], notifications: [] };
    },
    async close() {
      const timer = setTimeout(fail, 20_000);
      try {
        if (!stopped) {
          await rpc('runtime/close', {}, 2_000).catch(fail);
          child.stdin.end();
        }
        await exited;
      } finally { clearTimeout(timer); }
    },
  };
}

export async function openLab(config: LabConfig, identity: LabIdentity,
  verify: () => Promise<boolean>) {
  if (!!config.gatewaySocket !== !!config.gatewayToken?.trim()) throw Error('INVALID_LAB_GATEWAY');
  if (config.hubRepo && config.hubSnapshot) throw Error('AMBIGUOUS_HUB');
  const runtimeMode = config.runtimeMode ?? process.env.DETENT_RUNTIME_MODE ?? 'inproc';
  if (runtimeMode !== 'inproc' && runtimeMode !== 'zone2') throw Error('INVALID_RUNTIME_MODE');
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
    ? threadHistoryPartition(path, partitionKey) : memoryPartition(path, partitionKey);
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
  let artifactProxySocket = artifactProxyRaw ? validateArtifactProxySocket(artifactProxyRaw) : undefined;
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
  // The stock profile uses its Messages adapter for both Anthropic-format upstreams.
  const provider = config.provider === 'openai-compatible' ? config.provider : 'deepseek-official';
  const model = config.model ?? 'deepseek-flash';
  const cleanup: (() => void | Promise<void>)[] = [() => rmSync(root, { recursive: true, force: true })];
  let harness: { close(): Promise<void> } | undefined;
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
      const failures: unknown[] = [];
      for (const dispose of cleanup.splice(0).reverse()) {
        try { await dispose(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'LAB_CLEANUP_FAILED');
    }
  }
  try {
    const origins = config.artifactAllowedOrigins ??
      process.env.DETENT_ARTIFACT_PROXY_ORIGINS?.split(',').map(origin => origin.trim()).filter(Boolean);
    if (!artifactProxySocket && origins?.length) {
      const artifact = await startArtifactProxy({
        socketPath: join(root, 'art.sock'),
        allowedOrigins: origins,
        cacheDir: config.artifactCacheDir,
        internalOrigins: config.artifactInternalOrigins,
        initiallyLocked: config.artifactInitiallyLocked,
        originHeaders: config.artifactProxyOriginHeaders,
      });
      cleanup.push(artifact.close);
      config.onArtifactProxyCreated?.(artifact);
      artifactProxySocket = validateArtifactProxySocket(artifact.socketPath);
    }
    const [workspace, sessionHome, tmpDir, plugins] = ['workspace', 'home', 'tmp', 'plugins'].map(name => {
      const path = join(root, name);
      mkdirSync(path, { mode: 0o700 });
      return path;
    });
    const credentials = [config.apiKey, config.gatewayToken, process.env.DETENT_WORKER_SECRET,
      ...Object.values(config.artifactProxyOriginHeaders ?? {}).flatMap(headers => Object.values(headers))]
      .filter((secret): secret is string => !!secret);
    const { hubRepo } = config;
    const hub = config.hubSnapshot ?? loadHubSnapshot(hubRepo?.path ?? '', hubRepo?.revision ?? EMPTY_REPO_REVISION,
      hubRepo?.bootstrapOwners ?? [], credentials);
    const revision = hub.revision;
    const hubDir = join(root, 'hub');
    if (revision !== EMPTY_REPO_REVISION && !hub.repoPath) throw Error('MISSING_HUB_REPOSITORY');
    materializeHubSnapshot(hub.repoPath ?? '', revision, hubDir);
    const bin = join(root, 'bin');
    mkdirSync(bin, { mode: 0o700 });
    const detentCliPath = join(bin, 'detent');
    const cli = new URL('./detent-cli.mjs', import.meta.url);
    const fromDist = import.meta.url.endsWith('/dist/executor/lab/workspace.js');
    copyFileSync(fromDist && !existsSync(cli) ? new URL('../../../executor/lab/detent-cli.mjs', import.meta.url) : cli,
      detentCliPath);
    chmodSync(detentCliPath, 0o555);

    const roomSkills = join(root, 'skills');
    stageSkills(roomSkills, memory?.catalog);
    stageHubSkills(roomSkills, discoverHubSkills(hubDir));
    const projects = hub.governance.projects;
    const caller = String(partitionKey.projectId);
    const matchedProject = Object.entries(projects).find(([id, project]) =>
      visible(project.audience, identity.audience) && (id === caller || project.repos.some(repo => String(repo) === caller)))?.[1];
    const labImage = validateLabImage(config.labImage ?? matchedProject?.labImage);
    const repoSnapshotFailures: RepoSnapshotFailure[] = [];
    const repoSnapshots = await syncHubProjectSnapshots(config, identity, root, projects, failure => repoSnapshotFailures.push(failure));
    const snapshots = repoSnapshots.length ? [join(root, 'repos')] : [];
    if (sharedExperienceDir) snapshots.push(sharedExperienceDir);
    const services = (config.serviceSummaries ?? []).filter(service => visible(service.level, identity.audience))
      .map(publicServiceSummary);

    const container = !testDriver && driver.platform === 'linux';
    const profile = installProfile(sessionHome, plugins, container);
    const runtime = runtimeMode === 'zone2' ? stageRuntime(plugins, container) : undefined;
    // PTC cannot nest Seatbelt. Only the outer-driver launch receives this overlay.
    const policy = join(root, 'isolation.patch.yml');
    writeFileSync(policy, [
      '- id: sandbox-policy', '  config:', '    mode: danger-full-access',
      runtime ? '    workspaceRoot: ' + JSON.stringify(workspace) : '    workspaceRoot: !!js process.cwd()',
      '- id: approval', '  config:', '    policy: ask',
      ...(shared ? ['- id: session-persistence-jsonl', '  config:', '    compression: none',
        '    root: !!js "process.env.DETENT_HISTORY_DIR ? process.env.DETENT_HISTORY_DIR + \'/sessions\' : dshHomePath(\'sessions\')"'] : []),
    ].join('\n'), { mode: 0o400 });
    const proxy = await createModelProxy({ apiKey: config.apiKey, baseUrl: config.baseUrl, provider: config.provider,
      eligible, secrets: credentials });
    cleanup.push(proxy.close);
    const inference = proxy.issue({
      sessionId,
      allowedModels: [model],
      maxRequests: maxModelRequests,
      maxOutputTokensPerRequest,
      maxTotalOutputTokens,
      maxTotalInputTokens: config.maxTotalInputTokens,
      ttlMs,
    });
    cleanup.push(() => { inference.revoke(); });
    credentials.push(inference.token);
    const clean = (raw: string) => redactOutbound(raw, credentials, true);
    const context = join(root, 'context.json');
    function updateContext(commitments: readonly string[]) {
      const visibleProjects = !hub.isBootstrap ? Object.fromEntries(
        Object.entries(projects).filter(([, p]) => visible(p.audience, identity.audience))
          .map(([k, p]) => [k, { repos: p.repos, environments: Object.keys(p.environments) }]),
      ) : undefined;
      const serialized = JSON.stringify({
        channel: identity.channel,
        permissionDomain: identity.permissionDomain,
        projectId: identity.projectId !== undefined ? String(identity.projectId) : 'hub',
        speakerId: identity.speakerId,
        audience: identity.audience,
        hub: { revision, isBootstrap: hub.isBootstrap, path: driver.platform === 'linux' ? '/hub' : hubDir,
          ...(visibleProjects && Object.keys(visibleProjects).length > 0 && { projects: visibleProjects }) },
        services,
        ...(repoSnapshots.length > 0 && { repoSnapshots }),
        ...(repoSnapshotFailures.length > 0 && { repoSnapshotFailures }),
        time: new Date().toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        commitments,
      }, (_, value) => typeof value === 'string' ? scrubSecrets(value, credentials) : value);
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
    launch = await driver.prepareLaunch({
      ...(runtime ? { zone2: true } : {}),
      workspace, sessionHome, tmpDir, instructions: context,
      hubDir, gatewaySocket: config.gatewaySocket, detentCliPath,
      memory: memory && history ? { root: memory.root, history, origin: memory.origin } : undefined,
      // DSH rewrites cordis.yml at boot. Protect the profile inputs individually.
      patches: [],
      readonlyPaths: [...snapshots, ...runtime?.readonlyPaths ?? [], plugins, policy, roomSkills,
        join(profile, 'package.json'), join(profile, 'cordis.patch.yml')],
      skillsDir: config.skillsDir,
      labImage,
      labResources: config.labResources ?? matchedProject?.labResources,
      ...(artifactProxySocket ? { artifactProxySocket } : {}),
      allowedEndpoints: [{ host: '127.0.0.1', port: proxy.port }],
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
      DETENT_GATEWAY_TOKEN: config.gatewayToken,
      ...launch.envOverrides,
    };
    const logicalCwd = memory?.origin ?? workspace;
    const patches = [policy, ...launch.extraPatches];
    let runTurn: (input: string, sid: string, delivery: string, mid: string) => Promise<RunResult>;
    if (runtime) {
      const client = harness = zone2Client(launch, [...runtime.args, workspace, logicalCwd,
        String(maxOutputTokensPerRequest), ...patches], tmpDir, { ...env, DSH_HOME: sessionHome }, eligible, expiresAt);
      await client.start(logicalCwd, sessionId, !!memory, !!config.sessionId);
      runTurn = (input, sid, delivery, mid) => client.run(input, sid, sessionKey, delivery, mid);
    } else {
      const dsh = harness = new DeepSeekHarness({ profile: 'colleague', dshHome: sessionHome, dshBin: launch.dshBin,
        processCwd: workspace, cwd: logicalCwd, patches, env, provider,
        model, maxTokens: maxOutputTokensPerRequest, initializeTimeoutMs: 20000, disposeEofGraceMs: 15000, approvalRequests: true,
        onUserQuestion: async () => ({ cancelled: true }) });
      dsh.client.start();
      dsh.client.onRequest(createSafeApprovalRequestHandler(eligible));
      await dsh.start();
      if (memory && config.sessionId) {
        // Restore before a working-directory request can shadow the existing session.
        try { await dsh.resumeSession(sessionId); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'session "' + sessionId + '" not found') throw error;
        }
      }
      if (memory && await dsh.session(sessionId).setWorkingDirectory(workspace) !== workspace)
        throw Error('WORKSPACE_MISMATCH');
      runTurn = (input, sid) => dsh.run(input, { sessionId: sid });
    }
    return {
      sessionId,
      sessionKey,
      workspace,
      sessionHome,
      tmpDir,
      expiresAt,
      revision,
      hubDir,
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
            const stopped = Promise.withResolvers<never>();
            const stop = (error: unknown) => {
              stopped.reject(error);
              void close().catch(() => undefined);
            };
            const abort = () => stop(signal?.reason ?? Error('ABORTED'));
            signal?.addEventListener('abort', abort, { once: true });
            let renewing: Promise<void> | undefined;
            const heartbeat = setInterval(() => {
              if (renewing) return;
              // A caller-held lease has its own duration and renewal loop.
              const check = turnLease ? sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch)
                : sessionStore.renewLease(sessionKey, writerOwner, currentEpoch, 60_000);
              renewing = check.then(valid => {
                if (!valid) throw Error('STALE_SESSION_LEASE');
                renewing = undefined;
              });
              void renewing.catch(stop);
            }, 20_000).unref();
            try {
              result = await Promise.race([runTurn(payload, sid, turnDeliveryId, mid), stopped.promise]);
            } finally {
              clearInterval(heartbeat);
              signal?.removeEventListener('abort', abort);
              await renewing;
            }
            checkAbort();
            if (Date.now() >= expiresAt) throw Error('LAB_EXPIRED');
            if (deliveryId !== undefined) seenDeliveries.add(mid);
          },
          flushSession: async (sid) => {
            checkAbort();
            if (!await eligible()) throw Error('ACCESS_DENIED');
            checkAbort();
            if (launch?.syncHistory) {
              await launch.syncHistory(async () => {
                if (!await eligible() || !await sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch))
                  throw Error('STALE_SESSION_LEASE');
                checkAbort();
              });
            }
            checkAbort();
            if (memory && history && (shared || config.historySync)) {
              const leaseOk = await sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch);
              if (!leaseOk) throw Error('STALE_SESSION_LEASE');
              checkAbort();
              if (shared) copyThreadSessions(history, memory.history, credentials);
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
              else throw Error('STALE_SESSION_LEASE');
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
