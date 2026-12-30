import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { assertDomainMigrated, createRoleMysqlClient } from '../../storage/src/index.js';
import { SHRINK_ACTIONS, ShrinkOnlyKillSwitch, type ShrinkAction } from './kill-switch.js';

const shrinkActionSchema = z.enum(SHRINK_ACTIONS);
const scopeSchema = z.string().trim().min(1).max(256);
const configSchema = z.record(scopeSchema, z.array(shrinkActionSchema));
const requestSchema = z.strictObject({
  resourceScope: scopeSchema, action: shrinkActionSchema, requestId: z.uuid().optional(),
});
const payloadLimit = 64 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest();
const response = (status: number) => Response.json({ ok: status === 200 }, { status });
const defaultReport = () => console.error('KILL_SWITCH_REQUEST_FAILED');

export function parseShrinkActionsConfig(raw: string | undefined): Record<string, ShrinkAction[]> {
  let config: unknown;
  try {
    config = raw ? JSON.parse(raw) : {};
  } catch {
    throw Error('INVALID_SHRINK_ACTIONS');
  }
  // Check raw keys first because record parsing can discard __proto__.
  if (config && typeof config === 'object' && Object.keys(config).some(key =>
    ['__proto__', 'constructor', 'prototype'].includes(key.trim()))) throw Error('INVALID_SHRINK_ACTIONS');
  return configSchema.parse(config);
}

export interface KillSwitchServerOptions {
  secret: string;
  killSwitch: Pick<ShrinkOnlyKillSwitch, 'trigger'>;
  onError?: (error: unknown) => void;
}

export async function handleKillSwitchRequest(request: Request, options: KillSwitchServerOptions): Promise<Response> {
  if (!options.secret.trim()) throw Error('KILL_SWITCH_SECRET_REQUIRED');
  const report = options.onError ?? defaultReport;
  try {
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length > payloadLimit) return response(413);
    const supplied = request.headers.get('x-detent-signature')?.replace(/^sha256=/, '') ?? null;
    const expected = createHmac('sha256', options.secret).update(raw).digest('hex');
    if (!supplied || !timingSafeEqual(hash(supplied), hash(expected))) return response(401);
    const { resourceScope, action, requestId } = requestSchema.parse(JSON.parse(raw.toString('utf8')));
    return Response.json(await options.killSwitch.trigger(resourceScope, action, requestId));
  } catch (error) {
    if (error instanceof Error && error.message === 'STORAGE_PAYLOAD_TOO_LARGE') return response(413);
    if (error instanceof SyntaxError || error instanceof z.ZodError) return response(400);
    if (error instanceof Error && error.message === 'SHRINK_ONLY_VIOLATION') return response(403);
    if (error instanceof Error && error.message === 'PROTECTION_REQUEST_CONFLICT') return response(409);
    report(error);
    return response(503);
  }
}

export function createKillSwitchServer(options: KillSwitchServerOptions) {
  if (!options.secret.trim()) throw Error('KILL_SWITCH_SECRET_REQUIRED');
  const report = options.onError ?? defaultReport;
  async function handle(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/healthz') return response(200);
    if (request.method === 'POST' && path === '/callbacks/kill-switch') return handleKillSwitchRequest(request, options);
    return response(404);
  }

  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > payloadLimit) {
          req.resume();
          res.writeHead(413, { 'Content-Type': 'application/json' }).end('{"ok":false}');
          return;
        }
        chunks.push(chunk);
      }
      const reply = await handle(new Request('http://localhost' + req.url, {
        method: req.method, headers: req.headers as HeadersInit,
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      }));
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(await reply.text());
    } catch (error) {
      report(error);
      res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"ok":false}');
    }
  });
  return Object.assign(server, { handle });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const secret = env.DETENT_KILL_SWITCH_SECRET;
  if (!secret?.trim()) throw Error('KILL_SWITCH_SECRET_REQUIRED');
  const allowed = parseShrinkActionsConfig(env.DETENT_SHRINK_ACTIONS);
  const host = env.HOST ?? '0.0.0.0';
  const port = z.int().positive().max(65535).parse(Number(env.DETENT_KILL_SWITCH_PORT ?? env.PORT ?? 3001));
  const client = createRoleMysqlClient('kill_switch', env);
  try {
    await assertDomainMigrated(client, 'effects');
  } catch (error) {
    await client.close();
    throw error;
  }
  const killSwitch = new ShrinkOnlyKillSwitch(client, allowed, { ownsClient: true });
  const server = createKillSwitchServer({ secret, killSwitch });
  server.listen(port, host);

  async function shutdown() {
    try {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await killSwitch.close();
    }
  }
  let closing: Promise<void> | undefined;
  function stop() {
    closing ??= shutdown().catch(() => {
      console.error('KILL_SWITCH_SHUTDOWN_FAILED');
      process.exitCode = 1;
    });
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
