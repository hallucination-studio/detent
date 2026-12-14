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
import { batchSchema, deriveExplorationGrant, digest, enforceInfoFlow, evaluateStandingAdmission,
  validateExactApproval, validateFamily, type EffectBatch, type ExactApproval, type GatewayOptions,
  type ProtectedEffectGateway, type ResourceOwnerContract } from '../../effects/src/index.js';
import { renderReceiptCard, type IndependentVerifier } from '../../verification/src/index.js';
import { signTurnToken, TurnBinding, verifyTurnToken, type TurnSecret } from './auth.js';
import { archiveLiquidArtifact, listLiquidPrecedentIndexes, materializePrecedentDir,
  releasePrecedents } from './liquid-archive.js';
import { workspaceFile } from './paths.js';
import type { RuntimeMode, SessionManager } from './sessions.js';

const path = z.string().min(1).max(2048);
const verify = z.strictObject({
  candidate_file_path: path.optional().describe('Workspace JSON file containing an EffectBatch with issueRef, resourceScope and items.'),
  batch: batchSchema.optional(),
});
const execute = z.strictObject({
  change_digest: z.string().regex(/^[a-f0-9]{64}$/), rationale: z.string().trim().min(1).max(4096),
  authorization_mode: z.enum(['T3-B', 'T3-A', 'B']).default('T3-B'),
  standing_rule_id: z.string().min(1).optional(), exploration_grant_id: z.string().min(1).optional(),
});
const reconcile = z.strictObject({ resource_scope: z.string().min(1) });
const archive = z.strictObject({
  script_path: path, summary: z.string().trim().min(1).max(8192), notes: z.string().max(8192),
  schema_signature: z.string().trim().min(1).optional(), key_invariants: z.array(z.string().min(1)).optional(),
});

export interface RuntimeMcpOptions {
  binding: TurnBinding;
  secret: TurnSecret;
  mode: RuntimeMode;
  sessions: SessionManager;
  userIntent: string;
  contract: ResourceOwnerContract;
  archiveRoot: string;
  allowedArtifactIds?: readonly string[];
  verifier: IndependentVerifier;
  gateway: ProtectedEffectGateway;
  clearinghouse: EffectClearinghouse;
  approve?: (request: { binding: TurnBinding; batch: EffectBatch; rationale: string }) =>
    ExactApproval | undefined | Promise<ExactApproval | undefined>;
  standing?: GatewayOptions['standing'];
  exploration?: GatewayOptions['exploration'];
  hasSeparateGrant?: GatewayOptions['hasSeparateGrant'];
  secrets?: readonly string[];
}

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
  const exceptions = receipt.exceptions.map(({ effectId, ...item }) => ({
    ...item, effectRef: digest(effectId).slice(0, 16),
  }));
  return { settled, expected, confirmed, pending, signedReceipts, exceptions, checkpointDigest };
}

