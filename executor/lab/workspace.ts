import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { DeepSeekHarness, type DeepSeekHarnessOptions, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import { publicServiceSummary } from '../../colleague/engineering/context.ts';
import { installProfile } from '../../colleague/profile.ts';
import {
  RuntimeBridge,
  SessionStore,
  assertAllowedLabImage,
  assertProtectedPath,
  assertSupportedDriver,
  buildZone2RuntimeEnv,
  computeSessionKey,
  computeThreadSessionKey,
  createSafeApprovalRequestHandler,
  isDshSessionNotFoundError,
  normalizeDshTurnError,
  resolveSafeLabsBase,
  scrubLabProcessEnv,
  selectIsolationDriver,
  workspaceWritePatch,
  type ActiveSessionLease,
  type IsolationDriver,
  type IsolationLaunch,
  type SessionPartitionKey,
  type SessionWriterLeaseBackend,
} from '../../runtime/src/index.ts';
import { EMPTY_REPO_REVISION, maxClassification, visible, type Classification, type HubGovernance,
  type HubSnapshot, type ServiceSummary } from '../contracts.ts';
import { materializeReadOnlySnapshotAsync, syncRepoMirrorAsync } from '../connectors/git.ts';
import { discoverHubSkills, loadHubSnapshotAsync, materializeHubSnapshotAsync } from '../hub/index.ts';
import { isPermittedServiceOrigin, redactOutbound } from '../connectors/types.ts';
import { createModelProxy } from './model-proxy.ts';
import { digest } from '../seal.ts';
import { copyThreadSessions, memoryPartition, threadHistoryPartition, type Principal } from './memory.ts';
import { stageHubSkills, stageSkills } from './skills.ts';

const DEFAULT_LAB_TTL_MS = 15 * 60_000;
const MAX_LAB_TTL_MS = 4 * 3_600_000;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 60_000;
const MAX_SNAPSHOT_TIMEOUT_MS = 600_000;
const DEFAULT_MODEL_MAX_REQUESTS = 256;
const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_MODEL_MAX_TOTAL_OUTPUT_TOKENS = 524_288;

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
  readonly slug?: string;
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
  labsDir?: string;
  repoMirrorDir?: string;
  skillsDir?: string;
  memoryDir?: string;
  sharedThread?: boolean;
  onUserQuestion?: DeepSeekHarnessOptions['onUserQuestion'];
  /** Optional cross-pod persistence hooks for stock DSH native `historyDir`. */
  historySync?: LabHistorySync;
  sessionId?: string;
  maxSnapshots?: number;
  /** Optional multi-repo snapshot clone/fetch timeout in ms (defaults to DETENT_SNAPSHOT_TIMEOUT_MS or 60_000). */
  snapshotTimeoutMs?: number;
  /** Validated project metadata. The local driver does not launch an image. */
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
  alias: string; project: string; role: string; projectId: number | string; slug?: string;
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

function listHubFiles(hubDir: string, limit = 64): string[] {
  const files: string[] = [];
  function visit(dir: string, prefix: string, depth: number) {
    if (depth > 4 || files.length >= limit || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= limit) return;
      if (entry.name === '.git' || entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(join(dir, entry.name), rel, depth + 1);
      else if (entry.isFile()) files.push(rel);
    }
  }
  visit(hubDir, '', 0);
  return files;
}

// Governance names repositories. Only the trusted resolver can supply a transport or credentials.
export async function syncHubProjectSnapshots(
  config: Pick<LabConfig, 'memoryDir' | 'repoMirrorDir' | 'maxSnapshots' | 'snapshotTimeoutMs' | 'canAccessRepo' | 'resolveRepoRemote'>,
  identity: LabIdentity,
  root: string,
  projects: HubGovernance['projects'],
  onSnapshotError?: (failure: RepoSnapshotFailure) => void,
): Promise<RepoSnapshot[]> {
  const { resolveRepoRemote, canAccessRepo } = config;
  if (!resolveRepoRemote || !canAccessRepo) return [];
  const timeoutMs = parsePositiveInt(config.snapshotTimeoutMs ?? process.env.DETENT_SNAPSHOT_TIMEOUT_MS,
    DEFAULT_SNAPSHOT_TIMEOUT_MS, MAX_SNAPSHOT_TIMEOUT_MS, 'INVALID_SNAPSHOT_TIMEOUT');
  const reposDir = join(root, 'repos');
  const mirrors = config.repoMirrorDir ?? (config.memoryDir ? join(realpathSync(config.memoryDir), '.repo-mirrors') : join(root, 'mirrors'));
  mkdirSync(mirrors, { recursive: true, mode: 0o700 });
  const mirrorRoot = assertProtectedPath(mirrors);
  mkdirSync(reposDir, { mode: 0o700 });
  const aliases = new Set<string>();
  const allocateAlias = (base: string) => {
    let candidate = base;
    for (let i = 1; aliases.has(candidate.toLowerCase()); i++) candidate = base + '-' + i;
    aliases.add(candidate.toLowerCase());
    return candidate;
  };
  const candidates: Array<Pick<RepoSnapshotSpec, 'project' | 'projectId' | 'alias' | 'role'> & { numeric: boolean }> = [];
  projectsLoop: for (const [project, governance] of Object.entries(projects)) {
    if (!visible(governance.audience, identity.audience)) continue;
    for (const projectId of new Set(governance.repos)) {
      if (config.maxSnapshots !== undefined && candidates.length >= config.maxSnapshots) break projectsLoop;
      const raw = String(projectId).trim();
      const numeric = /^\d+$/.test(raw);
      const slug = raw.split('/').at(-1)!.replace(/\.git$/, '');
      const role = /^[a-zA-Z0-9_-][\w.-]{0,95}$/.test(slug) ? slug : 'repo';
      const alias = numeric ? role : allocateAlias(role);
      candidates.push({ project, projectId, alias, role, numeric });
    }
  }

  const snapshots: RepoSnapshot[] = [];
  const failures: RepoSnapshotFailure[] = [];
  const pending = candidates.entries();
  const worker = async () => {
    for (const [index, { numeric, ...info }] of pending) {
      const { project } = info;
      const governance = projects[project];
      let allocatedDir = numeric ? undefined : join(reposDir, info.alias);
      let finalAlias = info.alias;
      let finalRole = info.role;
      try {
        const remote = await resolveRepoRemote({ ...info, defaultBranch: 'HEAD', level: governance.audience });
        if (!remote || !isAllowedRemoteUrl(remote.remoteUrl)) continue;
        const level = maxClassification(governance.audience, remote.level ?? governance.audience);
        const { remoteUrl, readToken, authHeader, defaultBranch = 'HEAD', slug } = remote;
        if (!visible(level, identity.audience) || !await canAccessRepo(
          { ...info, defaultBranch, remoteUrl, level }, identity.speakerId, identity.audience)) continue;
        if (numeric) {
          const slugLeaf = slug?.split('/').at(-1)?.replace(/\.git$/, '');
          finalRole = slugLeaf && /^[a-zA-Z0-9_-][\w.-]{0,95}$/.test(slugLeaf) ? slugLeaf : info.role;
          finalAlias = allocateAlias(finalRole);
          allocatedDir = join(reposDir, finalAlias);
        }
        const key = digest([identity.channel, identity.permissionDomain, identity.speakerId, identity.audience,
          identity.internal, remote.mirrorKey, remoteUrl]);
        const mirror = join(mirrorRoot, key + '.git');
        const revision = await syncRepoMirrorAsync(mirror, { remoteUrl, ref: defaultBranch, readToken, authHeader, timeoutMs, includeRefs: true });
        mkdirSync(allocatedDir!, { mode: 0o700 });
        await materializeReadOnlySnapshotAsync(mirror, allocatedDir!, revision, { includeRefs: true });
        snapshots[index] = { ...info, alias: finalAlias, role: finalRole, ...(slug ? { slug } : {}),
          defaultBranch, revision, path: '../repos/' + finalAlias };
      } catch {
        if (allocatedDir) await rm(allocatedDir, { recursive: true, force: true });
        failures[index] = { ...info, alias: finalAlias, role: finalRole, error: 'REPO_SNAPSHOT_FAILED' };
      }
    }
  };
  // Drain all workers before Lab cleanup, even when deleting a partial checkout fails.
  const workers = await Promise.allSettled(Array.from({ length: Math.min(4, candidates.length) }, worker));
  for (const result of workers) if (result.status === 'rejected') throw result.reason;
  if (onSnapshotError) failures.forEach(failure => onSnapshotError(failure));
  return snapshots.filter(Boolean);
}

// Share only the runtime modules with the confined process. The profile staging
// directory already resolves the SDK from the platform's read-only DSH installation.
function stageRuntime(plugins: string) {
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
  const loader = ext === '.ts' ? import.meta.resolve('tsx') : undefined;
  const args = loader ? ['--import', loader] : [];
  return {
    args: [...args, join(plugins, entry + ext), '--lab'],
    readonlyPaths: loader ? [realpathSync.native(fileURLToPath(loader))] : [],
  };
}

function zone2Client(launch: IsolationLaunch, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  eligible: () => Promise<boolean>, expiresAt: number, onUserQuestion?: DeepSeekHarnessOptions['onUserQuestion'],
  socketSpec?: { socketPath: string; workspace: string; logicalCwd: string; sessionHome: string; maxTokens: number; extraPatches: string[] }) {
  const safeEnv = { ...buildZone2RuntimeEnv(env), ...(launch.envOverrides?.PATH && { PATH: launch.envOverrides.PATH }) };
  const socket = socketSpec ? createConnection(socketSpec.socketPath) : undefined;
  const child = socket ? undefined : spawn(process.execPath, args, {
    cwd, env: safeEnv, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const writer = socket ?? child!.stdin;
  const reader = socket ?? child!.stdout;
  type Reply = Record<string, unknown>;
  let sequence = 0, stopped = false, buffer = '';
  const pending = new Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void }>();
  const exited = socket
    ? new Promise<void>(resolve => socket.once('close', () => resolve()))
    : new Promise<void>(resolve => child!.once('close', () => resolve()));
  const questions = new Set<AbortController>();
  let acceptingQuestions = false;
  function cancelQuestions() {
    acceptingQuestions = false;
    for (const controller of questions) controller.abort();
    questions.clear();
  }
  function fail() {
    if (stopped) return;
    stopped = true;
    cancelQuestions();
    for (const call of pending.values()) call.reject(Error('ZONE2_RUNTIME_FAILED'));
    pending.clear();
    if (socket) socket.destroy();
    else if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }
  if (socket) {
    socket.once('error', fail);
    socket.once('close', fail);
  } else {
    child!.once('error', fail);
    child!.once('close', fail);
    child!.stdin.on('error', fail);
    child!.stdout.on('error', fail);
  }
  const limit = 16 * 1024 * 1024;
  reader.setEncoding('utf8').on('data', (chunk: string) => {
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
            if (!stopped) writer.write(JSON.stringify({ jsonrpc: '2.0', id: reply.id, result }) + '\n');
          });
          continue;
        }
        if (reply.method === 'runtime/user-question' && typeof reply.id === 'string') {
          const controller = new AbortController();
          questions.add(controller);
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
          void Promise.resolve().then(() => acceptingQuestions && !signal.aborted && onUserQuestion
            ? onUserQuestion(reply.params?.request, { signal })
            : { cancelled: true as const }).catch(() => ({ cancelled: true })).then(result => {
            questions.delete(controller);
            if (!stopped && writer.writable)
              writer.write(JSON.stringify({ jsonrpc: '2.0', id: reply.id, result: signal.aborted ? { cancelled: true } : result }) + '\n');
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
      writer.write(frame + '\n');
      return await response.promise;
    } finally { clearTimeout(timer); }
  }
  return {
    async start(logicalCwd: string, sessionId: string, memory: boolean, restore: boolean) {
      if (socketSpec) {
        await rpc('lab/open', {
          env: safeEnv,
          workspace: socketSpec.workspace,
          logicalCwd: socketSpec.logicalCwd,
          sessionHome: socketSpec.sessionHome,
          maxTokens: socketSpec.maxTokens,
          extraPatches: socketSpec.extraPatches,
        });
      }
      const health = await rpc('runtime/health', { start: true });
      if (health.sessionReady !== true || health.logicalCwd !== logicalCwd) throw Error('ZONE2_BOOT_FAILED');
      if (memory) await rpc('runtime/resume', { sessionId, restore });
    },
    async run(input: string, sessionId: string, sessionKey: string, deliveryId: string, dshMessageId: string): Promise<RunResult> {
      acceptingQuestions = true;
      let reply: Reply;
      try {
        reply = await rpc('runtime/run', { input, sessionId, sessionKey, deliveryId, dshMessageId },
          Math.max(1, expiresAt - Date.now()));
      } finally { cancelQuestions(); }
      if (reply.deduplicated) throw Error('DUPLICATE_DELIVERY');
      const outcome = reply.outcome as { kind?: unknown; body?: unknown } | undefined;
      const { finishReason } = reply;
      const hasBody = outcome?.kind === 'completed' || outcome?.kind === 'waiting';
      if (reply.dshMessageId !== dshMessageId || !outcome ||
          !(finishReason === null || typeof finishReason === 'string') ||
          (outcome.kind === 'completed' && finishReason !== 'completed') || (hasBody && typeof outcome.body !== 'string'))
        throw Error('ZONE2_INVALID_RESULT');
      // Raw DSH events and tool output stay in the Lab.
      return { sessionId, finishReason, finalResponse: hasBody ? String(outcome.body ?? '') : '',
        events: [], notifications: [] };
    },
    async close() {
      cancelQuestions();
      const timer = setTimeout(fail, 20_000);
      try {
        if (!stopped) {
          await rpc('runtime/close', {}, 2_000).catch(fail);
          writer.end();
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
  if (config.repoMirrorDir) mkdirSync(config.repoMirrorDir, { recursive: true, mode: 0o700 });
  const mirrorStore = config.repoMirrorDir ? assertProtectedPath(config.repoMirrorDir) : undefined;
  const persistent = memory?.root ?? mirrorStore;
  const base = resolveSafeLabsBase({
    explicitDir: config.labsDir ?? process.env.DETENT_LABS_DIR?.trim(),
    persistentDir: persistent,
  });
  const root = realpathSync(mkdtempSync(join(base, 'detent-lab-')));
  const roBase = process.env.DETENT_LAB_RO_DIR?.trim();
  const roRoot = (() => {
    if (!roBase) return root;
    const safeRo = resolveSafeLabsBase({ explicitDir: roBase });
    mkdirSync(safeRo, { recursive: true, mode: 0o700 });
    assertProtectedPath(safeRo, [base]);
    const dir = join(realpathSync(safeRo), basename(root));
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  })();
  const expiresAt = Date.now() + ttlMs;
  let closed = false;
  const active = () => !closed && Date.now() < expiresAt;
  const eligible = async () => active() && await verify() && active();
  // Membership can remain valid between turns. Model and approval access require live admission as well.
  let admittedTurn: symbol | undefined;
  const eligibleTurn = async () => {
    const turn = admittedTurn;
    return !!turn && await eligible() && turn === admittedTurn;
  };
  // The stock profile uses its Messages adapter for both Anthropic-format upstreams.
  const provider = config.provider === 'openai-compatible' ? config.provider : 'deepseek-official';
  const model = config.model ?? 'deepseek-flash';
  const cleanup: (() => void | Promise<void>)[] = [
    () => rm(root, { recursive: true, force: true }),
    ...(roRoot !== root ? [() => rm(roRoot, { recursive: true, force: true })] : []),
  ];
  let harness: { close(): Promise<void> } | undefined;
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
    const [workspace, sessionHome, tmpDir] = ['workspace', 'home', 'tmp'].map(name => {
      const path = join(root, name);
      mkdirSync(path, { mode: 0o700 });
      return path;
    });
    const [dshHome, plugins] = ['dsh', 'plugins'].map(name => {
      const path = join(roRoot, name);
      mkdirSync(path, { mode: 0o700 });
      return path;
    });
    const credentials = [config.apiKey, config.gatewayToken, process.env.DETENT_WORKER_SECRET]
      .filter((secret): secret is string => !!secret);
    const { hubRepo } = config;
    const hub = config.hubSnapshot ?? await loadHubSnapshotAsync(hubRepo?.path ?? '', hubRepo?.revision ?? EMPTY_REPO_REVISION,
      hubRepo?.bootstrapOwners ?? [], credentials);
    const revision = hub.revision;
    const hubDir = join(roRoot, 'hub');
    if (revision !== EMPTY_REPO_REVISION && !hub.repoPath) throw Error('MISSING_HUB_REPOSITORY');
    await materializeHubSnapshotAsync(hub.repoPath ?? '', revision, hubDir);
    const bin = join(roRoot, 'bin');
    mkdirSync(bin, { mode: 0o700 });
    const detentCliPath = join(bin, 'detent');
    const cli = new URL('./detent-cli.mjs', import.meta.url);
    const fromDist = import.meta.url.endsWith('/dist/executor/lab/workspace.js');
    copyFileSync(fromDist && !existsSync(cli) ? new URL('../../../executor/lab/detent-cli.mjs', import.meta.url) : cli,
      detentCliPath);
    chmodSync(detentCliPath, 0o555);

    const roomSkills = join(roRoot, 'skills');
    stageSkills(roomSkills, memory?.catalog);
    stageHubSkills(roomSkills, discoverHubSkills(hubDir));
    const projects = hub.governance.projects;
    const caller = String(partitionKey.projectId);
    const matchedProject = Object.entries(projects).find(([id, project]) =>
      visible(project.audience, identity.audience) && (id === caller || project.repos.some(repo => String(repo) === caller)))?.[1];
    const labImage = validateLabImage(config.labImage ?? matchedProject?.labImage);
    const repoSnapshotFailures: RepoSnapshotFailure[] = [];
    const repoSnapshots = await syncHubProjectSnapshots(config, identity, roRoot, projects, failure => repoSnapshotFailures.push(failure));
    const snapshots = existsSync(join(roRoot, 'repos')) ? [join(roRoot, 'repos')] : [];
    const services = (config.serviceSummaries ?? []).filter(service => visible(service.level, identity.audience))
      .map(publicServiceSummary);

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
    const profile = installProfile(dshHome, plugins);
    const runtimeSocket = runtimeMode === 'zone2' ? process.env.DETENT_RUNTIME_SOCKET?.trim() || undefined : undefined;
    const runtime = runtimeMode === 'zone2' ? (runtimeSocket ? { args: [] as string[], readonlyPaths: [] as string[] } : stageRuntime(plugins)) : undefined;
    const policy = join(roRoot, 'isolation.patch.yml');
    writeFileSync(policy, [
      ...workspaceWritePatch(workspace, sessionHome, tmpDir),
      ...(!runtime && config.onUserQuestion ? [
        '- insert:', '    - id: tool-ask-user', '      name: "@deepseek-ai/dsh-tool-ask-user"',
      ] : []),
    ].join('\n'), { mode: 0o400 });
    const proxy = await createModelProxy({ apiKey: config.apiKey, baseUrl: config.baseUrl, provider: config.provider,
      eligible: eligibleTurn, secrets: credentials });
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
    const context = join(roRoot, 'context.json');
    const hubFiles = !hub.isBootstrap ? listHubFiles(hubDir) : [];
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
        lab: { workspace, tmpDir },
        hub: { revision, isBootstrap: hub.isBootstrap, path: hubDir,
          ...(hubFiles.length > 0 && { files: hubFiles }),
          ...(visibleProjects && Object.keys(visibleProjects).length > 0 && { projects: visibleProjects }) },
        services,
        ...(repoSnapshots.length > 0 && { repoSnapshots }),
        ...(repoSnapshotFailures.length > 0 && { repoSnapshotFailures }),
        time: new Date().toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        commitments,
      }, (_, value) => typeof value === 'string' ? scrubSecrets(value, credentials) : value);
      writeFileSync(context, serialized, { mode: 0o400 });
    }
    updateContext([]);
    const launch = await driver.prepareLaunch({
      ...(runtime ? { zone2: true } : {}),
      workspace, sessionHome, tmpDir, instructions: context,
      hubDir, gatewaySocket: config.gatewaySocket, detentCliPath,
      memory: memory && history ? { history, origin: memory.origin } : undefined,
      patches: [policy],
      readonlyPaths: [...snapshots, ...(mirrorStore ? [mirrorStore] : []), ...runtime?.readonlyPaths ?? [],
        dshHome, plugins, realpathSync.native(join(plugins, 'node_modules')), roomSkills,
        join(profile, 'package.json'), join(profile, 'cordis.patch.yml')],
      skillsDir: config.skillsDir,
    });
    cleanup.push(launch.cleanup);
    const env = scrubLabProcessEnv({
      LANG: 'en_US.UTF-8', HOME: sessionHome, TMPDIR: tmpDir,
      DSH_TELEMETRY_DISABLED: '1', DETENT_CONTEXT_FILE: context, DETENT_SKILLS_DIR: config.skillsDir,
      DETENT_HISTORY_DIR: history,
      DETENT_ROOM_SKILLS: roomSkills,
      DETENT_ROOM_STORAGE: history && join(history, 'rooms', digest([identity.topic, identity.threadScope])),
      DETENT_MODEL_PROXY_URL: proxy.url, DETENT_MODEL_SESSION_TOKEN: inference.token,
      DETENT_MODEL_PROVIDER: provider, DETENT_MODEL_NAME: model,
      DETENT_GATEWAY_TOKEN: config.gatewayToken,
      ...launch.envOverrides,
    });
    if (launch.envOverrides?.PATH) env.PATH = launch.envOverrides.PATH;
    const logicalCwd = memory?.origin ?? workspace;
    const patches = [policy, ...launch.extraPatches];
    let runTurn: (input: string, sid: string, delivery: string, mid: string) => Promise<RunResult>;
    if (runtime) {
      const client = harness = zone2Client(launch, [...runtime.args, workspace, logicalCwd,
        String(maxOutputTokensPerRequest), ...patches], tmpDir, { ...env, DSH_HOME: dshHome }, eligibleTurn, expiresAt, config.onUserQuestion,
      runtimeSocket ? { socketPath: runtimeSocket, workspace, logicalCwd, sessionHome, maxTokens: maxOutputTokensPerRequest, extraPatches: patches } : undefined);
      await client.start(logicalCwd, sessionId, !!memory, !!config.sessionId);
      runTurn = (input, sid, delivery, mid) => client.run(input, sid, sessionKey, delivery, mid);
    } else {
      const dsh = harness = new DeepSeekHarness({ profile: 'colleague', dshHome, dshBin: launch.dshBin,
        processCwd: workspace, cwd: logicalCwd, patches, env, provider,
        model, maxTokens: maxOutputTokensPerRequest, initializeTimeoutMs: 20000, disposeEofGraceMs: 15000, approvalRequests: true,
        ...(config.onUserQuestion && { onUserQuestion: config.onUserQuestion }) });
      dsh.client.start();
      dsh.client.onRequest(createSafeApprovalRequestHandler(eligibleTurn));
      await dsh.start();
      if (memory && config.sessionId) {
        // Restore before a working-directory request can shadow the existing session.
        try { await dsh.resumeSession(sessionId); }
        catch (error) {
          if (!isDshSessionNotFoundError(error, sessionId)) throw error;
        }
      }
      if (memory && await dsh.session(sessionId).setWorkingDirectory(workspace) !== workspace)
        throw Error('WORKSPACE_MISMATCH');
      runTurn = async (input, sid) => {
        try { return await dsh.run(input, { sessionId: sid }); }
        catch (error) { throw normalizeDshTurnError(error); }
      };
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
        const safe = scrubSecrets(input, credentials);
        const turnDeliveryId = deliveryId ?? randomUUID();
        const turnLease = activeLease ?? config.activeLease;
        let result: RunResult | undefined;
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
            chmodSync(context, 0o600);
            try { updateContext(commitments); } finally { chmodSync(context, 0o400); }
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
              admittedTurn = Symbol();
              result = await Promise.race([runTurn(payload, sid, turnDeliveryId, mid), stopped.promise]);
            } finally {
              admittedTurn = undefined;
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
