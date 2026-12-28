import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { selectIsolationDriver } from '../src/isolation/index.js';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { assertProfileExcludesForbiddenPlugins } from '../../colleague/profile.js';
import { DETENT_GATEWAY_TOOL_NAMES } from '../../colleague/engineering/gateway.js';
import {
  ALLOWLIST_RUNTIME_PLUGINS,
  FORBIDDEN_RUNTIME_PLUGINS,
  FORBIDDEN_RUNTIME_SECRETS,
  assertZeroExternalSecrets,
  buildColleagueRuntimeProfile,
  buildZone2RuntimeEnv,
  createSafeApprovalRequestHandler,
  resolveSafeLabsBase,
} from '../src/runtime/colleague.js';
import { RuntimeBridge } from '../src/runtime/bridge.js';
import { SessionStore, type SessionPartitionKey } from '../src/execution/session-store.js';
import { prepareRuntimeBootstrap, startRuntimeServer } from '../src/runtime/main.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe('Zone 2 detent-runtime isolation', () => {
  it.each(DETENT_GATEWAY_TOOL_NAMES)('allows %s only for eligible requests without sandbox escalation', async toolName => {
    const handler = createSafeApprovalRequestHandler(() => true);
    const denied = createSafeApprovalRequestHandler(() => false);
    expect(await handler('approval/request', { toolName })).toEqual({ outcome: 'allowed-once' });
    expect(await denied('approval/request', { toolName })).toEqual({ outcome: 'rejected' });
    for (const key of ['sandboxPermissions', 'sandbox_permissions']) {
      const escalation = { [key]: 'require_escalated' };
      expect(await handler('approval/request', { toolName, ...escalation })).toEqual({ outcome: 'rejected' });
      expect(await handler('approval/request', { toolName, arguments: escalation })).toEqual({ outcome: 'rejected' });
    }
  });

  it('refuses startup if any Zone 1 external secret is present in env and strips non-allowlisted vars', () => {
    assertZeroExternalSecrets({ PATH: '/usr/bin:/bin', DETENT_MODEL_SESSION_TOKEN: 'lease-cap-only' });
    const clean = buildZone2RuntimeEnv({
      PATH: '/usr/bin:/bin',
      DETENT_MODEL_SESSION_TOKEN: 'lease-cap-only',
      UNRELATED_HOST_VAR: 'drop-me',
    });
    expect(clean.DETENT_MODEL_SESSION_TOKEN).toBe('lease-cap-only');
    expect(clean.UNRELATED_HOST_VAR).toBeUndefined();
    for (const secretKey of FORBIDDEN_RUNTIME_SECRETS) {
      expect(() => assertZeroExternalSecrets({ [secretKey]: 'leaked-value' })).toThrowError(
        expect.objectContaining({ code: 'RUNTIME_SECRET_LEAK' }),
      );
    }
  });

  it('retains the confined CLI and toolchain PATH only after the outer launcher has isolated the Lab', async () => {
    const input = new PassThrough();
    const env = {
      HOME: '/lab/home', DSH_HOME: '/lab/dsh',
      PATH: '/lab/bin:/project/toolchain:/usr/bin:/bin',
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321', DETENT_MODEL_SESSION_TOKEN: 'model-cap',
      DETENT_GATEWAY_URL: 'http://127.0.0.1:4322', DETENT_GATEWAY_TOKEN: 'gateway-cap',
    };
    expect(buildZone2RuntimeEnv(env).PATH).not.toContain('/lab/bin');
    let launched: NodeJS.ProcessEnv | undefined;
    const server = await startRuntimeServer({
      env, input, output: new PassThrough(), lab: { workspace: '/workspace', maxTokens: 8192 },
      createHarness: (_, launch) => {
        launched = launch.env;
        return { start: async () => undefined, close: async () => undefined,
          resumeSession: async () => undefined, run: async () => { throw Error('UNEXPECTED_TURN'); } };
      },
    });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'runtime/health', params: { start: true } }) + '\n');
    await server.closed;
    expect(launched).toMatchObject(env);
  });

  it('stages standalone profiles outside the shell home and excludes daemon history from tool grants', async () => {
    const base = mkdtempSync(join(resolveSafeLabsBase(), 'standalone-'));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const workspace = join(base, 'workspace');
    const history = join(base, 'history');
    mkdirSync(workspace);
    mkdirSync(history);
    const input = new PassThrough();
    const inspect = vi.fn();
    const server = await startRuntimeServer({
      input, output: new PassThrough(), isolationDriver: selectIsolationDriver(),
      env: { DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321', DETENT_MODEL_SESSION_TOKEN: 'model-cap',
        DETENT_LOGICAL_CWD: workspace, DETENT_LABS_DIR: base, DETENT_HISTORY_DIR: history },
      createHarness: (_, launch) => {
        const { dshHome, sessionHome, env, patches } = launch;
        inspect(dirname(dirname(dshHome)), dshHome, sessionHome, env, parse(readFileSync(patches[0], 'utf8')),
          existsSync(join(dshHome, 'profiles/colleague/package.json')), existsSync(join(sessionHome, 'profiles')));
        return { start: async () => undefined, close: async () => undefined,
          resumeSession: async () => undefined, run: async () => { throw Error('UNEXPECTED_TURN'); } };
      },
    });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'runtime/health', params: { start: true } }) + '\n');
    await server.closed;
    expect(inspect).toHaveBeenCalledOnce();
    const [parent, dshHome, home, env, policy, installed, writableProfile] = inspect.mock.calls[0];
    expect(parent).toBe(base);
    expect(dshHome).toBe(join(dirname(home), 'dsh'));
    expect(env).toMatchObject({ DSH_HOME: dshHome, HOME: home, DETENT_HISTORY_DIR: history });
    expect(policy[0].config).toEqual({ mode: 'workspace-write', workspaceRoot: workspace, additionalWritableRoots: [home, env.TMPDIR] });
    expect(installed).toBe(true);
    expect(writableProfile).toBe(false);
  });

  it('builds an explicit allowlist profile separating clean processCwd from logical /workspace/project', () => {
    const profile = prepareRuntimeBootstrap({
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321',
      DETENT_MODEL_SESSION_TOKEN: 'scoped-cap',
      DETENT_GATEWAY_URL: 'http://127.0.0.1:4322',
    });
    cleanups.push(() => {
      if (existsSync(profile.processCwd)) rmSync(profile.processCwd, { recursive: true, force: true });
    });
    expect(profile.logicalCwd).toBe('/workspace/project');
    expect(profile.processCwd).not.toBe(profile.logicalCwd);
    expect(profile.maxTokensAsSuccess).toBe(false);
    expect(profile.startupWaitMs).toBe(5000);
    expect(profile.resolveRemoteRg).toBe('remote-path-only');
    for (const forbidden of FORBIDDEN_RUNTIME_PLUGINS) {
      expect(ALLOWLIST_RUNTIME_PLUGINS).not.toContain(`@deepseek-ai/dsh-${forbidden}`);
      expect(ALLOWLIST_RUNTIME_PLUGINS).not.toContain(forbidden);
    }
    const patch = readFileSync('colleague/cordis.patch.yml', 'utf8');
    expect(() => assertProfileExcludesForbiddenPlugins(patch)).not.toThrow();
    expect(() => assertProfileExcludesForbiddenPlugins('- id: web\n  disabled: false\n')).toThrow(/PROFILE_POLICY_DRIFT/);
    expect(() =>
      buildColleagueRuntimeProfile({
        modelProxyUrl: 'http://127.0.0.1:4321/?token=secret',
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_MODEL_PROXY_URL' }));
  });

  it('serves stdio JSON-RPC with RuntimeBridge dedup, lease-backed SessionStore fencing, and token redaction', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    let buffer = '';
    output.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) lines.push(line);
      }
    });
    const runSpy = vi.fn(async (prompt: string, opts: { sessionId: string }): Promise<RunResult> => ({
      finishReason: 'completed',
      finalResponse: `echo:${prompt}:scoped-cap`,
      sessionId: opts.sessionId,
      notifications: [],
      events: [],
    }));
    let epoch = 0;
    const releaseSpy = vi.fn(async () => undefined);
    const server = await startRuntimeServer({
      env: {
        DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321',
        DETENT_MODEL_SESSION_TOKEN: 'scoped-cap',
        DETENT_GATEWAY_TOKEN: 'gateway-cap',
      },
      input,
      output,
      writerOwner: 'rt-node-1',
      leaseBackend: {
        acquire: async () => ({ sessionWriterEpoch: ++epoch }),
        verify: async (_sk, owner, ep) => owner === 'rt-node-1' && ep === epoch,
        release: releaseSpy,
      },
      createHarness: () => ({
        start: async () => undefined,
        resumeSession: async () => undefined,
        run: runSpy,
        close: async () => undefined,
      }),
    });
    const send = (payload: object) => input.write(JSON.stringify(payload) + '\n');
    const partition: SessionPartitionKey = {
      channel: 'cli',
      permissionDomain: 'ops',
      projectId: 'order_api',
      topic: 'issue/1',
      threadScope: 'main',
      speakerId: 'u1',
      audience: 'internal',
      internal: true,
    };
    send({ jsonrpc: '2.0', id: 1, method: 'runtime/health' });
    send({ jsonrpc: '2.0', id: 2, method: 'runtime/run', params: { sessionId: 's1', deliveryId: 'd1', input: 'check scoped-cap', partition } });
    send({ jsonrpc: '2.0', id: 3, method: 'runtime/run', params: { sessionId: 's1', deliveryId: 'd1', input: 'check scoped-cap', partition } });
    send({ jsonrpc: '2.0', id: 4, method: 'runtime/session.load', params: { partition } });
    send({ jsonrpc: '2.0', id: 5, method: 'runtime/close' });
    await server.closed;

    const responses = lines.map(l => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
    expect(responses[0]?.result).toMatchObject({ ok: true, logicalCwd: '/workspace/project' });
    expect(responses[1]?.result).toMatchObject({
      ok: true,
      deduplicated: false,
      sessionWriterEpoch: 1,
      outcome: { kind: 'completed', body: 'echo:check [redacted]:[redacted]' },
    });
    expect(responses[2]?.result).toMatchObject({ ok: true, deduplicated: true, sessionWriterEpoch: 2 });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledTimes(2);
    expect(responses[3]?.result).toMatchObject({ writerEpoch: 1 });
    expect(responses[4]?.result).toMatchObject({ ok: true });
    expect(existsSync(server.spec.processCwd)).toBe(false);
  });

  it('supports caller-held activeLease without double-acquire or premature release and rejects unsafe approval requests', async () => {
    let remoteEpoch = 5;
    let verifyValid = true;
    const store = new SessionStore({
      acquire: async () => { throw Error('MUST_NOT_ACQUIRE'); },
      verify: async (_sk, owner, epoch) => verifyValid && owner === 'colleague-a' && epoch === remoteEpoch,
      release: async () => { throw Error('MUST_NOT_RELEASE'); },
    });
    const bridge = new RuntimeBridge('colleague-a');
    const acquireSpy = vi.fn(async () => ({ sessionWriterEpoch: 99 }));
    const releaseSpy = vi.fn(async () => undefined);
    const events: string[] = [];
    const admitted = await bridge.admitWithFlush({
      acquireSessionLease: acquireSpy,
      verifySessionLease: (sk, owner, epoch) => store.adoptVerifiedLease(sk, owner, epoch),
      releaseSessionLease: releaseSpy,
      hasMessage: async () => false,
      admitMessage: async (_sid, _mid, _payload, epoch) => { events.push(`admit:${epoch}`); },
      flushSession: async () => { events.push('flush'); },
      markAdmitted: async () => { events.push('mark'); },
    }, {
      sessionKey: 'sk-1',
      sessionId: 's-1',
      deliveryId: 'd-1',
      payload: 'hello',
      activeLease: { sessionKey: 'sk-1', writerOwner: 'colleague-a', epoch: 5 },
    });
    expect(admitted).toMatchObject({ admitted: true, deduplicated: false, sessionWriterEpoch: 5 });
    expect(events).toEqual(['admit:5', 'flush', 'mark']);
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(releaseSpy).not.toHaveBeenCalled();

    verifyValid = false;
    await expect(bridge.admitWithFlush({
      acquireSessionLease: acquireSpy,
      verifySessionLease: (sk, owner, epoch) => store.adoptVerifiedLease(sk, owner, epoch),
      releaseSessionLease: releaseSpy,
      hasMessage: async () => false,
      admitMessage: async () => undefined,
      flushSession: async () => undefined,
      markAdmitted: async () => undefined,
    }, {
      sessionKey: 'sk-1',
      sessionId: 's-1',
      deliveryId: 'd-2',
      payload: 'hello',
      activeLease: { sessionKey: 'sk-1', writerOwner: 'colleague-a', epoch: 5 },
    })).rejects.toThrow('STALE_SESSION_LEASE');

    await expect(bridge.admitWithFlush({
      acquireSessionLease: acquireSpy,
      releaseSessionLease: releaseSpy,
      hasMessage: async () => false,
      admitMessage: async () => undefined,
      flushSession: async () => undefined,
      markAdmitted: async () => undefined,
    }, {
      sessionKey: 'sk-other',
      sessionId: 's-1',
      deliveryId: 'd-3',
      payload: 'hello',
      activeLease: { sessionKey: 'sk-1', writerOwner: 'colleague-a', epoch: 5 },
    })).rejects.toThrow('STALE_SESSION_LEASE');

    const handler = createSafeApprovalRequestHandler(() => true);
    expect(await handler('approval/request', { toolName: 'bash' })).toEqual({ outcome: 'allowed-once' });
    expect(await handler('approval/request', { toolName: 'mcp__unknown__http' })).toEqual({ outcome: 'rejected' });
    expect(await handler('approval/request', { toolName: 'dangerous_tool' })).toEqual({ outcome: 'rejected' });
    expect(await handler('other/method', { toolName: 'bash' })).toEqual({ outcome: 'rejected' });
    const denied = createSafeApprovalRequestHandler(() => false);
    expect(await denied('approval/request', { toolName: 'bash' })).toEqual({ outcome: 'rejected' });
  });
});
