import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AccessResolver, hubAudienceNodes, type PrincipalIdentity, type ResourceDescriptor, type SessionScope } from './access.ts';
import { validateFieldMap, type OperationAdapterManifest } from './adapters/schema.ts';
import { inspectGit } from './connectors/git.ts';
import { HttpObserver, type HttpSource } from './connectors/http.ts';
import { bounds, classification, redactSecretsOnly, type Classification, observation, visible, type ObservationEnvelope } from './connectors/types.ts';
import type { ConnectionRegistry } from './exchange/envelope.ts';
import { AdapterObserver } from './exchange/observer.ts';
import { EphemeralSecretStore } from './exchange/secrets.ts';
import type { HubAudiencePolicy, HubPlanTemplate } from './hub.ts';
import { buildCompositeFromPlan } from './plan-template.ts';
import type { ProposalTools } from './proposals.ts';
import { changeLimit } from './seal.ts';
import { jsonBody, listen, Tokens } from './server.ts';

type RepoSource = { repo: string; level: Classification; ref?: string; remoteUrl?: string; readToken?: string };
export interface BoundReadAdapter {
  key: string; adapterId: string; projectId?: string; callerProjects?: readonly string[];
  manifest: OperationAdapterManifest; moduleSource?: string; resourceSlots: Record<string, unknown>; level: Classification;
}
export interface Sources {
  http?: HttpSource[];
  connections?: ConnectionRegistry;
  adapters?: readonly BoundReadAdapter[];
  plans?: readonly HubPlanTemplate[];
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
  mcp.registerTool('prepare', { description: 'Propose one operation or composite with 2–6 ordered {operation, candidate} steps and optional businessKey. No execution.',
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
const watch = z.strictObject({
  kind: z.enum(['adapter', 'timer']), adapterId: adapterId.optional(), binding: adapterId.optional(), resourceKey,
  projectId: z.union([z.int().positive(), adapterId]).optional(), input, expected: input,
  targetId: z.string().min(1).max(256), targetSha: z.string().min(1).max(64).optional(),
  timeoutSeconds: z.int().positive().max(2592000).optional(),
});
export interface WatchTools { registerWatch(input: z.infer<typeof watch>): Promise<ObservationEnvelope> }

export async function createObserve(sources: Sources, eligible: (scope: Scope) => Promise<boolean>, tools?: ProposalTools,
  watchTools?: WatchTools) {
  const limits = bounds.parse(sources.limits ?? {});
  const largeChanges = tools?.operations.some(item => item.kind === 'git' || item.kind === 'adapter');
  const tokens = new Tokens<Scope>();
  const calls = new Map<string, { recent: number[]; expiresAt: number }>();
  const monitors = new Map<string, HttpObserver>();
  const observers = new Map<string, AdapterObserver>();
  const connections: ConnectionRegistry = sources.connections ?? new Map();
  const credentials = [sources.git?.readToken, ...Object.values(sources.repos ?? {}).map(r => r.readToken),
    ...sources.http?.map(s => s.readToken) ?? [], ...[...connections.values()].flatMap(c => [...c.allSecrets, ...Object.values(c.secrets)])]
    .filter((v): v is string => !!v);
  const adapters = sources.adapters ?? [];
  const plans = sources.plans ?? [];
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
    const levels = [a.level, a.manifest.level ?? a.level, connections.get(a.manifest.binding)?.envelope.level ?? a.level];
    return classification.options.findLast(l => levels.includes(l)) ?? a.level;
  };
  const visibleAdapters = (audience: Classification, audiencePolicyId?: string) => {
    const ceiling = effectiveAudience(audience, audiencePolicyId);
    if (!ceiling) return [];
    return adapters.filter(a => a.manifest.effect !== 'write' &&
      visible(a.level, ceiling) && visible(a.manifest.level ?? a.level, ceiling) &&
      visible(connections.get(a.manifest.binding)?.envelope.level ?? a.level, ceiling));
  };
  const visiblePlans = (audience: Classification, audiencePolicyId?: string) => {
    const ceiling = effectiveAudience(audience, audiencePolicyId);
    if (!ceiling) return [];
    return plans.filter(p => !p.level || visible(p.level, ceiling));
  };
  const capabilities = (audience: Classification, audiencePolicyId?: string) => {
    const ceiling = effectiveAudience(audience, audiencePolicyId);
    if (!ceiling) {
      return { http: [], adapters: [], git: false, ...(tools && { operations: [] }), limits };
    }
    const repos = Object.entries(sources.repos ?? {}).filter(([, s]) => visible(s.level, ceiling)).map(([k]) => k).sort();
    const shownPlans = visiblePlans(audience, audiencePolicyId);
    return {
      http: (sources.http ?? []).filter(s => visible(s.level, ceiling)).map(({ name, paths, allowedParams, maxStalenessSeconds }) =>
        ({ name, paths, maxStalenessSeconds, ...(allowedParams?.length ? { allowedParams } : {}) })),
      adapters: visibleAdapters(audience, audiencePolicyId).map(({ adapterId, key: resourceKey, manifest: m }) =>
        ({ adapterId, resourceKey, binding: m.binding, resourceType: m.resourceType, description: m.description, input: m.input,
          maxStalenessSeconds: m.freshness?.maxStalenessSeconds ?? 120 })),
      git: !!sources.git && visible(sources.git.level, ceiling),
      ...(repos.length ? { repos } : {}),
      ...(shownPlans.length ? { plans: shownPlans.map(({ id, description, params, steps, level, businessKey }) => ({
        id, ...(description && { description }), ...(params && { params }),
        stepCount: steps.length, ...(level && { level }), ...(businessKey && { businessKey }),
      })) } : {}),
      ...(watchTools ? { watch: true } : {}),
      ...(tools && { operations: tools.operations }),
      limits,
    };
  };
  const server = await listen(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(405).end(); return; }
    const header = req.headers.authorization ?? '';
    const raw = header.startsWith('Bearer ') ? header.slice(7) : '';
    const scope = tokens.get(raw);
    if (!scope) { res.writeHead(403).end(); return; }
    const key = JSON.stringify([scope.sessionId, scope.speakerId, scope.permissionDomain, scope.audience]);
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
    const cap = capabilities(scope.audience, scope.audiencePolicyId);
    const http = monitors.get(key) ?? new HttpObserver(sources.http ?? [], limits);
    monitors.set(key, http);
    const mcp = new McpServer({ name: 'observe', version: '1' });
    const check = async () => tokens.get(raw) === scope && await eligible(scope) && tokens.get(raw) === scope;
    const denied = () => observation('observe', 'scope', 'unauthorized', '当前身份或受众不可见');
    const read = async (fn: () => ObservationEnvelope | Promise<ObservationEnvelope>) => {
      const value = await check() ? await Promise.resolve().then(fn).catch(() =>
        observation('observe', 'scope', 'unavailable', '无法核实请求或目标')) : denied();
      const secrets = [raw, ...credentials];
      const content = JSON.stringify(await check() ? value : denied(), (_, field) =>
        typeof field === 'string' ? redactSecretsOnly(field, secrets) : field);
      return { content: [{ type: 'text' as const, text: content }] };
    };
    const describe = () => observation('observe', 'capabilities', 'ok', '登记范围，实际可用性待验证', { data: cap });
    const name = z.string().min(1).max(256);
    mcp.registerTool('observe_capabilities', { description: 'Discover authorized read-only sources and bounds.', inputSchema: {} },
      () => read(describe));
    mcp.registerResource('capabilities', 'detent://observe/capabilities', {}, async uri => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: (await read(describe)).content[0].text }],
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
      const observer = observers.get(key) ?? new AdapterObserver({ connections, limits, extraSecrets: credentials,
        secrets: sources.secrets ?? new EphemeralSecretStore() });
      observers.set(key, observer);
      const env = await observer.read({ ...a.manifest, level: a.level }, a.moduleSource, a.resourceSlots, args.input ?? {},
        scope.audience, { extraSecrets: [raw] });
      const ttl = a.manifest.freshness?.maxStalenessSeconds ?? 120;
      return { ...env, maxStalenessSeconds: ttl } as ObservationEnvelope;
    }));
    mcp.registerTool('observe_http', { description: 'Read a registered HTTP path. Check freshness and coverage.',
      inputSchema: { source: name, path: name, method: z.enum(['GET', 'HEAD']).optional(),
        query: z.record(z.string(), z.union([z.string(), z.number()])).optional() } },
    args => read(async () => {
      const src = (sources.http ?? []).find(s => s.name === args.source);
      const ceiling = effectiveAudience(scope.audience, scope.audiencePolicyId);
      if (!src || !ceiling) return denied();
      const allowed = await canReadResource(scope, {
        resourceId: 'http:' + src.name, permissionDomain: scope.permissionDomain, classification: src.level,
      }, check);
      if (!allowed) return denied();
      const env = await http.read(args.source, args.path, ceiling, args.method, args.query);
      return { ...env, maxStalenessSeconds: src.maxStalenessSeconds } as ObservationEnvelope;
    }));
    mcp.registerTool('observe_git_read', { description: 'Inspect the default repository or a visible repo alias at its pinned revision.',
      inputSchema: { operation: z.enum(['status', 'tree', 'log', 'file', 'diff']), path: name.optional(), repo: name.optional() } },
    args => read(async () => {
      const alias = args.repo ?? (!sources.git && cap.repos?.length === 1 ? cap.repos[0] : undefined);
      const source = alias === undefined ? sources.git : cap.repos?.includes(alias) && sources.repos?.[alias];
      const ceiling = effectiveAudience(scope.audience, scope.audiencePolicyId);
      if (!source || !ceiling || !visible(source.level, ceiling)) return denied();
      const allowed = await canReadResource(scope, {
        resourceId: alias === undefined ? 'git:default' : 'git:' + alias,
        permissionDomain: scope.permissionDomain, classification: source.level,
      }, check);
      return allowed ? inspectGit(source.repo, args.operation, args.path ?? '', limits, source.ref) : denied();
    }));
    if (plans.length) {
      const planIdSchema = z.string().min(1).max(80);
      mcp.registerTool('observe_plan', { description: 'Inspect a visible declarative plan template.',
        inputSchema: { planId: planIdSchema } }, args => read(async () => {
        const ceiling = effectiveAudience(scope.audience, scope.audiencePolicyId);
        const template = visiblePlans(scope.audience, scope.audiencePolicyId).find(p => p.id === args.planId);
        if (!ceiling || !template) return denied();
        const allowed = await canReadResource(scope, {
          resourceId: 'plan:' + template.id, permissionDomain: scope.permissionDomain,
          classification: template.level ?? ceiling,
        }, check);
        if (!allowed) return denied();
        return observation('observe', 'plan', 'ok', '已登记的声明式计划模板，未取得执行权', { data: template });
      }));
      if (tools) mcp.registerTool('prepare_plan', { description: 'Instantiate a visible declarative plan template with validated parameters and propose it. No execution.',
        inputSchema: { planId: planIdSchema, vars: z.record(z.string(), z.unknown()).default({}) } }, args => read(async () => {
        const encoded = JSON.stringify(args.vars);
        if ([raw, ...credentials].some(secret => encoded.includes(secret))) return denied();
        const ceiling = effectiveAudience(scope.audience, scope.audiencePolicyId);
        const template = visiblePlans(scope.audience, scope.audiencePolicyId).find(p => p.id === args.planId);
        if (!ceiling || !template) return denied();
        const allowed = await canReadResource(scope, {
          resourceId: 'plan:' + template.id, permissionDomain: scope.permissionDomain,
          classification: template.level ?? ceiling,
        }, check);
        if (!allowed) return denied();
        const instantiated = buildCompositeFromPlan(template, args.vars);
        if (instantiated.steps.length === 1) {
          const [only] = instantiated.steps;
          return tools.prepare(only.operation, only.candidate);
        }
        return tools.prepare('composite', {
          steps: instantiated.steps,
          ...(instantiated.businessKey && { businessKey: instantiated.businessKey }),
        });
      }));
    }
    if (watchTools) mcp.registerTool('register_watch', {
      description: 'Check live state first. If pending, resume this case asynchronously. End this turn without polling.',
      inputSchema: watch.shape,
    }, args => read(async () => {
      const encoded = JSON.stringify(args);
      if ([raw, ...credentials].some(secret => encoded.includes(secret))) return denied();
      if (args.kind === 'timer') return watchTools.registerWatch(args);
      if (!args.adapterId) return denied();
      if (!sources.adapters && !connections.size) return watchTools.registerWatch(args);
      const a = resolveAdapter(args.adapterId, args.resourceKey);
      if (!a || args.binding && args.binding !== a.manifest.binding ||
          args.projectId !== undefined && a.callerProjects && !a.callerProjects.includes(String(args.projectId))) return denied();
      const allowed = await canReadResource(scope, {
        resourceId: a.key, permissionDomain: scope.permissionDomain, classification: effectiveLevel(a),
        ...(a.projectId && { projectId: a.projectId }),
      }, check);
      if (!allowed) return denied();
      validateFieldMap(a.manifest.input, args.input ?? {});
      return watchTools.registerWatch({ ...args, binding: a.manifest.binding, resourceKey: a.key });
    }));
    if (tools) registerProposals(mcp, tools, limits, read);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return { ...server, capabilities, issue: (scope: Scope) => tokens.issue(Object.freeze(identity.parse(scope))) };
}
