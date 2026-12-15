import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { AggregateReceipt, EffectClearinghouse } from '../../clearinghouse/src/index.js';
import { batchSchema, deriveExplorationGrant, enforceInfoFlow, evaluateStandingAdmission,
  validateExactApproval, validateFamily, type EffectBatch, type ExactApproval, type GatewayOptions,
  type ProtectedEffectGateway, type ResourceOwnerContract } from '../../effects/src/index.js';
import type { MysqlClient } from '../../storage/src/index.js';
import { projectReceiptException, renderReceiptCard, type IndependentVerifier } from '../../verification/src/index.js';
import { signTurnToken, TurnBinding, verifyTurnToken, type TurnSecret } from './auth.js';
import { archiveLiquidArtifact, listLiquidPrecedentIndexes, materializePrecedentDir,
  releasePrecedents } from './liquid-archive.js';
import { workspaceFile } from './paths.js';
import { sessionKey, type ActiveSession, type RuntimeMode, type SessionPaths } from './sessions.js';
import { emitTiming, safeReasonCode } from './telemetry.js';

const path = z.string().min(1).max(2048);
// Advertise the full inline schema, but validate both sources in preview so SDK errors cannot echo batch fields.
const { $schema: _dialect, ...inlineBatch } = z.toJSONSchema(batchSchema, { io: 'input', target: 'draft-7' });
const verify = z.strictObject({
  candidate_file_path: path.optional().describe('Workspace path to one EffectBatch JSON file. When supplied, this is the only argument.'),
  batch: z.unknown().optional().meta(inlineBatch)
    .describe('One inline EffectBatch. Mutually exclusive with candidate_file_path.'),
}).meta({ minProperties: 1, maxProperties: 1 });
const execute = z.strictObject({
  change_digest: z.string().regex(/^[a-f0-9]{64}$/),
  rationale: z.string().trim().min(1).max(4096).describe('Why this frozen change is justified, including bounded loss and residual uncertainty.'),
  authorization_mode: z.enum(['T3-B', 'T3-A', 'B']).default('T3-B'),
  standing_rule_id: z.string().min(1).optional().describe('Server-issued standing rule ID for T3-A only.'),
  exploration_grant_id: z.string().min(1).optional().describe('Server-issued bounded exploration grant ID for B only.'),
});
const reconcile = z.strictObject({ resource_scope: z.string().min(1) });
const archive = z.strictObject({
  script_path: path.describe('Workspace path to the sanitized entry script that produced the settled change.'),
  summary: z.string().trim().min(1).max(8192).describe('Brief purpose for the compact index. Put explanations in notes.'),
  notes: z.string().max(8192).describe('Sanitized reproducibility evidence and detailed explanations outside the index.'),
  schema_signature: z.string().trim().min(1).optional().describe('Compact schema version or fingerprint.'),
  key_invariants: z.array(z.string().min(1)).optional().describe('Short invariant labels for the 2048-byte index. Put details in notes.'),
});

// Preserve the concrete service type for callers that supply it in a typed options literal.
type OptionalService<Key extends string, Service> = Record<Key, Service> | Partial<Record<Key, undefined>>;

interface ToolTiming {
  event: 'mcp_tool';
  timestamp: string;
  tool: string;
  durationMs: number;
  leaseCheckMs: number;
  reasonCode?: string;
}

// The provider selects audience-safe facts. None of these fields authorize an operation.
const factId = z.string().min(1).max(256);
const factTime = z.iso.datetime({ offset: true });
export const runtimeTaskFactsSchema = z.strictObject({
  units: z.array(z.strictObject({
    unitId: factId, unitKind: z.enum(['conversation', 'delivery']), title: z.string().max(512),
    status: z.enum(['working', 'waiting_approval', 'deploying', 'done', 'blocked']),
    impactSummary: z.string().max(4096), updatedAt: factTime,
  })).max(100).optional(),
  pendingApprovals: z.array(z.strictObject({
    unitId: factId, shortCode: z.string().regex(/^D-[A-F0-9]{8}$/), kind: factId, riskTier: factId,
    requiredRoles: z.array(factId).min(1).max(64), minApprovals: z.int().positive(), expiresAt: factTime,
  })).max(100).optional(),
  observations: z.array(z.strictObject({
    resourceScope: factId, summary: z.string().min(1).max(1024), observedAt: factTime,
  })).max(32).optional(),
});
export type RuntimeTaskFacts = z.infer<typeof runtimeTaskFactsSchema>;

