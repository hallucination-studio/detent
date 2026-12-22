import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AccessResolver, hubAudienceNodes, type PrincipalIdentity, type ResourceDescriptor, type SessionScope } from './access.ts';
import { deriveAdapterCapabilities, validateFieldMap, type AdapterModule } from './adapters/schema.ts';
import { commit, inspectGit, resolveRepoRevision } from './connectors/git.ts';
import { HttpObserver, type HttpSource } from './connectors/http.ts';
import { bounds, classification, redactSecretsOnly, type Classification, observation, visible, type ObservationEnvelope } from './connectors/types.ts';
import type { ConnectionRegistry, HttpConnectionEnvelope } from './exchange/envelope.ts';
import { cliTimeout, executePinnedCli } from './exchange/cli.ts';
import { executeHttpExchange, scrub } from './exchange/http.ts';
import { AdapterObserver, boundObservation } from './exchange/observer.ts';
import { EphemeralSecretStore } from './exchange/secrets.ts';
import { withSnapshot } from './exchange/session.ts';
import { executeSqlRead } from './exchange/sql.ts';
import { SshExchangeCarrier } from './exchange/ssh.ts';
import type { HubAudiencePolicy } from './hub.ts';
import type { ProposalTools } from './proposals.ts';
import { deliveryPlan } from './relay/delivery-store.ts';
import { changeLimit } from './seal.ts';
import { jsonBody, listen, Tokens } from './server.ts';

type RepoSource = { repo: string; level: Classification; ref?: string; remoteUrl?: string; readToken?: string };
function directHttpRead(op: HttpConnectionEnvelope['operations'][number]) {
  return op.effect === 'read' && op.credentialClass !== 'write' && !/[{}]/.test(op.pathTemplate) &&
    (op.method === 'GET' || op.method === 'HEAD' || op.method === 'POST' && op.readOnlyPost === true);
}
const SAFE_OBSERVE_ERRORS: Record<string, string> = {
  UNKNOWN_OPERATION: '操作未登记',
  PLAN_BLOCKED: '计划未通过前置检查',
  MISSING_RESOURCE: '缺少目标资源',
  MISSING_REVISION: '缺少版本号',
  BASE_MISMATCH: '基线版本不匹配',
  PATH_DENIED: '路径超出允许范围',
  BRANCH_DENIED: '分支超出允许范围',
  UNAUTHORIZED_ASSET: '未获资产访问权限',
  AUDIENCE_DENIED: '当前受众不可见',
  ACCESS_DENIED: '未获访问权限',
  INVALID_REVISION: '版本号无效',
  INVALID_COMMAND: '命令无效',
  INVALID_ENTRY: '条目无效',
  INVALID_FIELD: '字段值无效',
  MISSING_FIELD: '缺少必填字段',
  UNEXPECTED_FIELD: '含有未声明的字段',
  DUPLICATE_EFFECT: '相同变更已登记',
  PROTECTION_HELD: '目标已止血，变更暂停',
  STALE_PROTECTION_EPOCH: '止血状态已变化',
  UNSAFE_INPUT: '输入未通过安全检查',
  PENDING_RECONCILE: '上次执行结果待核实',
  BUDGET_EXCEEDED: '超出授权预算',
};
export interface BoundReadAdapter {
  key: string; adapterId: string; projectId?: string; callerProjects?: readonly string[];
  adapter: AdapterModule; resourceSlots: Record<string, unknown>; level: Classification;
}
export interface Sources {
  http?: HttpSource[];
  connections?: ConnectionRegistry;
  adapters?: readonly BoundReadAdapter[];
  audiences?: readonly HubAudiencePolicy[];
  accessResolver?: AccessResolver;
  secrets?: EphemeralSecretStore;
  git?: RepoSource;
  repos?: Record<string, RepoSource>;
  limits?: z.input<typeof bounds>;
}

const identity = z.object({
  sessionId: z.string().min(1), speakerId: z.string().min(1),
  permissionDomain: z.string().min(1), audience: classification, expiresAt: z.int().positive(),
  audiencePolicyId: z.string().min(1).max(80).optional(),
  executionRole: z.string().min(1).max(64).optional(),
  authenticated: z.boolean().optional(),
  currentAuthValid: z.boolean().optional(),
  allowsPersistentExternalHistory: z.boolean().optional(),
});
export type Scope = z.infer<typeof identity>;

