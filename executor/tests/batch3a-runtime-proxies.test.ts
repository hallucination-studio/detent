import { once } from 'node:events';
import type { LookupAddress } from 'node:dns';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertZeroExternalSecrets, buildLinuxContainerArgs, createSafeApprovalRequestHandler, linuxContainerEntry,
  MacosSeatbeltIsolationDriver, type IsolationDriver,
} from '../../runtime/src/index.ts';
import { launcher } from '../../runtime/src/isolation/types.ts';
import { startRuntimeServer } from '../../runtime/src/runtime/main.ts';
import { createArtifactProxyHandler, startArtifactProxy } from '../lab/artifact-proxy.ts';
import { createModelProxy } from '../lab/model-proxy.ts';
import { openLab } from '../lab/workspace.ts';
import { listen } from '../server.ts';
import { identity, upstream, using } from './fixture.ts';
import { socketFree } from './offline.ts';

vi.mock('node:net', async original => ({ ...await original<typeof net>() }));
vi.mock('node:dns/promises', async original => ({ ...await original<typeof dns>() }));
const resolver: { lookup(host: string, options: { all: true }): Promise<LookupAddress[]> } = dns;

async function canListen() {
  if (process.env.DETENT_TEST_OFFLINE === '1') return false;
  const probe = createServer();
  try {
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  } finally { probe.close(); }
}
const sockets = await canListen();

function scratch() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'b3a-')));
  using({ close: () => rmSync(path, { recursive: true, force: true }) });
  return path;
}

const shell = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-bash-local');
const nodeDriver: IsolationDriver = {
  platform: process.platform === 'linux' ? 'linux' : 'darwin',
  prepareLaunch: () => launcher('fixture-only', shell, () => [process.execPath]),
};

