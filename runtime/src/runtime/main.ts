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
  sessionHome?: string;
  container?: boolean;
  dshBin?: string;
  extraPatches?: string[];
  createHarness?: (spec: ColleagueRuntimeProfileSpec, launch: {
    sessionHome: string;
    plugins: string;
    env: NodeJS.ProcessEnv;
  }) => RuntimeHarnessLike;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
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
    observeUrl: env.DETENT_OBSERVE_URL?.trim() || undefined,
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
  launch: { sessionHome: string; plugins: string; env: NodeJS.ProcessEnv },
  opts: {
    container?: boolean;
    dshBin?: string;
    extraPatches?: string[];
    eligible?: () => boolean | Promise<boolean>;
  },
): RuntimeHarnessLike {
  installProfile(launch.sessionHome, launch.plugins, opts.container ?? false);
  const patchPath = join(launch.sessionHome, 'runtime-isolation.patch.yml');
  writeFileSync(patchPath, [
    '- id: approval',
    '  config:',
    '    policy: ask',
  ].join('\n'), { mode: 0o400 });
  const patches = [patchPath, ...(opts.extraPatches ?? [])];
  const harness = new DeepSeekHarness({
    profile: 'colleague',
    dshHome: launch.sessionHome,
    dshBin: opts.dshBin,
    processCwd: spec.processCwd,
    cwd: spec.logicalCwd,
    patches,
    env: launch.env,
    provider: spec.modelProvider,
    model: spec.modelName,
    maxTokens: 8192,
    initializeTimeoutMs: 20_000,
    disposeEofGraceMs: 15_000,
    approvalRequests: true,
    onUserQuestion: async () => ({ cancelled: true }),
  });
  harness.client.start();
  harness.client.onRequest(createSafeApprovalRequestHandler(opts.eligible ?? (() => false)));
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
  const spec = prepareRuntimeBootstrap(env);
  const ownsProcessCwd = !env.DETENT_RUNTIME_PROCESS_CWD?.trim();
  const safeEnv = buildZone2RuntimeEnv(env);
  const ownedTmpRoot = options.sessionHome ? undefined : realpathSync(mkdtempSync(join(tmpdir(), 'detent-rt-')));
  const sessionHome = options.sessionHome ?? join(ownedTmpRoot!, 'home');
  const plugins = join(ownedTmpRoot ?? realpathSync(mkdtempSync(join(tmpdir(), 'detent-rt-plug-'))), 'plugins');
  mkdirSync(sessionHome, { recursive: true, mode: 0o700 });
  mkdirSync(plugins, { recursive: true, mode: 0o700 });
  if (!safeEnv.HOME) safeEnv.HOME = sessionHome;
  if (!safeEnv.TMPDIR) safeEnv.TMPDIR = ownedTmpRoot ?? tmpdir();

  const secrets = [env.DETENT_MODEL_SESSION_TOKEN ?? '', env.DETENT_OBSERVE_TOKEN ?? ''].filter(Boolean);
  const writerOwner = options.writerOwner ?? `detent-runtime-${randomUUID()}`;
  const bridge = new RuntimeBridge(writerOwner, options.leaseMs ?? 60_000);
  const sessionStore = new SessionStore(options.leaseBackend);
  const seenMessages = new Map<string, Set<string>>();

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let harness: RuntimeHarnessLike | undefined;
  let started = false;
  let closing = false;
  let activeTurnCheck: (() => Promise<boolean>) | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolveDone => {
    resolveClosed = resolveDone;
  });

  const isApprovalEligible = async (): Promise<boolean> => {
    if (closing || !activeTurnCheck) return false;
    return activeTurnCheck();
  };

  const ensureHarness = async (): Promise<RuntimeHarnessLike> => {
    if (!harness) {
      harness = options.createHarness
        ? options.createHarness(spec, { sessionHome, plugins, env: safeEnv })
        : defaultCreateHarness(spec, { sessionHome, plugins, env: safeEnv }, {
          container: options.container,
          dshBin: options.dshBin,
          extraPatches: options.extraPatches,
          eligible: isApprovalEligible,
        });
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
      if (harness && started) await harness.close();
    } finally {
      rl.close();
      if (ownedTmpRoot) rmSync(ownedTmpRoot, { recursive: true, force: true });
      if (ownsProcessCwd) rmSync(spec.processCwd, { recursive: true, force: true });
      resolveClosed();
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
          await rt.resumeSession(sessionId);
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
      parsed = JSON.parse(line) as JsonRpcRequest;
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      return;
    }
    chain = chain.then(() => handleRequest(parsed));
  });
  rl.once('close', () => {
    void chain.finally(() => close());
  });

  return { spec, closed, close };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  startRuntimeServer({ env: process.env }).then(server => {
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
