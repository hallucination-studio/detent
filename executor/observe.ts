import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { redactOutbound, type Classification } from '../gitlab/src/index.ts';
import { inspectGit } from './connectors/git.ts';
import { HttpObserver, type HttpSource } from './connectors/http.ts';
import { JumpServer, type JumpServerConfig } from './connectors/jumpserver.ts';
import { bounds, classification, observation, visible, type ObservationEnvelope } from './connectors/types.ts';
import { jsonBody, listen, Tokens } from './server.ts';
import type { ProposalTools } from './proposals.ts';

export interface Sources {
  http?: HttpSource[];
  jumpserver?: JumpServerConfig & { level: Classification };
  git?: { repo: string; level: Classification; ref?: string; remoteUrl?: string; readToken?: string };
  limits?: z.input<typeof bounds>;
}

const identity = z.object({ sessionId: z.string().min(1), speakerId: z.string().min(1),
  permissionDomain: z.string().min(1), audience: classification, expiresAt: z.int().positive() });
export type Scope = z.infer<typeof identity>;

export function registerProposals(mcp: McpServer, tools: ProposalTools, limits: z.output<typeof bounds>,
  read: (fn: () => Promise<ObservationEnvelope>) => Promise<{ content: { type: 'text'; text: string }[] }>) {
  const name = z.string().min(1).max(256);
  mcp.registerTool('prepare', { description: 'Propose a registered operation. No approval or execution.',
    inputSchema: { operation: name, candidate: z.record(z.string(), z.unknown()) } },
  args => read(() => tools.prepare(args.operation, args.candidate)));
  mcp.registerTool('receipt_status', { description: 'Read execution and independent delivery status.',
    inputSchema: { id: z.string().regex(/^D-[A-F0-9]{8}$/) } }, args => read(() => tools.status(args.id)));
  for (const kind of ['db', 'deploy'] as const) if (tools.operations.some(op => op.kind === kind))
    mcp.registerTool('observe_' + kind, { description: 'Read a registered snapshot.', inputSchema: { operation: name } },
      args => read(() => tools.read(kind, args.operation, limits)));
}

export async function createObserve(sources: Sources, eligible: (scope: Scope) => Promise<boolean>, tools?: ProposalTools) {
  const limits = bounds.parse(sources.limits ?? {});
  const tokens = new Tokens<Scope>();
  const calls = new Map<string, { recent: number[]; expiresAt: number }>();
  const jump = new JumpServer(sources.jumpserver ?? {}, limits);
  const monitors = new Map<string, HttpObserver>();
  const capabilities = (audience: Classification) => ({
    http: (sources.http ?? []).filter(s => visible(s.level, audience)).map(({ name, paths, allowedParams }) =>
      ({ name, paths, ...(allowedParams?.length ? { allowedParams } : {}) })),
    git: !!sources.git && visible(sources.git.level, audience),
    jumpserver: !sources.jumpserver || visible(sources.jumpserver.level, audience),
    ...(tools && { operations: tools.operations }),
    limits,
  });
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
    }
    const previous = calls.get(key);
    const recent = (previous?.recent ?? []).filter(at => at > now - 60_000);
    if (recent.length >= limits.maxRequestsPerMinute) { res.writeHead(429).end(); return; }
    calls.set(key, { recent: [...recent, now], expiresAt: Math.max(scope.expiresAt, previous?.expiresAt ?? 0) });
    if (!await eligible(scope)) { res.writeHead(403).end(); return; }
    const body = await jsonBody(req, 65536);
    if (Array.isArray(body) || tokens.get(raw) !== scope) { res.writeHead(400).end(); return; }
    const cap = capabilities(scope.audience);
    const http = monitors.get(key) ?? new HttpObserver(sources.http ?? [], limits);
    monitors.set(key, http);
    const mcp = new McpServer({ name: 'observe', version: '1' });
    const check = async () => tokens.get(raw) === scope && await eligible(scope) && tokens.get(raw) === scope;
    const denied = () => observation('observe', 'scope', 'unauthorized', '当前身份或受众不可见');
    const read = async (fn: () => ObservationEnvelope | Promise<ObservationEnvelope>) => {
      const value = await check() ? await Promise.resolve().then(fn).catch(() =>
        observation('observe', 'scope', 'unavailable', '无法核实请求或目标')) : denied();
      const secrets = [raw, sources.git?.readToken, sources.jumpserver?.readToken, ...sources.http?.map(s => s.readToken) ?? []]
        .filter((v): v is string => !!v);
      const content = JSON.stringify(await check() ? value : denied(), (_, field) =>
        typeof field === 'string' ? redactOutbound(field, secrets, value.source === 'capabilities') : field);
      return { content: [{ type: 'text' as const, text: content }] };
    };
    const describe = () => observation('observe', 'capabilities', 'ok', '登记范围，实际可用性待验证', { data: cap });
    const name = z.string().min(1).max(256);
    mcp.registerTool('observe_capabilities', { description: 'Discover authorized read-only sources and bounds.', inputSchema: {} },
      () => read(describe));
    mcp.registerResource('capabilities', 'detent://observe/capabilities', {}, async uri => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: (await read(describe)).content[0].text }],
    }));
    mcp.registerTool('observe_jumpserver_assets', { description: 'List readable asset IDs and operations.', inputSchema: {} },
      () => read(() => cap.jumpserver ? jump.listAssets() : denied()));
    mcp.registerTool('observe_jumpserver_read', { description: 'Read one asset with an exact authorized operation.',
      inputSchema: { asset: name, command: name } },
    args => read(() => cap.jumpserver ? jump.inspectAsset(args.asset, args.command) : denied()));
    mcp.registerTool('observe_http', { description: 'Read a registered HTTP path. Check freshness and coverage.',
      inputSchema: { source: name, path: name, method: z.enum(['GET', 'HEAD']).optional(),
        query: z.record(z.string(), z.union([z.string(), z.number()])).optional() } },
    args => read(() => http.read(args.source, args.path, scope.audience, args.method, args.query)));
    mcp.registerTool('observe_git_read', { description: 'Inspect the authorized repository at HEAD.',
      inputSchema: { operation: z.enum(['status', 'tree', 'log', 'file', 'diff']), path: name.optional() } },
    args => read(() => cap.git ? inspectGit(sources.git!.repo, args.operation, args.path ?? '', limits, sources.git!.ref) : denied()));
    if (tools) registerProposals(mcp, tools, limits, read);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return { ...server, capabilities, issue: (scope: Scope) => tokens.issue(Object.freeze(identity.parse(scope))) };
}