describe('Zone 2 runtime boundary', () => {
  it('rejects host credentials and only approves eligible delivery plan changes once', async () => {
    for (const key of ['DETENT_EGRESS_MYSQL_PASSWORD', 'DETENT_IM_APPROVAL_SECRET', 'DETENT_IM_SIGNING_SECRET',
      'DETENT_IM_SECRET', 'DETENT_EXECUTOR_TOKEN', 'GITLAB_REPLY_KEY', 'BOT_TURN_KEY', 'GITLAB_WRITE_TOKEN',
      'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
      expect(() => assertZeroExternalSecrets({ [key]: 'private' })).toThrow(expect.objectContaining({ code: 'RUNTIME_SECRET_LEAK' }));
    }
    for (const eligible of [true, false]) {
      const approve = createSafeApprovalRequestHandler(() => eligible);
      expect(await approve('approval/request', { toolName: 'update_delivery_plan' }))
        .toEqual({ outcome: eligible ? 'allowed-once' : 'rejected' });
    }
  });

  it('prepares the optional driver with the two scoped endpoints and cleans up on close', async () => {
    const input = new PassThrough(), output = new PassThrough();
    output.resume();
    const cleanup = vi.fn();
    const prepareLaunch = vi.fn<IsolationDriver['prepareLaunch']>(() => ({
      dshBin: '/trusted/launcher', extraPatches: ['/trusted/patch'], describe: () => 'fixture', cleanup,
    }));
    const start = vi.fn(async () => undefined);
    const server = await startRuntimeServer({
      input, output, isolationDriver: { platform: 'linux', prepareLaunch },
      env: { DETENT_LOGICAL_CWD: scratch(), DETENT_MODEL_SESSION_TOKEN: 'lease',
        DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:8081', DETENT_OBSERVE_URL: 'http://[::1]:8082/mcp' },
      createHarness: (_, launch) => {
        expect(launch.dshBin).toBe('/trusted/launcher');
        expect(launch.patches.at(-1)).toBe('/trusted/patch');
        return { start, resumeSession: async () => undefined, close: async () => undefined,
          run: async () => { throw Error('unexpected turn'); } };
      },
    });
    for (const [id, method] of ['runtime/health', 'runtime/close'].entries())
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { start: true } }) + '\n');
    await server.closed;
    expect(start).toHaveBeenCalledOnce();
    expect(prepareLaunch.mock.calls[0][0].allowedEndpoints).toEqual([
      { host: '127.0.0.1', port: 8081 }, { host: '::1', port: 8082 },
    ]);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  describe('launcher protocol without network access', () => {
    socketFree();
    it('fails closed on invalid modes and on a child that exits before health', async () => {
      vi.stubEnv('DETENT_RUNTIME_MODE', 'zone2 ');
      await expect(openLab({ apiKey: 'key' }, identity, async () => true)).rejects.toThrow('INVALID_RUNTIME_MODE');
      const prepareLaunch = vi.fn<IsolationDriver['prepareLaunch']>(() =>
        launcher('fixture-only', shell, () => [process.execPath, '-e', 'process.exit(1)', '--']));
      await expect(openLab({ apiKey: 'key', runtimeMode: 'zone2', testDriver: { ...nodeDriver, prepareLaunch } },
        identity, async () => true)).rejects.toThrow('ZONE2_RUNTIME_FAILED');
      expect(prepareLaunch).toHaveBeenCalledOnce();
    });

    it('boots and closes the actual child without passing the host key or requiring an upstream call', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'host-only');
      vi.stubEnv('DETENT_RUNTIME_MODE', 'zone2');
      const lab = await openLab({ apiKey: 'never-forward', testDriver: nodeDriver }, identity, async () => true);
      expect(lab.usage()).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0 });
      await lab.close();
      expect(existsSync(lab.workspace)).toBe(false);
    });

    it('binds the stdio turn to its message ID, rechecks access, and rejects duplicate admission', async () => {
      const script = `
        const cwd = process.argv[process.argv.indexOf('--lab') + 2];
        let turn;
        const write = obj => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const { id, method, params, result } = JSON.parse(line);
          if (method === 'runtime/health') write({ id, result: { ok: true, sessionReady: true, logicalCwd: cwd } });
          else if (method === 'runtime/run') {
            turn = { id, params };
            write({ id: 'verify', method: 'runtime/eligible' });
          } else if (id === 'verify' && result === true) {
            write({ id: turn.id, result: { ok: true, finishReason: 'completed', dshMessageId: turn.params.dshMessageId,
              outcome: { kind: 'completed', body: turn.params.input } } });
          } else if (method === 'runtime/close') write({ id, result: { ok: true } });
          else process.exit(1);
        });
      `;
      const testDriver = { ...nodeDriver, prepareLaunch: () =>
        launcher('fixture-only', shell, () => [process.execPath, '-e', script, '--']) };
      const verify = vi.fn(async () => true);
      const lab = using(await openLab({ apiKey: 'host-key', testDriver, runtimeMode: 'zone2' }, identity, verify));
      expect((await lab.run('check host-key', [], 'd1')).finalResponse).toBe('check [redacted]');
      expect(verify.mock.calls.length).toBeGreaterThanOrEqual(4);
      await expect(lab.run('check', [], 'd1')).rejects.toThrow('DUPLICATE_DELIVERY');
    });
  });

  it.runIf(sockets)('boots a real stdio child, fences a turn and removes its private socket', async () => {
    vi.stubEnv('DETENT_RUNTIME_MODE', 'zone2');
    vi.stubEnv('OPENAI_API_KEY', 'host-only');
    vi.stubEnv('DETENT_ARTIFACT_PROXY_SOCKET', undefined);
    vi.stubEnv('DETENT_ARTIFACT_PROXY_ORIGINS', 'https://mirror.test, https://cdn.test');
    const mock = await upstream(() => 'boundary');
    let path = '';
    const testDriver: IsolationDriver = { ...nodeDriver, prepareLaunch(spec) {
      path = spec.artifactProxySocket!;
      return nodeDriver.prepareLaunch(spec);
    } };
    const lab = using(await openLab({ ...mock.config, testDriver, memoryDir: scratch(), sessionId: 'session-test' },
      { ...identity, projectId: 'p', internal: true }, async () => true));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await lab.run('boot', [], 'delivery')).toMatchObject({ finishReason: 'completed', finalResponse: 'boundary' });
    await expect(lab.run('boot', [], 'delivery')).rejects.toThrow('DUPLICATE_DELIVERY');
    expect(mock.requests).toHaveLength(1);
    expect(lab.usage().inputTokens).toBe(100);
    await lab.close();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(lab.workspace)).toBe(false);
  });
});

