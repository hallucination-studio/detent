import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer, request as httpRequest, IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, connect, isIP, type Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import { Transform, type Duplex } from 'node:stream';
import { diskCache } from './artifact-cache.ts';

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT = 60_000;
const LOCKED = 'TAINT_EGRESS_LOCKED';

export interface ProxyOptions {
  socketPath: string;
  allowedOrigins: readonly string[];
  maxBytes?: number;
  idleTimeoutMs?: number;
  cacheDir?: string;
  maxCacheBytes?: number;
  cachePrivate?: boolean;
  internalOrigins?: readonly string[];
  initiallyLocked?: boolean;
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

function exactOrigin(raw: string) {
  const url = URL.parse(raw);
  if (!url || !/^https?:\/\/[^/?#@\\*\s]+\/?$/i.test(raw) || url.href !== url.origin + '/' ||
      url.hostname.includes('*') || raw.replace(/\/$/, '').endsWith(':')) throw Error('INVALID_PROXY_ORIGIN');
  return url.origin;
}

function compileOriginMatcher(origins: readonly string[]) {
  const exact = new Set<string>();
  const suffixes: URL[] = [];
  let any = false;
  for (const raw of origins) {
    if (raw === '*') { any = true; continue; }
    if (!raw.includes('*')) { exact.add(exactOrigin(raw)); continue; }
    const match = /^(https?):\/\/\*\.([a-z0-9.-]+)(:\d+)?\/?$/i.exec(raw);
    const url = match && URL.parse(raw);
    if (!match || !url || !match[2].includes('.') || match[2].length > 253 ||
        match[2].split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))
      throw Error('INVALID_PROXY_ORIGIN');
    suffixes.push(url);
  }
  return {
    exact,
    allowsHttps: any || suffixes.some(u => u.protocol === 'https:') || [...exact].some(o => o.startsWith('https:')),
    matches: (url: URL) => (url.protocol === 'http:' || url.protocol === 'https:') &&
      (any || exact.has(url.origin) || suffixes.some(u => url.protocol === u.protocol && url.port === u.port &&
        url.hostname.endsWith(u.hostname.slice(1)) && url.hostname.length >= u.hostname.length)),
  };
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
  const { maxBytes = DEFAULT_MAX_BYTES, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT, maxRedirects = 3,
    maxCacheBytes = 4 * 1024 ** 3 } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5 ||
      !Number.isSafeInteger(maxCacheBytes) || maxCacheBytes < 0 ||
      !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 2_147_483_647) throw Error('INVALID_PROXY_CONFIG');
  const origins = compileOriginMatcher(options.allowedOrigins);
  const internal = new Set((options.internalOrigins ?? []).map(exactOrigin));
  const cache = options.cacheDir && maxCacheBytes ? diskCache(options.cacheDir, maxCacheBytes) : undefined;
  let locked = options.initiallyLocked === true;
  const external = new Set<() => void>();
  const auth = new Map<string, Readonly<Record<string, string>>>();
  for (const [origin, headers] of Object.entries(options.originHeaders ?? {})) {
    if (!origins.exact.has(origin) || Object.keys(headers).some(key =>
      /^(?:host|connection|upgrade|content-length|transfer-encoding|proxy-.*)$/i.test(key))) throw Error('INVALID_PROXY_HEADERS');
    if (Object.keys(headers).length) auth.set(origin, { ...headers });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { method } = req;
    if (method !== 'GET' && method !== 'HEAD') return res.writeHead(405, { allow: 'GET, HEAD' }).end();
    let url = URL.parse(req.url ?? '');
    const seen = new Set<string>();
    let privateRedirect = false;
    const controller = new AbortController();
    function stop(status: number, reason?: string) {
      if (controller.signal.aborted) return;
      controller.abort();
      if (!res.headersSent) res.writeHead(status).end(reason);
      else res.destroy();
    }
    const block = () => stop(403, LOCKED);
    const timer = setTimeout(() => stop(504), idleTimeoutMs).unref();
    res.once('close', () => controller.abort());
    async function forward(chunk: Uint8Array) {
      controller.signal.throwIfAborted();
      if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
      timer.refresh();
    }
    try {
      for (;;) {
        if (!url || url.username || url.password || url.hash || !['http:', 'https:'].includes(url.protocol) ||
            seen.has(url.href) || seen.size > maxRedirects) return res.writeHead(403).end();
        if (!origins.matches(url)) return res.writeHead(403).end(locked && !internal.has(url.origin) ? LOCKED : undefined);
        seen.add(url.href);
        // Construct each request afresh. Neither client credentials nor the previous hop's auth is inherited.
        const headers = auth.get(url.origin);
        const entry = method === 'GET' && !privateRedirect && (!headers || options.cachePrivate)
          ? cache?.(url, headers) : undefined;
        const hit = await entry?.read();
        if (hit) {
          if (hit.size > maxBytes) {
            hit.body.destroy();
            return res.writeHead(413).end();
          }
          if (hit.type) res.setHeader('content-type', hit.type);
          for await (const chunk of hit.body) await forward(chunk);
          return res.end();
        }
        controller.signal.throwIfAborted();
        if (!internal.has(url.origin)) {
          if (locked) return block();
          external.add(block);
        }
        const upstream = options.fetch
          ? await options.fetch(url, { method, redirect: 'manual', credentials: 'omit', signal: controller.signal,
            ...(headers ? { headers } : {}) })
          : await pinnedRequest(url, method, headers, controller.signal, options.allowPrivateIps || internal.has(url.origin));
        controller.signal.throwIfAborted();
        timer.refresh();
        if (!upstream || upstream.redirected) return res.writeHead(403).end();
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get('location');
          if (upstream.body instanceof IncomingMessage) upstream.body.destroy();
          else await upstream.body?.cancel();
          if (!location || ![301, 302, 303, 307, 308].includes(upstream.status)) return res.writeHead(403).end();
          // A location returned to an authenticated request may itself be a signed download URL.
          privateRedirect ||= !!headers;
          external.delete(block);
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
        const writer = upstream.status === 200 ? await entry?.start(type).catch(() => undefined) : undefined;
        try {
          let total = 0;
          if (method === 'GET' && upstream.body) {
            for await (const chunk of upstream.body) {
              timer.refresh();
              if ((total += chunk.byteLength) > maxBytes) {
                await writer?.discard();
                return stop(413);
              }
              await writer?.write(chunk);
              await forward(chunk);
            }
          }
          controller.signal.throwIfAborted();
          const length = upstream.headers.get('content-length');
          if (!length || Number(length) === total) await writer?.commit().catch(writer.discard);
          return res.end();
        } finally { await writer?.discard(); }
      }
    } finally {
      external.delete(block);
      clearTimeout(timer);
      controller.abort();
    }
  }

