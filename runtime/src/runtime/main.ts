import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type DeepSeekHarnessOptions, type RunResult, type SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-client';
import { installProfile } from '../../../colleague/profile.js';
import { SessionStore, computeSessionKey, type SessionPartitionKey, type SessionWriterLeaseBackend } from '../execution/session-store.js';
import { ExecutionError } from '../execution/types.js';
import type { IsolationDriver, IsolationLaunch } from '../isolation/types.js';
import { RuntimeBridge, outcomeFromRunResult, stableMessageId } from './bridge.js';
import {
  assertZeroExternalSecrets, buildColleagueRuntimeProfile, buildZone2RuntimeEnv, scrubLabProcessEnv,
  createSafeApprovalRequestHandler, isDshSessionNotFoundError, normalizeDshTurnError, resolveSafeLabsBase,
  workspaceWritePatch, type ColleagueRuntimeProfileSpec,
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
  env?: NodeJS.ProcessEnv; input?: Readable; output?: Writable;
  writerOwner?: string; leaseMs?: number; leaseBackend?: SessionWriterLeaseBackend;
  isolationDriver?: IsolationDriver;
  lab?: { workspace: string; maxTokens: number };
  sessionHome?: string; dshBin?: string; extraPatches?: string[];
  createHarness?: (spec: ColleagueRuntimeProfileSpec, launch: {
    sessionHome: string; dshHome: string; plugins: string; env: NodeJS.ProcessEnv; dshBin?: string; patches: string[];
  }) => RuntimeHarnessLike;
}

type Params = Record<string, unknown>;
type QuestionHandler = NonNullable<DeepSeekHarnessOptions['onUserQuestion']>;
const trimmed = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const remove = (path: string) => rmSync(path, { recursive: true, force: true });
function send(output: Writable, id: unknown, fields: object) {
  if (!output.writableEnded && !output.destroyed)
    output.write(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...fields }) + '\n');
}

export function prepareRuntimeBootstrap(env: NodeJS.ProcessEnv = process.env): ColleagueRuntimeProfileSpec {
  assertZeroExternalSecrets(env);
  const modelProxyUrl = env.DETENT_MODEL_PROXY_URL?.trim();
  if (!modelProxyUrl) throw new ExecutionError('MISSING_MODEL_PROXY_URL', 'DETENT_MODEL_PROXY_URL is required for detent-runtime');
  if (!env.DETENT_MODEL_SESSION_TOKEN?.trim())
    throw new ExecutionError('MISSING_LEASE_CAPABILITY', 'DETENT_MODEL_SESSION_TOKEN is required for detent-runtime');
  return buildColleagueRuntimeProfile({
    modelProxyUrl,
    gatewayUrl: env.DETENT_GATEWAY_URL?.trim() || undefined,
    workspaceCwd: env.DETENT_LOGICAL_CWD?.trim() || '/workspace/project',
    bundledSkillDir: env.DETENT_BUNDLED_SKILLS_DIR?.trim() || undefined,
    processCwd: env.DETENT_RUNTIME_PROCESS_CWD?.trim() || undefined,
    modelProvider: env.DETENT_MODEL_PROVIDER?.trim() === 'openai-compatible' ? 'openai-compatible' : 'deepseek-official',
    modelName: env.DETENT_MODEL_NAME?.trim() || undefined,
  });
}

function partitionOf(value: unknown): SessionPartitionKey | undefined {
  if (!value || typeof value !== 'object') return;
  const p = value as SessionPartitionKey;
  const nonempty = (v: unknown) => typeof v === 'string' && v.length > 0;
  if (nonempty(p.channel) && nonempty(p.permissionDomain) && nonempty(p.speakerId) &&
      (nonempty(p.projectId) || Number.isSafeInteger(p.projectId)) &&
      typeof p.topic === 'string' && typeof p.threadScope === 'string' && typeof p.internal === 'boolean' &&
      ['public', 'internal', 'confidential', 'restricted'].includes(p.audience)) return p;
}