function spec() {
  const root = scratch();
  return { workspace: root, sessionHome: root, tmpDir: root, instructions: root, readonlyPaths: [], patches: [] };
}

it('keeps the stock image, rejects custom production images by default, and clamps swap with memory', () => {
  vi.stubEnv('DETENT_STORAGE_PROFILE', 'production');
  vi.stubEnv('DETENT_ALLOWED_LAB_IMAGES', undefined);
  vi.stubEnv('DETENT_MAX_LAB_MEMORY_MB', undefined);
  const baseline = spec();
  expect(buildLinuxContainerArgs(baseline)).toEqual(expect.arrayContaining([
    '--memory=2g', '--memory-swap=2048m', '--ipc=none', 'detent-dsh:0.3.0-rc.4',
  ]));
  const custom = { ...baseline, labImage: 'registry.test/lab:v1' };
  expect(() => buildLinuxContainerArgs(custom)).toThrow('LAB_IMAGE_NOT_ALLOWED');
  vi.stubEnv('DETENT_ALLOWED_LAB_IMAGES', 'registry.test/lab');
  expect(buildLinuxContainerArgs({ ...custom, labResources: { memoryMb: 8192, pidsLimit: 128, cpus: 1 } }))
    .toEqual(expect.arrayContaining(['--memory=4096m', '--memory-swap=4096m']));
  vi.stubEnv('DETENT_ALLOWED_LAB_IMAGES', '');
  expect(() => buildLinuxContainerArgs(baseline)).toThrow('LAB_IMAGE_NOT_ALLOWED');
  const relay = linuxContainerEntry([{ host: '[::1]', path: '/relay', port: 1234 }], {});
  expect(relay).toContain('host === "[::1]" ? "::1" : "127.0.0.1"');
  expect(relay).toContain('listen(port, bind,');
});

function getArtifact(socketPath: string, path: string, method = 'GET') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    request({ socketPath, method, path, headers: { authorization: 'client', cookie: 'client' } }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.once('end', () => resolve({ status: res.statusCode!, body }));
      res.once('error', reject);
    }).once('error', reject).end();
  });
}

async function tunnel(path: string, target: string, head = '') {
  const client = connect(path);
  client.setTimeout(3000, () => client.destroy(Error('TUNNEL_TIMEOUT')));
  client.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n' + head);
  let data = '';
  for await (const chunk of client) data += chunk;
  return data;
}

