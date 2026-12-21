// Opt-in, socket-free transport for disposable DSH trials. Only the fixture
// launcher receives this fetch implementation. No network fallback.
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { beforeEach, vi } from 'vitest';
import * as http from '../server.ts';
import * as drivers from '../../runtime/src/isolation/types.ts';

const enabled = process.env.VITEST === 'true' && process.env.DETENT_TEST_OFFLINE === '1';
if (enabled) beforeEach(transport);

// Pure target unit tests always exercise the socket-free HTTP boundary.
export function socketFree() {
  if (!enabled) beforeEach(transport);
}

function transport() {
  const dir = mkdtempSync(join(tmpdir(), 'detent-fixtures-'));
  const handlers = new Map<string, Parameters<typeof http.listen>[0]>();
  let port = 20000;
  vi.spyOn(http, 'listen').mockImplementation(async handler => {
    const url = 'http://127.0.0.1:' + ++port;
    handlers.set(url, handler);
    return { url, port, close() { handlers.delete(url); } };
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const { origin, host, pathname, search } = new URL(request.url);
    const handle = handlers.get(origin);
    if (!handle) throw Error('NO_FIXTURE');
    const headers = { ...Object.fromEntries(request.headers), host };
    const req = Object.assign(Readable.from([Buffer.from(await request.arrayBuffer())]), {
      method: request.method, url: pathname + search, headers, rawHeaders: Object.entries(headers).flat(), socket: {},
    });
    const response = new Headers();
    let status = 200;
    const res = Object.assign(new PassThrough(), {
      setHeader(key: string, value: string) { response.set(key, value); },
      writeHead(code: number, fields: Record<string, string> = {}) {
        status = code;
        for (const [k, v] of Object.entries(fields)) response.set(k, v);
        return this;
      },
    });
    const parts: Buffer[] = [];
    res.on('data', data => parts.push(data));
    // Match fetch cancellation even when the local handler ignores the request deadline.
    request.signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const cancel = () => { res.destroy(); aborted.reject(request.signal.reason); };
    request.signal.addEventListener('abort', cancel, { once: true });
    try {
      await Promise.race([handle(req as unknown as IncomingMessage, res as unknown as ServerResponse), aborted.promise]);
    } finally {
      request.signal.removeEventListener('abort', cancel);
    }
    return new Response(parts.length ? Buffer.concat(parts) : null, { status, headers: response });
  });
  const preload = join(dir, 'local.mjs');
  writeFileSync(preload, `
    import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    // Fixture Node probes launched by the stock shell use the same isolated transport.
    process.env.NODE_OPTIONS = '--import=' + import.meta.url;
    globalThis.fetch = async (url, init) => {
      const r = new Request(url, init);
      const path = import.meta.dirname + '/' + crypto.randomUUID();
      writeFileSync(path, JSON.stringify([r.url, {method:r.method, headers:Object.fromEntries(r.headers),
        body:r.body ? await r.text() : undefined}]));
      renameSync(path, path + '.in');
      while (!existsSync(path + '.out')) { r.signal.throwIfAborted(); await setTimeout(5) }
      const [body, options] = JSON.parse(readFileSync(path + '.out'));
      return new Response(body, options);
    };`);
  const launch = drivers.launcher;
  vi.spyOn(drivers, 'launcher').mockImplementation((label, shell, command, dispose) => {
    // Physical isolation and launcher assertions must still exercise the original command.
    if (label !== 'fixture-only') return launch(label, shell, command, dispose);
    return launch(label, shell, (...args) => {
      const [node, ...argv] = command(...args);
      return [node, '--import', preload, ...argv];
    }, dispose);
  });
  const timer = setInterval(() => {
    for (const entry of readdirSync(dir)) if (entry.endsWith('.in')) {
      const path = join(dir, entry.slice(0, -3));
      renameSync(path + '.in', path);
      const [url, options] = JSON.parse(readFileSync(path, 'utf8'));
      void fetch(url, options).catch(() => new Response(null, { status: 502 })).then(async r => {
        const data = [r.body ? await r.text() : null, { status: r.status, headers: Object.fromEntries(r.headers) }];
        writeFileSync(path, JSON.stringify(data));
        renameSync(path, path + '.out');
      });
    }
  }, 5);
  return () => { clearInterval(timer); rmSync(dir, { recursive: true, force: true }); };
}
