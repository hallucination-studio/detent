import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { z } from 'zod';
import { assertSafeJsonValue, getJsonPointer } from '../adapters/json-safety.ts';
import { callAdapter, computeAdapterUnits, renderCommandTemplate } from '../adapters/runner.ts';
import { pipelineStepSpec, readStepSpec, type AdapterModule, type PipelineStepSpec, type ReadStepSpec } from '../adapters/schema.ts';
import { bounds, visible, type Classification, type Limits, responseBytes } from '../connectors/types.ts';
import { commit, isValidRepoPath, materializeReadOnlySnapshot } from '../connectors/git.ts';
import { digest } from '../seal.ts';
import { buildPinnedGitArchiveFromRepo, buildPinnedGitArchiveFromZip } from './archive.ts';
import { cliTimeout, executePinnedCli, expandCliArgs } from './cli.ts';
import { samePathTemplate, type ConnectionRegistry } from './envelope.ts';
import { dispatchHttpWithConnection, executeHttpExchange, extractSafeErrorCode, httpAccess, prepareAuthHeaders, scrub,
  type ArchiveFetchSpec, type HttpExchangeResult } from './http.ts';
import { EphemeralSecretStore, type EphemeralSecretHandle } from './secrets.ts';
import { executeSqlRead } from './sql.ts';
import { SshExchangeCarrier } from './ssh.ts';

type Row = Record<string, unknown>;
type Context = Partial<Record<'input' | 'resource' | 'reads' | 'steps' | 'observed' | 'state' | 'meta' | 'task', Row>>
  & { phase?: 'shared' | 'target'; item?: unknown };
export interface SessionOptions {
  level?: Classification;
  connections: ConnectionRegistry;
  secrets: EphemeralSecretStore;
  limits?: Limits;
  repos?: ReadonlyMap<string, string>;
  canReadRepo?: (alias: string, sha: string) => Promise<boolean>;
  extraSecrets?: readonly string[];
  fetch?: typeof fetch;
}
export function asRow(v: unknown): Row {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
}
export function readHttpError(result?: HttpExchangeResult) {
  const status = result?.status ?? 'FAILED';
  const code = status === 400 || status === 422 ? result?.errorCode ?? extractSafeErrorCode(result?.data) : undefined;
  return Error('READ_HTTP_' + status + (code ? ':' + code : ''));
}
function strings(values?: Row) {
  return Object.fromEntries(Object.entries(values ?? {}).map(([k, v]) => {
    if (!['string', 'number', 'boolean'].includes(typeof v)) throw Error('INVALID_PARAMETER');
    return [k, String(v)];
  }));
}
function renderStdin(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  assertSafeJsonValue(v);
  return JSON.stringify(v);
}
function timestamp(v: unknown): number {
  if (typeof v !== 'number' && typeof v !== 'string') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(v));
}
function samples(data: unknown, times: number[]) {
  if (!data || typeof data !== 'object') return;
  for (const [k, v] of Object.entries(data)) {
    if (['timestamp', 'sampleTime', 'sampledAt', 'lastSampleAt'].includes(k)) times.push(timestamp(v));
    else if (k === 'timestamps' && Array.isArray(v)) times.push(Math.max(...v.map(timestamp)));
    else if (k === 'value' && Array.isArray(v)) times.push(timestamp(v[0]));
    else if (k === 'values' && Array.isArray(v) && Array.isArray(v[0])) times.push(Math.max(...v.map(p => timestamp(p[0]))));
    else samples(v, times);
  }
}
const nextResult = z.union([z.strictObject({ done: z.literal(true) }),
  z.strictObject({ step: pipelineStepSpec, done: z.literal(false).optional() })]);

// A dynamic consumer may depend on intervening reads. Staged credentials cannot
// authorize a carrier. Bind and consume the carrier handle synchronously at use.
class SessionSecrets extends EphemeralSecretStore {
  private consumer?: Pick<EphemeralSecretHandle, 'operationId' | 'purpose'>;
  constructor(private readonly runtime: EphemeralSecretStore) { super(); }

