import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, isPlainJsonRecord, type InferValue, type ToolRunContext } from '@deepseek-ai/dsh-tools';

export const DETENT_GATEWAY_TOOL_NAMES = [
  'detent_services', 'detent_http', 'detent_git', 'detent_ssh', 'detent_sql', 'detent_cli', 'detent_proposal', 'detent_watch',
] as const;

export const COLLEAGUE_GATEWAY_TOOL_NAMES = [...DETENT_GATEWAY_TOOL_NAMES, 'enter_plan_mode'] as const;

type Json = InferValue<{ type: 'json' }>;
type Fields = Record<string, unknown>;
type Send = (path: string, method?: string, body?: unknown) => Promise<unknown>;

class Rejection extends Error {
  readonly result: Fields;
  constructor(result: Fields) {
    super('REQUEST_REJECTED');
    this.result = result;
  }
}

function requireInput(ok: unknown, error = 'INVALID_ARGUMENT'): asserts ok {
  if (!ok) throw new Rejection({ error });
}

const sensitive = /^(?:authorization|proxy-authorization|(?:set-)?cookie|(?:private|access|refresh)[-_]?token|password|(?:x-)?api[-_]?key|private[-_]?key|secret|token)$/i;

function safeOutput(value: unknown, token: string): Json {
  const scrub = (text: string) => text.replaceAll(token, '[redacted]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:glpat-|sk-)[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\bBearer\s+[\w.~+/-]+=*|[a-z][\w+.-]*:\/\/[^/\s@]+@/gi, '[redacted]');
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(item => safeOutput(item, token));
  requireInput(isPlainJsonRecord(value), 'GATEWAY_REQUEST_FAILED');
  const out: Record<string, Json> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    Object.defineProperty(out, scrub(key), {
      value: sensitive.test(key) ? '[redacted]' : safeOutput(field, token),
      enumerable: true, configurable: true, writable: true,
    });
  }
  return out;
}

async function gateway(signal: AbortSignal, operation: (send: Send) => Promise<unknown>): Promise<Json> {
  const base = URL.parse(process.env.DETENT_GATEWAY_URL ?? '');
  const token = process.env.DETENT_GATEWAY_TOKEN?.trim();
  if (!token || !base || !['http:', 'https:'].includes(base.protocol) ||
      base.username || base.password || base.search || base.hash) return { error: 'GATEWAY_UNCONFIGURED' };
  const send: Send = async (path, method = 'GET', body) => {
    const headers = { Authorization: 'Bearer ' + token, ...(body !== undefined && { 'Content-Type': 'application/json' }) };
    const response = await fetch(new URL(path, base), {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(660_000)]),
    });
    if (response.status >= 400 && response.status < 500) {
      const parsed: unknown = await response.json().catch(() => null);
      throw new Rejection({ status: response.status, ...(isPlainJsonRecord(parsed) ? parsed : { error: 'REQUEST_REJECTED' }) });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Rejection({ error: 'GATEWAY_REQUEST_FAILED' });
    }
    return response.json();
  };
  try {
    signal.throwIfAborted();
    return safeOutput(await operation(send), token);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    return error instanceof Rejection ? safeOutput(error.result, token) : { error: 'GATEWAY_REQUEST_FAILED' };
  }
}

function directory(path: unknown) {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  try { return statSync(path).isDirectory() ? realpathSync.native(path) : undefined; }
  catch { return undefined; }
}

function labPaths(filePath: string) {
  const context = process.env.DETENT_CONTEXT_FILE;
  requireInput(context && isAbsolute(context), 'LAB_PATH_UNAVAILABLE');
  let scope: { lab?: { workspace?: string; tmpDir?: string }; hub?: { path?: string }; repoSnapshots?: { path?: string }[] };
  try { scope = JSON.parse(readFileSync(context, 'utf8')); }
  catch { throw new Rejection({ error: 'LAB_PATH_UNAVAILABLE' }); }
  const workspace = directory(scope?.lab?.workspace);
  requireInput(workspace, 'LAB_PATH_UNAVAILABLE');
  const writable = [workspace, directory(scope.lab?.tmpDir)].filter(path => path !== undefined);
  const snapshots = Array.isArray(scope.repoSnapshots) ? scope.repoSnapshots.map(s => s?.path) : [];
  const readable = [...writable, ...[scope.hub?.path, ...snapshots].map(directory).filter(path => path !== undefined)];
  requireInput(filePath.trim() && !/[\0-\x1f\x7f]/.test(filePath) && !filePath.split(sep).includes('..'));
  return { path: isAbsolute(filePath) ? resolve(filePath) : resolve(workspace, filePath), writable, readable };
}

