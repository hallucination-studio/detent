import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { gatewayActionRequestSchema, gatewayCallMetaSchema, HEX_SHA256_RE, partitionSchema,
  PROPOSAL_ID_RE, type GatewayService } from './contracts.ts';
import { changeLimit } from './seal.ts';
import { equal, jsonBody, listen } from './server.ts';

const label = z.string().min(1).max(1024);
const reason = z.string().min(1).max(512);
const rejection = z.strictObject({ approver: label, reason: reason.optional() });
const topicId = z.union([z.int().positive(), label]);
const location = z.strictObject({ projectId: topicId, topic: z.strictObject({ kind: label, iid: topicId }) });
const id = z.string().regex(PROPOSAL_ID_RE);
const hash = z.string().regex(HEX_SHA256_RE);
const request = z.strictObject({ method: z.string(), args: z.array(z.unknown()) });
const safeCodes = new Set(['UNKNOWN_METHOD', 'INELIGIBLE', 'INVALID_BINDING', 'INVALID_GRANT', 'UNVERIFIED_APPROVAL',
  'ALREADY_REJECTED', 'DUPLICATE_APPROVER', 'ALREADY_AUTHORIZED', 'POLICY_CHANGED', 'POLICY_NOT_DELEGATED', 'EXPIRED',
  'GRANT_SPENT', 'DUPLICATE_EFFECT', 'PENDING_RECONCILE', 'PROTECTION_HELD', 'STALE_PROTECTION_EPOCH',
  'BUDGET_EXCEEDED', 'ATTEMPT_NOT_FOUND']);
const safeError = (code: unknown) => typeof code === 'string' && safeCodes.has(code) ? code : 'GATEWAY_REFUSED';

function invoke(gateway: GatewayService, raw: unknown) {
  const { method, args } = request.parse(raw);
  switch (method) {
    case 'hubInfo': return gateway.hubInfo(...z.tuple([]).parse(args));
    case 'listServices': return gateway.listServices(...z.tuple([partitionSchema]).parse(args));
    case 'sessionReadMark': return gateway.sessionReadMark(...z.tuple([label]).parse(args));
    case 'dispatch': {
      const fixed = [partitionSchema, label, gatewayActionRequestSchema] as const;
      if (args.length === 3) return gateway.dispatch(...z.tuple(fixed).parse(args));
      return gateway.dispatch(...z.tuple([...fixed, gatewayCallMetaSchema]).parse(args));
    }
    case 'bind': {
      const fixed = [id, partitionSchema, label, z.int().nonnegative()] as const;
      if (args.length === 4) return gateway.bind(...z.tuple(fixed).parse(args));
      return gateway.bind(...z.tuple([...fixed, location]).parse(args));
    }
    case 'rejectVote': return args.length === 2 ? gateway.rejectVote(...z.tuple([id, label]).parse(args))
      : gateway.rejectVote(...z.tuple([id, label, reason]).parse(args));
    case 'authorizeVote': return gateway.authorizeVote(...z.tuple([id, z.string().min(1).max(65536)]).parse(args));
    case 'authorizeByPolicy': return gateway.authorizeByPolicy(...z.tuple([id, label]).parse(args));
    case 'authorizeAutoReview': return gateway.authorizeAutoReview(...z.tuple([id, label]).parse(args));
    case 'commit': return gateway.commit(...z.tuple([id, hash]).parse(args));
    case 'reconcile': return gateway.reconcile(...z.tuple([hash]).parse(args));
    case 'proposal': case 'thread': case 'bound': case 'voted': case 'votes': case 'receipt':
      return gateway[method](...z.tuple([id]).parse(args));
    default: throw Error('UNKNOWN_METHOD');
  }
}

function bearer(token: string) {
  if (token.trim().length < 32 || /[\0\r\n]/.test(token)) throw Error('INVALID_GATEWAY_TOKEN');
  return 'Bearer ' + token;
}

export function createGatewayRpcHandler(gateway: GatewayService, token: string) {
  const auth = bearer(token);
  return async (req: IncomingMessage, res: ServerResponse) => {
    const reply = (status: number, body: object) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/healthz') return reply(200, { ok: true });
    const rejectId = /^\/proposals\/(D-[0-9A-F]{8})\/reject$/.exec(req.url ?? '')?.[1];
    if ((!rejectId && req.url !== '/rpc') || req.method !== 'POST') return reply(404, { ok: false, code: 'NOT_FOUND' });
    if (!equal(auth, req.headers.authorization ?? '')) return reply(403, { ok: false, code: 'FORBIDDEN' });
    try {
      const body = await jsonBody(req, rejectId ? 4096 : changeLimit);
      const vote = rejectId ? rejection.parse(body) : undefined;
      const value = await invoke(gateway, vote
        ? { method: 'rejectVote', args: [rejectId, vote.approver, ...(vote.reason ? [vote.reason] : [])] }
        : body);
      reply(200, { ok: true, value: value ?? null });
    } catch (error) {
      reply(400, { ok: false, code: safeError(error instanceof Error ? error.message : undefined) });
    }
  };
}

export async function createGatewayServer(gateway: GatewayService, token: string, port = 0, host = '127.0.0.1') {
  return listen(createGatewayRpcHandler(gateway, token), port, host);
}

export function createGatewayClient(baseUrl: string, token: string): GatewayService {
  const authorization = bearer(token);
  const root = URL.parse(baseUrl);
  if (!root || root.username || root.password || /[?#]/.test(baseUrl) || !(root.protocol === 'https:' ||
      root.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(root.hostname)))
    throw Error('INVALID_GATEWAY_URL');
  const url = root.href.replace(/\/$/, '') + '/rpc';
  async function call<K extends keyof GatewayService>(method: K, args: Parameters<GatewayService[K]>):
    Promise<Awaited<ReturnType<GatewayService[K]>>> {
    if (args.length && args.at(-1) === undefined) args.pop();
    const result = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(method === 'dispatch' || method === 'commit' ? 630000 : 330000),
      body: JSON.stringify({ method, args }) })
      .catch(() => { throw Error('GATEWAY_UNAVAILABLE'); });
    if (result.status === 403) throw Error('FORBIDDEN');
    const data = await result.json().catch(() => undefined);
    if (!result.ok || data?.ok !== true) throw Error(safeError(data?.code));
    return data.value ?? undefined;
  }
  return {
    hubInfo: () => call('hubInfo', []),
    listServices: (...args) => call('listServices', args),
    dispatch: (...args) => call('dispatch', args),
    sessionReadMark: (...args) => call('sessionReadMark', args),
    proposal: (...args) => call('proposal', args),
    bind: (...args) => call('bind', args),
    thread: (...args) => call('thread', args),
    bound: (...args) => call('bound', args),
    voted: (...args) => call('voted', args),
    votes: (...args) => call('votes', args),
    rejectVote: (...args) => call('rejectVote', args),
    authorizeVote: (...args) => call('authorizeVote', args),
    authorizeByPolicy: (...args) => call('authorizeByPolicy', args),
    authorizeAutoReview: (...args) => call('authorizeAutoReview', args),
    commit: (...args) => call('commit', args),
    receipt: (...args) => call('receipt', args),
    reconcile: (...args) => call('reconcile', args),
  };
}
