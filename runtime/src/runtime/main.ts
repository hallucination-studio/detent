import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type DeepSeekHarnessOptions, type RunResult, type SdkUserQuestionRequest, type SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-client';
import { installProfile } from '../../../colleague/profile.js';
import {
  SessionStore,
  computeSessionKey,
  type SessionPartitionKey,
  type SessionWriterLeaseBackend,
} from '../execution/session-store.js';
import { ExecutionError } from '../execution/types.js';
import type { IsolationDriver, IsolationLaunch } from '../isolation/types.js';
import { RuntimeBridge, outcomeFromRunResult, stableMessageId } from './bridge.js';
import {
  assertZeroExternalSecrets,
  buildColleagueRuntimeProfile,
  buildZone2RuntimeEnv,
  scrubLabProcessEnv,
  createSafeApprovalRequestHandler,
  isDshSessionNotFoundError,
  normalizeDshTurnError,
  resolveSafeLabsBase,
  workspaceWritePatch,
  type ColleagueRuntimeProfileSpec,
} from './colleague.js';

const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;

export interface RuntimeHarnessLike {
  start(): Promise<void>;
  resumeSession(sessionId: string): Promise<unknown>;
  session?(sessionId: string): { setWorkingDirectory(path: string): Promise<string> };
  run(input: string, options: { sessionId: string }): Promise<RunResult>;
  close(): Promise<void>;
}

export interface RuntimeServerOptions {
  onUserQuestion?: DeepSeekHarnessOptions['onUserQuestion'];
  env?: NodeJS.ProcessEnv;
  input?: Readable;
  output?: Writable;
  writerOwner?: string;
  leaseMs?: number;
  leaseBackend?: SessionWriterLeaseBackend;
  isolationDriver?: IsolationDriver;
  /** The Lab launcher supplies the staged profile and workspace-write policy. */
  lab?: { workspace: string; maxTokens: number };
  sessionHome?: string;
  dshBin?: string;
  extraPatches?: string[];
  createHarness?: (spec: ColleagueRuntimeProfileSpec, launch: {
    sessionHome: string;
    dshHome: string;
    plugins: string;
    env: NodeJS.ProcessEnv;
    dshBin?: string;
    patches: string[];
  }) => RuntimeHarnessLike;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
  result?: unknown;
}

/**
 * Zone 2 standalone `detent-runtime` bootstrap validator.
 * Verifies zero Zone 1 credentials leaked into env and prepares the isolated
 * explicit-allowlist profile specification with clean empty processCwd.
 */
export function prepareRuntimeBootstrap(env: NodeJS.ProcessEnv = process.env): ColleagueRuntimeProfileSpec {
  assertZeroExternalSecrets(env);
  const modelProxyUrl = env.DETENT_MODEL_PROXY_URL?.trim();
  if (!modelProxyUrl) {
    throw new ExecutionError('MISSING_MODEL_PROXY_URL', 'DETENT_MODEL_PROXY_URL is required for detent-runtime');
  }
  if (!env.DETENT_MODEL_SESSION_TOKEN?.trim()) {
    throw new ExecutionError('MISSING_LEASE_CAPABILITY', 'DETENT_MODEL_SESSION_TOKEN is required for detent-runtime');
  }
  const providerRaw = env.DETENT_MODEL_PROVIDER?.trim();
  const modelProvider = providerRaw === 'openai-compatible' ? 'openai-compatible' : 'deepseek-official';
  return buildColleagueRuntimeProfile({
    modelProxyUrl,
    gatewayUrl: env.DETENT_GATEWAY_URL?.trim() || undefined,
    workspaceCwd: env.DETENT_LOGICAL_CWD?.trim() || '/workspace/project',
    bundledSkillDir: env.DETENT_BUNDLED_SKILLS_DIR?.trim() || undefined,
    processCwd: env.DETENT_RUNTIME_PROCESS_CWD?.trim() || undefined,
    modelProvider,
    modelName: env.DETENT_MODEL_NAME?.trim() || 'deepseek-flash',
  });
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.replaceAll(secret, '[redacted]');
  }
  return out;
}