function inside(path: string, roots: string[]) {
  return roots.some(root => {
    const rel = relative(root, path);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  });
}

function checkTarget(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  requireInput(!stat || (!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1));
}

function resolveWritableOutputFile(filePath: string) {
  const { path, writable } = labPaths(filePath);
  checkTarget(path);
  let ancestor = dirname(path);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const resolved = resolve(realpathSync.native(ancestor), relative(ancestor, path));
  requireInput(inside(resolved, writable));
  checkTarget(resolved);
  return resolved;
}

function saveOutput(path: string, data: string, binary: boolean) {
  const buf = Buffer.from(data, binary ? 'base64' : 'utf8');
  requireInput(!binary || buf.toString('base64') === data, 'GATEWAY_REQUEST_FAILED');
  // The directory tree may have changed while the gateway was processing the request.
  requireInput(resolveWritableOutputFile(path) === path);
  mkdirSync(dirname(path), { recursive: true });
  const { writable } = labPaths(path);
  const parent = realpathSync.native(dirname(path));
  requireInput(parent === dirname(path) && (writable.includes(parent) || inside(parent, writable)));
  checkTarget(path);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.nlink === 1 && realpathSync.native(path) === path);
    ftruncateSync(fd);
    writeFileSync(fd, buf);
  } finally { closeSync(fd); }
  return { savedTo: path, bytes: buf.byteLength, sha256: createHash('sha256').update(buf).digest('hex') };
}

function resolveReadablePath(filePath: string) {
  const { path, readable } = labPaths(filePath);
  const resolved = realpathSync.native(path);
  requireInput(!lstatSync(path).isSymbolicLink() && inside(resolved, readable) &&
    ![path, resolved].some(p => p.split(sep).some(part => part.toLowerCase() === '.git')));
  return resolved;
}

const fileLimit = 4 * 1024 * 1024;
function readLocalFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.size <= fileLimit && realpathSync.native(path) === path);
    const buf = readFileSync(fd);
    requireInput(buf.length <= fileLimit);
    return { buf, mode: stat.mode & 0o111 ? '100755' : '100644' };
  } finally { closeSync(fd); }
}