export function registerProposals(mcp: McpServer, tools: ProposalTools, limits: z.output<typeof bounds>,
  read: (fn: () => Promise<ObservationEnvelope>) => Promise<{ content: { type: 'text'; text: string }[] }>) {
  const name = z.string().min(1).max(256);
  mcp.registerTool('prepare', { description: 'Propose one atomic operation (no composite). For git ops, candidate.base must be the pinned 40/64-hex commit SHA (not branch name). No execution.',
    inputSchema: { operation: name, candidate: z.record(z.string(), z.unknown()) } },
  args => read(() => tools.prepare(args.operation, args.candidate)));
  mcp.registerTool('receipt_status', { description: 'Read execution and independent delivery status.',
    inputSchema: { id: z.string().regex(/^D-[A-F0-9]{8}$/) } }, args => read(() => tools.status(args.id)));
  for (const kind of ['db', 'deploy'] as const) if (tools.operations.some(op => op.kind === kind))
    mcp.registerTool('observe_' + kind, { description: 'Read a registered snapshot.', inputSchema: { operation: name } },
      args => read(() => tools.read(kind, args.operation, limits)));
}

const adapterId = z.string().min(1).max(128);
const resourceKey = z.string().min(1).max(256).optional();
const input = z.record(z.string(), z.unknown()).optional();
const barrier = z.strictObject({ groupId: z.string().min(1).max(128), mode: z.enum(['all', 'any']) });
const watch = z.strictObject({
  kind: z.enum(['adapter', 'timer']), adapterId: adapterId.optional(), binding: adapterId.optional(), resourceKey,
  projectId: z.union([z.int().positive(), adapterId]).optional(), input, expected: input,
  targetId: z.string().min(1).max(256), targetSha: z.string().min(1).max(64).optional(),
  timeoutSeconds: z.int().positive().max(2592000).optional(),
  barrier: barrier.optional(),
});
export type WatchInput = z.infer<typeof watch>;
export interface WatchTools {
  registerWatch(input: WatchInput): Promise<ObservationEnvelope>;
  registerWatches?(inputs: WatchInput[]): Promise<ObservationEnvelope>;
  listWatches?(): Promise<ObservationEnvelope>;
  cancelWatch?(input: { watchId: string }): Promise<ObservationEnvelope>;
}

const evidence = z.strictObject({
  layer: z.enum(['engineering', 'runtime', 'business']),
  status: z.enum(['pass', 'fail', 'unknown', 'gap']),
  source: z.string().trim().min(1).max(128),
  summary: z.string().trim().min(1).max(1024).refine(s => Buffer.byteLength(s) <= 1024),
  evidenceRef: z.string().min(1).max(256).refine(s => Buffer.byteLength(s) <= 256).optional(),
  observedAt: z.iso.datetime({ offset: true }).optional(),
});

export interface DeliveryTools {
  recordEvidence(input: z.infer<typeof evidence>): Promise<ObservationEnvelope>;
  updatePlan?(input: z.infer<typeof deliveryPlan>): Promise<ObservationEnvelope>;
  getDelivery?(): Promise<ObservationEnvelope>;
}

