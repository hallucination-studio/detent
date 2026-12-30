import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, isPlainJsonRecord, type InferValue, type InferArgs, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools';

export const DETENT_GATEWAY_TOOL_NAMES = [
  'detent_services', 'detent_http', 'detent_git', 'detent_ssh', 'detent_sql', 'detent_cli', 'detent_proposal', 'detent_watch',
] as const;

export const COLLEAGUE_GATEWAY_TOOL_NAMES = [...DETENT_GATEWAY_TOOL_NAMES, 'enter_plan_mode'] as const;

type Json = InferValue<{ type: 'json' }>;
type Fields = Record<string, unknown>;
type Send = (path: string, method?: string, body?: unknown) => Promise<unknown>;

class Rejection extends Error {
  constructor(readonly result: Fields) { super('REQUEST_REJECTED'); }
}
const failed = 'GATEWAY_REQUEST_FAILED';
function check(ok: unknown, error = 'INVALID_ARGUMENT'): asserts ok {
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
  check(isPlainJsonRecord(value), failed);
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
    .map(([k, v]) => [scrub(k), sensitive.test(k) ? '[redacted]' : safeOutput(v, token)]));
}

async function gateway(signal: AbortSignal, operation: (send: Send) => Promise<unknown>): Promise<Json> {
  const base = URL.parse(process.env.DETENT_GATEWAY_URL ?? ''), token = process.env.DETENT_GATEWAY_TOKEN?.trim();
  if (!token || !base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    return { error: 'GATEWAY_UNCONFIGURED' };
  const send: Send = async (path, method = 'GET', body) => {
    const response = await fetch(new URL(path, base), {
      method, redirect: 'error', body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(660_000)]),
      headers: { Authorization: 'Bearer ' + token, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    });
    if (response.ok) return response.json();
    const { status } = response;
    if (status >= 400 && status < 500) {
      const data: unknown = await response.json().catch(() => null);
      throw new Rejection({ status, ...(isPlainJsonRecord(data) ? data : { error: 'REQUEST_REJECTED' }) });
    }
    await response.body?.cancel();
    throw new Rejection({ error: failed });
  };
  try {
    signal.throwIfAborted();
    return safeOutput(await operation(send), token);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    return error instanceof Rejection ? safeOutput(error.result, token) : { error: failed };
  }
}

function directory(path: unknown) {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  try { return statSync(path).isDirectory() ? realpathSync.native(path) : undefined; }
  catch { return undefined; }
}

function labPaths(filePath: string) {
  const missing = 'LAB_PATH_UNAVAILABLE', context = process.env.DETENT_CONTEXT_FILE;
  check(context && isAbsolute(context), missing);
  let scope: { lab?: { workspace?: string; tmpDir?: string }; hub?: { path?: string }; repoSnapshots?: { path?: string }[] };
  try { scope = JSON.parse(readFileSync(context, 'utf8')); }
  catch { throw new Rejection({ error: missing }); }
  const workspace = directory(scope?.lab?.workspace);
  check(workspace, missing);
  check(filePath.trim() && !/[\0-\x1f\x7f]/.test(filePath) && !filePath.split(sep).includes('..'));
  const snapshots = Array.isArray(scope.repoSnapshots) ? scope.repoSnapshots.map(s => s?.path) : [];
  const writable = [workspace, directory(scope.lab?.tmpDir)].filter(path => path !== undefined);
  const readable = [...writable, ...[scope.hub?.path, ...snapshots].map(directory).filter(path => path !== undefined)];
  return { path: resolve(workspace, filePath), writable, readable };
}
function inside(path: string, roots: string[]) {
  return roots.some(root => {
    const rel = relative(root, path);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  });
}

function checkTarget(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  check(!stat || (!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1));
}

function outputPath(filePath: string) {
  const { path, writable } = labPaths(filePath);
  checkTarget(path);
  let ancestor = dirname(path);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const resolved = resolve(realpathSync.native(ancestor), relative(ancestor, path));
  check(inside(resolved, writable));
  checkTarget(resolved);
  return resolved;
}

