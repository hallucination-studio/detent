import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { DeepSeekHarness, type DeepSeekHarnessOptions, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import { publicServiceSummary } from '../../colleague/engineering/context.ts';
import { installProfile } from '../../colleague/profile.ts';
import {
  RuntimeBridge, SessionStore, assertAllowedLabImage, assertProtectedPath, buildZone2RuntimeEnv,
  computeSessionKey, computeThreadSessionKey, createSafeApprovalRequestHandler, isDshSessionNotFoundError,
  normalizeDshTurnError, resolveSafeLabsBase, scrubLabProcessEnv, selectIsolationDriver, workspaceWritePatch,
  type ActiveSessionLease, type IsolationDriver, type IsolationLaunch, type SessionPartitionKey, type SessionWriterLeaseBackend,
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

function limit(value: number | undefined, name: string, fallback: number, max: number, code = name) {
  const raw = value ?? process.env['DETENT_' + name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > max) throw Error('INVALID_' + code);
  return n;
}

function createDir(root: string, name: string) {
  const path = join(root, name);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

export interface LabHistorySync {
  load(sessionKey: string, historyDir: string): Promise<void>;
  save(sessionKey: string, historyDir: string): Promise<void>;
}

interface RepoIdentity {
  readonly alias: string; readonly project: string; readonly role: string; readonly projectId: number | string;
}
export interface RepoSnapshotFailure extends RepoIdentity { readonly error: string }
interface RepoSnapshotSpec extends RepoIdentity {
  readonly defaultBranch: string; readonly remoteUrl: string; readonly level?: Classification;
}
interface ResolvedRepoRemote {
  readonly remoteUrl: string; readonly slug?: string; readonly defaultBranch?: string; readonly level?: Classification;
  readonly mirrorKey?: string; readonly readToken?: string; readonly authHeader?: string;
}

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
  historySync?: LabHistorySync;
  sessionId?: string;
  maxSnapshots?: number;
  snapshotTimeoutMs?: number;
  labImage?: string;
  labResources?: { cpus: number; memoryMb: number; pidsLimit: number };
  labTtlMs?: number;
  maxModelRequests?: number;
  maxOutputTokensPerRequest?: number;
  maxTotalOutputTokens?: number;
  maxTotalInputTokens?: number;
  canAccessRepo?: (repo: RepoSnapshotSpec, speakerId: string, audience: Classification) => Promise<boolean>;
  resolveRepoRemote?: (repo: Omit<RepoSnapshotSpec, 'remoteUrl'> & { remoteUrl?: string }) =>
    Promise<ResolvedRepoRemote | undefined>;
  sessionLeaseStore?: SessionWriterLeaseBackend;
  activeLease?: ActiveSessionLease;
  sessionStore?: SessionStore;
  writerOwner?: string;
  runtimeBridge?: RuntimeBridge;
  testDriver?: IsolationDriver;
}

type LabIdentity = Omit<Principal, 'projectId' | 'internal'> & Partial<Pick<Principal, 'projectId' | 'internal'>> &
  { topic?: string; threadScope?: string };

interface RepoSnapshot extends RepoIdentity {
  slug?: string; defaultBranch: string; revision: string; path: string;
}

function repoRole(raw: string, fallback = 'repo') {
  const leaf = raw.split('/').at(-1)!.replace(/\.git$/, '');
  return /^[a-zA-Z0-9_-][\w.-]{0,95}$/.test(leaf) ? leaf : fallback;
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
  const timeoutMs = limit(config.snapshotTimeoutMs, 'SNAPSHOT_TIMEOUT_MS', 60_000, 600_000, 'SNAPSHOT_TIMEOUT');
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
  const candidates: Array<RepoIdentity & { numeric: boolean }> = [];
  projectsLoop: for (const [project, governance] of Object.entries(projects)) {
    if (!visible(governance.audience, identity.audience)) continue;
    for (const projectId of new Set(governance.repos)) {
      if (config.maxSnapshots !== undefined && candidates.length >= config.maxSnapshots) break projectsLoop;
      const raw = String(projectId).trim();
      const numeric = /^\d+$/.test(raw);
      const role = repoRole(raw);
      const alias = numeric ? role : allocateAlias(role);
      candidates.push({ project, projectId, alias, role, numeric });
    }
  }

  const snapshots: RepoSnapshot[] = [];
  const failures: RepoSnapshotFailure[] = [];
  const pending = candidates.entries();
  const worker = async () => {
    for (const [index, { numeric, ...info }] of pending) {
      const { audience } = projects[info.project];
      let { alias, role } = info;
      let allocatedDir: string | undefined;
      try {
        const remote = await resolveRepoRemote({ ...info, defaultBranch: 'HEAD', level: audience });
        if (!remote || !isAllowedRemoteUrl(remote.remoteUrl)) continue;
        const level = maxClassification(audience, remote.level ?? audience);
        const { remoteUrl, readToken, authHeader, defaultBranch = 'HEAD', slug } = remote;
        if (!visible(level, identity.audience) || !await canAccessRepo(
          { ...info, defaultBranch, remoteUrl, level }, identity.speakerId, identity.audience)) continue;
        if (numeric) {
          role = repoRole(slug ?? '', role);
          alias = allocateAlias(role);
        }
        const key = digest([identity.channel, identity.permissionDomain, identity.speakerId, identity.audience,
          identity.internal, remote.mirrorKey, remoteUrl]);
        const mirror = join(mirrorRoot, key + '.git');
        const revision = await syncRepoMirrorAsync(mirror, { remoteUrl, ref: defaultBranch, readToken, authHeader, timeoutMs, includeRefs: true });
        allocatedDir = createDir(reposDir, alias);
        await materializeReadOnlySnapshotAsync(mirror, allocatedDir, revision, { includeRefs: true });
        snapshots[index] = { ...info, alias, role, ...(slug ? { slug } : {}),
          defaultBranch, revision, path: '../repos/' + alias };
      } catch {
        if (allocatedDir) await rm(allocatedDir, { recursive: true, force: true });
        failures[index] = { ...info, alias, role, error: 'REPO_SNAPSHOT_FAILED' };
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
  const exited = new Promise<void>(resolve => (socket ?? child!).once('close', () => resolve()));
  function respond(id: string, result: unknown) {
    if (!stopped && writer.writable) writer.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  }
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
  const transport = socket ?? child!;
  transport.once('error', fail);
  transport.once('close', fail);
  if (child) { writer.on('error', fail); reader.on('error', fail); }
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
          void eligible().catch(() => false).then(result => respond(reply.id, result));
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
            respond(reply.id, signal.aborted ? { cancelled: true } : result);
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
        const { socketPath: _, ...spec } = socketSpec;
        await rpc('lab/open', { ...spec, env: safeEnv });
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
  const ttlMs = limit(config.labTtlMs, 'LAB_TTL_MS', 900_000, 14_400_000, 'LAB_TTL');
  const maxRequests = limit(config.maxModelRequests, 'MODEL_MAX_REQUESTS', 256, 100_000);
  const maxOutputTokensPerRequest = limit(config.maxOutputTokensPerRequest, 'MODEL_MAX_OUTPUT_TOKENS_PER_REQUEST',
    8192, 1_000_000, 'MODEL_MAX_OUTPUT_TOKENS');
  const maxTotalOutputTokens = limit(config.maxTotalOutputTokens, 'MODEL_MAX_TOTAL_OUTPUT_TOKENS', 524_288, 100_000_000);
  const driver = testDriver ?? selectIsolationDriver();
  if (config.repoMirrorDir) mkdirSync(config.repoMirrorDir, { recursive: true, mode: 0o700 });
  const mirrorStore = config.repoMirrorDir ? assertProtectedPath(config.repoMirrorDir) : undefined;
  const base = resolveSafeLabsBase({ explicitDir: config.labsDir ?? process.env.DETENT_LABS_DIR?.trim(),
    persistentDir: memory?.root ?? mirrorStore });
  const explicitDir = process.env.DETENT_LAB_RO_DIR?.trim();
  const roBase = explicitDir && assertProtectedPath(resolveSafeLabsBase({ explicitDir }), [base]);
  const root = mkdtempSync(join(base, 'detent-lab-'));
  let roRoot = root;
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
  const cleanup: (() => void | Promise<void>)[] = [() => rm(root, { recursive: true, force: true })];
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
    if (roBase) {
      roRoot = createDir(roBase, basename(root));
      cleanup.push(() => rm(roRoot, { recursive: true, force: true }));
    }
    const [workspace, sessionHome, tmpDir] = ['workspace', 'home', 'tmp'].map(name => createDir(root, name));
    const [dshHome, plugins] = ['dsh', 'plugins'].map(name => createDir(roRoot, name));
    const credentials = [config.apiKey, config.gatewayToken, process.env.DETENT_WORKER_SECRET]
      .filter((secret): secret is string => !!secret);
    const { hubRepo } = config;
    const hub = config.hubSnapshot ?? await loadHubSnapshotAsync(hubRepo?.path ?? '', hubRepo?.revision ?? EMPTY_REPO_REVISION,
      hubRepo?.bootstrapOwners ?? [], credentials);
    const revision = hub.revision;
    const hubDir = join(roRoot, 'hub');
    if (revision !== EMPTY_REPO_REVISION && !hub.repoPath) throw Error('MISSING_HUB_REPOSITORY');
    await materializeHubSnapshotAsync(hub.repoPath ?? '', revision, hubDir);
    const detentCliPath = join(createDir(roRoot, 'bin'), 'detent');
    copyFileSync(new URL('./detent-cli.mjs', import.meta.url), detentCliPath);
    chmodSync(detentCliPath, 0o555);

    const roomSkills = join(roRoot, 'skills');
    stageSkills(roomSkills, memory?.catalog);
    stageHubSkills(roomSkills, discoverHubSkills(hubDir));
    const { projects } = hub.governance;
    const caller = String(partitionKey.projectId);
    const visibleProjects = Object.entries(projects).filter(([, p]) => visible(p.audience, identity.audience));
    const matchedProject = visibleProjects.find(([id, p]) => id === caller || p.repos.some(repo => String(repo) === caller))?.[1];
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
    const inference = proxy.issue({ sessionId, allowedModels: [model], maxRequests, maxOutputTokensPerRequest,
      maxTotalOutputTokens, maxTotalInputTokens: config.maxTotalInputTokens, ttlMs });
    cleanup.push(() => { inference.revoke(); });
    credentials.push(inference.token);
    const clean = (raw: string) => redactOutbound(raw, credentials, true);
    const context = join(roRoot, 'context.json');
    const hubFiles = !hub.isBootstrap ? listHubFiles(hubDir) : [];
    const scope = {
      channel: identity.channel, permissionDomain: identity.permissionDomain, projectId: caller,
      speakerId: identity.speakerId, audience: identity.audience, lab: { workspace, tmpDir },
      hub: { revision, isBootstrap: hub.isBootstrap, path: hubDir,
        files: hubFiles.length ? hubFiles : undefined,
        projects: !hub.isBootstrap && visibleProjects.length ? Object.fromEntries(visibleProjects.map(
          ([id, p]) => [id, { repos: p.repos, environments: Object.keys(p.environments) }])) : undefined },
      services, repoSnapshots: repoSnapshots.length ? repoSnapshots : undefined,
      repoSnapshotFailures: repoSnapshotFailures.length ? repoSnapshotFailures : undefined,
      expiresAt: new Date(expiresAt).toISOString(),
    };
    function updateContext(commitments: readonly string[]) {
      const serialized = JSON.stringify({ ...scope, time: new Date().toISOString(), commitments },
        (_, value) => typeof value === 'string' ? scrubSecrets(value, credentials) : value);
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
      sessionId, sessionKey, workspace, sessionHome, tmpDir, expiresAt, revision, hubDir,
      repoSnapshots, repoSnapshotFailures, labImage, writerEpoch: () => lastWriterEpoch,
      close, clean, usage: inference.usage, isolation: launch.describe(),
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
          acquireSessionLease: sessionStore.acquireLease.bind(sessionStore),
          verifySessionLease: sessionStore.adoptVerifiedLease.bind(sessionStore),
          releaseSessionLease: sessionStore.releaseLease.bind(sessionStore),
          hasMessage: async (_sid, mid) => deliveryId !== undefined && seenDeliveries.has(mid),
          admitMessage: async (sid, mid, payload, epoch) => {
            lastWriterEpoch = currentEpoch = epoch;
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
            const verifyWriter = async () => {
              if (!await sessionStore.verifyLease(sessionKey, writerOwner, currentEpoch)) throw Error('STALE_SESSION_LEASE');
              checkAbort();
            };
            if (memory && history && (shared || config.historySync)) {
              await verifyWriter();
              if (shared) copyThreadSessions(history, memory.history, credentials);
              await config.historySync?.save(sessionKey, memory.history);
            }
            if (result) {
              const record = Buffer.from(JSON.stringify({ sessionId: sid, finishReason: result.finishReason,
                updatedAt: new Date().toISOString() }));
              await verifyWriter();
              if (shared) sessionStore.saveThread(partitionKey, currentEpoch, record);
              else sessionStore.save(partitionKey, currentEpoch, record);
            }
          },
          markAdmitted: async () => undefined,
        }, { sessionKey, sessionId, deliveryId: turnDeliveryId, payload: safe, activeLease: turnLease });
        checkAbort();
        if (!result) throw Error(admitted.deduplicated ? 'DUPLICATE_DELIVERY' : 'RUN_MISSING_RESULT');
        return result;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