function bundle(directory: string) {
  const files: { path: string; content: string; encoding: string; mode: string }[] = [];
  let total = 0;
  function visit(dir: string, prefix: string) {
    requireInput(realpathSync.native(dir) === dir && lstatSync(dir).isDirectory());
    const entries = readdirSync(dir);
    requireInput(entries.length);
    for (const name of entries) {
      const path = prefix + name;
      requireInput(path.length <= 512 && !/[\\\0-\x1f\x7f]/.test(path) && name.toLowerCase() !== '.git');
      const file = join(dir, name);
      const stat = lstatSync(file);
      if (stat.isDirectory()) { visit(file, path + '/'); continue; }
      requireInput(stat.isFile() && files.length < 256);
      const { buf, mode } = readLocalFile(file);
      total += buf.length;
      requireInput(total <= 16 * 1024 * 1024);
      const encoding = buf.includes(0) || !Buffer.from(buf.toString('utf8')).equals(buf) ? 'base64' : 'utf8';
      const content = buf.toString(encoding);
      requireInput(content.length <= fileLimit);
      files.push({ path, content, encoding, mode });
    }
  }
  visit(resolveReadablePath(directory), '');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function multipart(parts: { name: string; value?: string; filePath?: string; filename?: string; contentType?: string }[]) {
  requireInput(parts.length <= 16);
  return parts.map(({ filePath, ...part }) => {
    requireInput((filePath === undefined) !== (part.value === undefined));
    if (filePath === undefined) return part;
    const { buf } = readLocalFile(resolveReadablePath(filePath));
    return { ...part, filename: part.filename ?? basename(filePath), base64: buf.toString('base64') };
  });
}

function normalizeMaps(fields: Fields) {
  const result = { ...fields };
  for (const key of ['query', 'headers', 'env']) {
    const map = fields[key];
    if (map === undefined) continue;
    requireInput(isPlainJsonRecord(map));
    result[key] = Object.fromEntries(Object.entries(map).map(([name, value]) => {
      if (key === 'headers')
        requireInput(!/^(?:authorization|proxy-authorization|cookie|private-token|x-api-key)$/i.test(name.trim()), 'FORBIDDEN_HEADER');
      requireInput(['string', 'number', 'boolean'].includes(typeof value));
      return [name, String(value)];
    }));
  }
  return result;
}

function splitPathQuery(rawPath: string, query?: Json): { path: string; query?: Record<string, Json> } {
  const q = rawPath.indexOf('?');
  if (q < 0) {
    if (query === undefined) return { path: rawPath };
    requireInput(isPlainJsonRecord(query));
    return { path: rawPath, query };
  }
  const path = rawPath.slice(0, q);
  const merged: Record<string, Json> = {};
  for (const [k, v] of new URLSearchParams(rawPath.slice(q + 1))) merged[k] = v;
  if (query !== undefined) {
    requireInput(isPlainJsonRecord(query));
    Object.assign(merged, query);
  }
  return { path, ...(Object.keys(merged).length > 0 || query !== undefined ? { query: merged } : {}) };
}

function gated(result: Fields) {
  const { outcome, tier, proposal, receipt, autoApproved } = result;
  const p = isPlainJsonRecord(proposal) ? proposal : {};
  return { outcome, tier, status: 'gated',
    proposalId: p.id ?? result.proposalId ?? (isPlainJsonRecord(receipt) ? receipt.proposalId : undefined),
    ...(!!p.project && { project: p.project }), ...(!!p.environment && { environment: p.environment }),
    ...(!!p.resourceScope && { resourceScope: p.resourceScope }),
    ...(p.minApprovers !== undefined && { minApprovers: p.minApprovers }),
    ...(!receipt && { awaitingTurnExit: true }), autoApproved, receipt };
}

async function dispatch(send: Send, fields: Fields, meta?: Fields, outputFile?: string) {
  const request = normalizeMaps(fields);
  const cleanMeta = { ...meta };
  for (const key of ['precheck', 'reconcile']) {
    const spec = cleanMeta[key];
    if (isPlainJsonRecord(spec)) cleanMeta[key] = normalizeMaps(spec);
  }
  const path = outputFile === undefined ? undefined : resolveWritableOutputFile(outputFile);
  if (path) request.responseMode ??= 'base64';
  const result = await send('/v1/dispatch', 'POST', { request, meta: Object.keys(cleanMeta).length ? cleanMeta : undefined });
  requireInput(isPlainJsonRecord(result), 'GATEWAY_REQUEST_FAILED');
  if (result.outcome === 'gated') return gated(result);
  requireInput(result.outcome === 'executed' || result.outcome === 'denied', 'GATEWAY_REQUEST_FAILED');
  if (path && result.outcome === 'executed' && typeof result.status === 'number' &&
      result.status >= 200 && result.status < 300 && typeof result.data === 'string')
    result.data = saveOutput(path, result.data, request.responseMode === 'base64');
  return result;
}

const output = { schema: { type: 'json' as const },
  render: (_args: unknown, value: Json) => [{ type: 'text' as const, text: JSON.stringify(value) }] };
const string = { type: 'string' } as const;
const required = { ...string, required: true } as const;
const strings = { type: 'array', items: string } as const;
const map = { type: 'object', additionalProperties: true } as const;
const readOnly = { type: 'boolean', description: 'Set true for read-only SSH/HTTP/CLI inspection commands so eligible reads execute as AUTO. The gateway independently decides authorization.' } as const;
const metaSchema = { type: 'object', additionalProperties: false, properties: {
  summary: string,
  project: { ...string, description: 'Governance project name from context hub.projects (routes GATED proposals to project owners unless environment is set), not a numeric repo ID.' },
  environment: { ...string, description: 'Target governance environment from hub.projects.<name>.environments (routes GATED proposals to that environment\'s owners).' },
  targetScope: string, rollbackHint: string, idempotencyKey: string,
  precheck: { ...map, description: 'Pre-dispatch check (query via detent_services({ schema: "meta" })).' },
  reconcile: { ...map, description: 'Readback specification (query via detent_services({ schema: "meta" })).' },
} } as const;
const outputFile = { ...string, description: 'Save a successful download under lab.workspace or lab.tmpDir. Defaults responseMode to base64.' } as const;
const id = { oneOf: [string, { type: 'integer' }] } as const;
const watchSchema = { type: 'object', additionalProperties: false, properties: {
  kind: { ...required, enum: ['gitlab_pipeline', 'gitlab_mr', 'http_poll', 'timer'] },
  targetId: { ...required, description: 'MR IID ("2"), pipeline ID/ref/sha, poll label, or delay in seconds.' },
  serviceId: string, projectId: id, repo: id, targetKind: { ...string, enum: ['pipeline_id', 'ref', 'sha'] },
  targetSha: string, path: string, query: map, headers: map, statusPath: string, terminalStatuses: strings,
  expectedValue: { type: 'json' }, timeoutSeconds: { type: 'integer' },
  waitSeconds: { type: 'integer', description: 'Optional inline wait in seconds (0-15, default 0), ignored when pending proposals await turn exit.' },
  barrier: { type: 'object', additionalProperties: false, properties: {
    groupId: required, mode: { ...required, enum: ['all', 'any'] },
  } }, metadata: map,
} } as const;

function planMode(ctx: Context) {
  return (ctx as { get?(name: string): {
    get?(agent: unknown): { active: boolean; pending?: boolean };
    set(agent: unknown, active: boolean): unknown;
  } | undefined }).get?.('planMode');
}

function isPlanModeActive(ctx: Context, exec: ToolRunContext) {
  const state = exec.agent && planMode(ctx)?.get?.(exec.agent);
  return Boolean(state?.active || state?.pending === true);
}

const readOnlyDenial = { outcome: 'denied', tier: 'DENY', error: 'PLAN_MODE_READ_ONLY' } as const;

export const inject = ['tools'];
export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'detent_services', host: 'independent', output,
    description: 'Inspect session readMark (lastReadAt, pendingProposalIds, lastConfirmedProposalId), live contract JSON Schema (/v1/schema), or approved services.',
    parameters: {
      includeReadMark: { type: 'boolean', description: 'Include session read-mark and pending proposals (default true when schema is omitted).' },
      schema: { ...string, enum: ['governance', 'meta', 'watch', 'request'], description: 'Fetch live JSON Schema section for governance.yaml, meta, watch, or request.' },
    },
    isConcurrencySafe: () => true,
    execute({ includeReadMark, schema }, exec) {
      return gateway(exec.signal, async send => {
        if (schema !== undefined) {
          const all = await send('/v1/schema');
          requireInput(isPlainJsonRecord(all) && schema in all, 'GATEWAY_REQUEST_FAILED');
          return { schema: all[schema], ...(includeReadMark === true && { readMark: await send('/v1/read-mark') }) };
        }
        const services = await send('/v1/services');
        return { services, ...(includeReadMark !== false && { readMark: await send('/v1/read-mark') }) };
      });
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_http', host: 'independent', output,
    description: 'Send an HTTP request through an approved service. Use body or multipart. File paths are relative to lab.workspace.',
    parameters: {
      serviceId: required, method: { ...required, enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      path: { ...required, description: 'Start with /. Put parameters in query.' },
      query: map, headers: map, body: { type: 'json' }, contentType: string,
      multipart: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        name: required, value: string, filePath: string, filename: string, contentType: string,
      } } },
      responseMode: { ...string, enum: ['auto', 'json', 'text', 'tail', 'base64'] }, outputFile, readOnly, meta: metaSchema,
    },
    isConcurrencySafe: args => Boolean(args && typeof args === 'object' && (args.readOnly === true ||
      ['GET', 'HEAD'].includes(String(args.method ?? '').toUpperCase()))),
    async execute({ serviceId, method, path, query, headers, body, contentType, multipart: parts, responseMode, outputFile, readOnly, meta }, exec) {
      if ((method !== 'GET' && method !== 'HEAD' || readOnly === false || outputFile !== undefined) && isPlanModeActive(ctx, exec)) return readOnlyDenial;
      return gateway(exec.signal, send => {
        requireInput(path.startsWith('/') && (!parts || (body === undefined && contentType === undefined)));
        const split = splitPathQuery(path, query);
        return dispatch(send, { carrier: 'http', serviceId, method, path: split.path, query: split.query, headers, body, contentType,
          multipart: parts && multipart(parts), responseMode, readOnly }, meta, outputFile);
      });
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_git', host: 'independent', output,
    description: 'Dispatch a Git service action. Pass numeric repo projectId or full namespace/slug (from repoSnapshots). responseMode and outputFile apply only to api_get.',
    parameters: {
      serviceId: required, action: { ...required, enum: ['api_get', 'create_branch', 'push_files', 'open_mr', 'update_mr',
        'merge_mr', 'create_tag', 'create_release', 'trigger_pipeline', 'retry_pipeline', 'configure_webhook', 'create_project', 'delete_branch'] },
      params: { ...map, required: true, description: [
        'api_get {path ("/projects/42/..." under service apiPathPrefix, omit /api/v4), query?, repo?}',
        'create_branch {repo, branch, ref}',
        'push_files {repo, branch, baseSha, commitMessage, changes: [{path, content (string|null), encoding?, mode?}], force?}',
        'open_mr {repo, sourceBranch, targetBranch, title, description?}',
        'update_mr {repo, mrIid, title?, description?, stateEvent?}',
        'merge_mr {repo, mrIid, expectedSourceSha, expectedTargetSha?, squash?, removeSourceBranch?}',
        'create_tag {repo, tagName, ref, message?}', 'create_release {repo, tagName, name?, description?, ref?}',
        'trigger_pipeline {repo, ref, variables?}', 'retry_pipeline {repo, pipelineId, ref}',
        'configure_webhook {repo, url, events?}', 'create_project {name, path?, namespaceId?, defaultBranch?, visibility?}',
        'delete_branch {repo, branch}',
      ].join('\n') },
      responseMode: { ...string, enum: ['auto', 'json', 'text', 'base64'] }, outputFile, meta: metaSchema,
    },
    isConcurrencySafe: args => Boolean(args && typeof args === 'object' && args.action === 'api_get'),
    async execute({ serviceId, action, params, responseMode, outputFile, meta }, exec) {
      if ((action !== 'api_get' || outputFile !== undefined) && isPlanModeActive(ctx, exec)) return readOnlyDenial;
      return gateway(exec.signal, send => {
        requireInput(action === 'api_get' || (responseMode === undefined && outputFile === undefined && params.responseMode === undefined));
        requireInput(responseMode === undefined || params.responseMode === undefined);
        if (action === 'api_get' && typeof params.path === 'string') {
          const trimmed = params.path.trim();
          if (trimmed) {
            const normalized = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
            const split = splitPathQuery(normalized, params.query);
            params = { ...params, path: split.path, ...(split.query !== undefined ? { query: split.query } : {}) };
          }
        }
        return dispatch(send, { ...params, carrier: 'git', serviceId, action, responseMode: responseMode ?? params.responseMode }, meta, outputFile);
      });
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_ssh', host: 'independent', output,
    description: 'Run a command via an approved SSH service.',
    parameters: { serviceId: required, command: required, targetHost: string, assetId: string, account: string,
      mintParams: map, stdin: string, readOnly, meta: metaSchema },
    isConcurrencySafe: args => Boolean(args && typeof args === 'object' && args.readOnly === true),
    async execute({ serviceId, command, targetHost, assetId, account, mintParams, stdin, readOnly, meta }, exec) {
      if ((readOnly !== true || stdin !== undefined) && isPlanModeActive(ctx, exec)) return readOnlyDenial;
      return gateway(exec.signal, send => dispatch(send, {
        carrier: 'ssh', serviceId, command, targetHost, assetId, account, mintParams, stdin, readOnly,
      }, meta));
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_sql', host: 'independent', output,
    description: 'Run a read-only SQL query with optional positional parameters through an approved service.',
    parameters: { serviceId: required, sql: required,
      params: { type: 'array', items: { oneOf: [string, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] } } },
    isConcurrencySafe: () => true,
    execute({ serviceId, sql, params }, exec) {
      return gateway(exec.signal, send => dispatch(send, { carrier: 'sql', serviceId, sql, params }));
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_cli', host: 'independent', output,
    description: 'Invoke an approved CLI service with argv. bundleDir freezes a local directory of up to 256 files and 16 MiB.',
    parameters: { serviceId: required, args: { ...strings, required: true }, env: map, cwd: string, bundleDir: string,
      stdin: string, readOnly, meta: metaSchema },
    isConcurrencySafe: args => Boolean(args && typeof args === 'object' && args.readOnly === true),
    async execute({ serviceId, args, env, cwd, bundleDir, stdin, readOnly, meta }, exec) {
      if ((readOnly !== true || stdin !== undefined || Object.keys(env ?? {}).length) && isPlanModeActive(ctx, exec)) return readOnlyDenial;
      return gateway(exec.signal, send => dispatch(send, {
        carrier: 'cli', serviceId, args, env, cwd, stdin, readOnly, bundle: bundleDir === undefined ? undefined : bundle(bundleDir),
      }, meta));
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_proposal', host: 'independent', output,
    description: 'Inspect room proposals and receipts or cancel an unbound gated proposal from this turn. awaitingTurnExit: true means approval cards publish after this turn exits. Never poll status for a newly gated proposal in this turn. If project, environment or resourceScope is wrong, cancel and confirm cancellation before submitting a corrected call.',
    parameters: { action: { ...required, enum: ['list', 'status', 'cancel'] },
      proposalId: { ...string, description: 'Required for status and cancel. Case-insensitive D-XXXXXXXX.' } },
    isConcurrencySafe: args => Boolean(args && typeof args === 'object' && args.action !== 'cancel'),
    execute({ action, proposalId }, exec) {
      return gateway(exec.signal, send => {
        if (action === 'list') return send('/v1/receipts');
        requireInput(proposalId && /^D-[0-9A-F]{8}$/i.test(proposalId));
        const id = proposalId.toUpperCase();
        return action === 'cancel' ? send('/v1/cancel/' + id, 'POST') : send('/v1/receipt/' + id);
      });
    },
  }));
  ctx.tools.register(defineTool({
    name: 'detent_watch', host: 'independent', output,
    description: 'Add, list or cancel gitlab_mr, gitlab_pipeline, http_poll or timer watches. The add action combines watch and watches, checks live state once by default and returns terminal data if settled. Optional waitSeconds (0-15, default 0) is ignored when pending proposals await turn exit. Otherwise it registers { watchId } to wake and resume this session asynchronously after turn exit.',
    parameters: { action: { ...required, enum: ['add', 'list', 'cancel'] }, watch: watchSchema,
      watches: { type: 'array', items: watchSchema }, watchId: { ...string, description: 'Required for cancel.' } },
    isConcurrencySafe: args => Boolean(args && typeof args === 'object' && args.action === 'list'),
    execute({ action, watch, watches = [], watchId }, exec) {
      return gateway(exec.signal, send => {
        if (action === 'list') return send('/v1/watches');
        if (action === 'cancel') {
          requireInput(watchId && /^[\w.-]{1,128}$/.test(watchId) && watchId !== '.' && watchId !== '..');
          return send('/v1/watches/' + watchId, 'DELETE');
        }
        return send('/v1/watches', 'POST', { watches: (watch ? [watch, ...watches] : watches).map(normalizeMaps) });
      });
    },
  }));
  ctx.tools.register(defineTool({
    name: 'enter_plan_mode', host: 'independent',
    description: 'Enter read-only planning for a requested plan or a major decision. Submit the complete plan with exit_plan_mode.',
    parameters: { reason: { type: 'string', description: 'Why the implementation needs review first.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        status: required, planMode: { type: 'boolean', required: true },
      } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      const agent = exec.agent;
      const header = agent?.session?.header;
      if (!agent || (agent.options as { subagentDepth?: number })?.subagentDepth ||
          header?.delegationDepth || header?.origin === 'subagent') return { status: 'denied', planMode: false };
      const mode = planMode(ctx);
      if (!mode) return { status: 'error', planMode: false };
      if (process.env.DETENT_GATEWAY_URL !== undefined || process.env.DETENT_GATEWAY_TOKEN !== undefined) {
        const res = await gateway(exec.signal, send => send('/v1/plan-mode', 'POST', { active: true }));
        if (!isPlainJsonRecord(res) || 'status' in res || res.ok !== true || res.planMode !== true)
          return { status: 'error', planMode: false };
      }
      mode.set(agent, true);
      return { status: 'ok', planMode: true };
    },
  }));
}
