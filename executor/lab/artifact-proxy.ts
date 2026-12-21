import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';

interface ProxyOptions {
  socketPath: string;
  allowedOrigins: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export function createArtifactProxyHandler(options: Omit<ProxyOptions, 'socketPath'>) {
  const { maxBytes = 64 << 20, timeoutMs = 30_000, fetch: send = fetch } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw Error('INVALID_PROXY_CONFIG');
  const origins = new Set(options.allowedOrigins.map(raw => {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.href !== url.origin + '/') throw Error('INVALID_PROXY_ORIGIN');
    return url.origin;
  }));

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { method } = req;
    if (method !== 'GET' && method !== 'HEAD') return res.writeHead(405, { allow: 'GET, HEAD' }).end();
    const url = URL.parse(req.url ?? '');
    if (!url || url.username || url.password || url.hash || !['http:', 'https:'].includes(url.protocol) ||
        !origins.has(url.origin)) return res.writeHead(403).end();

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      if (!res.headersSent) res.writeHead(504).end();
      else res.destroy();
    }, timeoutMs).unref();
    res.once('close', () => controller.abort());
    try {
      // Forward neither client headers nor redirect locations. Count decoded bytes as well as declared size.
      const upstream = await send(url, { method, redirect: 'manual', credentials: 'omit', signal: controller.signal });
      if (upstream.redirected || upstream.status >= 300 && upstream.status < 400) {
        controller.abort();
        return res.writeHead(403).end();
      }
      if (Number(upstream.headers.get('content-length')) > maxBytes) {
        controller.abort();
        return res.writeHead(413).end();
      }
      const type = upstream.headers.get('content-type');
      if (type) res.setHeader('content-type', type);
      res.statusCode = upstream.status;
      if (method === 'GET' && upstream.body) {
        let total = 0;
        for await (const chunk of upstream.body) {
          if ((total += chunk.byteLength) > maxBytes) {
            controller.abort();
            if (res.headersSent) res.destroy();
            else res.writeHead(413).end();
            return;
          }
          if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
        }
      }
      res.end();
    } finally {
      clearTimeout(timer);
    }
  }

  return (req: IncomingMessage, res: ServerResponse) =>
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
}

/** Serve absolute-form HTTP proxy requests on a private, operator-provisioned Unix socket. */
export async function startArtifactProxy(options: ProxyOptions) {
  const { socketPath } = options;
  if (!isAbsolute(socketPath) || socketPath.includes('\0')) throw Error('INVALID_PROXY_CONFIG');
  const server = createServer({ requestTimeout: options.timeoutMs ?? 30_000 }, createArtifactProxyHandler(options));
  server.on('connect', (_req, client) => client.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  server.listen(socketPath);
  await once(server, 'listening');
  try { chmodSync(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  return { socketPath, async close() {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  } };
}