export async function startRuntimeServer(options: RuntimeServerOptions = {}) {
  const { env = process.env, input = process.stdin, output = process.stdout, lab, isolationDriver: driver } = options;
  if (lab && driver) throw Error('NESTED_LAB_ISOLATION');
  const base = driver ? resolveSafeLabsBase({ explicitDir: env.DETENT_LABS_DIR?.trim() }) : tmpdir();
  const spec = prepareRuntimeBootstrap(env);
  const ownsProcessCwd = !env.DETENT_RUNTIME_PROCESS_CWD?.trim();
  const safeEnv = buildZone2RuntimeEnv(env);
  const ownedRoot = realpathSync(mkdtempSync(join(base, 'detent-rt-')));
  const sessionHome = options.sessionHome ?? join(ownedRoot, 'home');
  const profileHome = lab ? safeEnv.DSH_HOME! : sessionHome;
  const dshHome = driver ? join(ownedRoot, 'dsh') : profileHome;
  const plugins = join(ownedRoot, 'plugins');
  for (const dir of [sessionHome, plugins]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeEnv.HOME ||= sessionHome;
  safeEnv.TMPDIR ||= ownedRoot;
  if (lab && env.PATH) safeEnv.PATH = env.PATH; // staged CLI

  const secrets = [env.DETENT_MODEL_SESSION_TOKEN, env.DETENT_GATEWAY_TOKEN];
  const redact = (text: string) => secrets.reduce<string>((s, key) => key ? s.replaceAll(key, '[redacted]') : s, text);
  const writerOwner = options.writerOwner ?? `detent-runtime-${randomUUID()}`;
  const bridge = new RuntimeBridge(writerOwner, options.leaseMs);
  const sessionStore = new SessionStore(options.leaseBackend);
  const seenMessages = new Map<string, Set<string>>();

  let harness: RuntimeHarnessLike | undefined, isolation: IsolationLaunch | undefined;
  let started = false, closing = false, planReviewCancelled = false;
  let activeTurnCheck: (() => Promise<boolean>) | undefined;
  const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
  const pending = new Map<string, (result?: unknown) => void>();

  function ask(method: string, timeout: number, params?: object, signal?: AbortSignal) {
    const id = randomUUID();
    return new Promise<unknown>(resolveReply => {
      const cancel = () => pending.get(id)?.();
      const timer = setTimeout(cancel, timeout);
      pending.set(id, result => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        pending.delete(id);
        resolveReply(result);
      });
      signal?.addEventListener('abort', cancel, { once: true });
      send(output, id, { method, params });
    });
  }

  async function eligible() {
    const check = activeTurnCheck;
    if (closing || !check || !await check()) return false;
    // Ask the lease holder without sending tool arguments, then recheck the same turn.
    return !lab || (await ask('runtime/eligible', 10_000) === true && !closing && check === activeTurnCheck && await check());
  }

  const onUserQuestion: QuestionHandler = async ({ requestId, sessionId, questions }, context) => {
    if (!await eligible() || context.signal.aborted) return { cancelled: true };
    const request = { requestId, sessionId, questions: JSON.parse(JSON.stringify(questions,
      (_key, value) => typeof value === 'string' ? redact(value) : value)) as typeof questions };
    let answer: SdkUserQuestionResult = { cancelled: true };
    if (options.onUserQuestion) answer = await options.onUserQuestion(request, context);
    else if (lab) {
      const reply = await ask('runtime/user-question', 30_000, { request }, context.signal);
      if (reply && typeof reply === 'object' && 'answers' in reply && Array.isArray(reply.answers))
        answer = { answers: reply.answers };
    }
    if ('cancelled' in answer && answer.cancelled === true && request.questions.some(q => q.id === 'plan-review'))
      planReviewCancelled = true;
    return answer;
  };

  async function ensureHarness(): Promise<RuntimeHarnessLike> {
    if (closing) throw Error('RUNTIME_CLOSING');
    if (!harness) {
      const patches = [...options.extraPatches ?? []];
      if (!lab && (!options.createHarness || driver)) {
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
          Object.assign(safeEnv, { DSH_HOME: dshHome, TMPDIR: tmpDir, HOME: sessionHome });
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
      if (options.createHarness) harness = options.createHarness(spec, launch);
      else {
        const sdk = new DeepSeekHarness({
          profile: 'colleague', dshHome, dshBin: launch.dshBin, processCwd: spec.processCwd, cwd: spec.logicalCwd, patches,
          env: { ...scrubLabProcessEnv(safeEnv), PATH: safeEnv.PATH },
          provider: spec.modelProvider, model: spec.modelName, maxTokens: lab?.maxTokens ?? 8192,
          initializeTimeoutMs: 20_000, disposeEofGraceMs: 15_000, approvalRequests: true, onUserQuestion,
        });
        sdk.client.start();
        sdk.client.onRequest(createSafeApprovalRequestHandler(eligible));
        harness = sdk;
      }
    }
    if (!started) await harness.start();
    started = true;
    return harness;
  }

  async function close(): Promise<void> {
    if (closing) return closed;
    closing = true;
    try {
      for (const finish of pending.values()) finish();
      await harness?.close();
    } finally {
      rl.close();
      try { isolation?.cleanup(); }
      finally {
        try {
          remove(ownedRoot);
          if (ownsProcessCwd) remove(spec.processCwd);
        } finally { resolveClosed(); }
      }
    }
  }

  async function run(p: Params, sessionId: string, partition?: SessionPartitionKey) {
    const deliveryId = trimmed(p.deliveryId);
    if (!sessionId || !deliveryId || typeof p.input !== 'string' || !p.input)
      throw new ExecutionError('INVALID_PARAMS', 'sessionId, deliveryId, and input are required');
    const sessionKey = trimmed(p.sessionKey) || (partition ? computeSessionKey(partition) : sessionId);
    const dshMessageId = trimmed(p.dshMessageId) || stableMessageId(sessionId, deliveryId);
    const rt = await ensureHarness();
    const seen = seenMessages.get(sessionId) ?? new Set<string>();
    let result: RunResult | undefined;
    let epoch: number;
    const { deduplicated, sessionWriterEpoch } = await bridge.admitWithFlush({
      acquireSessionLease: sessionStore.acquireLease.bind(sessionStore),
      releaseSessionLease: sessionStore.releaseLease.bind(sessionStore),
      hasMessage: async (_, mid) => seen.has(mid),
      admitMessage: async (_, mid, payload, turnEpoch) => {
        epoch = turnEpoch;
        activeTurnCheck = () => sessionStore.verifyLease(sessionKey, writerOwner, turnEpoch);
        planReviewCancelled = false;
        try { result = await rt.run(payload, { sessionId }); }
        catch (error) { throw normalizeDshTurnError(error); }
        finally { activeTurnCheck = undefined; }
        seenMessages.set(sessionId, seen.add(mid));
      },
      flushSession: async () => {
        if (!partition || !result) return;
        if (!await sessionStore.verifyLease(sessionKey, writerOwner, epoch))
          throw new ExecutionError('STALE_GENERATION', 'Session writer lease lost before flush');
        const snapshot = { sessionId, dshMessageId, finishReason: result.finishReason };
        sessionStore.save(partition, epoch, Buffer.from(JSON.stringify(snapshot)));
      },
      markAdmitted: async () => undefined,
    }, { sessionKey, sessionId, deliveryId, payload: redact(p.input), dshMessageId });
    const receipt = { ok: true, deduplicated, dshMessageId, sessionWriterEpoch };
    if (deduplicated) return receipt;
    if (!result) throw new ExecutionError('RUN_MISSING_RESULT', 'Runtime harness returned no result');
    const outcome = outcomeFromRunResult(result, planReviewCancelled && result.finishReason === 'completed'
      ? { waitId: 'plan-review', kind: 'approval' } : undefined);
    return { ...receipt, finishReason: result.finishReason, outcome: 'body' in outcome && outcome.body !== undefined
      ? { ...outcome, body: redact(outcome.body) } : outcome };
  }

  async function handle({ id, jsonrpc, method, params }: Params) {
    const fail = (code: number, message: string, data?: object) => send(output, id, { error: { code, message, data } });
    const reply = (result: unknown) => send(output, id, { result });
    if (jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid JSON-RPC request');
    const p = params && typeof params === 'object' ? params as Params : {};
    const sessionId = trimmed(p.sessionId);
    const partition = partitionOf(p.partition);
    try {
      switch (method) {
        case 'runtime/health': {
          if (p.start === true) await ensureHarness();
          const { logicalCwd, processCwd, allowlistPlugins } = spec;
          return reply({ ok: true, logicalCwd, processCwd, pluginCount: allowlistPlugins.length, allowlistPlugins, sessionReady: started });
        }
        case 'runtime/resume': {
          if (!sessionId) throw new ExecutionError('INVALID_PARAMS', 'sessionId is required');
          const rt = await ensureHarness();
          if (!lab || p.restore === true) {
            try { await rt.resumeSession(sessionId); }
            catch (error) { if (!lab || !isDshSessionNotFoundError(error, sessionId)) throw error; }
          }
          if (lab && await rt.session?.(sessionId).setWorkingDirectory(lab.workspace) !== lab.workspace)
            throw Error('WORKSPACE_MISMATCH');
          return reply({ ok: true, sessionId });
        }
        case 'runtime/run': return reply(await run(p, sessionId, partition));
        case 'runtime/session.save': {
          if (!partition || typeof p.writerEpoch !== 'number' || typeof p.payloadBase64 !== 'string')
            throw new ExecutionError('INVALID_PARAMS', 'partition, writerEpoch, and payloadBase64 are required');
          const { sessionKey, writerEpoch, digest, updatedAt } =
            sessionStore.save(partition, p.writerEpoch, Buffer.from(p.payloadBase64, 'base64'));
          return reply({ sessionKey, writerEpoch, digest, updatedAt });
        }
        case 'runtime/session.acquireEpoch':
        case 'runtime/session.revoke':
        case 'runtime/session.load': {
          if (!partition) throw new ExecutionError('INVALID_PARAMS', 'valid partition is required');
          if (method === 'runtime/session.acquireEpoch')
            return reply({ writerEpoch: sessionStore.acquireWriterEpoch(partition), sessionKey: computeSessionKey(partition) });
          if (method === 'runtime/session.revoke') return reply({ nextEpoch: sessionStore.revoke(partition) });
          const record = sessionStore.load(partition);
          if (!record) return reply(null);
          const { sessionKey, writerEpoch, digest, updatedAt, payload } = record;
          return reply({ sessionKey, writerEpoch, digest, updatedAt, payloadBase64: payload.toString('base64') });
        }
        case 'runtime/close':
          reply({ ok: true });
          return await close();
        default: return fail(-32601, `Method not found: ${method}`);
      }
    } catch (error) {
      const code = error instanceof ExecutionError ? error.code : 'RUNTIME_REQUEST_FAILED';
      fail(-32000, redact(error instanceof Error ? error.message : String(error)), { code });
    }
  }

  const rl = createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', line => {
    if (!line.trim()) return;
    if (Buffer.byteLength(line) > MAX_RPC_LINE_BYTES)
      return send(output, null, { error: { code: -32600, message: 'RPC frame exceeds 16 MiB limit' } });
    let frame: Params;
    try { frame = JSON.parse(line) ?? {}; }
    catch { return send(output, null, { error: { code: -32700, message: 'Invalid JSON' } }); }
    const finish = frame.jsonrpc === '2.0' && typeof frame.id === 'string' && pending.get(frame.id);
    if (finish) return finish(frame.result);
    // Ignore late replies. Lab cancellation must bypass the running turn.
    if (typeof frame === 'object' && !('method' in frame) && ('result' in frame || 'error' in frame)) return;
    if (lab && frame.method === 'runtime/close') return void handle(frame);
    chain = chain.then(() => handle(frame));
  });
  rl.once('close', () => void chain.finally(close));
  return { spec, closed, close };
}

