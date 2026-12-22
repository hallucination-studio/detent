import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type RunResult } from '@deepseek-ai/dsh-sdk-client';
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
  createSafeApprovalRequestHandler,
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
  env?: NodeJS.ProcessEnv;
  input?: Readable;
  output?: Writable;
  writerOwner?: string;
  leaseMs?: number;
  leaseBackend?: SessionWriterLeaseBackend;
  isolationDriver?: IsolationDriver;
  /** The Lab launcher has already confined this process and mounted its profile read-only. */
  lab?: { workspace: string; maxTokens: number };
  sessionHome?: string;
  container?: boolean;
  dshBin?: string;
  extraPatches?: string[];
  createHarness?: (spec: ColleagueRuntimeProfileSpec, launch: {
    sessionHome: string;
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
  maxTokens = 8192,
): RuntimeHarnessLike {
  const harness = new DeepSeekHarness({
    profile: 'colleague',
    dshHome: launch.sessionHome,
    dshBin: launch.dshBin,
    processCwd: spec.processCwd,
    cwd: spec.logicalCwd,
    patches: launch.patches,
    env: launch.env,
    provider: spec.modelProvider,
    model: spec.modelName,
    maxTokens,
    initializeTimeoutMs: 20_000,
    disposeEofGraceMs: 15_000,
    approvalRequests: true,
    onUserQuestion: async () => ({ cancelled: true }),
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
  const spec = prepareRuntimeBootstrap(env);
  const ownsProcessCwd = !env.DETENT_RUNTIME_PROCESS_CWD?.trim();
  const safeEnv = buildZone2RuntimeEnv(env);
  const ownedTmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'detent-rt-')));
  const sessionHome = options.sessionHome ?? join(ownedTmpRoot, 'home');
  const plugins = join(ownedTmpRoot, 'plugins');
  mkdirSync(sessionHome, { recursive: true, mode: 0o700 });
  mkdirSync(plugins, { recursive: true, mode: 0o700 });
  if (!safeEnv.HOME) safeEnv.HOME = sessionHome;
  if (!safeEnv.TMPDIR) safeEnv.TMPDIR = ownedTmpRoot;
  if (options.lab) {
    // The outer launcher already replaced the host PATH with the Lab image or staged Seatbelt bin directory.
    if (env.PATH) safeEnv.PATH = env.PATH;
    // Only the offline container relay can supply these proxy variables.
    const proxy = env.HTTP_PROXY;
    if (env.DETENT_ARTIFACT_PROXY_SOCKET && proxy && /^http:\/\/127\.0\.0\.1:\d+$/.test(proxy)) {
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
        safeEnv[key] = safeEnv[key.toLowerCase()] = key === 'NO_PROXY' ? '127.0.0.1,localhost,::1' : proxy;
      }
    }
  }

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

  const ensureHarness = async (): Promise<RuntimeHarnessLike> => {
    if (closing) throw Error('RUNTIME_CLOSING');
    if (!harness) {
      const patches = [...options.extraPatches ?? []];
      if (!options.lab && (!options.createHarness || options.isolationDriver)) {
        const driver = options.isolationDriver;
        const profile = installProfile(sessionHome, plugins, options.container ?? driver?.platform === 'linux');
        const patchPath = join(ownedTmpRoot, 'runtime-isolation.patch.yml');
        writeFileSync(patchPath, [
          ...(driver ? ['- id: sandbox-policy', '  config:', '    mode: danger-full-access',
            '    workspaceRoot: ' + JSON.stringify(spec.logicalCwd)] : []),
          '- id: approval', '  config:', '    policy: ask',
        ].join('\n'), { mode: 0o400 });
        patches.unshift(patchPath);
        if (driver) {
          const tmpDir = join(ownedTmpRoot, 'tmp');
          mkdirSync(tmpDir, { mode: 0o700 });
          safeEnv.TMPDIR = tmpDir;
          safeEnv.HOME = sessionHome;
          const instructions = safeEnv.DETENT_CONTEXT_FILE ?? join(ownedTmpRoot, 'context.json');
          if (!safeEnv.DETENT_CONTEXT_FILE) writeFileSync(instructions, '{}', { mode: 0o400 });
          isolation = await driver.prepareLaunch({
            workspace: spec.logicalCwd, sessionHome, tmpDir, instructions, patches,
            readonlyPaths: [plugins, join(profile, 'package.json'), join(profile, 'cordis.patch.yml')],
            skillsDir: spec.bundledSkillDir ?? safeEnv.DETENT_SKILLS_DIR,
            artifactProxySocket: safeEnv.DETENT_ARTIFACT_PROXY_SOCKET,
            allowedEndpoints: [spec.modelProxyUrl, spec.gatewayUrl].flatMap(raw => {
              if (!raw) return [];
              const url = new URL(raw);
              return [{ host: url.hostname === '[::1]' ? '::1' : url.hostname,
                port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) }];
            }),
          });
          Object.assign(safeEnv, isolation.envOverrides);
          patches.push(...isolation.extraPatches);
        }
      }
      const launch = { sessionHome, plugins, env: safeEnv, dshBin: isolation?.dshBin ?? options.dshBin, patches };
      harness = options.createHarness
        ? options.createHarness(spec, launch)
        : defaultCreateHarness(spec, launch, isApprovalEligible, options.lab?.maxTokens);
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
      await harness?.close();
    } finally {
      rl.close();
      try { isolation?.cleanup(); }
      finally {
        try {
          rmSync(ownedTmpRoot, { recursive: true, force: true });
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
              if (!options.lab || !(error instanceof Error) || error.message !== 'session "' + sessionId + '" not found') throw error;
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
          const sessionKey = typeof params.sessionKey === 'string' && params.sessionKey.trim()
            ? params.sessionKey.trim()
            : partition ? computeSessionKey(partition) : sessionId;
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
                runResult = await rt.run(payload, { sessionId: sid });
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
          const rawOutcome = outcomeFromRunResult(runResult);
          const outcome = rawOutcome.kind === 'completed' || rawOutcome.kind === 'waiting'
            ? { ...rawOutcome, body: redactSecrets(rawOutcome.body, secrets) }
            : rawOutcome.kind === 'blocked' && rawOutcome.body !== undefined
              ? { ...rawOutcome, body: redactSecrets(rawOutcome.body, secrets) }
              : rawOutcome;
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

function cliOptions(): RuntimeServerOptions {
  if (process.argv[2] !== '--lab') return { env: process.env };
  const [, , , workspace, logicalCwd, limit, ...extraPatches] = process.argv;
  const maxTokens = Number(limit);
  if (!process.env.DSH_HOME || !workspace || !logicalCwd || !extraPatches.length ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1) throw Error('INVALID_LAB_LAUNCH');
  return { env: { ...process.env, DETENT_LOGICAL_CWD: logicalCwd },
    sessionHome: process.env.DSH_HOME, lab: { workspace, maxTokens }, extraPatches };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  startRuntimeServer(cliOptions()).then(server => {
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