  const handler = (req: IncomingMessage, res: ServerResponse) =>
    handle(req, res).catch(() => {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  return Object.assign(handler, {
    isTaintLocked: () => locked,
    lockToInternalOrCache() {
      locked = true;
      for (const block of external) block();
    },
    connect(req: IncomingMessage, client: Duplex, head: Buffer) {
      const url = tunnelOrigin(req.url ?? '');
      const outside = !url || !internal.has(url.origin);
      if (outside && locked) {
        client.on('error', () => client.destroy());
        return client.end('HTTP/1.1 403 ' + LOCKED + '\r\nConnection: close\r\n\r\n' + LOCKED);
      }
      if (outside) {
        const block = () => client.destroy();
        external.add(block);
        client.once('close', () => external.delete(block));
      }
      tunnel(url, client, head, origins, { ...options, allowPrivateIps: options.allowPrivateIps || !outside });
    },
  });
}

function tunnelOrigin(authority: string) {
  const match = /^(\[[\da-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(authority);
  if (!match) return;
  const url = URL.parse('https://' + authority);
  if (!url || url.hostname !== match[1].toLowerCase()) return;
  return url;
}

function tunnel(url: URL | undefined, client: Duplex, head: Buffer, origins: ReturnType<typeof compileOriginMatcher>,
  options: Omit<ProxyOptions, 'socketPath'>) {
  const { idleTimeoutMs = DEFAULT_IDLE_TIMEOUT, maxBytes = DEFAULT_MAX_BYTES, allowConnect = origins.allowsHttps } = options;
  let peer: Socket | undefined, established = false, finished = false;
  const timer = setTimeout(() => stop('504 Gateway Timeout'), idleTimeoutMs).unref();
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
  if (!url || !origins.matches(url)) return stop('403 Forbidden');
  if (head.length > maxBytes) return stop('413 Payload Too Large');
  client.pause();
  void resolveAddress(url, options.allowPrivateIps).then(address => {
    if (finished || client.destroyed) return;
    if (!address) return stop('403 Forbidden');
    const socket = peer = connect({ host: address, port: Number(url.port || 443) });
    socket.once('error', () => stop('502 Bad Gateway'));
    socket.once('close', () => stop());
    socket.once('connect', () => {
      if (finished) return;
      established = true;
      timer.refresh();
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      let remaining = maxBytes;
      const meter = () => new Transform({
        transform(chunk: Buffer, _encoding, next) {
          timer.refresh();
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
  const server = createServer({ requestTimeout: 0, headersTimeout: DEFAULT_IDLE_TIMEOUT }, handler);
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
  return { socketPath, isTaintLocked: handler.isTaintLocked, lockToInternalOrCache: handler.lockToInternalOrCache,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      for (const client of tunnels) client.destroy();
      await closed;
    },
  };
}
