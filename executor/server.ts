import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const digest = (raw: string) => createHash('sha256').update(raw).digest();

export function equal(a: string, b: string) {
  return timingSafeEqual(digest(a), digest(b));
}

export class Tokens<T extends { expiresAt: number }> {
  #grants = new Map<string, T>();
  issue(grant: T) {
    for (const [key, value] of this.#grants) if (Date.now() >= value.expiresAt) this.#grants.delete(key);
    const token = randomBytes(32).toString('base64url');
    this.#grants.set(token, grant);
    return { token, revoke: () => this.#grants.delete(token) };
  }

  get(raw: string) {
    const hash = digest(raw);
    let found: T | undefined;
    for (const [token, value] of this.#grants)
      if (timingSafeEqual(hash, digest(token)) && Date.now() < value.expiresAt) found = value;
    return found;
  }
}

export async function jsonBody(req: IncomingMessage, limit = 1024 * 1024) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((length += chunk.length) > limit) throw Error('BODY_LIMIT');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
}

export async function listen(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  port = 0, host = '127.0.0.1') {
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  });
  server.listen(port, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('BIND_FAILED');
  return { url: 'http://' + host + ':' + address.port, port: address.port,
    close() { server.close(); server.closeAllConnections(); } };
}
