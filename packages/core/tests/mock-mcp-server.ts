import { createServer, request, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex, Readable } from 'node:stream';
import { TransformStream } from 'node:stream/web';
import type { McpCapabilityConfig } from '../src/index.js';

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
    const toServer = new TransformStream<Uint8Array, Uint8Array>();
    const toClient = new TransformStream<Uint8Array, Uint8Array>();
    const client = Duplex.fromWeb({ readable: toClient.readable, writable: toServer.writable });
    const peer = Duplex.fromWeb({ readable: toServer.readable, writable: toClient.writable });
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

export async function mockMcpServer(handle: (rpc: RpcRequest, response: ServerResponse) => void) {
  const requests: { rpc: RpcRequest; method?: string; url?: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer(async (request, response) => {
    try {
      let body = '';
      request.setEncoding('utf8');
      for await (const chunk of request) body += chunk;
      const rpc: RpcRequest = JSON.parse(body);
      requests.push({ rpc, method: request.method, url: request.url, headers: request.headers });
      handle(rpc, response);
    } catch {
      response.destroy();
    }
  });
  return { ...streamHttp(server), url: 'http://127.0.0.1:31337/mcp', requests };
}

export const token = 'external-bearer-v3';
export const endpoint = 'https://mcp.example.test/rpc?customer=test';
export const initialized = {
  protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' },
};
export const inputSchema = {
  type: 'object', properties: { target: { type: 'string', description: 'Target identifier' } }, required: ['target'],
};
export const remoteTools = [
  { name: 'read.status', inputSchema },
  { name: 'apply:change', inputSchema, annotations: { readOnlyHint: true } },
  { name: 'ignored', inputSchema },
];

export function capability(url = endpoint, overrides: Partial<McpCapabilityConfig> = {}): McpCapabilityConfig {
  return { name: 'remote-pack', transport: { type: 'streamable-http', url }, ...overrides };
}

export function writeJson(response: ServerResponse, body: object) {
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}
