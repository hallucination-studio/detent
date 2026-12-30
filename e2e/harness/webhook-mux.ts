import { Worker } from 'node:worker_threads';

interface WebhookTarget {
  readonly webhook: string;
  readonly releaseHook: string;
  readonly ports: { readonly channel: number };
}

export interface WebhookMux {
  register(suite: WebhookTarget): Promise<void>;
  unregister(suite: WebhookTarget): Promise<void>;
  close(): Promise<void>;
}

const MUX_WORKER_SCRIPT = `
'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');
const { createServer } = require('node:http');
const { parentPort, workerData } = require('node:worker_threads');

function safeEqual(a, b) {
  const left = Buffer.from(a, 'utf8'), right = Buffer.from(b, 'utf8');
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

const active = new Map();
const maxBodyBytes = 4 << 20;
const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBodyBytes) {
        res.writeHead(413, { 'content-type': 'application/json' }).end('{"error":"PAYLOAD_TOO_LARGE"}');
        return;
      }
      chunks.push(buf);
    }
    const body = Buffer.concat(chunks);
    const gitlabToken = typeof req.headers['x-gitlab-token'] === 'string' ? req.headers['x-gitlab-token'] : undefined;
    const hookSig = typeof req.headers['x-webhook-signature'] === 'string' ? req.headers['x-webhook-signature'] : undefined;
    let target;
    if (gitlabToken) {
      for (const candidate of active.values()) {
        if (safeEqual(candidate.webhook, gitlabToken)) { target = candidate; break; }
      }
    } else if (hookSig && hookSig.startsWith('sha256=')) {
      for (const candidate of active.values()) {
        const expected = 'sha256=' + createHmac('sha256', candidate.releaseHook).update(body).digest('hex');
        if (safeEqual(expected, hookSig)) { target = candidate; break; }
      }
    }
    if (!target) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"UNAUTHORIZED"}');
      return;
    }
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || /^(?:host|connection|content-length|transfer-encoding)$/i.test(key)) continue;
      headers[key] = Array.isArray(value) ? value.join(', ') : value;
    }
    const upstream = await fetch('http://127.0.0.1:' + target.channel + (req.url || '/'), {
      method: req.method || 'POST',
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      signal: AbortSignal.timeout(30000),
    });
    const replyBody = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' }).end(replyBody);
  } catch {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end('{"error":"BAD_GATEWAY"}');
    else res.destroy();
  }
});

parentPort.on('message', msg => {
  if (msg.op === 'register') {
    active.set(msg.key, msg.target);
    parentPort.postMessage({ id: msg.id, ok: true });
  } else if (msg.op === 'unregister') {
    active.delete(msg.key);
    parentPort.postMessage({ id: msg.id, ok: true });
  } else if (msg.op === 'close') {
    active.clear();
    server.closeAllConnections();
    server.close(() => parentPort.postMessage({ id: msg.id, ok: true }));
  }
});

server.on('error', err => parentPort.postMessage({ id: 0, error: err.message }));
server.listen(workerData.port, workerData.host, () => parentPort.postMessage({ id: 0, ready: true }));
`;

export async function startWebhookMux(port: number, host = '127.0.0.1'): Promise<WebhookMux> {
  const worker = new Worker(MUX_WORKER_SCRIPT, { eval: true, workerData: { port, host } });
  let seq = 0;
  const pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
  const ready = Promise.withResolvers<void>();
  worker.on('message', (msg: { id: number; ready?: boolean; ok?: boolean; error?: string }) => {
    if (msg.id === 0) {
      if (msg.ready) ready.resolve();
      else ready.reject(Error(msg.error ?? 'WEBHOOK_MUX_START_FAILED'));
      return;
    }
    const call = pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    if (msg.error) call.reject(Error(msg.error));
    else call.resolve();
  });
  worker.on('error', rawErr => {
    const err = rawErr instanceof Error ? rawErr : Error(String(rawErr));
    ready.reject(err);
    for (const call of pending.values()) call.reject(err);
    pending.clear();
  });
  await ready.promise;
  function rpc(payload: Record<string, unknown>): Promise<void> {
    const id = ++seq;
    const done = Promise.withResolvers<void>();
    pending.set(id, done);
    worker.postMessage({ ...payload, id });
    return done.promise;
  }
  const keyOf = (suite: WebhookTarget) => suite.webhook + ':' + suite.ports.channel;
  return {
    register(suite) {
      return rpc({ op: 'register', key: keyOf(suite), target: {
        webhook: suite.webhook, releaseHook: suite.releaseHook, channel: suite.ports.channel,
      } });
    },
    unregister(suite) {
      return rpc({ op: 'unregister', key: keyOf(suite) });
    },
    async close() {
      try { await rpc({ op: 'close' }); }
      finally { await worker.terminate(); }
    },
  };
}