  selectConsumer(step: PipelineStepSpec, defaultOperation: string) {
    this.consumer = { operationId: step.operation ?? defaultOperation, purpose: step.carrier === 'ssh' ? 'ssh-auth' : 'http-auth' };
  }

  override issue(...[spec, value]: Parameters<EphemeralSecretStore['issue']>) {
    return super.issue({ ...spec, purpose: 'session-auth' }, value);
  }

  override consume(handle: EphemeralSecretHandle, binding: Parameters<EphemeralSecretStore['consume']>[1]) {
    const consumer = this.consumer;
    if (!consumer) throw Error('SECRET_BINDING_MISMATCH');
    this.consumer = undefined;
    const value = super.consume(handle, { ...binding, operationId: handle.operationId, purpose: 'session-auth' });
    const bound = this.runtime.issue({ ...consumer, issuerBinding: handle.issuerBinding, consumerBinding: handle.consumerBinding,
      targetId: handle.targetId, ttlSeconds: 1 }, value);
    try { return this.runtime.consume(bound, binding); }
    finally { this.runtime.revoke(bound.internalId); }
  }
}

export function targetItems(adapter: AdapterModule, slots: Row) {
  const { units, perTarget } = adapter.meta;
  if (typeof units === 'number') {
    if (perTarget) throw Error('INVALID_TARGETS');
    return;
  }
  computeAdapterUnits(adapter.meta, slots);
  if (Object.hasOwn(slots, 'item')) throw Error('RESOURCE_SLOT_OVERRIDE');
  return slots[units.countResource] as (string | number)[];
}