export type RuntimeMcpOptions = {
  onTiming?: (timing: ToolTiming) => void;
  binding: TurnBinding;
  secret: TurnSecret;
  mode: RuntimeMode;
  session: SessionPaths & Partial<Pick<ActiveSession, 'verifyLease'>>;
  userIntent: string;
  taskFacts?: RuntimeTaskFacts;
  contract: ResourceOwnerContract;
  liquidArchive: MysqlClient;
  allowedArtifactIds?: readonly string[];
  listen?: { host?: string; port?: number; publicUrl?: string };
  approve?: (request: { binding: TurnBinding; batch: EffectBatch; rationale: string }) =>
    ExactApproval | undefined | Promise<ExactApproval | undefined>;
  standing?: GatewayOptions['standing'];
  exploration?: GatewayOptions['exploration'];
  hasSeparateGrant?: GatewayOptions['hasSeparateGrant'];
  secrets?: readonly string[];
} & OptionalService<'verifier', IndependentVerifier>
  & OptionalService<'gateway', ProtectedEffectGateway>
  & OptionalService<'clearinghouse', EffectClearinghouse>;

export interface RuntimeEndpoint {
  binding: TurnBinding;
  mode: RuntimeMode;
  url: string;
  token: string;
  workspace: string;
  readonlyPaths: string[];
}

function projection(receipt: AggregateReceipt) {
  const { settled, expected, confirmed, pending, signedReceipts, checkpointDigest } = receipt;
  const exceptions = receipt.exceptions.map(projectReceiptException);
  return { settled, expected, confirmed, pending, referencePolicy: 'OPAQUE_AUDIT_ONLY' as const,
    signedReceipts, exceptions, checkpointDigest, ...(receipt.coverage ? { coverage: receipt.coverage } : {}) };
}

