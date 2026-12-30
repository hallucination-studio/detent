import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { selectIsolationDriver } from '../src/isolation/index.js';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeepSeekHarnessOptions, SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-client';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { assertProfileExcludesForbiddenPlugins } from '../../colleague/profile.js';
import { COLLEAGUE_GATEWAY_TOOL_NAMES } from '../../colleague/engineering/gateway.js';
import {
  ALLOWLIST_RUNTIME_PLUGINS,
  FORBIDDEN_BASE_PLUGINS,
  FORBIDDEN_INSERT_PLUGINS,
  FORBIDDEN_RUNTIME_PLUGINS,
  FORBIDDEN_RUNTIME_SECRETS,
  assertZeroExternalSecrets,
  buildColleagueRuntimeProfile,
  buildZone2RuntimeEnv,
  createSafeApprovalRequestHandler,
  normalizeDshTurnError,
  resolveSafeLabsBase,
} from '../src/runtime/colleague.js';
import { RuntimeBridge } from '../src/runtime/bridge.js';
import { SessionStore, type SessionPartitionKey } from '../src/execution/session-store.js';
import { prepareRuntimeBootstrap, serveRuntimeSocket, startRuntimeServer } from '../src/runtime/main.js';

const runHarness = vi.hoisted(() => vi.fn<(options: DeepSeekHarnessOptions, input: string) => Promise<RunResult>>());
vi.mock('@deepseek-ai/dsh-sdk-client', () => ({
  DeepSeekHarness: class {
    client = { start: vi.fn(), onRequest: vi.fn() };
    constructor(private readonly settings: DeepSeekHarnessOptions) {}
    async start() {}
    async close() {}
    run(prompt: string) { return runHarness(this.settings, prompt); }
  },
}));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe('Zone 2 detent-runtime isolation', () => {
  const labTools = [...COLLEAGUE_GATEWAY_TOOL_NAMES, 'run_code', 'job_output', 'job_list', 'job_kill',
    'wait_agent', 'send_message', 'list_agents', 'enter_worktree', 'exit_worktree', 'team_task_create',
    'session_event_search', 'session_event_trace', 'ask_user_question', 'exit_plan_mode'];
  it.each(labTools)('allows %s only for eligible requests without sandbox escalation', async toolName => {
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

  it.each(['experience_record', 'schedule_create'])('rejects %s even for eligible requests', async toolName => {
    const handler = createSafeApprovalRequestHandler(() => true);
    expect(await handler('approval/request', { toolName })).toEqual({ outcome: 'rejected' });
  });

  it('normalizes SDK shutdown at the adapter and preserves unrelated failures', () => {
    for (const error of [Object.assign(Error('interrupted'), { code: 'ABORTED' }),
      Object.assign(Error('closed'), { name: 'TransportClosedError' }), Object.assign(Error('stop'), { name: 'AbortError' }),
      Object.assign(Error('closed'), { code: 'TRANSPORT_CLOSED' }), Error('The Session Agent was disposed before the input finished.')])
      expect(normalizeDshTurnError(error)).toMatchObject({ code: 'ABORTED', message: 'ABORTED', cause: error });
    const busy = Object.assign(Error('closed'), { code: 'SESSION_WRITER_BUSY', name: 'AbortError' });
    expect(normalizeDshTurnError(busy)).toMatchObject({ message: 'SESSION_WRITER_BUSY', cause: busy });
    const error = Error('A database connection was disposed');
    expect(normalizeDshTurnError(error)).toBe(error);
  });

  it.each(['?', '#'])('rejects empty proxy and gateway delimiters %s', delimiter => {
    const modelProxyUrl = 'http://127.0.0.1:4321/';
    expect(() => buildColleagueRuntimeProfile({ modelProxyUrl: modelProxyUrl + delimiter }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_MODEL_PROXY_URL' }));
    expect(() => buildColleagueRuntimeProfile({ modelProxyUrl, gatewayUrl: modelProxyUrl + delimiter }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_GATEWAY_URL' }));
  });

  it('preserves ABORTED on the Zone 2 JSON-RPC boundary', async () => {
    const input = new PassThrough(), output = new PassThrough();
    runHarness.mockRejectedValueOnce(Object.assign(Error('interrupted'), { code: 'ABORTED' }));
    const server = await startRuntimeServer({
      input, output, lab: { workspace: '/workspace', maxTokens: 8192 },
      env: { DSH_HOME: '/lab', DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:1', DETENT_MODEL_SESSION_TOKEN: 'test-cap' },
    });
    try {
      const reply = Promise.withResolvers<unknown>();
      output.once('data', chunk => reply.resolve(JSON.parse(String(chunk))));
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'runtime/run',
        params: { sessionId: 'one', deliveryId: 'first', input: 'test' } }) + '\n');
      expect(await reply.promise).toMatchObject({ id: 1, error: { code: -32000, message: 'ABORTED', data: { code: 'ABORTED' } } });
    } finally { await server.close(); }
  });

  it.each(['forward', 'deny', 'close', 'timeout', 'callback', 'answered', 'aborted'])(
    'handles a plan question during a running stdio turn (%s)', async scenario => {
      const input = new PassThrough(), output = new PassThrough();
      const sessionId = 'session';
      const request = { sessionId, requestId: 'question', questions: [
        { id: 'plan-review', header: 'test-cap', question: 'Approve? gateway-cap', detail: '# Release test-cap',
          intent: { kind: 'plan-review' as const, approve: 'Yes test-cap' },
          options: [{ label: 'Yes test-cap', description: 'gateway-cap' }] },
      ] };
      const safe = { ...request, questions: [
        { id: 'plan-review', header: '[redacted]', question: 'Approve? [redacted]', detail: '# Release [redacted]',
          intent: { kind: 'plan-review', approve: 'Yes [redacted]' },
          options: [{ label: 'Yes [redacted]', description: '[redacted]' }] },
      ] };
      const result = scenario === 'answered' ? { answers: [{ id: 'plan-review', selected: ['Yes [redacted]'] }] }
        : { cancelled: true };
      const seen = vi.fn();
      const answer = Promise.withResolvers<SdkUserQuestionResult>();
      const callback = vi.fn(async () => ({ cancelled: true } as const));
      runHarness.mockImplementation(async (settings, prompt) => {
        if (prompt === 'review') answer.resolve(await settings.onUserQuestion!(request,
          { signal: new AbortController().signal }));
        return { sessionId, finishReason: prompt === 'review' && scenario === 'aborted' ? 'aborted' : 'completed',
          finalResponse: prompt === 'review' ? '' : 'next',
          events: [], notifications: [] };
      });
      const server = await startRuntimeServer({
        input, output, lab: { workspace: '/workspace', maxTokens: 8192 },
        env: { DSH_HOME: '/lab', DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:1', DETENT_MODEL_SESSION_TOKEN: 'test-cap',
          DETENT_GATEWAY_TOKEN: 'gateway-cap' },
        ...(scenario === 'callback' && { onUserQuestion: callback }),
      });
      const send = (id: number | string, fields: object) => input.write(JSON.stringify({ jsonrpc: '2.0', id, ...fields }) + '\n');
      const run = (id: number, prompt: string) => send(id, { method: 'runtime/run', params: {
        sessionId, deliveryId: 'delivery-' + id, input: prompt,
      } });
      const turn = Promise.withResolvers<unknown>();
      const next = Promise.withResolvers<unknown>();
      output.on('data', chunk => {
        const frame = JSON.parse(String(chunk));
        seen(frame);
        if (frame.method === 'runtime/eligible') send(frame.id, { result: scenario !== 'deny' });
        if (frame.method === 'runtime/user-question') {
          if (scenario === 'close') send(3, { method: 'runtime/close' });
          else if (scenario === 'timeout') void vi.advanceTimersByTimeAsync(30_001);
          else send(frame.id, { result });
        }
        if (frame.id === 1) turn.resolve(frame.result?.outcome);
        if (frame.id === 2) next.resolve(frame.result?.outcome);
      });
      if (scenario === 'timeout') vi.useFakeTimers();
      try {
        run(1, 'review');
        expect(await answer.promise).toEqual(result);
        expect(seen.mock.calls[0][0].method).toBe('runtime/eligible');
        const forwarded = seen.mock.calls.filter(([frame]) => frame.method === 'runtime/user-question');
        if (scenario === 'deny' || scenario === 'callback') expect(forwarded).toHaveLength(0);
        else expect(forwarded).toEqual([[{ jsonrpc: '2.0', id: expect.any(String), method: 'runtime/user-question',
          params: { request: safe } }]]);
        if (scenario === 'callback') expect(callback).toHaveBeenCalledWith(safe, expect.anything());
        if (scenario === 'close') return;
        const outcome = await turn.promise;
        if (scenario === 'aborted') expect(outcome).toEqual({ kind: 'interrupted', reason: 'aborted' });
        else if (scenario === 'deny' || scenario === 'answered') expect(outcome).toEqual({ kind: 'blocked', reason: 'NO_ANSWER' });
        else expect(outcome).toEqual({ kind: 'waiting', waitId: 'plan-review', waitKind: 'approval', body: '' });
        if (scenario === 'timeout') {
          const id = forwarded[0][0].id;
          send(id, { result: { answers: [] } });
          send(id, { error: { code: -32000, message: 'late' } });
        }
        run(2, 'continue');
        expect(await next.promise).toMatchObject({ kind: 'completed', body: 'next' });
        expect(seen.mock.calls.some(([frame]) => frame.error?.code === -32600)).toBe(false);
      } finally {
        vi.useRealTimers();
        await server.close();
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
    expect(FORBIDDEN_RUNTIME_SECRETS).toEqual(expect.arrayContaining(['DETENT_JEV_API_KEY', 'DETENT_JEV_TOKEN']));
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
    expect(profile.allowlistPlugins).toEqual(expect.arrayContaining([
      '@deepseek-ai/dsh-ptc-runtime-node', '@deepseek-ai/dsh-tool-registry-ptc',
      '@deepseek-ai/dsh-jobs-local', '@deepseek-ai/dsh-tool-jobs',
      '@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-experimental-tool-worktree',
      '@deepseek-ai/dsh-session-reference', '@deepseek-ai/dsh-fs-observation-policy',
    ]));
    expect(profile.allowlistPlugins).not.toContain('@deepseek-ai/dsh-agent-team');
    expect(profile.allowlistPlugins).not.toContain('@deepseek-ai/dsh-tool-agent-team');
    for (const forbidden of FORBIDDEN_RUNTIME_PLUGINS) {
      expect(ALLOWLIST_RUNTIME_PLUGINS).not.toContain(`@deepseek-ai/dsh-${forbidden}`);
      expect(ALLOWLIST_RUNTIME_PLUGINS).not.toContain(forbidden);
    }
    const patch = readFileSync('colleague/cordis.patch.yml', 'utf8');
    expect(() => assertProfileExcludesForbiddenPlugins(patch)).not.toThrow();
    for (const id of FORBIDDEN_BASE_PLUGINS) {
      const row = `- id: ${id}\n  disabled: true\n`;
      expect(() => assertProfileExcludesForbiddenPlugins(patch.replace(row, ''))).toThrow(/PROFILE_POLICY_DRIFT/);
    }
    for (const id of FORBIDDEN_INSERT_PLUGINS) expect(patch).not.toContain(`- id: ${id}\n`);
    for (const change of ['- id: permission\n  disabled: false', '- id: schedule',
      '- insert: [{ id: forge-gitlab, disabled: true }]', '- insert: [{ id: other, name: "@deepseek-ai/dsh-exec-host-ssh" }]',
      '- insert: [{ id: other, name: "@deepseek-ai/dsh-web" }]'])
      expect(() => assertProfileExcludesForbiddenPlugins(patch + change)).toThrow(/PROFILE_POLICY_DRIFT/);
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

  it('rejects leaked Zone 1 secrets over the Zone 2 runtime socket', async () => {
    const dir = mkdtempSync(join(process.cwd(), '.cache', 'rt-sock-'));
    const socketPath = join(dir, 'runtime.sock');
    await expect(serveRuntimeSocket(socketPath, { MYSQL_PASSWORD: 'leaked' })).rejects.toThrow('MYSQL_PASSWORD');
    const server = await serveRuntimeSocket(socketPath, {});
    try {
      const reply = await new Promise<Record<string, unknown>>((resolveReply, rejectReply) => {
        const client = connect(socketPath);
        let buf = '';
        client.on('error', rejectReply);
        client.on('data', chunk => {
          buf += chunk.toString('utf8');
          const end = buf.indexOf('\n');
          if (end >= 0) {
            resolveReply(JSON.parse(buf.slice(0, end)));
            client.end();
          }
        });
        client.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'lab/open',
          params: {
            env: {
              DSH_HOME: dir,
              HOME: dir,
              DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:1',
              DETENT_MODEL_SESSION_TOKEN: 'lease-tok',
              MYSQL_PASSWORD: 'leaked',
            },
            workspace: dir,
            logicalCwd: dir,
            sessionHome: dir,
            maxTokens: 1024,
            extraPatches: [join(dir, 'p.yml')],
          },
        }) + '\n');
      });
      expect(reply.error).toMatchObject({ code: -32000 });
      expect(JSON.stringify(reply.error)).toContain('MYSQL_PASSWORD');
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