function isPartitionKey(value: unknown): value is SessionPartitionKey {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  const validAudience = p.audience === 'public' || p.audience === 'internal' ||
    p.audience === 'confidential' || p.audience === 'restricted';
  return typeof p.channel === 'string' && p.channel.length > 0 &&
    typeof p.permissionDomain === 'string' && p.permissionDomain.length > 0 &&
    (typeof p.projectId === 'string' && p.projectId.length > 0 || typeof p.projectId === 'number' && Number.isSafeInteger(p.projectId)) &&
    typeof p.topic === 'string' &&
    typeof p.threadScope === 'string' &&
    typeof p.speakerId === 'string' && p.speakerId.length > 0 &&
    validAudience &&
    typeof p.internal === 'boolean';
}

function defaultCreateHarness(
  spec: ColleagueRuntimeProfileSpec,
  launch: Parameters<NonNullable<RuntimeServerOptions['createHarness']>>[1],
  eligible: () => Promise<boolean>,
  askUserQuestion: NonNullable<DeepSeekHarnessOptions['onUserQuestion']>,
  maxTokens = 8192,
): RuntimeHarnessLike {
  const harness = new DeepSeekHarness({
    profile: 'colleague',
    dshHome: launch.dshHome,
    dshBin: launch.dshBin,
    processCwd: spec.processCwd,
    cwd: spec.logicalCwd,
    patches: launch.patches,
    env: { ...scrubLabProcessEnv(launch.env), PATH: launch.env.PATH },
    provider: spec.modelProvider,
    model: spec.modelName,
    maxTokens,
    initializeTimeoutMs: 20_000,
    disposeEofGraceMs: 15_000,
    approvalRequests: true,
    onUserQuestion: askUserQuestion,
  });
  harness.client.start();
  harness.client.onRequest(createSafeApprovalRequestHandler(eligible));
  return harness;
}

/**
 * Run the Zone 2 `detent-runtime` stdio JSON-RPC server.
 * Validates zero Zone 1 credentials at startup, builds the explicit-allowlist colleague profile
 * separated into clean `processCwd` vs logical `workspaceCwd`, and mediates turns through
 * `RuntimeBridge` (epoch lease + message dedup + flush barrier) and `SessionStore`.
 */
