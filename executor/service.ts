import { changeLimit } from './seal.ts';
import { z } from 'zod';
import type { Partition } from '../channels/colleague.ts';
import { inspect, type Registration } from './connectors/registry.ts';
import { bounds, classification, type Limits } from './connectors/types.ts';
import type { Executor } from './execution.ts';
import { equal, jsonBody, listen } from './server.ts';

type Method = 'prepare' | 'bind' | 'thread' | 'bound' | 'voted' | 'recordedStatus' |
  'authorizeVote' | 'authorizeByPolicy' | 'votes' | 'authorize' | 'commit' | 'status' | 'reconcile' | 'advance';
type Maybe<T> = T | Promise<T>;
type Available = (Pick<Registration, 'policy'> | Registration)[];
const hubSummary = z.object({ revision: z.string(), projectIds: z.array(z.string()), rootOwners: z.array(z.string()) });
type HubInfo = z.infer<typeof hubSummary>;

const SAFE_EXECUTOR_ERRORS = new Set([
  'OUT_OF_SCOPE', 'STALE', 'EXPIRED', 'INVALID_ADAPTER_INPUT', 'INVALID_BINDING', 'INVALID_POLICY_GRANT',
  'POLICY_NOT_DELEGATED', 'POLICY_CHANGED', 'MERGE_BLOCKED', 'UNATTENDED_BUDGET_EXCEEDED', 'BUDGET_EXCEEDED',
  'PENDING_RECONCILE', 'RESOURCE_KEY_BUSY', 'DUPLICATE_EFFECT', 'BUSINESS_KEY_CONFLICT', 'PROTECTION_HELD',
  'UNSAFE_PAYLOAD', 'MISSING_REPO', 'UNKNOWN_OPERATION', 'UNKNOWN_METHOD', 'INSUFFICIENT_ELIGIBLE_APPROVERS',
]);
function safeError(code: unknown) {
  return typeof code === 'string' && SAFE_EXECUTOR_ERRORS.has(code) ? code : 'EXECUTOR_REFUSED';
}

export type ExecutorService = {
  [K in Method]: (...args: Parameters<Executor[K]>) => Maybe<Awaited<ReturnType<Executor[K]>>>
} & {
  change(id: string): Maybe<ReturnType<Executor['change']>>;
  hubInfo?(): Maybe<HubInfo | undefined>;
  available(owner: Partition): Maybe<Available>;
  canAutoApprove?(id: string): Maybe<boolean>;
  lookupOnly?(effectId: string): Maybe<Awaited<ReturnType<Executor['lookupOnly']>>>;
  closePartial?(effectId: string): Maybe<Awaited<ReturnType<Executor['closePartial']>>>;
  inspect?(owner: Partition, kind: 'db' | 'deploy', operation: string, limits: Limits): ReturnType<typeof inspect>;
};