// Each instance is scoped to a single signed turn, including its proposal cache.
export function createRuntimeMcpTools(options: RuntimeMcpOptions) {
  const { mode, secret, contract, archiveRoot, verifier, gateway, clearinghouse } = options;
  const binding = TurnBinding.parse(options.binding);
  const token = signTurnToken(binding, secret);
  let closed = false;
  function authenticate(value: string) {
    if (closed) throw Error('TURN_CLOSED');
    if (!isDeepStrictEqual(verifyTurnToken(value, secret), binding)) throw Error('TURN_BINDING_MISMATCH');
  }
  authenticate(token);
  const { resourceScope } = contract;
  const issueRef = '#' + binding.issueIid;
  enforceInfoFlow({ ...contract, issueAudienceMaxClassification: binding.audienceLevel });
  const { workspace } = options.sessions.open(binding, mode);
  const indexes = listLiquidPrecedentIndexes(archiveRoot, {
    audienceMaxClassification: binding.audienceLevel, allowedArtifactIds: options.allowedArtifactIds,
  });
  const target = join(workspace, 'precedents');
  if (mode === 'lab' && lstatSync(target, { throwIfNoEntry: false })) throw Error('PRECEDENTS_ALREADY_PRESENT');
  const precedents = mode === 'lab' && indexes.length
    ? materializePrecedentDir(archiveRoot, target, indexes.map(i => i.artifactId)) : null;
  function dispose() {
    if (closed) return;
    closed = true;
    if (precedents) releasePrecedents(precedents, indexes);
  }
  const trace: { tool: string; result: Record<string, unknown> }[] = [];
  const proposals = new Map<string, EffectBatch>();
  let evidence: { batch: EffectBatch; receipt: AggregateReceipt } | undefined;

  function preview(input: z.infer<typeof verify>) {
    if (!!input.candidate_file_path === !!input.batch) throw Error('SPECIFY_ONE_CANDIDATE');
    const batch = batchSchema.parse(input.candidate_file_path
      ? JSON.parse(workspaceFile(workspace, input.candidate_file_path)) : input.batch);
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
  async function request(input: z.infer<typeof execute>) {
    const batch = proposals.get(input.change_digest);
    if (!batch) throw Error('VERIFIED_CHANGE_REQUIRED');
    const grant = await authorize(input, batch);
    authenticate(token);
    clearinghouse.issueGrant(grant);
    proposals.delete(input.change_digest);
    const receipt = await gateway.executeGrant({ grantId: grant.grantId, batch });
    evidence = { batch, receipt };
    return { ...projection(receipt), change_digest: input.change_digest };
  }

  async function settle(input: z.infer<typeof reconcile>) {
    if (input.resource_scope !== resourceScope) throw Error('SCOPE_MISMATCH');
    const receipt = await gateway.reconcileScope(resourceScope);
    if (evidence) evidence.receipt = receipt;
    return { ...projection(receipt), checkpointSignature: receipt.checkpointSignature, sequence: receipt.sequence,
      receiptCardMarkdown: renderReceiptCard(receipt) };
  }

  function save(input: z.infer<typeof archive>) {
    if (!evidence) throw Error('RECEIPT_REQUIRED');
    return archiveLiquidArtifact({
      workspace, archiveRoot, issueRef, resourceScope, effectFamily: evidence.batch.items[0].family,
      classification: binding.audienceLevel, receiptDigest: evidence.receipt.signedReceipts.digest,
      scriptPath: input.script_path, summary: input.summary, notes: input.notes,
      schemaSignature: input.schema_signature, keyInvariants: input.key_invariants,
      secrets: [token, ...options.secrets ?? [], ...(typeof secret === 'string' ? [secret] :
        [Buffer.from(secret).toString('hex'), Buffer.from(secret).toString('base64url')])],
    });
  }

  function tools() {
    const server = new McpServer({ name: 'detent', version: '1.0.0' });
    function register<T extends z.ZodObject>(name: string, description: string, schema: T,
      run: (input: z.output<T>) => Record<string, unknown> | Promise<Record<string, unknown>>) {
      server.registerTool(name, { description, inputSchema: schema as z.ZodObject }, async (args: unknown) => {
        const protectedCall = name !== 'read_task_context';
        try {
          authenticate(token);
          if (protectedCall && mode !== 'lab') throw Error('READ_ONLY_TURN');
          if (protectedCall && busy) throw Error('TURN_BUSY');
          if (protectedCall) busy = true;
          let result;
          try { result = await run(schema.parse(args)); }
          finally { if (protectedCall) busy = false; }
          trace.push({ tool: name, result });
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (error) {
          const code = error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
            ? error.message : 'INVALID_INPUT_OR_FILE';
          trace.push({ tool: name, result: { error: code } });
          return { isError: true, content: [{ type: 'text' as const, text: code }] };
        }
      });
    }
    register('read_task_context', 'Bound task, workspace and compact indexes of authorized read-only precedents.',
      z.strictObject({}), () => ({ issue_ref: issueRef, user_intent: options.userIntent, resource_scope: resourceScope,
        trust_domain: binding.trustDomain, audience_level: binding.audienceLevel, workspace_dir: workspace,
        precedent_indexes: indexes, precedents_dir: precedents }));
    register('verify_effect', 'Independent preview of one candidate batch or workspace file.', verify, preview);
    register('request_grant_and_execute', 'Request protected execution of an independently verified change.', execute, request);
    register('reconcile_and_read_receipt', 'Reconcile target observations and return signed totals and itemized exceptions.',
      reconcile, settle);
    register('archive_liquid_artifact', 'Archive a temporary workspace program and evidence as an untrusted precedent.',
      archive, save);
    return server;
  }
  return { tools, trace, authenticate, binding, token, workspace, readonlyPaths: precedents ? [precedents] : [], dispose };
}

export async function startRuntimeMcpServer(options: RuntimeMcpOptions) {
  const { tools, trace, authenticate, binding, token, workspace, readonlyPaths, dispose } = createRuntimeMcpTools(options);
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
  http.listen(0, '127.0.0.1');
  try { await once(http, 'listening'); }
  catch (error) { dispose(); throw error; }
  const url = 'http://127.0.0.1:' + (http.address() as AddressInfo).port + '/mcp';
  const endpoint: RuntimeEndpoint = { url, binding, token, mode: options.mode, workspace, readonlyPaths };
  return {
    endpoint, trace, authenticated,
    close: async () => {
      const closed = once(http, 'close');
      http.close();
      http.closeAllConnections();
      try { await closed; } finally { dispose(); }
    },
  };
}