// Each instance is scoped to a single signed turn, including its proposal cache.
export async function createRuntimeMcpTools(options: RuntimeMcpOptions) {
  const { mode, secret, contract, liquidArchive, verifier, gateway, clearinghouse } = options;
  const lab = mode === 'lab' && verifier && gateway && clearinghouse ? { verifier, gateway, clearinghouse } : undefined;
  if (mode === 'lab' && !lab) throw Error('LAB_DEPENDENCIES_REQUIRED');
  const binding = TurnBinding.parse(options.binding);
  const taskFacts = runtimeTaskFactsSchema.optional().parse(options.taskFacts);
  const token = signTurnToken(binding, secret);
  let closed = false;
  function authenticate(value: string) {
    if (closed) throw Error('TURN_CLOSED');
    if (!isDeepStrictEqual(verifyTurnToken(value, secret), binding)) throw Error('TURN_BINDING_MISMATCH');
  }
  async function checkLease() {
    const { session } = options;
    if (session.verifyLease && !await session.verifyLease())
      throw Error('SESSION_LEASE_LOST');
    authenticate(token);
  }
  authenticate(token);
  const { resourceScope } = contract;
  const issueRef = '#' + binding.issueIid;
  enforceInfoFlow({ ...contract, issueAudienceMaxClassification: binding.audienceLevel });
  const { workspace, sessionId } = options.session;
  if (options.session.mode !== mode) throw Error('TURN_MODE_MISMATCH');
  if (sessionId !== sessionKey(binding)) throw Error('TRUST_DOMAIN_ISOLATION_VIOLATION');
  const indexes = await listLiquidPrecedentIndexes(liquidArchive, {
    audienceMaxClassification: binding.audienceLevel, allowedArtifactIds: options.allowedArtifactIds,
  });
  const target = join(workspace, 'precedents');
  if (mode === 'lab' && lstatSync(target, { throwIfNoEntry: false })) throw Error('PRECEDENTS_ALREADY_PRESENT');
  const precedents = mode === 'lab' && indexes.length
    ? await materializePrecedentDir(liquidArchive, target, indexes.map(i => i.artifactId)) : null;
  function dispose() {
    if (closed) return;
    closed = true;
    if (precedents) releasePrecedents(precedents, indexes);
  }
  const trace: { tool: string; script_path?: string; result: Record<string, unknown> }[] = [];
  const timings: ToolTiming[] = [];
  const proposals = new Map<string, EffectBatch>();
  let evidence: { grantId: string; changeDigest: string; batch: EffectBatch; receipt: AggregateReceipt } | undefined;

  function preview(input: z.infer<typeof verify>, verifier: IndependentVerifier) {
    if (input.batch !== undefined && !input.batch) throw Error('INVALID_BATCH');
    if (!!input.candidate_file_path === !!input.batch) throw Error('SPECIFY_ONE_CANDIDATE');
    let candidate = input.batch;
    if (input.candidate_file_path) {
      const json = workspaceFile(workspace, input.candidate_file_path);
      try { candidate = JSON.parse(json); }
      catch { throw Error('INVALID_CANDIDATE_JSON'); }
    }
    const parsed = batchSchema.safeParse(candidate);
    if (!parsed.success) throw Error('INVALID_BATCH');
    const batch = parsed.data;
    if (batch.resourceScope !== resourceScope || batch.issueRef !== issueRef) throw Error('SCOPE_MISMATCH');
    for (const item of batch.items)
      validateFamily(item, contract, family => options.hasSeparateGrant?.(family, item) === true);
    const { changeDigest, authorizedTargetsDigest, ...report } = verifier.verify(batch);
    if (report.passed) proposals.set(changeDigest, batch);
    return { ...report, change_digest: changeDigest, authorized_targets_digest: authorizedTargetsDigest };
  }

  async function authorize(input: z.infer<typeof execute>, batch: EffectBatch) {
    const { standing_rule_id: ruleId, exploration_grant_id: grantId, authorization_mode: mode } = input;
    if ((mode === 'T3-A') !== !!ruleId || (mode === 'B') !== !!grantId) throw Error('INVALID_GRANT_REFERENCE');
    if (ruleId) {
      const current = options.standing?.(ruleId, structuredClone(batch));
      if (!current || current.rule.ruleId !== ruleId) throw Error('STANDING_DENIED');
      const decision = evaluateStandingAdmission(current.rule, current.evidence, batch);
      if (!decision.admitted) throw Error('STANDING_DENIED');
      return decision.grant;
    }
    if (grantId) {
      const current = options.exploration?.(grantId);
      if (!current || current.rule.grantId !== grantId) throw Error('EXPLORATION_DENIED');
      return deriveExplorationGrant(current.rule, batch, current.observation);
    }
    const approval = await options.approve?.(structuredClone({ binding, batch, rationale: input.rationale }));
    if (!approval) throw Error('APPROVAL_REQUIRED');
    return validateExactApproval(approval, batch);
  }

  let busy = false;
  async function request(input: z.infer<typeof execute>, { gateway, clearinghouse }: NonNullable<typeof lab>,
    verify: () => Promise<void>) {
    evidence = undefined;
    const batch = proposals.get(input.change_digest);
    if (!batch) throw Error('VERIFIED_CHANGE_REQUIRED');
    const grant = await authorize(input, batch);
    await verify();
    await clearinghouse.issueGrant(grant);
    proposals.delete(input.change_digest);
    const receipt = await gateway.executeGrant({ grantId: grant.grantId, batch });
    evidence = { grantId: grant.grantId, changeDigest: input.change_digest, batch, receipt };
    return { ...projection(receipt), receiptScope: 'grant' as const, change_digest: input.change_digest };
  }

  async function settle(input: z.infer<typeof reconcile>, gateway: ProtectedEffectGateway) {
    if (input.resource_scope !== resourceScope) throw Error('SCOPE_MISMATCH');
    const receipt = await gateway.reconcileScope(resourceScope, evidence?.grantId, evidence?.batch);
    if (evidence) evidence.receipt = receipt;
    const scope = evidence ? { receiptScope: 'grant' as const, change_digest: evidence.changeDigest }
      : { receiptScope: 'resource' as const };
    return { ...projection(receipt), ...scope, checkpointSignature: receipt.checkpointSignature, sequence: receipt.sequence,
      receiptCardMarkdown: renderReceiptCard(receipt) };
  }

  async function save(input: z.infer<typeof archive>) {
    if (!evidence) throw Error('RECEIPT_REQUIRED');
    if (!evidence.receipt.settled || evidence.receipt.pending !== 0) throw Error('SETTLED_RECEIPT_REQUIRED');
    return await archiveLiquidArtifact(liquidArchive, {
      workspace, issueRef, resourceScope, effectFamily: evidence.batch.items[0].family,
      classification: binding.audienceLevel, receiptDigest: evidence.receipt.signedReceipts.digest,
      scriptPath: input.script_path, summary: input.summary, notes: input.notes,
      schemaSignature: input.schema_signature, keyInvariants: input.key_invariants,
      secrets: [token, ...options.secrets ?? [], ...(typeof secret === 'string' ? [secret] :
        [Buffer.from(secret).toString('hex'), Buffer.from(secret).toString('base64url')])],
    });
  }

  function tools() {
    const server = new McpServer({ name: 'detent', version: '1.0.0' });
    const availableTools: string[] = [];
    function register<T extends z.ZodObject>(name: string, description: string, schema: T,
      run: (input: z.output<T>, verify: () => Promise<void>) => Record<string, unknown> | Promise<Record<string, unknown>>) {
      availableTools.push(name);
      server.registerTool(name, { description, inputSchema: schema as z.ZodObject }, async (args: unknown) => {
        const start = performance.now();
        const timing: ToolTiming = { event: 'mcp_tool', timestamp: new Date().toISOString(),
          tool: name, durationMs: 0, leaseCheckMs: 0 };
        async function verify() {
          const before = performance.now();
          try { await checkLease(); }
          finally { timing.leaseCheckMs += performance.now() - before; }
        }
        const protectedCall = name !== 'read_task_context';
        try {
          authenticate(token);
          if (protectedCall && mode !== 'lab') throw Error('READ_ONLY_TURN');
          if (protectedCall && busy) throw Error('TURN_BUSY');
          const input = schema.parse(args);
          if (protectedCall) busy = true;
          let result;
          try {
            if (protectedCall) await verify();
            result = await run(input, verify);
          } finally { if (protectedCall) busy = false; }
          const origin = name === 'archive_liquid_artifact' && typeof input.script_path === 'string'
            ? { script_path: input.script_path } : {};
          trace.push({ tool: name, ...origin, result });
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (error) {
          timing.reasonCode = safeReasonCode(error);
          const code = error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
            ? error.message : 'INVALID_INPUT_OR_FILE';
          trace.push({ tool: name, result: { error: code } });
          return { isError: true, content: [{ type: 'text' as const, text: code }] };
        } finally {
          timing.durationMs = performance.now() - start;
          timings.push(timing);
          emitTiming(timing, options.onTiming);
        }
      });
    }
    register('read_task_context', 'Read the authenticated task, mode, available tools, read-only task facts, resource scope, workspace and compact indexes of authorized precedents. Detent control operations are available only through MCP.',
      z.strictObject({}), () => ({ issue_ref: issueRef, user_intent: options.userIntent, resource_scope: resourceScope,
        mode, available_tools: availableTools, ...(taskFacts === undefined ? {} : { task_facts: taskFacts }),
        trust_domain: binding.trustDomain, audience_level: binding.audienceLevel, workspace_dir: workspace,
        precedent_indexes: indexes, precedents_dir: precedents }));
    if (lab) {
      register('verify_effect', 'Independently verify one candidate without applying it. Supply exactly one argument, candidate_file_path or batch. A passing result identifies a frozen change and grants no execution authority.',
        verify, input => preview(input, lab.verifier));
      register('request_grant_and_execute', 'Request protected execution of a verified change_digest under server-validated authorization. Returns confirmed counts, pending facts and itemized exceptions with opaque audit references.',
        execute, (input, verify) => request(input, lab, verify));
      register('reconcile_and_read_receipt', 'Reconcile pending effects against authoritative target observations. Returns signed totals and exception history. Settlement means no pending effects. Opaque references support audit correlation only.',
        reconcile, input => settle(input, lab.gateway));
      register('archive_liquid_artifact', 'Preserve the sanitized entry script and reproducibility evidence for a settled change as an untrusted liquid precedent. Required when a temporary program produced the change. Archival grants no execution authority.',
        archive, save);
    }
    return server;
  }
  return { tools, trace, timings, authenticate, binding, token, workspace, readonlyPaths: precedents ? [precedents] : [], dispose };
}

export async function startRuntimeMcpServer(options: RuntimeMcpOptions) {
  const { host, port, publicUrl } = z.strictObject({
    host: z.string().regex(/^\S+$/).default('127.0.0.1'),
    port: z.int().min(0).max(65535).default(0),
    publicUrl: z.url().optional(),
  }).parse(options.listen ?? {});
  const { tools, trace, timings, authenticate, binding, token, workspace, readonlyPaths, dispose } = await createRuntimeMcpTools(options);
  const authenticated: string[] = [];
  const http = createServer(async (req, res) => {
    if (req.url !== '/mcp') return void res.writeHead(404).end();
    const auth = req.headers.authorization;
    try {
      if (!auth?.startsWith('Bearer ')) throw Error('BEARER_REQUIRED');
      authenticate(auth.slice(7));
    } catch { return void res.writeHead(401).end(); }
    if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
    try {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        if ((size += chunk.length) > 2_500_000) return void res.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      authenticated.push(body.method);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const server = tools();
      res.once('close', () => { void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  try {
    http.listen(port, host);
    await once(http, 'listening');
  } catch (error) { dispose(); throw error; }
  const url = publicUrl ?? 'http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' +
    (http.address() as AddressInfo).port + '/mcp';
  const endpoint: RuntimeEndpoint = { url, binding, token, mode: options.mode, workspace, readonlyPaths };
  return {
    endpoint, trace, timings, authenticated,
    close: async () => {
      const closed = once(http, 'close');
      http.close();
      http.closeAllConnections();
      try { await closed; } finally { dispose(); }
    },
  };
}