describe('artifact handler without network access', () => {
  function stream() {
    const chunks: string[] = [];
    const socket = new Duplex({ read() {}, write(chunk, _, done) { chunks.push(String(chunk)); done(); } });
    return Object.assign(socket, { chunks, setTimeout: vi.fn() });
  }

  it('pins the TCP destination, meters both directions including head and closes both peers', async () => {
    const client = stream(), peer = stream();
    const lookup = vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const dial = vi.spyOn(net, 'connect').mockReturnValue(peer as unknown as net.Socket);
    const handler = createArtifactProxyHandler({ allowedOrigins: ['https://mirror.test'], maxBytes: 6 });
    handler.connect({ url: 'mirror.test' } as IncomingMessage, client, Buffer.from('abc'));
    await vi.waitFor(() => expect(dial).toHaveBeenCalledOnce());
    expect(lookup).toHaveBeenCalledWith('mirror.test', { all: true, verbatim: true });
    expect(dial).toHaveBeenCalledWith({ host: '93.184.216.34', port: 443 });
    peer.emit('connect');
    await vi.waitFor(() => expect(peer.chunks).toEqual(['abc']));
    peer.push('def');
    await vi.waitFor(() => expect(client.chunks).toEqual(['HTTP/1.1 200 Connection Established\r\n\r\n', 'def']));
    client.push('g');
    await vi.waitFor(() => expect(peer.destroyed && client.destroyed).toBe(true));
    expect(peer.chunks).toEqual(['abc']);
  });

  it('denies a mixed DNS answer, malformed authority, unlisted host and private IPs before dialing', async () => {
    const hosts = ['127.0.0.1', '10.0.0.2', '172.16.0.1', '192.168.1.1', '100.64.1.2', '169.254.169.254',
      '0.0.0.0', '224.0.0.1', '[::1]', '[::]', '[fe80::1]', '[fd00::2]', '[ff02::2]', '[::ffff:7f00:1]'];
    const handler = createArtifactProxyHandler({
      allowedOrigins: ['https://mirror.test', ...hosts.map(h => 'https://' + h)],
    });
    vi.spyOn(resolver, 'lookup').mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 },
    ]);
    const dial = vi.spyOn(net, 'connect').mockImplementation(() => { throw Error('unexpected connection'); });
    for (const url of ['mirror.test:443', 'mirror.test:444', 'other.test', 'user@mirror.test', 'mirror.test/path', ...hosts]) {
      const client = stream();
      handler.connect({ url } as IncomingMessage, client, Buffer.alloc(0));
      await once(client, 'finish');
      expect(client.chunks[0]).toContain('403 Forbidden');
      client.destroy();
    }
    expect(dial).not.toHaveBeenCalled();
  });

  it('rebuilds GET and HEAD headers per hop, keeps relative redirects and denies loops and foreign redirects', async () => {
    const send = vi.fn<typeof fetch>();
    const handler = createArtifactProxyHandler({ fetch: send, allowedOrigins: ['https://a.test', 'https://b.test'],
      originHeaders: { 'https://a.test': { authorization: 'read-only' } } });
    async function get(method = 'GET') {
      const res = Object.assign(new PassThrough(), { statusCode: 200, setHeader: vi.fn(),
        writeHead(code: number) { this.statusCode = code; return this; } });
      res.resume();
      await handler({ method, url: 'https://a.test/a', headers: { cookie: 'secret', authorization: 'client' } } as IncomingMessage,
        res as unknown as ServerResponse);
      return res.statusCode;
    }
    const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
    send.mockResolvedValueOnce(redirect('/b')).mockResolvedValueOnce(redirect('https://b.test/file'))
      .mockResolvedValueOnce(new Response('ok'));
    expect(await get()).toBe(200);
    expect(send.mock.calls.map(([url, init]) => [String(url), init?.headers])).toEqual([
      ['https://a.test/a', { authorization: 'read-only' }], ['https://a.test/b', { authorization: 'read-only' }],
      ['https://b.test/file', undefined],
    ]);
    for (const url of ['https://other.test', '/a']) {
      send.mockResolvedValueOnce(redirect(url));
      expect(await get('HEAD')).toBe(403);
    }
    expect(send).toHaveBeenCalledTimes(5);
  });
});

