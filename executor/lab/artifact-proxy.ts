import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer, request as httpRequest, IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, connect, isIP, type Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import { Transform, type Duplex } from 'node:stream';

interface ProxyOptions {
  socketPath: string;
  allowedOrigins: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  allowConnect?: boolean;
  maxRedirects?: number;
  originHeaders?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Only for local test fixtures. Never enabled by openLab. */
  allowPrivateIps?: boolean;
  fetch?: typeof fetch;
}

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
// BlockList also checks IPv4-mapped IPv6 answers against its IPv4 rules.
for (const [address, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(address, prefix, 'ipv6');

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

async function resolveAddress(url: URL, allowPrivateIps?: boolean) {
  const answers = await lookup(hostname(url), { all: true, verbatim: true });
  if (!answers.length || answers.some(({ address, family }) =>
    !isIP(address) || isIP(address) !== family ||
    (allowPrivateIps !== true && blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')))) return;
  return answers[0].address;
}

function allowedOrigins(origins: readonly string[]) {
  return new Set(origins.map(raw => {
    const url = URL.parse(raw);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.href !== url.origin + '/' ||
        url.hostname.includes('*')) throw Error('INVALID_PROXY_ORIGIN');
    return url.origin;
  }));
}

// Pin the socket to the checked address while keeping the origin for Host, SNI and TLS verification.
async function pinnedRequest(url: URL, method: string, headers: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal, allowPrivateIps?: boolean) {
  const address = await resolveAddress(url, allowPrivateIps);
  signal.throwIfAborted();
  if (!address) return;
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const upstream = request(url, {
    method, signal, agent: false, family: isIP(address), headers: { ...headers, 'accept-encoding': 'identity' },
    lookup: (_host, _options, done) => done(null, address, isIP(address)),
  });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    upstream.once('error', reject);
    upstream.once('response', resolve);
  });
  upstream.end();
  const body = await response;
  const fields = new Headers();
  for (const key of ['location', 'content-type', 'content-length'] as const) {
    const value = body.headers[key];
    if (value) fields.set(key, value);
  }
  if (body.headers['content-encoding'] && body.headers['content-encoding'] !== 'identity') {
    body.destroy();
    throw Error('UNSUPPORTED_ARTIFACT_ENCODING');
  }
  return { status: body.statusCode!, headers: fields, redirected: false, body };
}

export function createArtifactProxyHandler(options: Omit<ProxyOptions, 'socketPath'>) {
  const { maxBytes = 64 << 20, timeoutMs = 30_000, maxRedirects = 3 } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw Error('INVALID_PROXY_CONFIG');
  const origins = allowedOrigins(options.allowedOrigins);
  const auth = new Map<string, Readonly<Record<string, string>>>();
  for (const [origin, headers] of Object.entries(options.originHeaders ?? {})) {
    if (!origins.has(origin) || Object.keys(headers).some(key =>
      /^(?:host|connection|upgrade|content-length|transfer-encoding|proxy-.*)$/i.test(key))) throw Error('INVALID_PROXY_HEADERS');
    auth.set(origin, { ...headers });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { method } = req;
    if (method !== 'GET' && method !== 'HEAD') return res.writeHead(405, { allow: 'GET, HEAD' }).end();
    let url = URL.parse(req.url ?? '');
    const seen = new Set<string>();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      if (!res.headersSent) res.writeHead(504).end();
      else res.destroy();
    }, timeoutMs).unref();
    res.once('close', () => controller.abort());
    try {
      for (;;) {
        if (!url || url.username || url.password || url.hash || !['http:', 'https:'].includes(url.protocol) ||
            !origins.has(url.origin) || seen.has(url.href) || seen.size > maxRedirects) return res.writeHead(403).end();
        seen.add(url.href);
        // Construct each request afresh. Neither client credentials nor the previous hop's auth is inherited.
        const headers = auth.get(url.origin);
        const upstream = options.fetch
          ? await options.fetch(url, { method, redirect: 'manual', credentials: 'omit', signal: controller.signal,
            ...(headers ? { headers } : {}) })
          : await pinnedRequest(url, method, headers, controller.signal, options.allowPrivateIps);
        if (!upstream || upstream.redirected) return res.writeHead(403).end();
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get('location');
          if (upstream.body instanceof IncomingMessage) upstream.body.destroy();
          else await upstream.body?.cancel();
          if (!location || ![301, 302, 303, 307, 308].includes(upstream.status)) return res.writeHead(403).end();
          url = URL.parse(location, url);
          continue;
        }
        if (Number(upstream.headers.get('content-length')) > maxBytes) {
          if (upstream.body instanceof IncomingMessage) upstream.body.destroy();
          else await upstream.body?.cancel();
          return res.writeHead(413).end();
        }
        const type = upstream.headers.get('content-type');
        if (type) res.setHeader('content-type', type);
        res.statusCode = upstream.status;
        if (method === 'GET' && upstream.body) {
          let total = 0;
          for await (const chunk of upstream.body) {
            if ((total += chunk.byteLength) > maxBytes) {
              if (upstream.body instanceof IncomingMessage) upstream.body.destroy();
              if (res.headersSent) res.destroy();
              else res.writeHead(413).end();
              return;
            }
            if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
          }
        }
        return res.end();
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  const handler = (req: IncomingMessage, res: ServerResponse) =>
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  return Object.assign(handler, {
    connect: (req: IncomingMessage, client: Duplex, head: Buffer) => tunnel(req, client, head, origins, options),
  });
}

function tunnelOrigin(authority: string) {
  const match = /^(\[[\da-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(authority);
  if (!match) return;
  const url = URL.parse('https://' + authority);
  if (!url || url.hostname !== match[1].toLowerCase()) return;
  return url;
}

function tunnel(req: IncomingMessage, client: Duplex, head: Buffer, origins: Set<string>, options: Omit<ProxyOptions, 'socketPath'>) {
  const { timeoutMs = 30_000, maxBytes = 64 << 20, allowConnect = [...origins].some(o => o.startsWith('https:')) } = options;
  let peer: Socket | undefined, established = false, finished = false;
  const timer = setTimeout(() => stop('504 Gateway Timeout'), timeoutMs).unref();
  function stop(status?: string) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    peer?.destroy();
    if (status && !established && client.writable)
      client.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n', () => client.destroy());
    else client.destroy();
  }
  client.once('error', () => stop());
  client.once('close', () => stop());
  if (!allowConnect) return stop('405 Method Not Allowed');
  const url = tunnelOrigin(req.url ?? '');
  if (!url || !origins.has(url.origin)) return stop('403 Forbidden');
  if (head.length > maxBytes) return stop('413 Payload Too Large');
  client.pause();
  void resolveAddress(url, options.allowPrivateIps).then(address => {
    if (finished) return;
    if (!address) return stop('403 Forbidden');
    const socket = peer = connect({ host: address, port: Number(url.port || 443) });
    socket.once('error', () => stop('502 Bad Gateway'));
    socket.once('close', () => stop());
    socket.once('connect', () => {
      if (finished) return;
      established = true;
      clearTimeout(timer);
      socket.setTimeout(timeoutMs, () => stop());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      let remaining = maxBytes;
      const meter = () => new Transform({
        transform(chunk: Buffer, _encoding, next) {
          remaining -= chunk.byteLength;
          if (remaining < 0) { stop(); next(); }
          else next(null, chunk);
        },
      });
      if (head.length) client.unshift(head);
      client.pipe(meter()).pipe(socket);
      socket.pipe(meter()).pipe(client);
    });
  }).catch(() => stop('502 Bad Gateway'));
}

/** Serve absolute-form requests and allowlisted HTTPS tunnels on a private Unix socket. */
export async function startArtifactProxy(options: ProxyOptions) {
  const { socketPath } = options;
  if (!isAbsolute(socketPath) || socketPath.includes('\0')) throw Error('INVALID_PROXY_CONFIG');
  const handler = createArtifactProxyHandler(options);
  const server = createServer({ requestTimeout: options.timeoutMs ?? 30_000 }, handler);
  const tunnels = new Set<Duplex>();
  server.on('connect', (req, client, head) => {
    tunnels.add(client);
    client.once('close', () => tunnels.delete(client));
    handler.connect(req, client, head);
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try { chmodSync(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  return { socketPath, async close() {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    for (const client of tunnels) client.destroy();
    await closed;
  } };
}