// Git disables remotes on the private checkout. Also remove write bits for the CLI's lifetime.
export async function withSnapshot<T>(repo: string, sha: string, subpath: string | undefined, run: (cwd: string) => Promise<T>) {
  if (subpath !== undefined && !isValidRepoPath(subpath)) throw Error('INVALID_REPO_PATH');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-snapshot-')));
  const directories = [root];
  try {
    chmodSync(root, 0o700);
    if (materializeReadOnlySnapshot(repo, root, sha) !== sha) throw Error('INVALID_REVISION');
    const within = (path: string) => path === root || path.startsWith(root + sep);
    const cwd = subpath ? realpathSync(join(root, subpath)) : root;
    if (!within(cwd) || !statSync(cwd).isDirectory()) throw Error('INVALID_REPO_PATH');
    for (const dir of directories) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else if (entry.isSymbolicLink()) {
          if (!within(realpathSync(path))) throw Error('INVALID_REPO_PATH');
        } else chmodSync(path, statSync(path).mode & 0o500);
      }
      chmodSync(dir, 0o500);
    }
    return await run(cwd);
  } finally {
    try {
      for (const dir of directories) chmodSync(dir, 0o700);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

export class ExchangeSession {
  readonly limits: Limits;
  readonly redactions: string[];
  readonly ctx: Context;
  private readonly times: number[] = [];
  truncated = false;
  etag?: string;
  data: unknown;
  constructor(private readonly options: SessionOptions, readonly adapter: AdapterModule,
    readonly resource: Row, readonly input: Row, context: Context = {}) {
    this.limits = options.limits ?? bounds.parse({});
    this.redactions = [...options.extraSecrets ?? [], ...[...options.connections.values()].flatMap(c =>
      [...c.allSecrets, ...Object.values(c.secrets)])];
    this.ctx = { reads: {}, steps: {}, state: {}, meta: {}, phase: 'shared', ...context, input, resource };
  }

  private connection(binding = this.adapter.meta.binding) {
    const c = this.options.connections.get(binding);
    if (!c || c.envelope.binding !== binding) throw Error('MISSING_CONNECTION');
    const level = this.options.level ?? this.adapter.meta.level ??
      this.options.connections.get(this.adapter.meta.binding)?.envelope.level;
    if (c.envelope.level && !visible(c.envelope.level, level ?? 'internal')) throw Error('UNAUTHORIZED');
    return { ...c, fetch: c.fetch ?? this.options.fetch, allSecrets: this.redactions };
  }
  // Reject an invalid batch before its first request, including a credential issuer's consumer.
  // The transport rechecks the expanded request against the envelope immediately before dispatch.
  private checkSteps(steps: readonly (ReadStepSpec | PipelineStepSpec)[], reading = false) {
    const m = this.adapter.meta;
    const ids = new Set<string>();
    for (const step of steps) {
      if (['__proto__', 'prototype', 'constructor'].includes(step.id)) throw Error('FORBIDDEN_KEY');
      if (ids.has(step.id)) throw Error('DUPLICATE_STEP');
      ids.add(step.id);
      if (step.carrier === 'sql') {
        if (!reading || m.effect === 'write' || this.connection(step.binding).envelope.carrier !== 'sql')
          throw Error('OPERATION_DENIED');
        continue;
      }
      const carrier = step.carrier ?? 'http';
      if (!reading && m.carrier !== 'pipeline' && (carrier !== m.carrier ||
          step.binding && step.binding !== m.binding || step.resourceType && step.resourceType !== m.resourceType))
        throw Error('OPERATION_DENIED');
      const { envelope } = this.connection(step.binding);
      if (envelope.carrier !== carrier) throw Error('OPERATION_DENIED');
      const operation = envelope.operations.find(op => op.id === (step.operation ?? m.id));
      const effect = reading ? 'read' : ('effect' in step && step.effect) ||
        ('method' in step ? ['GET', 'HEAD'].includes(step.method) ? 'read' : 'write' : m.effect === 'write' ? 'write' : 'read');
      if (effect === 'write' && m.effect !== 'write') throw Error('WRITE_DENIED');
      if (!operation || operation.resourceType !== (step.resourceType ?? m.resourceType) || operation.effect !== effect ||
          'method' in step && (!('method' in operation) || step.method !== operation.method ||
            !samePathTemplate(operation.pathTemplate, step.path))) throw Error('OPERATION_DENIED');
    }
  }

  private params() {
    const { input, reads, steps, task, meta } = this.ctx;
    return { input, reads, steps, task, meta, param: this.ctx.state };
  }

  sampleTime() {
    const ptr = this.adapter.meta.freshness?.sampleTimePath;
    if (ptr) return timestamp(getJsonPointer(this.data, ptr) ?? getJsonPointer(this.ctx.reads, ptr));
    const times = [...this.times];
    samples(this.ctx.reads, times);
    samples(this.ctx.steps, times);
    return Math.min(...times);
  }

  private mappedSlots(mapping?: Record<string, string>) {
    const slots = { ...this.resource };
    for (const [to, from] of Object.entries(mapping ?? {})) {
      if (!Object.hasOwn(this.resource, from)) throw Error('MISSING_RESOURCE_SLOT');
      slots[to] = this.resource[from];
    }
    return slots;
  }

  private async readOne(step: ReadStepSpec) {
    if (step.carrier === 'sql') {
      try {
        const result = await executeSqlRead(this.connection(step.binding), { sql: step.sql, params: step.params },
          { limits: this.options.limits, extraSecrets: this.redactions });
        this.truncated ||= result.truncated;
        return result.rows;
      } catch (error) {
        if (step.optional && error instanceof Error && error.message === 'SQL_READ_FAILED') return null;
        throw error;
      }
    }
    const params = this.params();
    if (step.params) params.param = strings(step.params);
    const proofIds = [this.ctx.meta?.effectId, this.ctx.meta?.requestDigest].filter((v): v is string => typeof v === 'string');
    if (step.carrier === 'pinned-cli') {
      const resourceSlots = this.mappedSlots(step.resourceOverride);
      const args = expandCliArgs(step.args, resourceSlots, params);
      const connection = this.connection(step.binding);
      const result = await executePinnedCli(connection, {
        operationId: step.operation,
        effect: 'read',
        resourceType: step.resourceType ?? this.adapter.meta.resourceType,
        resourceSlots,
        templateParams: params,
        args,
        env: strings(step.env),
        stdin: renderStdin(step.stdin),
        responseMode: step.responseMode,
        stripSecretFields: step.stripSecretFields,
        timeoutMs: cliTimeout(connection, this.limits.timeoutMs),
      }, { extraSecrets: this.redactions, proofIds });
      if (!result.ok) {
        if (step.optional) return null;
        throw Error('CLI_EXIT_' + result.exitCode);
      }
      this.truncated ||= result.truncated;
      const data = result.data ?? (result.stdout || null);
      return data;
    }
    if (step.body !== undefined && step.json !== undefined ||
        step.method !== 'POST' && (step.body !== undefined || step.json !== undefined)) throw Error('INVALID_BODY');
    const req = { json: step.body === undefined ? step.json : step.body, operationId: step.operation, method: step.method, pathTemplate: step.path, effect: 'read' as const,
      resourceType: step.resourceType ?? this.adapter.meta.resourceType, resourceSlots: this.mappedSlots(step.resourceOverride),
      templateParams: params, rawPath: step.rawPath, query: strings(step.query), headers: strings(step.headers),
      responseMode: step.responseMode, stripSecretFields: step.stripSecretFields, paginate: step.paginate };
    const result = await executeHttpExchange(this.connection(step.binding), req, { limits: this.options.limits, proofIds });
    this.etag = result.etag;
    if (!result.ok) {
      if (step.optional && result.status === 404) return null;
      if (result.status === 401 || result.status === 403) throw Error('UNAUTHORIZED');
      throw readHttpError(result);
    }
    if (result.sampleHeader) this.times.push(timestamp(result.sampleHeader));
    this.truncated ||= !!result.truncated;
    return result.data ?? null;
  }

  // Each round can depend on the preceding scrubbed responses. A read ID is dispatched at most once.
  async read(name: 'reads' | 'reconcileReads' | 'healthyReads' = 'reads') {
    if (!this.adapter.exports.includes(name)) return;
    const reads = this.ctx.reads!;
    for (let round = 0; ; round++) {
      const batch = z.array(readStepSpec).max(524).parse(await callAdapter(this.adapter, name, this.ctx, true));
      const pending = batch.filter(step => !Object.hasOwn(reads, step.id));
      if (!pending.length) break;
      if (round >= 12 || Object.keys(reads).length + pending.length > 524) throw Error('READ_LIMIT');
      this.checkSteps(pending, true);
      for (const step of pending) {
        this.data = reads[step.id] = await this.readOne(step);
        this.ctx.observed = asRow(this.data);
      }
    }
    return this.data;
  }

  forTarget(item: string | number) {
    return new ExchangeSession(this.options, this.adapter, { ...this.resource, item }, this.input,
      { ...this.ctx, phase: 'target', item, steps: { ...this.ctx.steps } });
  }

  private async repo(slot: string, sha: string) {
    const alias = this.resource[slot];
    if (!Object.hasOwn(this.resource, slot) || typeof alias !== 'string' && !Number.isSafeInteger(alias))
      throw Error('MISSING_REPO');
    const name = String(alias);
    const repo = this.options.repos?.get(name);
    if (!repo || this.options.canReadRepo && !await this.options.canReadRepo(name, sha)) throw Error('MISSING_REPO');
    return repo;
  }

  private async archive(spec: ArchiveFetchSpec) {
    const { repoSlot, binding, operation, path, commitSha, resourceType, resourceOverride, query: parameters, format, ...transform } = spec;
    const oid = commit.parse(commitSha);
    const files = transform.generatedFiles;
    const generated = files && typeof files === 'object' && !Array.isArray(files)
      ? Object.fromEntries(Object.entries(files).filter(([, value]) => value !== undefined)) : files;
    const opts = {
      ...transform, format, requireFiles: z.array(z.string()).optional().parse(transform.requireFiles),
      generatedFiles: z.record(z.string(), z.string()).optional().parse(generated),
      copyTopLevelDirsToParentOf: z.strictObject({ entryPath: z.string(), dirs: z.array(z.string()).nonempty() })
        .optional().parse(transform.copyTopLevelDirsToParentOf ?? undefined),
    };
    if (repoSlot) {
      const repo = await this.repo(repoSlot, oid);
      return buildPinnedGitArchiveFromRepo(repo, oid, opts);
    }
    const query = strings(parameters);
    for (const key of Object.keys(query)) if (query[key] === '{input.commitSha}') query[key] = oid;
    if (!binding || !operation || !path || !path.includes('{input.commitSha}') && !Object.values(query).includes(oid))
      throw Error('UNPINNED_ARCHIVE');
    const c = this.connection(binding);
    const { url, pathWithQuery, recipe, values } = httpAccess(c, { operationId: operation, method: 'GET', effect: 'read',
      pathTemplate: path, query, resourceType: resourceType ?? this.adapter.meta.resourceType, resourceSlots: this.mappedSlots(resourceOverride),
      templateParams: { input: { commitSha: oid } } });
    const dynamicSecrets: string[] = [];
    const auth = await prepareAuthHeaders(c, recipe, values, { method: 'GET', pathWithQuery, host: url.host },
      dynamicSecrets, this.limits.timeoutMs);
    const headers = new Headers();
    for (const [name, v] of Object.entries(auth)) {
      if (name.toLowerCase() === 'host') continue;
      headers.set(name, v);
    }
    const res = await dispatchHttpWithConnection(c, recipe, values, url, {
      method: 'GET', effect: 'read', headers, timeoutMs: this.limits.timeoutMs,
    });
    if (!res.ok) throw Error('ARCHIVE_READ_FAILED');
    return buildPinnedGitArchiveFromZip(await responseBytes(res, 64 << 20), oid, opts);
  }

  async run(targetId: string, check: () => Promise<void>,
    save?: (taskId: string, outputs: Row) => void | Promise<void>) {
    const { ctx, adapter, limits } = this;
    const { meta: m, exports } = adapter;
    let result: HttpExchangeResult | undefined;
    let wrote = false;
    const write = m.effect === 'write';
    const dynamic = exports.includes('nextStep');
    if (dynamic && exports.includes('render')) throw Error('AMBIGUOUS_RENDER');
    const maxSteps = Math.min(m.maxSteps ?? 16, 64);
    const rendered = !dynamic && exports.includes('render') && ctx.phase === 'shared'
      ? await callAdapter(adapter, 'render', ctx, true) : [];
    if (Array.isArray(rendered) && rendered.length > maxSteps) throw Error('STEP_LIMIT');
    const steps = z.array(pipelineStepSpec).parse(rendered);
    this.checkSteps(steps);
    const secrets = dynamic ? new SessionSecrets(this.options.secrets) : this.options.secrets;
    const handles = new Map<string, EphemeralSecretHandle>();
    const issued: Row = {};
    const next = async (): Promise<PipelineStepSpec | undefined> => {
      if (!dynamic) return steps.shift();
      const value = nextResult.parse(await callAdapter(adapter, 'nextStep', { ...ctx, steps: { ...ctx.steps, ...issued } }));
      if (!value.done) this.checkSteps([value.step]);
      return value.done ? undefined : value.step;
    };
    try {
      for (let index = 0; ; index++) {
        const step = await next();
        if (!step) {
          if (handles.size) throw Error('SECRET_BINDING_MISMATCH');
          break;
        }
        if (index >= maxSteps) throw Error('STEP_LIMIT');
        const c = this.connection(step.binding);
        const outputs = ctx.steps!;
        if (Object.hasOwn(outputs, step.id) || Object.hasOwn(issued, step.id)) throw Error('DUPLICATE_STEP');
        const authFromStep = step.authFromStep ? handles.get(step.authFromStep) : undefined;
        if (step.authFromStep && !authFromStep)
          throw Error(Object.hasOwn(issued, step.authFromStep) ? 'SECRET_BINDING_MISMATCH' : 'MISSING_SECRET');
        if (authFromStep && (authFromStep.consumerBinding !== c.envelope.binding || authFromStep.targetId !== targetId ||
            c.envelope.carrier === 'ssh' && c.envelope.auth?.kind === 'static-key')) throw Error('SECRET_BINDING_MISMATCH');
        if (authFromStep && secrets instanceof SessionSecrets) secrets.selectConsumer(step, m.id);
        if (dynamic && handles.size && !authFromStep &&
            (step.effect ?? ('method' in step ? ['GET', 'HEAD'].includes(step.method) ? 'read' : 'write' : m.effect)) !== 'read')
          throw Error('SECRET_BINDING_MISMATCH');
        if (step.carrier === 'ssh') {
          const stepEffect = step.effect ?? (write ? 'write' : 'read');
          if (!write && stepEffect === 'write') throw Error('WRITE_DENIED');
          const isStaticKey = c.envelope.carrier === 'ssh' && c.envelope.auth?.kind === 'static-key';
          const handle = isStaticKey ? undefined : authFromStep;
          if (!isStaticKey && !handle) throw Error('MISSING_SECRET');
          const spec = step.command;
          const command = typeof spec === 'string' ? spec : 'fromInput' in spec ? z.string().parse(this.input[spec.fromInput]) :
            renderCommandTemplate(spec.template, { ...this.input, ...this.resource,
              ...(spec.fromResource && { value: this.resource[spec.fromResource] }) });
          const username = step.username;
          await check();
          const ssh = await new SshExchangeCarrier(c, secrets).execute({ handle, username, command,
            stdin: renderStdin(step.stdin), targetId, operationId: step.operation, effect: stepEffect,
            resourceType: step.resourceType ?? m.resourceType, timeoutMs: limits.timeoutMs });
          result = {
            status: ssh.exitCode === 0 ? 200 : (ssh.exitCode > 0 ? ssh.exitCode : 500),
            ok: ssh.exitCode === 0,
            definitive: false,
            data: ssh,
          };
          if (step.saveTask) {
            const taskId = 'ssh:' + targetId;
            ctx.task = { taskId, id: taskId };
            await save?.(taskId, { ...outputs, [step.id]: { exitCode: ssh.exitCode } });
          }
          if (!result.ok) return result;
          wrote ||= stepEffect === 'write';
        } else if (step.carrier === 'pinned-cli') {
          const stepEffect = step.effect ?? (write ? 'write' : 'read');
          if (!write && stepEffect === 'write') throw Error('WRITE_DENIED');
          const params = this.params();
          const args = expandCliArgs(step.args, this.resource, params);
          const proofIds = [ctx.meta?.effectId, ctx.meta?.requestDigest].filter((v): v is string => typeof v === 'string');
          await check();
          const run = (cwdOverride?: string) => executePinnedCli(c, {
            cwdOverride,
            authFromStep, secretFileOverrides: step.secretFileOverrides,
            operationId: step.operation,
            effect: stepEffect,
            resourceType: step.resourceType ?? m.resourceType,
            resourceSlots: this.resource,
            templateParams: params,
            args,
            env: strings(step.env),
            stdin: renderStdin(step.stdin),
            definitiveExitCodes: step.definitiveExitCodes,
            responseMode: step.responseMode,
            timeoutMs: cliTimeout(c, limits.timeoutMs),
          }, { beforeSend: check, extraSecrets: this.redactions, proofIds, secrets, targetId });
          const workdir = step.workdirRepo;
          let cli;
          if (workdir) {
            if (c.envelope.carrier !== 'pinned-cli' ||
                c.envelope.operations.find(op => op.id === step.operation)?.allowRepoSnapshot !== true)
              throw Error('REPO_SNAPSHOT_DENIED');
            const sha = commit.parse(workdir.commitSha);
            cli = await withSnapshot(await this.repo(workdir.repoSlot, sha), sha, workdir.subpath, run);
          } else cli = await run();
          result = {
            status: cli.ok ? 200 : (cli.exitCode > 0 ? cli.exitCode : 500),
            ok: cli.ok,
            definitive: cli.definitive,
            data: cli.data ?? { exitCode: cli.exitCode, stdout: cli.stdout, stderr: cli.stderr },
            truncated: cli.truncated,
          };
          if (step.saveTask) {
            const payload = asRow(cli.data);
            const taskId = typeof payload.taskId === 'string' ? payload.taskId
              : typeof payload.id === 'string' || Number.isSafeInteger(payload.id) ? String(payload.id)
              : 'cli:' + targetId;
            ctx.task = { taskId, id: taskId };
            await save?.(taskId, { ...outputs, [step.id]: { exitCode: cli.exitCode, data: cli.data ?? null } });
          }
          if (!result.ok) return wrote ? { ...result, definitive: false } : result;
          wrote ||= stepEffect === 'write';
        } else {
          const effect = step.effect ?? (['GET', 'HEAD'].includes(step.method) ? 'read' : 'write');
          if (!write && effect === 'write') throw Error('WRITE_DENIED');
          let consumer: PipelineStepSpec | undefined;
          if (step.secretOutput) {
            if (index >= maxSteps - 1) throw Error('SECRET_BINDING_MISMATCH');
            issued[step.id] = { issued: true };
            if (!dynamic) {
              const matches = steps.filter(s => s.authFromStep === step.id);
              if (matches.length !== 1 || (matches[0].binding ?? m.binding) !== step.secretOutput.consumerBinding)
                throw Error('SECRET_BINDING_MISMATCH');
              consumer = matches[0];
            }
          }
          const headers = strings(step.headers);
          if (step.idempotencyHeader) headers[step.idempotencyHeader] = digest([ctx.meta?.effectId, targetId, step.id]);
          const etag = ctx.meta?.etag;
          if (step.ifMatchHeader && typeof etag === 'string' && etag && !etag.startsWith('W/')) headers['If-Match'] = etag;
          const { json, form, multipart, text, yaml, mergePatchJson, jsonPatchJson } = step;
          await check();
          result = await executeHttpExchange(c, { json, form, multipart, text, yaml, mergePatchJson, jsonPatchJson,
            operationId: step.operation ?? m.id, method: step.method,
            pathTemplate: step.path, rawPath: step.rawPath, contentType: step.contentType, effect,
            resourceType: step.resourceType ?? m.resourceType, resourceSlots: this.resource, templateParams: this.params(),
            query: strings(step.query), headers, responseMode: step.responseMode,
            authFromStep, authFromStepHeader: step.authFromStepHeader, secretInjections: step.secretInjections, secretOutput: step.secretOutput },
          { limits: this.options.limits, secrets, targetId, consumerOperationId: consumer && (consumer.operation ?? m.id),
            consumerPurpose: consumer && (consumer.carrier === 'ssh' ? 'ssh-auth' : 'http-auth'),
            includeCredentialErrorCode: !write,
            beforeSend: check, fetchArchive: spec => this.archive(spec) });
          if (result.handle) {
            if (step.authFromStep) handles.delete(step.authFromStep);
            handles.set(step.id, result.handle);
            continue;
          }
          // A later rejection cannot prove that an earlier mutation had no effect.
          if (!result.ok) return wrote ? { ...result, definitive: false } : result;
          wrote ||= effect === 'write';
          if (step.saveTask) {
            const task = [step.saveTask.idPath, ...step.saveTask.fallbackIdPaths ?? []]
              .map(ptr => getJsonPointer(result!.data, ptr)).find(v => typeof v === 'string' && v || Number.isSafeInteger(v));
            if (task !== undefined) {
              ctx.task = { taskId: String(task), id: String(task) };
              await save?.(String(task), { ...outputs, [step.id]: result.data ?? null });
            } else if (!step.saveTask.ifPresent) throw Error('MISSING_TASK');
          }
        }
        if (step.authFromStep) handles.delete(step.authFromStep);
        if (result.sampleHeader) this.times.push(timestamp(result.sampleHeader));
        this.truncated ||= !!result.truncated;
        this.data = outputs[step.id] = scrub(result.data ?? null, this.redactions);
        ctx.observed = asRow(this.data);
      }
      return result;
    } finally {
      for (const handle of handles.values()) secrets.revoke(handle.internalId);
    }
  }
}