const fileLimit = 4 * 1024 * 1024;
function withFile<T>(path: string, flags: number, use: (fd: number, stat: import('node:fs').Stats) => T) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && realpathSync.native(path) === path);
    return use(fd, stat);
  } finally { closeSync(fd); }
}
function readLocalFile(path: string) {
  return withFile(path, constants.O_RDONLY, (fd, stat) => {
    check(stat.size <= fileLimit);
    const buf = readFileSync(fd);
    check(buf.length <= fileLimit);
    return { buf, mode: stat.mode & 0o111 ? '100755' : '100644' };
  });
}
function saveOutput(path: string, data: string, binary: boolean) {
  const buf = Buffer.from(data, binary ? 'base64' : 'utf8');
  check(!binary || buf.toString('base64') === data, failed);
  // The directory tree may have changed while the gateway was processing the request.
  check(outputPath(path) === path);
  mkdirSync(dirname(path), { recursive: true });
  const { writable } = labPaths(path);
  const parent = realpathSync.native(dirname(path));
  check(parent === dirname(path) && (writable.includes(parent) || inside(parent, writable)));
  checkTarget(path);
  withFile(path, constants.O_WRONLY | constants.O_CREAT, (fd, stat) => {
    check(stat.nlink === 1);
    ftruncateSync(fd);
    writeFileSync(fd, buf);
  });
  return { savedTo: path, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
}
function resolveReadablePath(filePath: string) {
  const { path, readable } = labPaths(filePath);
  const resolved = realpathSync.native(path);
  check(!lstatSync(path).isSymbolicLink() && inside(resolved, readable) &&
    ![path, resolved].some(p => p.split(sep).some(part => part.toLowerCase() === '.git')));
  return resolved;
}

function bundle(directory: string) {
  const files: { path: string; content: string; encoding: string; mode: string }[] = [];
  let total = 0;
  function visit(dir: string, prefix: string) {
    check(realpathSync.native(dir) === dir && lstatSync(dir).isDirectory());
    const entries = readdirSync(dir);
    check(entries.length);
    for (const name of entries) {
      const path = prefix + name;
      check(path.length <= 512 && !/[\\\0-\x1f\x7f]/.test(path) && name.toLowerCase() !== '.git');
      const file = join(dir, name);
      const stat = lstatSync(file);
      if (stat.isDirectory()) { visit(file, path + '/'); continue; }
      check(stat.isFile() && files.length < 256);
      const { buf, mode } = readLocalFile(file);
      total += buf.length;
      check(total <= 16 * 1024 * 1024);
      const encoding = buf.includes(0) || !Buffer.from(buf.toString()).equals(buf) ? 'base64' : 'utf8';
      const content = buf.toString(encoding);
      check(content.length <= fileLimit);
      files.push({ path, content, encoding, mode });
    }
  }
  visit(resolveReadablePath(directory), '');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function multipart(parts: { name: string; value?: string; filePath?: string; filename?: string; contentType?: string }[]) {
  check(parts.length <= 16);
  return parts.map(({ filePath, ...part }) => {
    check((filePath === undefined) !== (part.value === undefined));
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
    check(isPlainJsonRecord(map));
    result[key] = Object.fromEntries(Object.entries(map).map(([name, value]) => {
      if (key === 'headers')
        check(!/^(?:authorization|proxy-authorization|cookie|private-token|x-api-key)$/i.test(name.trim()), 'FORBIDDEN_HEADER');
      check(['string', 'number', 'boolean'].includes(typeof value));
      return [name, String(value)];
    }));
  }
  return result;
}

function splitPath(raw: string, query?: Json) {
  const q = raw.indexOf('?');
  check(query === undefined || isPlainJsonRecord(query));
  if (q < 0) return { path: raw, query };
  const merged: Fields = {};
  for (const [k, v] of new URLSearchParams(raw.slice(q + 1))) merged[k] = v;
  if (query !== undefined) Object.assign(merged, query);
  return { path: raw.slice(0, q), query: Object.keys(merged).length || query !== undefined ? merged : undefined };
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
  const path = outputFile === undefined ? undefined : outputPath(outputFile);
  if (path) request.responseMode ??= 'base64';
  const result = await send('/v1/dispatch', 'POST', { request, meta: Object.keys(cleanMeta).length ? cleanMeta : undefined });
  check(isPlainJsonRecord(result), failed);
  if (result.outcome === 'gated') return gated(result);
  check(result.outcome === 'executed' || result.outcome === 'denied', failed);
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
const meta = { type: 'object', additionalProperties: false, properties: {
  summary: string,
  project: { ...string, description: 'Governance project name from context hub.projects (routes GATED proposals to project owners unless environment is set), not a numeric repo ID.' },
  environment: { ...string, description: 'Target governance environment from hub.projects.<name>.environments (routes GATED proposals to that environment\'s owners).' },
  targetScope: string, rollbackHint: string, idempotencyKey: string,
  precheck: { ...map, description: 'Pre-dispatch check (query via detent_services({ schema: "meta" })).' },
  reconcile: { ...map, description: 'Readback specification (query via detent_services({ schema: "meta" })).' },
} } as const;
const outputFile = { ...string, description: 'Save a successful download under lab.workspace or lab.tmpDir. Defaults responseMode to base64.' } as const;
const id = { oneOf: [string, { type: 'integer' }] } as const;
const watchSpec = { type: 'object', additionalProperties: false, properties: {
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

function section(data: unknown, name: string) {
  check(isPlainJsonRecord(data) && name in data, failed);
  return data[name];
}
export const inject = ['tools'];
export function apply(ctx: Context) {
  function tool<const S extends ParameterSchemaSpec>(name: typeof DETENT_GATEWAY_TOOL_NAMES[number], description: string,
    parameters: S, run: (send: Send, args: InferArgs<S>) => Promise<unknown>,
    isConcurrencySafe: (args: InferArgs<S>) => boolean = () => true, mutates?: (args: InferArgs<S>) => boolean) {
    ctx.tools.register(defineTool({ name, description, host: 'independent', parameters, output, isConcurrencySafe,
      async execute(args, { signal, agent }) {
        if (mutates?.(args) && agent) {
          const state = planMode(ctx)?.get?.(agent);
          if (state?.active || state?.pending === true) return { outcome: 'denied', tier: 'DENY', error: 'PLAN_MODE_READ_ONLY' };
        }
        return gateway(signal, send => run(send, args));
      },
    }));
  }
  tool('detent_services',
    'Inspect session readMark (lastReadAt, pendingProposalIds, lastConfirmedProposalId), live contract JSON Schema (/v1/schema), or approved services.',
    {
      includeReadMark: { type: 'boolean', description: 'Include session read-mark and pending proposals (default true when schema is omitted).' },
      schema: { ...string, enum: ['governance', 'meta', 'watch', 'request'], description: 'Fetch live JSON Schema section for governance.yaml, meta, watch, or request.' },
    },
    async (send, { includeReadMark, schema }) => {
      const data = await send(schema === undefined ? '/v1/services' : '/v1/schema');
      const info = schema === undefined ? { services: data } : { schema: section(data, schema) };
      return { ...info, ...((includeReadMark ?? schema === undefined) && { readMark: await send('/v1/read-mark') }) };
    });
  tool('detent_http',
    'Send an HTTP request through an approved service. Use body or multipart. File paths are relative to lab.workspace.',
    {
      serviceId: required, method: { ...required, enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      path: { ...required, description: 'Start with /. Put parameters in query.' },
      query: map, headers: map, body: { type: 'json' }, contentType: string,
      multipart: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        name: required, value: string, filePath: string, filename: string, contentType: string,
      } } },
      responseMode: { ...string, enum: ['auto', 'json', 'text', 'tail', 'base64'] }, outputFile, readOnly, meta,
    },
    (send, { serviceId, method, path, query, headers, body, contentType, multipart: parts, responseMode, outputFile, readOnly, meta }) => {
      check(path.startsWith('/') && (!parts || body === undefined && contentType === undefined));
      return dispatch(send, { carrier: 'http', serviceId, method, ...splitPath(path, query), headers, body, contentType,
        multipart: parts && multipart(parts), responseMode, readOnly }, meta, outputFile);
    },
    a => a.readOnly === true || ['GET', 'HEAD'].includes(a.method.toUpperCase()),
    a => !['GET', 'HEAD'].includes(a.method) || a.readOnly === false || a.outputFile !== undefined);
  tool('detent_git',
    'Dispatch a Git service action. Pass numeric repo projectId or full namespace/slug (from repoSnapshots). responseMode and outputFile apply only to api_get.',
    {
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
      responseMode: { ...string, enum: ['auto', 'json', 'text', 'base64'] }, outputFile, meta,
    },
    (send, { serviceId, action, params, responseMode, outputFile, meta }) => {
      check(action === 'api_get' || responseMode === undefined && outputFile === undefined && params.responseMode === undefined);
      check(responseMode === undefined || params.responseMode === undefined);
      const path = action === 'api_get' && typeof params.path === 'string' && params.path.trim();
      return dispatch(send, { ...params, ...(path && splitPath(path.replace(/^(?!\/)/, '/'), params.query)),
        carrier: 'git', serviceId, action, responseMode: responseMode ?? params.responseMode }, meta, outputFile);
    }, a => a.action === 'api_get', a => a.action !== 'api_get' || a.outputFile !== undefined);
  const commandRead = (a: { readOnly?: boolean }) => a.readOnly === true;
  const commandWrite = (a: { readOnly?: boolean; stdin?: string }) => !commandRead(a) || a.stdin !== undefined;
  tool('detent_ssh',
    'Run a command via an approved SSH service.',
    { serviceId: required, command: required, targetHost: string, assetId: string, account: string,
      mintParams: map, stdin: string, readOnly, meta },
    (send, { serviceId, command, targetHost, assetId, account, mintParams, stdin, readOnly, meta }) =>
      dispatch(send, { carrier: 'ssh', serviceId, command, targetHost, assetId, account, mintParams, stdin, readOnly }, meta),
    commandRead, commandWrite);
  tool('detent_sql',
    'Run a read-only SQL query with optional positional parameters through an approved service.',
    { serviceId: required, sql: required,
      params: { type: 'array', items: { oneOf: [string, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] } } },
    (send, { serviceId, sql, params }) => dispatch(send, { carrier: 'sql', serviceId, sql, params }));
  tool('detent_cli',
    'Invoke an approved CLI service with argv. bundleDir freezes a local directory of up to 256 files and 16 MiB.',
    { serviceId: required, args: { ...strings, required: true }, env: map, cwd: string, bundleDir: string,
      stdin: string, readOnly, meta },
    (send, { serviceId, args, env, cwd, bundleDir, stdin, readOnly, meta }) => dispatch(send,
      { carrier: 'cli', serviceId, args, env, cwd, stdin, readOnly, bundle: bundleDir === undefined ? undefined : bundle(bundleDir) }, meta),
    commandRead, a => commandWrite(a) || Object.keys(a.env ?? {}).length > 0);
  tool('detent_proposal',
    'Inspect room proposals and receipts or cancel an unbound gated proposal from this turn. awaitingTurnExit: true means approval cards publish after this turn exits. Never poll status for a newly gated proposal in this turn. If project, environment or resourceScope is wrong, cancel and confirm cancellation before submitting a corrected call.',
    { action: { ...required, enum: ['list', 'status', 'cancel'] },
      proposalId: { ...string, description: 'Required for status and cancel (internal proposal ID).' } },
    (send, { action, proposalId: id }) => {
      if (action === 'list') return send('/v1/receipts');
      check(id && /^[\w:-][\w.:-]{0,118}$/.test(id));
      return action === 'cancel' ? send('/v1/cancel/' + id, 'POST') : send('/v1/receipt/' + id);
    }, a => a.action !== 'cancel');
  tool('detent_watch',
    'Add, list or cancel gitlab_mr, gitlab_pipeline, http_poll or timer watches. The add action combines watch and watches, checks live state once by default and returns terminal data if settled. Optional waitSeconds (0-15, default 0) is ignored when pending proposals await turn exit. Otherwise it registers { watchId } to wake and resume this session asynchronously after turn exit.',
    { action: { ...required, enum: ['add', 'list', 'cancel'] }, watch: watchSpec,
      watches: { type: 'array', items: watchSpec }, watchId: { ...string, description: 'Required for cancel.' } },
    (send, { action, watch, watches = [], watchId }) => {
      if (action === 'list') return send('/v1/watches');
      if (action === 'add') return send('/v1/watches', 'POST', { watches: (watch ? [watch, ...watches] : watches).map(normalizeMaps) });
      check(watchId && /^[\w.-]{1,128}$/.test(watchId) && watchId !== '.' && watchId !== '..');
      return send('/v1/watches/' + watchId, 'DELETE');
    }, a => a.action === 'list');
  ctx.tools.register(defineTool({
    name: 'enter_plan_mode', host: 'independent',
    description: 'Enter read-only planning for a requested plan or a major decision. Submit the complete plan with exit_plan_mode.',
    parameters: { reason: { type: 'string', description: 'Why the implementation needs review first.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        status: required, planMode: { type: 'boolean', required: true },
      } },
      render: output.render,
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