export async function startRuntimeServer(options: RuntimeServerOptions = {}): Promise<{
  spec: ColleagueRuntimeProfileSpec;
  closed: Promise<void>;
  close(): Promise<void>;
}> {
  const env = options.env ?? process.env;
  if (options.lab && options.isolationDriver) throw Error('NESTED_LAB_ISOLATION');
  const base = options.isolationDriver ? resolveSafeLabsBase({ explicitDir: env.DETENT_LABS_DIR?.trim() }) : tmpdir();
  const spec = prepareRuntimeBootstrap(env);
  const ownsProcessCwd = !env.DETENT_RUNTIME_PROCESS_CWD?.trim();
  const safeEnv = buildZone2RuntimeEnv(env);
  const ownedRoot = realpathSync(mkdtempSync(join(base, 'detent-rt-')));
  const sessionHome = options.sessionHome ?? join(ownedRoot, 'home');
  const profileHome = options.lab ? safeEnv.DSH_HOME! : sessionHome;
  const dshHome = options.isolationDriver ? join(ownedRoot, 'dsh') : profileHome;
  const plugins = join(ownedRoot, 'plugins');
  mkdirSync(sessionHome, { recursive: true, mode: 0o700 });
  mkdirSync(plugins, { recursive: true, mode: 0o700 });
  if (!safeEnv.HOME) safeEnv.HOME = sessionHome;
  if (!safeEnv.TMPDIR) safeEnv.TMPDIR = ownedRoot;
  // The Lab launcher supplies the staged detent CLI on its scrubbed PATH.
  if (options.lab && env.PATH) safeEnv.PATH = env.PATH;

  const secrets = [env.DETENT_MODEL_SESSION_TOKEN ?? '', env.DETENT_GATEWAY_TOKEN ?? ''].filter(Boolean);
  const writerOwner = options.writerOwner ?? `detent-runtime-${randomUUID()}`;
  const bridge = new RuntimeBridge(writerOwner, options.leaseMs ?? 60_000);
  const sessionStore = new SessionStore(options.leaseBackend);
  const seenMessages = new Map<string, Set<string>>();

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let harness: RuntimeHarnessLike | undefined;
  let isolation: IsolationLaunch | undefined;
  let started = false;
  let closing = false;
  let activeTurnCheck: (() => Promise<boolean>) | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolveDone => {
    resolveClosed = resolveDone;
  });

  const checks = new Map<string, (ok: boolean) => void>();
  const isApprovalEligible = async (): Promise<boolean> => {
    if (closing || !activeTurnCheck) return false;
    const check = activeTurnCheck;
    if (!await check()) return false;
    if (!options.lab) return true;
    // Recheck eligibility with the lease holder, without handing it any tool arguments.
    const id = randomUUID();
    const allowed = await new Promise<boolean>(resolveCheck => {
      const timer = setTimeout(() => checks.get(id)?.(false), 10_000);
      checks.set(id, ok => { clearTimeout(timer); checks.delete(id); resolveCheck(ok); });
      writeMessage({ jsonrpc: '2.0', id, method: 'runtime/eligible' });
    });
    return allowed && !closing && check === activeTurnCheck && await check();
  };

  const questions = new Map<string, (answer: SdkUserQuestionResult) => void>();
  let planReviewCancelled = false;
  const forwardQuestion = (request: SdkUserQuestionRequest, signal: AbortSignal) => {
    const id = randomUUID();
    return new Promise<SdkUserQuestionResult>(resolveAnswer => {
      const cancel = () => questions.get(id)?.({ cancelled: true });
      const timer = setTimeout(cancel, 30_000);
      questions.set(id, answer => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        questions.delete(id);
        resolveAnswer(answer);
      });
      signal.addEventListener('abort', cancel, { once: true });
      writeMessage({ jsonrpc: '2.0', id, method: 'runtime/user-question',
        params: { request } });
    });
  };

  const askUserQuestion: NonNullable<DeepSeekHarnessOptions['onUserQuestion']> = async (request, context) => {
    if (!await isApprovalEligible() || context.signal.aborted) return { cancelled: true };
    // The optional presentation intent can repeat option labels and localized detail.
    const items: SdkUserQuestionRequest['questions'] = JSON.parse(JSON.stringify(request.questions,
      (_key, value: unknown) => typeof value === 'string' ? redactSecrets(value, secrets) : value));
    const safe = { requestId: request.requestId, sessionId: request.sessionId, questions: items };
    let answer: SdkUserQuestionResult = { cancelled: true };
    if (options.onUserQuestion) answer = await options.onUserQuestion(safe, context);
    else if (options.lab) answer = await forwardQuestion(safe, context.signal);
    if ('cancelled' in answer && answer.cancelled === true && items.some(item => item.id === 'plan-review'))
      planReviewCancelled = true;
    return answer;
  };

  const ensureHarness = async (): Promise<RuntimeHarnessLike> => {
    if (closing) throw Error('RUNTIME_CLOSING');
    if (!harness) {
      const patches = [...options.extraPatches ?? []];
      if (!options.lab && (!options.createHarness || options.isolationDriver)) {
        const driver = options.isolationDriver;
        if (driver) mkdirSync(dshHome, { mode: 0o700 });
        const profile = installProfile(dshHome, plugins);
        const tmpDir = join(ownedRoot, 'tmp');
        const patchPath = join(ownedRoot, 'runtime-isolation.patch.yml');
        if (driver) mkdirSync(tmpDir, { mode: 0o700 });
        const policy = driver ? workspaceWritePatch(spec.logicalCwd, sessionHome, tmpDir)
          : ['- id: approval', '  config:', '    policy: ask'];
        writeFileSync(patchPath, policy.join('\n'), { mode: 0o400 });
        patches.unshift(patchPath);
        if (driver) {
          safeEnv.DSH_HOME = dshHome;
          safeEnv.TMPDIR = tmpDir;
          safeEnv.HOME = sessionHome;
          const instructions = safeEnv.DETENT_CONTEXT_FILE ?? join(ownedRoot, 'context.json');
          if (!safeEnv.DETENT_CONTEXT_FILE) writeFileSync(instructions, '{}', { mode: 0o400 });
          isolation = await driver.prepareLaunch({
            workspace: spec.logicalCwd, sessionHome, tmpDir, instructions, patches,
            readonlyPaths: [dshHome, plugins, realpathSync.native(join(plugins, 'node_modules')),
              join(profile, 'package.json'), join(profile, 'cordis.patch.yml'),
              ...safeEnv.DETENT_HISTORY_DIR ? [safeEnv.DETENT_HISTORY_DIR] : []],
            skillsDir: spec.bundledSkillDir ?? safeEnv.DETENT_SKILLS_DIR,
          });
          Object.assign(safeEnv, isolation.envOverrides);
          patches.push(...isolation.extraPatches);
        }
      }
      const launch = { sessionHome, dshHome, plugins, env: safeEnv, dshBin: isolation?.dshBin ?? options.dshBin, patches };
      harness = options.createHarness
        ? options.createHarness(spec, launch)
        : defaultCreateHarness(spec, launch, isApprovalEligible, askUserQuestion, options.lab?.maxTokens);
    }
    if (!started) {
      await harness.start();
      started = true;
    }
    return harness;
  };

  const writeMessage = (payload: Record<string, unknown>): void => {
    if (output.writableEnded || output.destroyed) return;
    output.write(JSON.stringify(payload) + '\n');
  };

  const close = async (): Promise<void> => {
    if (closing) return closed;
    closing = true;
    try {
      for (const finish of checks.values()) finish(false);
      for (const finish of questions.values()) finish({ cancelled: true });
      await harness?.close();
    } finally {
      rl.close();
      try { isolation?.cleanup(); }
      finally {
        try {
          rmSync(ownedRoot, { recursive: true, force: true });
          if (ownsProcessCwd) rmSync(spec.processCwd, { recursive: true, force: true });
        } finally { resolveClosed(); }
      }
    }
  };

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC request' } });
      return;
    }
    const params = req.params && typeof req.params === 'object' ? req.params as Record<string, unknown> : {};
    try {
      switch (req.method) {
        case 'runtime/health': {
          if (params.start === true) await ensureHarness();
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              ok: true,
              logicalCwd: spec.logicalCwd,
              processCwd: spec.processCwd,
              pluginCount: spec.allowlistPlugins.length,
              allowlistPlugins: spec.allowlistPlugins,
              sessionReady: started,
            },
          });
          return;
        }
        case 'runtime/resume': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
          if (!sessionId) throw new ExecutionError('INVALID_PARAMS', 'sessionId is required');
          const rt = await ensureHarness();
          if (!options.lab || params.restore === true) {
            try { await rt.resumeSession(sessionId); }
            catch (error) {
              if (!options.lab || !isDshSessionNotFoundError(error, sessionId)) throw error;
            }
          }
          if (options.lab && await rt.session?.(sessionId).setWorkingDirectory(options.lab.workspace) !== options.lab.workspace)
            throw Error('WORKSPACE_MISMATCH');
          writeMessage({ jsonrpc: '2.0', id, result: { ok: true, sessionId } });
          return;
        }
        case 'runtime/run': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
          const deliveryId = typeof params.deliveryId === 'string' ? params.deliveryId.trim() : '';
          const prompt = typeof params.input === 'string' ? params.input : '';
          if (!sessionId || !deliveryId || !prompt) {
            throw new ExecutionError('INVALID_PARAMS', 'sessionId, deliveryId, and input are required');
          }
          const partition = isPartitionKey(params.partition) ? params.partition : undefined;
          const suppliedKey = typeof params.sessionKey === 'string' && params.sessionKey.trim();
          const sessionKey = suppliedKey || (partition ? computeSessionKey(partition) : sessionId);
          const dshMessageId = typeof params.dshMessageId === 'string' && params.dshMessageId.trim()
            ? params.dshMessageId.trim()
            : stableMessageId(sessionId, deliveryId);
          const safePrompt = redactSecrets(prompt, secrets);
          const rt = await ensureHarness();
          let runResult: RunResult | undefined;
          let activeEpoch = 0;
          const admitted = await bridge.admitWithFlush({
            acquireSessionLease: async (sk, owner, leaseMs) => {
              const lease = await sessionStore.acquireLease(sk, owner, leaseMs);
              activeEpoch = lease.sessionWriterEpoch;
              return lease;
            },
            releaseSessionLease: (sk, owner, epoch) => sessionStore.releaseLease(sk, owner, epoch),
            hasMessage: async (sid, mid) => seenMessages.get(sid)?.has(mid) ?? false,
            admitMessage: async (sid, mid, payload) => {
              const turnEpoch = activeEpoch;
              activeTurnCheck = () => sessionStore.verifyLease(sessionKey, writerOwner, turnEpoch);
              try {
                planReviewCancelled = false;
                runResult = await rt.run(payload, { sessionId: sid });
              } catch (error) {
                throw normalizeDshTurnError(error);
              } finally {
                activeTurnCheck = undefined;
              }
              const seen = seenMessages.get(sid) ?? new Set<string>();
              seen.add(mid);
              seenMessages.set(sid, seen);
            },
            flushSession: async (sid) => {
              if (!partition || !runResult) return;
              const ok = await sessionStore.verifyLease(sessionKey, writerOwner, activeEpoch);
              if (!ok) throw new ExecutionError('STALE_GENERATION', 'Session writer lease lost before flush');
              const payload = Buffer.from(JSON.stringify({
                sessionId: sid,
                dshMessageId,
                finishReason: runResult.finishReason,
              }), 'utf8');
              sessionStore.save(partition, activeEpoch, payload);
            },
            markAdmitted: async () => undefined,
          }, { sessionKey, sessionId, deliveryId, payload: safePrompt, dshMessageId });
          if (admitted.deduplicated) {
            writeMessage({
              jsonrpc: '2.0',
              id,
              result: {
                ok: true,
                deduplicated: true,
                dshMessageId: admitted.dshMessageId,
                sessionWriterEpoch: admitted.sessionWriterEpoch,
              },
            });
            return;
          }
          if (!runResult) throw new ExecutionError('RUN_MISSING_RESULT', 'Runtime harness returned no result');
          const rawOutcome = outcomeFromRunResult(runResult, planReviewCancelled && runResult.finishReason === 'completed'
            ? { waitId: 'plan-review', kind: 'approval' } : undefined);
          const outcome = 'body' in rawOutcome && rawOutcome.body !== undefined
            ? { ...rawOutcome, body: redactSecrets(rawOutcome.body, secrets) } : rawOutcome;
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              ok: true,
              deduplicated: false,
              dshMessageId: admitted.dshMessageId,
              sessionWriterEpoch: admitted.sessionWriterEpoch,
              finishReason: runResult.finishReason,
              outcome,
            },
          });
          return;
        }
        case 'runtime/session.acquireEpoch': {
          if (!isPartitionKey(params.partition)) throw new ExecutionError('INVALID_PARAMS', 'valid partition is required');
          const writerEpoch = sessionStore.acquireWriterEpoch(params.partition);
          writeMessage({ jsonrpc: '2.0', id, result: { writerEpoch, sessionKey: computeSessionKey(params.partition) } });
          return;
        }
        case 'runtime/session.save': {
          if (!isPartitionKey(params.partition) || typeof params.writerEpoch !== 'number' || typeof params.payloadBase64 !== 'string') {
            throw new ExecutionError('INVALID_PARAMS', 'partition, writerEpoch, and payloadBase64 are required');
          }
          const record = sessionStore.save(params.partition, params.writerEpoch, Buffer.from(params.payloadBase64, 'base64'));
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: { sessionKey: record.sessionKey, writerEpoch: record.writerEpoch, digest: record.digest, updatedAt: record.updatedAt },
          });
          return;
        }
        case 'runtime/session.load': {
          if (!isPartitionKey(params.partition)) throw new ExecutionError('INVALID_PARAMS', 'valid partition is required');
          const record = sessionStore.load(params.partition);
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: record
              ? {
                sessionKey: record.sessionKey,
                writerEpoch: record.writerEpoch,
                digest: record.digest,
                updatedAt: record.updatedAt,
                payloadBase64: record.payload.toString('base64'),
              }
              : null,
          });
          return;
        }
        case 'runtime/session.revoke': {
          if (!isPartitionKey(params.partition)) throw new ExecutionError('INVALID_PARAMS', 'valid partition is required');
          const nextEpoch = sessionStore.revoke(params.partition);
          writeMessage({ jsonrpc: '2.0', id, result: { nextEpoch } });
          return;
        }
        case 'runtime/close': {
          writeMessage({ jsonrpc: '2.0', id, result: { ok: true } });
          await close();
          return;
        }
        default: {
          writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } });
        }
      }
    } catch (error) {
      const code = error instanceof ExecutionError ? error.code : 'RUNTIME_REQUEST_FAILED';
      const message = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32000, message, data: { code } } });
    }
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  let chain: Promise<void> = Promise.resolve();
  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > MAX_RPC_LINE_BYTES) {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'RPC frame exceeds 16 MiB limit' } });
      return;
    }
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(line) ?? {};
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      return;
    }
    if (parsed?.jsonrpc === '2.0' && typeof parsed.id === 'string' && checks.has(parsed.id)) {
      checks.get(parsed.id)!(parsed.result === true);
      return;
    }
    if (parsed?.jsonrpc === '2.0' && typeof parsed.id === 'string' && questions.has(parsed.id)) {
      const value = parsed.result;
      questions.get(parsed.id)!(value && typeof value === 'object' && 'answers' in value && Array.isArray(value.answers)
        ? { answers: value.answers } : { cancelled: true });
      return;
    }
    // The question or eligibility check may already have timed out or been cancelled.
    if (typeof parsed === 'object' && !('method' in parsed) && ('result' in parsed || 'error' in parsed)) return;
    // Lab cancellation must be able to close a harness while its turn is still running.
    if (options.lab && parsed.method === 'runtime/close') {
      void handleRequest(parsed);
      return;
    }
    chain = chain.then(() => handleRequest(parsed));
  });
  rl.once('close', () => {
    void chain.finally(() => close());
  });

  return { spec, closed, close };
}