export async function serveRuntimeSocket(socketPath: string, env: NodeJS.ProcessEnv = process.env) {
  assertZeroExternalSecrets(env);
  if (!isAbsolute(socketPath) || normalize(socketPath) === '/' || socketPath.split('/').includes('..'))
    throw Error('INVALID_RUNTIME_SOCKET');
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });
  const active = new Set<() => Promise<void>>();
  const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
  const server = createServer(socket => {
    let buffer = '';
    let closeSession: (() => Promise<void>) | undefined;
    const stop = () => void closeSession?.();
    socket.on('error', stop).once('close', stop);
    socket.on('data', function readOpen(chunk: Buffer) {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > MAX_RPC_LINE_BYTES) return socket.destroy();
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      socket.off('data', readOpen);
      void open(buffer.slice(0, end), buffer.slice(end + 1)).catch(error => {
        const message = error instanceof Error ? error.message : 'RUNTIME_STARTUP_FAILED';
        send(socket, null, { error: { code: -32000, message } });
        socket.destroy();
      });
      buffer = '';
    });

    async function open(line: string, rest: string) {
      const req = JSON.parse(line) as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Params };
      const p = req?.params;
      if (req?.jsonrpc !== '2.0' || req.method !== 'lab/open' || !p || typeof p !== 'object' ||
          !p.env || typeof p.env !== 'object' || typeof p.workspace !== 'string' ||
          typeof p.logicalCwd !== 'string' || typeof p.sessionHome !== 'string' ||
          !Number.isSafeInteger(p.maxTokens) || Number(p.maxTokens) < 1 ||
          !Array.isArray(p.extraPatches) || !p.extraPatches.length || !p.extraPatches.every(item => typeof item === 'string'))
        throw Error('INVALID_LAB_LAUNCH');
      const labEnv = p.env as NodeJS.ProcessEnv;
      assertZeroExternalSecrets(labEnv);
      if (!labEnv.DSH_HOME || !labEnv.HOME) throw Error('INVALID_LAB_LAUNCH');
      // Stock DSH writes cordis.yml on boot. Keep its copy private to this socket.
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'detent-dsh-')));
      try {
        cpSync(labEnv.DSH_HOME, home, { recursive: true });
        const session = await startRuntimeServer({
          env: { ...labEnv, DSH_HOME: home, DETENT_LOGICAL_CWD: p.logicalCwd },
          sessionHome: p.sessionHome, lab: { workspace: p.workspace, maxTokens: Number(p.maxTokens) },
          extraPatches: p.extraPatches, input: socket, output: socket,
        });
        closeSession = session.close;
        active.add(session.close);
        if (socket.destroyed || socket.writableEnded) return await session.close();
        send(socket, req.id, { result: { ok: true } });
        if (rest) socket.unshift(Buffer.from(rest));
        await session.closed;
      } finally {
        if (closeSession) active.delete(closeSession);
        remove(home);
      }
    }
  });
  server.listen(socketPath);
  await once(server, 'listening');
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
    const shutdown = () => void server.close();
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