export async function createObserve(sources: Sources, eligible: (scope: Scope) => Promise<boolean>, tools?: ProposalTools,
  watchTools?: WatchTools, deliveryTools?: DeliveryTools) {
  const limits = bounds.parse(sources.limits ?? {});
  const largeChanges = tools?.operations.some(item => item.kind === 'git' || item.kind === 'adapter');
  const tokens = new Tokens<Scope>();
  const calls = new Map<string, { recent: number[]; expiresAt: number }>();
  const monitors = new Map<string, HttpObserver>();
  const observers = new Map<string, AdapterObserver>();
  const connections: ConnectionRegistry = sources.connections ?? new Map();
  const repos = new Map(Object.entries(sources.repos ?? {}).map(([alias, source]) => [alias, source.repo]));
  const secretStore = sources.secrets ?? new EphemeralSecretStore();
  const credentials = [sources.git?.readToken, ...Object.values(sources.repos ?? {}).map(r => r.readToken),
    ...sources.http?.map(s => s.readToken) ?? [], ...[...connections.values()].flatMap(c => [...c.allSecrets, ...Object.values(c.secrets)])]
    .filter((v): v is string => !!v);
  const adapters = sources.adapters ?? [];
  const audienceNodes = sources.audiences?.length ? hubAudienceNodes(sources.audiences) : undefined;
  const audienceResolver = audienceNodes ? new AccessResolver({ audienceHierarchy: audienceNodes }) : undefined;
  const principalOf = (scope: Scope): PrincipalIdentity => ({
    channel: 'observe',
    permissionDomain: scope.permissionDomain,
    speakerId: scope.speakerId,
    authenticated: scope.authenticated ?? true,
    currentAuthValid: scope.currentAuthValid ?? true,
    ...(scope.executionRole && { executionRole: scope.executionRole }),
  });
  const sessionOf = (scope: Scope): SessionScope => ({
    sessionId: scope.sessionId,
    permissionDomain: scope.permissionDomain,
    audience: scope.audience,
    ...(scope.audiencePolicyId && { audiencePolicyId: scope.audiencePolicyId }),
    ...(scope.executionRole && { executionRole: scope.executionRole }),
    authorityRevision: 1,
    ...(scope.allowsPersistentExternalHistory !== undefined && { allowsPersistentExternalHistory: scope.allowsPersistentExternalHistory }),
  });
  const effectiveAudience = (audience: Classification, audiencePolicyId?: string): Classification | undefined => {
    if (!audiencePolicyId || !audienceResolver) return audience;
    return audienceResolver.effectiveCeiling({
      sessionId: 'cap', permissionDomain: 'cap', audience, audiencePolicyId, authorityRevision: 1,
    });
  };
  const canReadResource = async (scope: Scope, resource: ResourceDescriptor, checkEligible: () => Promise<boolean>) => {
    if (!await checkEligible()) return false;
    const principal = principalOf(scope);
    const session = sessionOf(scope);
    if (!principal.authenticated || !principal.currentAuthValid) return false;
    if (audienceResolver && audienceResolver.canFlow(resource, session) !== 'allow') return false;
    if (sources.accessResolver && !await sources.accessResolver.allowRead(principal, resource, session)) return false;
    return true;
  };
  const effectiveLevel = (a: BoundReadAdapter): Classification => {
    const levels = [a.level, a.adapter.meta.level ?? a.level, connections.get(a.adapter.meta.binding)?.envelope.level ?? a.level];
    return classification.options.findLast(l => levels.includes(l)) ?? a.level;
  };
  const visibleAdapters = (audience: Classification, audiencePolicyId?: string) => {
    const ceiling = effectiveAudience(audience, audiencePolicyId);
    if (!ceiling) return [];
    return adapters.filter(a => a.adapter.meta.effect !== 'write' &&
      visible(a.level, ceiling) && visible(a.adapter.meta.level ?? a.level, ceiling) &&
      visible(connections.get(a.adapter.meta.binding)?.envelope.level ?? a.level, ceiling));
  };
  const capabilityBase = (audience: Classification, audiencePolicyId?: string) => {
    const ceiling = effectiveAudience(audience, audiencePolicyId);
    if (!ceiling) return { http: [], git: false, limits };
    const repos = Object.entries(sources.repos ?? {}).filter(([, s]) => visible(s.level, ceiling)).map(([k]) => k).sort();
    return {
      http: (sources.http ?? []).filter(s => visible(s.level, ceiling)).map(({ name, paths, allowedParams, maxStalenessSeconds }) =>
        ({ name, paths, maxStalenessSeconds, ...(allowedParams?.length ? { allowedParams } : {}) })),
      git: !!sources.git && visible(sources.git.level, ceiling),
      ...(repos.length ? { repos } : {}),
      ...(watchTools ? { watch: true } : {}),
      ...(deliveryTools ? { delivery: true } : {}),
      limits,
    };
  };
  const visibleOperations = (audience: Classification, audiencePolicyId?: string) =>
    effectiveAudience(audience, audiencePolicyId) ? tools?.operations : tools && [];
  const capabilities = (audience: Classification, audiencePolicyId?: string,
    filter: { binding?: string; resourceKey?: string; adapterId?: string } = {}) => {
    const { binding, resourceKey, adapterId } = filter;
    const operations = visibleOperations(audience, audiencePolicyId);
    return {
      ...capabilityBase(audience, audiencePolicyId),
      adapters: visibleAdapters(audience, audiencePolicyId)
        .filter(a => (!binding || a.adapter.meta.binding === binding) && (!resourceKey || a.key === resourceKey) &&
          (!adapterId || a.adapterId === adapterId))
        .map(({ adapterId, key: resourceKey, adapter }) => {
          const m = adapter.meta;
          return { adapterId, resourceKey, binding: m.binding, resourceType: m.resourceType, description: m.description, input: m.input,
            capabilities: deriveAdapterCapabilities(adapter), maxStalenessSeconds: m.freshness?.maxStalenessSeconds ?? 120 };
        }),
      ...(operations && { operations: binding || resourceKey ? operations.filter(({ operation }) =>
        (!binding || operation.includes(binding)) && (!resourceKey || operation.includes(resourceKey))) : operations }),
    };
  };
  const capabilitiesSummary = (audience: Classification, audiencePolicyId?: string) => {
    const shown = visibleAdapters(audience, audiencePolicyId);
    const bindings: Record<string, { read: number }> = Object.create(null);
    for (const { adapter } of shown) (bindings[adapter.meta.binding] ??= { read: 0 }).read++;
    const operations = visibleOperations(audience, audiencePolicyId);
    return { ...capabilityBase(audience, audiencePolicyId), bindings, adapterCount: shown.length,
      ...(operations && { operationCount: operations.length }) };
  };
  const server = await listen(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(405).end(); return; }
    const header = req.headers.authorization ?? '';
    const raw = header.startsWith('Bearer ') ? header.slice(7) : '';
    const scope = tokens.get(raw);
    if (!scope) { res.writeHead(403).end(); return; }
    const key = JSON.stringify([scope.sessionId, scope.speakerId, scope.permissionDomain, scope.audience, scope.audiencePolicyId, scope.executionRole]);
    const now = Date.now();
    for (const [id, session] of calls) if (session.expiresAt <= now) {
      calls.delete(id);
      monitors.delete(id);
      observers.delete(id);
    }
    const previous = calls.get(key);
    const recent = (previous?.recent ?? []).filter(at => at > now - 60_000);
    if (recent.length >= limits.maxRequestsPerMinute) { res.writeHead(429).end(); return; }
    calls.set(key, { recent: [...recent, now], expiresAt: Math.max(scope.expiresAt, previous?.expiresAt ?? 0) });
    if (!await eligible(scope)) { res.writeHead(403).end(); return; }
    const body = await jsonBody(req, largeChanges ? changeLimit : 65536);
    if (Array.isArray(body) || tokens.get(raw) !== scope) { res.writeHead(400).end(); return; }
    const cap = capabilitiesSummary(scope.audience, scope.audiencePolicyId);
    const http = monitors.get(key) ?? new HttpObserver(sources.http ?? [], limits);
    monitors.set(key, http);
    const mcp = new McpServer({ name: 'observe', version: '1' });
    const check = async () => tokens.get(raw) === scope && await eligible(scope) && tokens.get(raw) === scope;
    const denied = () => observation('observe', 'scope', 'unauthorized', '当前身份或受众不可见');
    const read = async (fn: () => ObservationEnvelope | Promise<ObservationEnvelope>) => {
      const value = await check() ? await Promise.resolve().then(fn).catch(err => {
        if (err instanceof z.ZodError) {
          const issues = err.issues.slice(0, 8).map(i => ({
            path: i.path.join('.'),
            code: i.code,
            ...(i.code === 'invalid_format' && 'pattern' in i ? { pattern: String(i.pattern) } : {}),
          }));
          const paths = issues.map(i => i.path || '(root)').join(', ');
          return observation('observe', 'input', 'unavailable', `参数格式不符合要求: ${paths}`, { data: { issues } });
        }
        const code = err instanceof Error ? err.message : undefined;
        if (code && ['HOST_DENIED', 'COMMAND_DENIED', 'SSH_DENIED', 'OPERATION_DENIED', 'QUERY_DENIED', 'HEADER_DENIED',
          'ENV_DENIED', 'ARG_DENIED', 'SUBCOMMAND_DENIED', 'SQL_READ_ONLY', 'SCHEMA_DENIED', 'REPO_SNAPSHOT_DENIED'].includes(code))
          return denied();
        if (typeof code === 'string' && Object.hasOwn(SAFE_OBSERVE_ERRORS, code)) {
          const unauthorized = ['ACCESS_DENIED', 'AUDIENCE_DENIED', 'UNAUTHORIZED_ASSET'].includes(code);
          return observation('observe', 'input', unauthorized ? 'unauthorized' : 'unavailable',
            `${SAFE_OBSERVE_ERRORS[code]}（${code}）`, { data: { code } });
        }
        return observation('observe', 'scope', 'unavailable', '无法核实请求或目标');
      }) : denied();
      const secrets = [raw, ...credentials];
      const content = JSON.stringify(await check() ? value : denied(), (_, field) =>
        typeof field === 'string' ? redactSecretsOnly(field, secrets) : field);
      return { content: [{ type: 'text' as const, text: content }] };
    };
    const describe = (data: unknown) => observation('observe', 'capabilities', 'ok', '登记范围，实际可用性待验证', { data });
    const name = z.string().min(1).max(256);
    const ceiling = effectiveAudience(scope.audience, scope.audiencePolicyId);
    const allowedSource = async (resourceId: string, level: Classification) => !!ceiling && visible(level, ceiling) &&
      canReadResource(scope, { resourceId, permissionDomain: scope.permissionDomain, classification: level }, check);
    const canReadRepo = async (alias: string, sha: string) => {
      const source = repos.has(alias) && sources.repos?.[alias];
      if (!source || !await allowedSource('git:' + alias, source.level)) return false;
      return !source.ref || (commit.safeParse(source.ref).success ? source.ref : resolveRepoRevision(source.repo, source.ref)) === sha;
    };
    const readConnection = async (binding: string, carrier: 'http' | 'pinned-cli' | 'sql' | 'ssh') => {
      const c = connections.get(binding);
      if (!c || c.envelope.binding !== binding || c.envelope.carrier !== carrier ||
          !await allowedSource((carrier === 'pinned-cli' ? 'cli' : carrier) + ':' + binding, c.envelope.level ?? 'restricted')) return;
      return { ...c, allSecrets: [raw, ...credentials, ...c.allSecrets] };
    };
    const sample = (connector: ObservationEnvelope['connector'], source: string, data: unknown, truncated = false) =>
      observation(connector, source, 'ok', '取得只读结果，采样时间未知',
        boundObservation(scrub(data, [raw, ...credentials]), limits, truncated));
    const beforeSend = async () => { if (!await check()) throw Error('ACCESS_DENIED'); };
    const describeReads = async (filter: { binding?: string; resourceKey?: string; adapterId?: string }, detail: boolean) => {
      const carriers = [];
      if (!filter.resourceKey && !filter.adapterId) for (const [binding, { envelope }] of connections) {
        if (filter.binding && binding !== filter.binding) continue;
        const { carrier } = envelope;
        if (carrier === 'ssh' && envelope.auth?.kind !== 'static-key' || !await readConnection(binding, carrier)) continue;
        if (carrier === 'sql') {
          carriers.push({ binding, carrier, dialect: envelope.dialect });
          continue;
        }
        const operations = envelope.operations.filter(op => op.effect === 'read' &&
          (!('method' in op) || directHttpRead(op)) &&
          (!('argsTemplate' in op) || !op.argsTemplate.some(arg => arg.includes('{resource.'))));
        if (operations.length) carriers.push({ binding, carrier, operations: operations.map(op =>
          'method' in op ? { method: op.method, path: op.pathTemplate } : { operation: op.id }) });
      }
      const catalog = detail ? capabilities(scope.audience, scope.audiencePolicyId, filter) : cap;
      return describe(carriers.length ? { ...catalog, carriers } : catalog);
    };
    mcp.registerTool('observe_capabilities', {
      description: 'Discover authorized sources and bounds. Use detail or filters for adapter and operation schemas.',
      inputSchema: { mode: z.enum(['summary', 'detail']).optional(), binding: adapterId.optional(), resourceKey,
        adapterId: adapterId.optional() },
    }, args => read(() => describeReads(args, args.mode === 'detail' || !!(args.binding || args.resourceKey || args.adapterId))));
    mcp.registerResource('capabilities', 'detent://observe/capabilities', {}, async uri => ({
      contents: [{ uri: uri.href, mimeType: 'application/json',
        text: (await read(() => describeReads({}, true))).content[0].text }],
    }));
    const resolveAdapter = (id: string, resourceKeyArg?: string) => {
      const matches = visibleAdapters(scope.audience, scope.audiencePolicyId)
        .filter(a => a.adapterId === id && (!resourceKeyArg || a.key === resourceKeyArg));
      return matches.length === 1 ? matches[0] : undefined;
    };
    mcp.registerTool('observe_resource', { description: 'Read a registered resource with a visible adapter.',
      inputSchema: { adapterId, resourceKey, input } }, args => read(async () => {
      const a = resolveAdapter(args.adapterId, args.resourceKey);
      if (!a) return adapters.length ? denied() : observation('adapter', 'resource', 'unconfigured', '尚未配置观测来源');
      const allowed = await canReadResource(scope, {
        resourceId: a.key, permissionDomain: scope.permissionDomain, classification: effectiveLevel(a),
        ...(a.projectId && { projectId: a.projectId }),
      }, check);
      if (!allowed) return denied();
      const observer = observers.get(key) ?? new AdapterObserver({ connections, limits, repos, extraSecrets: credentials,
        secrets: secretStore });
      observers.set(key, observer);
      const env = await observer.read({ ...a.adapter, meta: { ...a.adapter.meta, level: a.level } }, a.resourceSlots, args.input ?? {},
        scope.audience, { extraSecrets: [raw], canReadRepo });
      const ttl = a.adapter.meta.freshness?.maxStalenessSeconds ?? 120;
      return { ...env, maxStalenessSeconds: ttl } as ObservationEnvelope;
    }));
    mcp.registerTool('observe_http', { description: 'Read a registered HTTP path by source or binding. POST requires an explicitly read-only binding.',
      inputSchema: { source: name.optional(), binding: adapterId.optional(), path: name, method: z.enum(['GET', 'HEAD', 'POST']).optional(),
        headers: z.record(z.string(), z.string()).optional(), body: z.unknown().optional(),
        query: z.record(z.string(), z.union([z.string(), z.number()])).optional() } },
    args => read(async () => {
      const binding = args.binding ?? args.source;
      const method = args.method ?? 'GET';
      if (!binding || !ceiling || args.binding && args.source ||
          method !== 'POST' && (args.body !== undefined || args.headers)) return denied();
      const src = sources.http?.find(s => s.name === args.source);
      if (src) {
        if (method === 'POST' || !await allowedSource('http:' + src.name, src.level)) return denied();
        const env = await http.read(src.name, args.path, ceiling, method, args.query);
        return { ...env, maxStalenessSeconds: src.maxStalenessSeconds };
      }
      const c = await readConnection(binding, 'http');
      if (!c || c.envelope.carrier !== 'http') return denied();
      const matches = c.envelope.operations.filter(op => op.method === method && op.pathTemplate === args.path && directHttpRead(op));
      if (matches.length !== 1) return denied();
      const [op] = matches;
      const result = await executeHttpExchange(c, { operationId: op.id, resourceType: op.resourceType, resourceSlots: {},
        method, pathTemplate: op.pathTemplate, effect: 'read', headers: args.headers, responseMode: 'auto',
        query: Object.fromEntries(Object.entries(args.query ?? {}).map(([k, v]) => [k, String(v)])),
        ...(typeof args.body === 'string' ? { text: args.body } : { json: args.body }),
      }, { limits, beforeSend });
      if ([401, 403].includes(result.status)) return denied();
      if (!result.ok) return observation('http', binding, 'unavailable', '未能读取来源');
      return sample('http', binding + args.path, result.data, result.truncated);
    }));
    mcp.registerTool('observe_cli', { description: 'Run a pinned read operation. Supply a visible repo alias and full commit SHA together for a snapshot.',
      inputSchema: { binding: adapterId, operation: adapterId, args: z.array(z.string()),
        env: z.record(z.string(), z.string()).optional(), stdin: z.string().optional(), repoSlot: name.optional(),
        commitSha: commit.optional(), subpath: name.optional() } }, args => read(async () => {
      const c = await readConnection(args.binding, 'pinned-cli');
      if (!c || c.envelope.carrier !== 'pinned-cli') return denied();
      const op = c.envelope.operations.find(o => o.id === args.operation && o.effect === 'read');
      if (!op) return denied();
      const run = (cwdOverride?: string) => executePinnedCli(c, { operationId: op.id, resourceType: op.resourceType,
        resourceSlots: {}, effect: 'read', args: args.args, env: args.env, stdin: args.stdin, cwdOverride,
        responseMode: 'text', timeoutMs: cliTimeout(c, limits.timeoutMs) }, { beforeSend });
      let result;
      if (args.repoSlot || args.commitSha || args.subpath) {
        if (!op.allowRepoSnapshot || !args.repoSlot || !args.commitSha || !await canReadRepo(args.repoSlot, args.commitSha)) return denied();
        result = await withSnapshot(repos.get(args.repoSlot)!, args.commitSha, args.subpath, run);
      } else result = await run();
      const source = args.binding + ':' + op.id;
      if (!result.ok) return observation('pinned-cli', source, 'unavailable', '命令执行失败', { data: { exitCode: result.exitCode } });
      return sample('pinned-cli', source, { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }, result.truncated);
    }));
    mcp.registerTool('observe_sql', { description: 'Run one read-only SQL statement with optional positional parameters.',
      inputSchema: { binding: adapterId, sql: z.string().min(1),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional() } }, args => read(async () => {
      const c = await readConnection(args.binding, 'sql');
      if (!c) return denied();
      const result = await executeSqlRead(c, args, { limits });
      return sample('sql', args.binding, result.rows, result.truncated);
    }));
    mcp.registerTool('observe_ssh', { description: 'Run a registered read command on the default or an allowlisted host.',
      inputSchema: { binding: adapterId, operation: adapterId, targetHost: name.optional(), command: z.string().min(1).max(8192),
        stdin: z.string().optional() } }, args => read(async () => {
      const c = await readConnection(args.binding, 'ssh');
      if (!c || c.envelope.carrier !== 'ssh' || c.envelope.auth?.kind !== 'static-key') return denied();
      const op = c.envelope.operations.find(o => o.id === args.operation && o.effect === 'read');
      if (!op) return denied();
      const result = await new SshExchangeCarrier(c, secretStore).execute({ operationId: op.id, effect: 'read',
        resourceType: op.resourceType, targetHost: args.targetHost, targetId: args.targetHost ?? c.envelope.host,
        command: args.command, stdin: args.stdin, timeoutMs: limits.timeoutMs });
      const source = args.binding + ':' + op.id;
      if (result.exitCode !== 0) return observation('ssh', source, 'unavailable', '远端命令执行失败', { data: { exitCode: result.exitCode } });
      return sample('ssh', source, result);
    }));
    mcp.registerTool('observe_git_read', { description: 'Inspect the default repository or a visible repo alias at its pinned revision.',
      inputSchema: { operation: z.enum(['status', 'tree', 'log', 'file', 'diff']), path: name.optional(), repo: name.optional() } },
    args => read(async () => {
      const alias = args.repo ?? (!sources.git && cap.repos?.length === 1 ? cap.repos[0] : undefined);
      const ceiling = effectiveAudience(scope.audience, scope.audiencePolicyId);
      if (!ceiling) return denied();
      const source = alias === undefined ? sources.git : cap.repos?.includes(alias) && sources.repos?.[alias];
      if (!source) {
        // Only a caller cleared for the whole catalog can learn that an alias is absent.
        if (alias !== undefined && !visible('restricted', ceiling)) return denied();
        return observation('observe', 'git', 'unconfigured', '未配置对应仓库只读源');
      }
      if (!visible(source.level, ceiling)) return denied();
      const allowed = await canReadResource(scope, {
        resourceId: alias === undefined ? 'git:default' : 'git:' + alias,
        permissionDomain: scope.permissionDomain, classification: source.level,
      }, check);
      return allowed ? inspectGit(source.repo, args.operation, args.path ?? '', limits, source.ref) : denied();
    }));
    if (deliveryTools) mcp.registerTool('record_delivery_evidence', {
      description: 'Record one sourced engineering, runtime or business observation for this case. Only the executor records execution.',
      inputSchema: evidence,
    }, args => read(async () => {
      if (Object.values(args).some(value => typeof value === 'string' &&
          redactSecretsOnly(value, [raw, ...credentials]) !== value) || !await check()) return denied();
      return deliveryTools.recordEvidence(args);
    }));
    if (deliveryTools?.updatePlan) mcp.registerTool('update_delivery_plan', {
      description: 'Replace this case’s acceptance criteria and optionally revise its goal. This does not record evidence or authorize changes.',
      inputSchema: deliveryPlan,
    }, args => read(async () => {
      if ([args.goalSummary, ...args.acceptanceCriteria].some(value => value !== undefined &&
          redactSecretsOnly(value, [raw, ...credentials]) !== value) || !await check()) return denied();
      return deliveryTools.updatePlan!(args);
    }));
    if (deliveryTools?.getDelivery) mcp.registerTool('delivery_status', {
      description: 'Read this case’s goal, stage, change IDs and latest evidence by layer.', inputSchema: z.strictObject({}),
    }, () => read(() => deliveryTools.getDelivery!()));
    const validateWatch = async (args: WatchInput) => {
      const encoded = JSON.stringify(args);
      if ([raw, ...credentials].some(secret => encoded.includes(JSON.stringify(secret).slice(1, -1)))) return;
      if (args.kind === 'timer') return args;
      if (!args.adapterId) return;
      if (!sources.adapters && !connections.size) return args;
      const a = resolveAdapter(args.adapterId, args.resourceKey);
      if (!a || args.binding && args.binding !== a.adapter.meta.binding ||
          args.projectId !== undefined && a.callerProjects && !a.callerProjects.includes(String(args.projectId))) return;
      const allowed = await canReadResource(scope, {
        resourceId: a.key, permissionDomain: scope.permissionDomain, classification: effectiveLevel(a),
        ...(a.projectId && { projectId: a.projectId }),
      }, check);
      if (!allowed) return;
      // Live checks receive the validated adapter input, not the watch envelope.
      const sha = a.adapter.meta.input.sha;
      if (args.targetSha && (typeof sha === 'string' ? sha : sha?.type) === 'git-commit') {
        if (args.input?.sha !== undefined && args.input.sha !== args.targetSha) return;
        args.input = { ...args.input, sha: args.targetSha };
      }
      validateFieldMap(a.adapter.meta.input, args.input ?? {});
      return { ...args, binding: a.adapter.meta.binding, resourceKey: a.key };
    };
    if (watchTools) mcp.registerTool('register_watch', {
      description: 'Check live state first. If pending, resume this case asynchronously. End this turn without polling.',
      inputSchema: watch,
    }, args => read(async () => {
      const validated = await validateWatch(args);
      return validated && await check() ? watchTools.registerWatch(validated) : denied();
    }));
    if (watchTools?.registerWatches) mcp.registerTool('register_watches', {
      description: 'Check 2–16 watches together. Set a shared barrier to wake once on all or any. Omit it for independent watches.',
      inputSchema: z.strictObject({ watches: z.array(watch).min(2).max(16), barrier: barrier.optional() }),
    }, args => read(async () => {
      const shared = args.barrier ?? args.watches[0].barrier;
      const validated: WatchInput[] = [];
      for (const spec of args.watches) {
        const group = spec.barrier ?? args.barrier;
        if (group?.groupId !== shared?.groupId || group?.mode !== shared?.mode) throw Error('INVALID_FIELD');
        const item = await validateWatch(group ? { ...spec, barrier: group } : spec);
        if (!item) return denied();
        validated.push(item);
      }
      return await check() ? watchTools.registerWatches!(validated) : denied();
    }));
    if (watchTools?.listWatches) mcp.registerTool('list_watches', {
      description: 'List active watches for this case.', inputSchema: {},
    }, () => read(() => watchTools.listWatches!()));
    if (watchTools?.cancelWatch) mcp.registerTool('cancel_watch', {
      description: 'Cancel an active watch for this case.', inputSchema: { watchId: z.string().min(1).max(128) },
    }, args => read(() => {
      const encoded = JSON.stringify(args);
      if ([raw, ...credentials].some(secret => encoded.includes(secret))) return denied();
      return watchTools.cancelWatch!(args);
    }));
    if (tools) registerProposals(mcp, tools, limits, read);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return { ...server, capabilities, capabilitiesSummary, issue: (scope: Scope) => tokens.issue(Object.freeze(identity.parse(scope))) };
}
