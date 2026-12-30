import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { gatewayActionRequestSchema, gatewayCallMetaSchema, gatewayIssues, hubGovernanceSchema, partitionSchema, PROPOSAL_ID_RE, visible, watchSpecSchema,
  type GatewayService, type Partition, type WatchSpec } from '../contracts.ts';
import { changeLimit, digest } from '../seal.ts';
import { jsonBody } from '../server.ts';

const dispatchBody = z.strictObject({ request: gatewayActionRequestSchema, meta: gatewayCallMetaSchema.optional() });
const planModeBody = z.strictObject({ active: z.boolean() });
const watchBody = z.strictObject({ watches: z.array(watchSpecSchema).min(1).max(16) });
const safeIssues = (error: z.ZodError) => error.issues.slice(0, 8).map(issue => ({
  path: issue.path.join('.'),
  code: issue.code,
  message: issue.message,
}));
let cachedSchema: unknown;
function gatewaySchema() {
  return cachedSchema ??= {
    request: z.toJSONSchema(gatewayActionRequestSchema, { unrepresentable: 'any' }),
    meta: z.toJSONSchema(gatewayCallMetaSchema, { unrepresentable: 'any' }),
    watch: z.toJSONSchema(watchSpecSchema, { unrepresentable: 'any' }),
    governance: z.toJSONSchema(hubGovernanceSchema, { unrepresentable: 'any' }),
  };
}

export interface GatewayWatchHandler {
  register(watches: WatchSpec[]): Promise<unknown>;
  list(): Promise<unknown>;
  cancel(watchId: string): Promise<unknown>;
}