export async function serveRuntimeSocket(socketPath: string, env: NodeJS.ProcessEnv = process.env): Promise<{ closed: Promise<void>; close(): Promise<void> }> {
  assertZeroExternalSecrets(env);
  if (!isAbsolute(socketPath) || normalize(socketPath) === '/' || socketPath.split('/').includes('..')) {
    throw Error('INVALID_RUNTIME_SOCKET');
  }
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });
  const active = new Set<() => Promise<void>>();
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolveDone => { resolveClosed = resolveDone; });
  const server = createServer(socket => {
    let buffer = '';
    let opened = false;
    let closeSession: (() => Promise<void>) | undefined;
    const onData = (chunk: Buffer) => {
      if (opened) return;
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > MAX_RPC_LINE_BYTES) {
        socket.destroy();
        return;
      }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      opened = true;
      socket.off('data', onData);
      const line = buffer.slice(0, end);
      const rest = buffer.slice(end + 1);
      void (async () => {
        const req = JSON.parse(line) as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
        const p = req?.params;
        if (req?.jsonrpc !== '2.0' || req.method !== 'lab/open' || !p || typeof p !== 'object' ||
            !p.env || typeof p.env !== 'object' || typeof p.workspace !== 'string' ||
            typeof p.logicalCwd !== 'string' || typeof p.sessionHome !== 'string' ||
            !Number.isSafeInteger(p.maxTokens) || Number(p.maxTokens) < 1 ||
            !Array.isArray(p.extraPatches) || !p.extraPatches.length ||
            !p.extraPatches.every(item => typeof item === 'string')) {
          throw Error('INVALID_LAB_LAUNCH');
        }
        const labEnv = p.env as NodeJS.ProcessEnv;
        assertZeroExternalSecrets(labEnv);
        if (!labEnv.DSH_HOME || !labEnv.HOME) throw Error('INVALID_LAB_LAUNCH');
        // DSH writes profiles/<name>/cordis.yml at boot; copy the read-only staged profile into a writable temp dir.
        const localDshHome = realpathSync(mkdtempSync(join(tmpdir(), 'detent-dsh-')));
        let session: Awaited<ReturnType<typeof startRuntimeServer>>;
        try {
          cpSync(labEnv.DSH_HOME, localDshHome, { recursive: true });
          session = await startRuntimeServer({
            env: { ...labEnv, DSH_HOME: localDshHome, DETENT_LOGICAL_CWD: p.logicalCwd },
            sessionHome: p.sessionHome,
            lab: { workspace: p.workspace, maxTokens: Number(p.maxTokens) },
            extraPatches: p.extraPatches as string[],
            input: socket,
            output: socket,
          });
        } catch (error) {
          rmSync(localDshHome, { recursive: true, force: true });
          throw error;
        }
        closeSession = session.close;
        active.add(session.close);
        void session.closed.finally(() => {
          active.delete(session.close);
          rmSync(localDshHome, { recursive: true, force: true });
        });
        if (!socket.destroyed && !socket.writableEnded) {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id ?? null, result: { ok: true } }) + '\n');
          if (rest) socket.unshift(Buffer.from(rest, 'utf8'));
        } else {
          await session.close();
        }
      })().catch((error: unknown) => {
        if (!socket.destroyed && !socket.writableEnded) {
          const message = error instanceof Error ? error.message : 'RUNTIME_STARTUP_FAILED';
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }) + '\n');
        }
        socket.destroy();
      });
    };
    socket.on('data', onData);
    socket.on('error', () => { void closeSession?.(); });
    socket.once('close', () => { void closeSession?.(); });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  chmodSync(socketPath, 0o600);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    server.close();
    await Promise.allSettled([...active].map(stop => stop()));
    rmSync(socketPath, { force: true });
    resolveClosed();
  })();
  return { closed, close };
}

function cliOptions(): RuntimeServerOptions {
  if (process.argv[2] !== '--lab') return { env: process.env };
  const [, , , workspace, logicalCwd, limit, ...extraPatches] = process.argv;
  const maxTokens = Number(limit);
  if (!process.env.DSH_HOME || !process.env.HOME || !workspace || !logicalCwd || !extraPatches.length ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1) throw Error('INVALID_LAB_LAUNCH');
  return { env: { ...process.env, DETENT_LOGICAL_CWD: logicalCwd },
    sessionHome: process.env.HOME, lab: { workspace, maxTokens }, extraPatches };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const start = process.argv[2] === '--socket'
    ? serveRuntimeSocket(process.argv[3] ?? '')
    : startRuntimeServer(cliOptions());
  start.then(server => {
    const shutdown = () => {
      void server.close();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    return server.closed;
  }).catch((error: unknown) => {
    const code = error instanceof ExecutionError ? error.code : 'RUNTIME_STARTUP_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(JSON.stringify({ code, message }) + '\n');
    process.exitCode = 1;
  });
}