const label = z.string().min(1).max(1024);
const owner = z.strictObject({
  channel: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), permissionDomain: label, projectId: z.union([z.int().positive(), label]),
  topic: label, threadScope: label, speakerId: label, audience: classification, internal: z.boolean(),
});
const id = z.string().regex(/^D-[0-9A-F]{8}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const decision = z.tuple([id, z.string().min(1).max(65536)]);
const request = z.strictObject({ method: z.string(), args: z.array(z.unknown()) });

async function invoke(executor: Executor, raw: unknown, hubInfo: ExecutorService['hubInfo']) {
  const { method, args } = request.parse(raw);
  switch (method) {
    case 'hubInfo': {
      z.tuple([]).parse(args);
      const info = await hubInfo?.();
      return info === undefined ? undefined : hubSummary.parse(info);
    }
    case 'available': return executor.available(...z.tuple([owner]).parse(args)).map(({ policy }) => ({ policy }));
    case 'inspect': {
      const [room, kind, operation, limits] = z.tuple([owner, z.enum(['db', 'deploy']), label, bounds]).parse(args);
      const reg = executor.available(room).find(r => r.policy.operation === operation);
      if (!reg) throw Error('OUT_OF_SCOPE');
      return inspect(reg, kind, limits);
    }
    case 'prepare': return executor.prepare(...z.tuple([owner, label, z.unknown()]).parse(args));
    case 'bind': {
      const fixed = [id, owner, label, z.int().nonnegative()] as const;
      if (args.length === 4) return executor.bindAsync(...z.tuple(fixed).parse(args));
      const location = z.strictObject({ projectId: z.union([z.int().positive(), label]), topic: z.strictObject({
        kind: label, iid: z.union([z.int().positive(), label]),
      }) });
      return executor.bindAsync(...z.tuple([...fixed, location]).parse(args));
    }
    case 'authorizeVote': case 'authorizeByPolicy': case 'recordedStatus': case 'authorize': return executor[method](...decision.parse(args));
    case 'commit': return executor.commit(...z.tuple([id, hash]).parse(args));
    case 'reconcile': return executor.reconcile(...z.tuple([hash]).parse(args));
    case 'lookupOnly': return executor.lookupOnly(...z.tuple([hash]).parse(args));
    case 'closePartial': return executor.closePartial(...z.tuple([hash]).parse(args));
    case 'canAutoApprove': return executor.canAutoApprove(...z.tuple([id]).parse(args));
    case 'votes': return executor.votesAsync(...z.tuple([id]).parse(args));
    case 'change': return executor.changeAsync(...z.tuple([id]).parse(args));
    case 'thread': return executor.threadAsync(...z.tuple([id]).parse(args));
    case 'bound': return executor.boundAsync(...z.tuple([id]).parse(args));
    case 'voted': return executor.votedAsync(...z.tuple([id]).parse(args));
    case 'status': case 'advance':
      return executor[method](...z.tuple([id]).parse(args));
    default: throw Error('UNKNOWN_METHOD');
  }
}

function bearer(token: string) {
  if (!token || token.trim().length < 32 || /[\r\n]/.test(token)) throw Error('INVALID_EXECUTOR_TOKEN');
  return 'Bearer ' + token;
}

export async function createExecutorServer(executor: Executor, token: string, port = 0, host = '127.0.0.1',
  options: Pick<ExecutorService, 'hubInfo'> = {}) {
  const auth = bearer(token);
  return listen(async (req, res) => {
    const reply = (status: number, body: object) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    };
    if (req.url !== '/rpc' || req.method !== 'POST') return reply(404, { ok: false, code: 'NOT_FOUND' });
    if (!equal(auth, req.headers.authorization ?? '')) return reply(403, { ok: false, code: 'FORBIDDEN' });
    try {
      const value = await invoke(executor, await jsonBody(req, changeLimit), options.hubInfo);
      reply(200, { ok: true, value: value ?? null });
    } catch (error) {
      reply(400, { ok: false, code: safeError(error instanceof Error ? error.message : undefined) });
    }
  }, port, host);
}

export function createExecutorClient(baseUrl: string, token: string): ExecutorService {
  const authorization = bearer(token);
  const root = URL.parse(baseUrl);
  if (!root || root.username || root.password || /[?#]/.test(baseUrl) || !(root.protocol === 'https:' ||
      root.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(root.hostname)))
    throw Error('INVALID_EXECUTOR_URL');
  const url = root.href.replace(/\/$/, '') + '/rpc';
  async function call<T>(method: keyof ExecutorService, args: unknown[]): Promise<T> {
    const result = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(120000), body: JSON.stringify({ method, args }) })
      .catch(() => { throw Error('EXECUTOR_UNAVAILABLE'); });
    if (!result.ok) {
      const failure = await result.json().catch(() => undefined);
      throw Error(result.status === 403 ? 'FORBIDDEN' : safeError(failure?.code));
    }
    const data = await result.json().catch(() => undefined);
    if (data?.ok !== true) throw Error('EXECUTOR_UNAVAILABLE');
    if ((method === 'change' || method === 'prepare') && Object.hasOwn(data.value, 'steps'))
      throw Error('CORRUPT_CHANGE');
    return data.value;
  }
  return {
    async hubInfo() {
      const info = await call<unknown>('hubInfo', []);
      return info === null ? undefined : hubSummary.parse(info);
    },
    available: (...args) => call<Available>('available', args),
    inspect: (...args) => call('inspect', args),
    prepare: (...args) => call('prepare', args),
    change: (...args) => call('change', args),
    bind: async (...args) => { await call('bind', args[4] ? args : args.slice(0, 4)); },
    thread: (...args) => call('thread', args),
    bound: (...args) => call('bound', args),
    voted: (...args) => call('voted', args),
    recordedStatus: (...args) => call('recordedStatus', args),
    votes: (...args) => call('votes', args),
    authorizeVote: (...args) => call('authorizeVote', args),
    authorizeByPolicy: (...args) => call('authorizeByPolicy', args),
    authorize: (...args) => call('authorize', args),
    canAutoApprove: (...args) => call('canAutoApprove', args),
    commit: (...args) => call('commit', args),
    status: (...args) => call('status', args),
    advance: (...args) => call('advance', args),
    reconcile: (...args) => call('reconcile', args),
    lookupOnly: (...args) => call('lookupOnly', args),
    closePartial: (...args) => call('closePartial', args),
  };
}