export interface GatewayProposalControl {
  setPlanMode?(owner: Partition, sessionId: string, active: boolean): Promise<void> | void;
  cancel(owner: Partition, sessionId: string, proposalId: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  list?(owner: Partition, sessionId: string): Promise<readonly unknown[]>;
  isCanceled?(proposalId: string): boolean;
}

function sameOwnerOrSharedRoom(a: Partition, b: Partition, sharedThread: boolean, hasMatchingSession: boolean) {
  return digest(a) === digest(b) || (sharedThread === true && hasMatchingSession && !['schedule', 'webhook'].includes(a.channel) &&
    a.channel === b.channel && a.permissionDomain === b.permissionDomain && String(a.projectId) === String(b.projectId) &&
    a.topic === b.topic && a.threadScope === b.threadScope && a.audience === b.audience && a.internal === b.internal);
}

export function createGatewaySocketHandler(gateway: GatewayService, signingKey: string, watch?: GatewayWatchHandler,
  proposalControl?: GatewayProposalControl, sharedThread = false) {
  if (signingKey.length < 32) throw Error('INVALID_SIGNING_KEY');
  const key = (token: string) => createHmac('sha256', signingKey).update(token).digest('hex');
  const sessions = new Map<string, { owner: Partition; sessionId: string }>();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, value: unknown) => {
      if (session && sessions.get(key(bearer!)) !== session) {
        status = 401;
        value = { error: 'UNAUTHORIZED' };
      }
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value ?? null));
    };
    const bearer = /^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? '')?.[1];
    const session = bearer && sessions.get(key(bearer));
    if (!session) return reply(401, { error: 'UNAUTHORIZED' });
    const { owner, sessionId } = session;
    if (req.method === 'GET' && req.url === '/v1/services') return reply(200, await gateway.listServices(owner));
    if (req.method === 'GET' && req.url === '/v1/schema') return reply(200, gatewaySchema());
    if (req.method === 'POST' && req.url === '/v1/plan-mode') {
      const input = planModeBody.safeParse(await jsonBody(req, 1024));
      if (!input.success) return reply(400, { error: 'INVALID_REQUEST' });
      if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
      if (!input.data.active) return reply(403, { error: 'FORBIDDEN' });
      if (!proposalControl?.setPlanMode) return reply(501, { error: 'PLAN_MODE_UNSUPPORTED' });
      await proposalControl.setPlanMode(owner, sessionId, true);
      return reply(200, { ok: true, planMode: true });
    }
    if (req.method === 'GET' && req.url === '/v1/receipts') {
      const items = proposalControl?.list ? await proposalControl.list(owner, sessionId) : [];
      if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
      return reply(200, items);
    }
    if (req.method === 'GET' && req.url === '/v1/read-mark') {
      const mark = await gateway.sessionReadMark(sessionId);
      if (!mark?.pendingProposalIds?.length || !proposalControl?.isCanceled) return reply(200, mark);
      const pending = mark.pendingProposalIds.filter(id => !proposalControl.isCanceled!(id));
      return reply(200, { ...mark, pendingProposalIds: pending });
    }
    if (watch && req.url === '/v1/watches' && req.method === 'GET') return reply(200, await watch.list());
    if (watch && req.url === '/v1/watches' && req.method === 'POST') {
      const input = watchBody.safeParse(await jsonBody(req, 65536));
      if (!input.success) return reply(400, { error: 'INVALID_REQUEST', issues: safeIssues(input.error) });
      if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
      return reply(200, await watch.register(input.data.watches));
    }
    const watchId = watch && /^\/v1\/watches\/([\w.-]{1,128})$/.exec(req.url ?? '')?.[1];
    if (watch && watchId && req.method === 'DELETE') {
      if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
      return reply(200, await watch.cancel(watchId));
    }
    if (req.method === 'POST' && req.url === '/v1/dispatch') {
      const input = dispatchBody.safeParse(await jsonBody(req, changeLimit));
      if (!input.success) return reply(400, { error: 'INVALID_REQUEST', issues: gatewayIssues(input.error) });
      const { request, meta } = input.data;
      if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
      const result = await gateway.dispatch(owner, sessionId, request, meta);
      return reply(200, result);
    }
    const cancel = req.method === 'POST';
    const id = cancel ? /^\/v1\/cancel\/([^/]+)$/.exec(req.url ?? '')?.[1] :
      req.method === 'GET' && /^\/v1\/receipt\/([^/]+)$/.exec(req.url ?? '')?.[1];
    if (!id || !PROPOSAL_ID_RE.test(id)) return reply(404, { error: 'NOT_FOUND' });
    if (cancel && !proposalControl) return reply(400, { error: 'CANCEL_UNSUPPORTED' });
    let proposal;
    try { proposal = await gateway.proposal(id); }
    catch { return reply(404, { error: 'NOT_FOUND' }); }
    if (!proposal || proposal.id !== id || !sameOwnerOrSharedRoom(owner, proposal.owner, !cancel && sharedThread,
          Boolean(proposal.sessionId && proposal.sessionId === sessionId)) ||
        (proposal.sessionId && proposal.sessionId !== sessionId) || !visible(proposal.level, owner.audience))
      return reply(404, { error: 'NOT_FOUND' });
    const receipt = await gateway.receipt(id);
    if (cancel && proposalControl) {
      if (receipt || await gateway.bound(id) || await gateway.voted(id) || (await gateway.votes(id)).length)
        return reply(409, { error: 'ALREADY_BOUND_OR_SETTLED' });
      if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
      const result = await proposalControl.cancel(owner, sessionId, id);
      if (!result.ok) return reply(409, { error: result.reason });
      return reply(200, { proposalId: id, status: 'canceled', canceled: true });
    }
    if (sessions.get(key(bearer)) !== session) return reply(401, { error: 'UNAUTHORIZED' });
    return reply(200, receipt ?? {
      proposalId: id, status: proposalControl?.isCanceled?.(id) ? 'canceled' : 'waiting',
      project: proposal.project, ...(proposal.environment && { environment: proposal.environment }),
      resourceScope: proposal.resourceScope,
    });
  }
  return {
    handle,
    issueSessionToken(owner: Partition, sessionId: string) {
      if (!sessionId.trim()) throw Error('INVALID_SESSION');
      const token = randomBytes(32).toString('base64url');
      sessions.set(key(token), { owner: Object.freeze(partitionSchema.parse(owner)), sessionId });
      return token;
    },
    revokeSessionToken(token: string) { sessions.delete(key(token)); },
    clear() {
      sessions.clear();
    },
  };
}

export async function startGatewaySocketServer({ socketPath, gateway, signingKey, watch, proposalControl, sharedThread }: {
  socketPath: string; gateway: GatewayService; signingKey: string; watch?: GatewayWatchHandler;
  proposalControl?: GatewayProposalControl; sharedThread?: boolean;
}) {
  if (!isAbsolute(socketPath) || socketPath.includes('\0') || Buffer.byteLength(socketPath) > (process.platform === 'darwin' ? 103 : 107))
    throw Error('INVALID_SOCKET_PATH');
  const handler = createGatewaySocketHandler(gateway, signingKey, watch, proposalControl, sharedThread);
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
    handler.handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"REQUEST_REFUSED"}');
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  try { chmodSync(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  return {
    socketPath,
    issueSessionToken: handler.issueSessionToken,
    revokeSessionToken: handler.revokeSessionToken,
    async close() {
      handler.clear();
      if (!server.listening) return;
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