describe.runIf(sockets)('private artifact proxy', () => {
  it('pins a listed TCP tunnel, counts early data in the byte limit and refuses unlisted or disabled tunnels', async () => {
    const server = createServer(socket => socket.once('data', chunk => socket.end(chunk)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    using({ close: () => { server.close(); } });
    const target = '127.0.0.1:' + (server.address() as AddressInfo).port;
    const options = { socketPath: join(scratch(), 'p'), allowedOrigins: ['https://' + target], allowPrivateIps: true, maxBytes: 8 };
    const proxy = using(await startArtifactProxy(options));
    expect(await tunnel(proxy.socketPath, target, 'ping')).toBe('HTTP/1.1 200 Connection Established\r\n\r\nping');
    expect(await tunnel(proxy.socketPath, target, '12345')).toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
    for (const host of ['unlisted.test:443', '127.0.0.1:123', target + ':443'])
      expect(await tunnel(proxy.socketPath, host)).toContain('403 Forbidden');
    const disabled = using(await startArtifactProxy({ ...options, socketPath: join(scratch(), 'p'), allowConnect: false }));
    expect(await tunnel(disabled.socketPath, target)).toContain('405 Method Not Allowed');
  });

  it('rejects private, local, unspecified, mapped and multicast addresses even if listed', async () => {
    const hosts = ['127.0.0.1', '10.0.0.2', '172.16.0.1', '192.168.1.1', '100.64.1.2', '169.254.169.254',
      '0.0.0.0', '224.0.0.1', '[::1]', '[::]', '[fe80::1]', '[fd00::2]', '[ff02::2]', '[::ffff:7f00:1]'];
    const proxy = using(await startArtifactProxy({ socketPath: join(scratch(), 'p'),
      allowedOrigins: hosts.map(host => 'https://' + host), allowPrivateIps: false }));
    for (const host of hosts) expect(await tunnel(proxy.socketPath, host + ':443')).toContain('403 Forbidden');
    expect((await getArtifact(proxy.socketPath, 'https://127.0.0.1/')).status).toBe(403);
    await expect(startArtifactProxy({ socketPath: join(scratch(), 'p'), allowedOrigins: ['https://*.test'] }))
      .rejects.toThrow('INVALID_PROXY_ORIGIN');
  });

  it('follows in-list redirects, reconstructs credentials on each hop and rejects loops and out-of-list hops', async () => {
    const seen: unknown[] = [];
    const cdn = using(await listen(async (req, res) => {
      seen.push([req.headers.authorization, req.headers.cookie]);
      res.end('ok');
    }));
    const mirror = using(await listen(async (req, res) => {
      seen.push([req.headers.authorization, req.headers.cookie]);
      const location = req.url === '/first' ? '/second' : req.url === '/out' ? 'https://unlisted.test/'
        : req.url === '/loop' ? '/loop' : cdn.url + '/file';
      res.writeHead(302, { location }).end();
    }));
    const options = { socketPath: join(scratch(), 'p'), allowedOrigins: [mirror.url, cdn.url], allowPrivateIps: true,
      originHeaders: { [mirror.url]: { authorization: 'host-read' } } };
    const proxy = using(await startArtifactProxy(options));
    expect(await getArtifact(proxy.socketPath, mirror.url + '/first')).toEqual({ status: 200, body: 'ok' });
    expect(seen).toEqual([['host-read', undefined], ['host-read', undefined], [undefined, undefined]]);
    for (const route of ['/out', '/loop']) expect((await getArtifact(proxy.socketPath, mirror.url + route)).status).toBe(403);
    const second = using(await startArtifactProxy({ ...options, socketPath: join(scratch(), 'p'), maxRedirects: 1,
      originHeaders: { ...options.originHeaders, [cdn.url]: { authorization: 'cdn-read' } } }));
    expect((await getArtifact(second.socketPath, mirror.url + '/first')).status).toBe(403);
    expect((await getArtifact(second.socketPath, mirror.url + '/second', 'HEAD')).status).toBe(200);
    expect(seen.at(-1)).toEqual(['cdn-read', undefined]);
    await expect(startArtifactProxy({ ...options, maxRedirects: 6 })).rejects.toThrow('INVALID_PROXY_CONFIG');
  });

  it.runIf(process.platform === 'darwin')('scopes the Seatbelt exception to the validated socket', async () => {
    const proxy = using(await startArtifactProxy({ socketPath: join(scratch(), 'p'), allowedOrigins: [] }));
    const launch = new MacosSeatbeltIsolationDriver().prepareLaunch({ ...spec(), artifactProxySocket: proxy.socketPath });
    try {
      const policy = JSON.parse(readFileSync(launch.dshBin, 'utf8').split('\n')[0].slice('const argv = '.length, -1))[2];
      expect(policy).toContain('(deny network*)');
      expect(policy).toContain('(allow network-outbound (remote unix-socket (path-literal "' + proxy.socketPath + '")))');
      expect(policy.match(/allow network-outbound/g)).toHaveLength(1);
    } finally { launch.cleanup(); }
  });
});

const limits = { sessionId: 's1', allowedModels: ['m'], maxRequests: 3, maxOutputTokensPerRequest: 32,
  maxTotalOutputTokens: 96, ttlMs: 60_000 };
const frame = (event: object) => 'data: ' + JSON.stringify(event) + '\n\n';
const sse = (body: string) => new Response(body, { headers: { 'content-type': 'text/event-stream; charset=UTF-8' } });

describe('model proxy routing, accounting and response isolation', () => {
  socketFree();
  afterEach(() => { vi.unstubAllGlobals(); });

  async function model(provider: 'anthropic' | 'deepseek-official' | 'openai-compatible', baseUrl?: string) {
    const proxy = using(await createModelProxy({ provider, apiKey: 'model-key', baseUrl, secrets: ['', 'other-key'] }));
    const grant = proxy.issue({ ...limits, maxTotalInputTokens: 9 });
    const invoke = globalThis.fetch;
    const forward = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', forward);
    const compat = provider === 'openai-compatible';
    const send = () => invoke(proxy.url + (compat ? '/v1/chat/completions' : '/v1/messages'), {
      method: 'POST', headers: compat ? { authorization: 'Bearer ' + grant.token } : { 'x-api-key': grant.token },
      body: JSON.stringify({ model: 'm', messages: [], max_tokens: 16, stream: true }),
    });
    return { forward, grant, send };
  }

  it.each([
    [undefined, 'https://api.openai.com/v1/chat/completions'],
    ['https://provider.test/', 'https://provider.test/v1/chat/completions'],
    ['https://provider.test/v1', 'https://provider.test/v1/chat/completions'],
    ['https://provider.test/compatible-mode/v1/', 'https://provider.test/compatible-mode/v1/chat/completions'],
    ['https://provider.test/custom', 'https://provider.test/custom/chat/completions'],
  ])('routes compatible requests with base %s and accounts for cumulative prompt usage', async (base, target) => {
    const { forward, grant, send } = await model('openai-compatible', base);
    const usage = frame({ usage: { prompt_tokens: 9, completion_tokens: 3 } });
    forward.mockResolvedValueOnce(sse(usage + usage + 'data: [DONE]\n\n'));
    expect(await (await send()).text()).toContain('[DONE]');
    expect(String(forward.mock.calls[0][0])).toBe(target);
    expect(forward.mock.calls[0][1]?.headers).toMatchObject({ authorization: 'Bearer model-key' });
    expect(grant.usage()).toEqual({ requests: 1, inputTokens: 9, outputTokens: 3 });
    expect((await send()).status).toBe(429);
    expect(forward).toHaveBeenCalledOnce();
  });

  it.each([
    ['anthropic', 'https://api.anthropic.com/v1/messages'],
    ['deepseek-official', 'https://api.deepseek.com/anthropic/v1/messages'],
  ] as const)('routes %s and stops after cumulative message_start usage reaches the input cap', async (provider, url) => {
    const { forward, grant, send } = await model(provider);
    for (const count of [5, 4]) {
      forward.mockResolvedValueOnce(sse(frame({ type: 'message_start', message: { usage: { input_tokens: count } } }) +
        frame({ type: 'message_delta', usage: { output_tokens: 7 } }) + frame({ type: 'message_stop' })));
      expect((await send()).status).toBe(200);
    }
    expect(String(forward.mock.calls[0][0])).toBe(url);
    expect(forward.mock.calls[0][1]?.headers).toMatchObject({ 'x-api-key': 'model-key' });
    expect(grant.usage()).toEqual({ requests: 2, inputTokens: 9, outputTokens: 14 });
    expect((await send()).status).toBe(429);
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it('refunds 4xx, 5xx and non-stream 200 responses but keeps an interrupted stream charged', async () => {
    const { forward, grant, send } = await model('anthropic');
    for (const status of [400, 429, 499, 500, 200]) {
      forward.mockResolvedValueOnce(new Response('private failure', { status }));
      expect((await send()).status).toBe(502);
      expect(grant.usage()).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0 });
    }
    forward.mockResolvedValueOnce(sse(frame({ type: 'message_start', usage: { input_tokens: 4 } })));
    expect((await send()).status).toBe(200);
    expect(grant.usage()).toEqual({ requests: 1, inputTokens: 4, outputTokens: 16 });
  });

  it.each([': other-key\n\n', 'data: {"delta":"other-\\u006bey"}\n\n', frame({ delta: 'model-key' })])(
    'blocks host secrets in raw frames and decoded events', async body => {
      const { forward, grant, send } = await model('anthropic');
      forward.mockResolvedValueOnce(sse(body));
      await expect(send()).rejects.toThrow('MODEL_ERROR');
      expect(grant.usage()).toEqual({ requests: 1, inputTokens: 0, outputTokens: 16 });
    });
});
