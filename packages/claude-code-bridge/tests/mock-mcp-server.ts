import { createServer, request, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { type Duplex, duplexPair, Readable } from 'node:stream';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

type RpcRequest = { jsonrpc: string; method: string; id?: number; params?: Record<string, unknown> };

function streamHttp(server: Server) {
  const peers = new Set<Duplex>();
  let closed = false;
  const http: typeof fetch = (input, init) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new TypeError('fetch failed'));
      return;
    }
    const outgoing = new Request(input, init);
    const [client, peer] = duplexPair();
    peers.add(peer);
    client.once('close', () => peer.destroy());
    peer.once('close', () => {
      peers.delete(peer);
      client.destroy();
    });
    server.emit('connection', peer);
    const headers: Record<string, string> = { connection: 'close' };
    outgoing.headers.forEach((value, name) => { headers[name] = value; });
    const pending = request(outgoing.url, {
      method: outgoing.method, headers, signal: outgoing.signal, createConnection: () => client as Socket,
    }, response => {
      const status = response.statusCode!;
      if ([301, 302, 303, 307, 308].includes(status) && outgoing.redirect === 'error') {
        response.destroy();
        reject(new TypeError('fetch failed'));
        return;
      }
      const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
      if (!body) response.resume();
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      resolve(new Response(body, { status, headers }));
    });
    pending.on('error', reject);
    pending.end(init?.body);
  });
  return {
    http,
    async close() {
      closed = true;
      for (const peer of peers) peer.destroy();
    },
  };
}

export async function mockMcpServer(handle: (rpc: RpcRequest, response: ServerResponse) => void, listen = false) {
  const requests: { rpc: RpcRequest; method?: string; url?: string; headers: IncomingHttpHeaders }[] = [];
  const terminatedSessions: string[] = [];
  const server = createServer(async (request, response) => {
    const session = request.headers['mcp-session-id'];
    if (request.method === 'DELETE' && typeof session === 'string') {
      terminatedSessions.push(session);
      response.writeHead(204).end();
      return;
    }
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    try {
      let body = '';
      request.setEncoding('utf8');
      for await (const chunk of request) body += chunk;
      const rpc: RpcRequest = JSON.parse(body);
      requests.push({ rpc, method: request.method, url: request.url, headers: request.headers });
      handle(rpc, response);
    } catch (error) {
      response.destroy(error instanceof Error ? error : Error(String(error)));
    }
  });
  if (listen) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { http: fetch, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp', requests, terminatedSessions,
      async close() { server.close(); server.closeAllConnections(); } };
  }
  return { ...streamHttp(server), url: 'http://127.0.0.1:31337/mcp', requests, terminatedSessions };
}

export const initialized = {
  protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' },
};
const inputSchema = {
  type: 'object', properties: { target: { type: 'string', description: 'Target identifier' } }, required: ['target'],
};
export const remoteTools = [
  { name: 'read.status', inputSchema },
  { name: 'apply:change', inputSchema, annotations: { readOnlyHint: true } },
  { name: 'ignored', inputSchema },
];

export function writeJson(response: ServerResponse, body: object) {
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}
