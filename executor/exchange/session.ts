import { z } from 'zod';
import { evaluateExpr, getJsonPointer, type EvalContext } from '../adapters/json-safety.ts';
import { extractFields, renderCommandTemplate, runAdapterHook } from '../adapters/runner.ts';
import { cliStepSpec, httpStepSpec, sshStepSpec, type OperationAdapterManifest, type PipelineStepSpec,
  type ReadStepSpec } from '../adapters/schema.ts';
import { bounds, type Limits, responseBytes } from '../connectors/types.ts';
import { commit } from '../connectors/git.ts';
import { digest } from '../seal.ts';
import { buildPinnedGitArchiveFromRepo, buildPinnedGitArchiveFromZip } from './archive.ts';
import { executePinnedCli, expandCliArgs } from './cli.ts';
import type { ConnectionRegistry } from './envelope.ts';
import { dispatchHttpWithConnection, executeHttpExchange, httpAccess, prepareAuthHeaders, scrub,
  type ArchiveFetchSpec, type HttpExchangeResult } from './http.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore } from './secrets.ts';
import { SshExchangeCarrier } from './ssh.ts';

type Row = Record<string, unknown>;
export interface SessionOptions {
  connections: ConnectionRegistry;
  secrets: EphemeralSecretStore;
  limits?: Limits;
  repos?: ReadonlyMap<string, string>;
  extraSecrets?: readonly string[];
  fetch?: typeof fetch;
}
export function asRow(v: unknown): Row {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
}
function strings(values: Row | undefined, ctx: EvalContext) {
  return Object.fromEntries(Object.entries(values ?? {}).flatMap(([k, expr]) => {
    const v = evaluateExpr(expr, ctx);
    if (v === undefined) return [];
    if (!['string', 'number', 'boolean'].includes(typeof v)) throw Error('INVALID_PARAMETER');
    return [[k, String(v)]];
  }));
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
// Run shared stages once. Only contiguous stages with the same iteration scope share a credential.
export function batches(steps: PipelineStepSpec[], slots: Row) {
  const fields = new Set(steps.flatMap(s => s.forEachResource ? [s.forEachResource] : []));
  if (fields.size > 1) throw Error('INVALID_TARGETS');
  const [field] = fields;
  const values = field && Object.hasOwn(slots, field) ? slots[field] : undefined;
  if (field && (!Array.isArray(values) || !values.length || new Set(values.map(String)).size !== values.length))
    throw Error('INVALID_TARGETS');
  const items: unknown[] | undefined = Array.isArray(values) ? values : undefined;
  const shared: Row = {}, local = new Map<unknown, Row>();
  const stages: PipelineStepSpec[][] = [];
  for (const step of steps) {
    const last = stages.at(-1);
    if (last && last[0].forEachResource === step.forEachResource) last.push(step);
    else stages.push([step]);
  }
  const groups = stages.flatMap(stage => (stage[0].forEachResource ? items! : [undefined]).map(item => {
    if (item !== undefined && !(typeof item === 'string' && item || Number.isSafeInteger(item))) throw Error('INVALID_TARGET');
    if (item !== undefined && (Object.hasOwn(slots, 'item') || Object.hasOwn(slots, field + '_item')))
      throw Error('RESOURCE_SLOT_OVERRIDE');
    const resource = item === undefined ? slots : { ...slots, item, [field + '_item']: item };
    return { item, resource, steps: stage, outputs() { return { ...shared, ...local.get(item) }; },
      remember(outputs: Row) {
        if (item === undefined) Object.assign(shared, outputs);
        else local.set(item, outputs);
      } };
  }));
  return { items, groups };
}

export async function renderSteps(m: OperationAdapterManifest, source: string | undefined, ctx: EvalContext) {
  if (m.pipeline) return m.pipeline;
  if (!m.render) return [];
  if (!('hook' in m.render)) return [m.render];
  const candidate = await runAdapterHook(source, m.render.hook, ctx);
  const step = candidate.carrier === 'ssh' ? sshStepSpec.parse(candidate)
    : candidate.carrier === 'pinned-cli' ? cliStepSpec.parse(candidate)
    : httpStepSpec.parse(candidate);
  if (step.binding && step.binding !== m.binding || step.operation && step.operation !== m.id)
    throw Error('OPERATION_DENIED');
  return [step];
}

export class ExchangeSession {
  readonly limits: Limits;
  readonly redactions: string[];
  readonly ctx: EvalContext;
  private readonly times: number[] = [];
  private readonly handles = new Map<string, EphemeralSecretHandle>();
  truncated = false;
  etag?: string;
  data: unknown;
  constructor(private readonly options: SessionOptions, private readonly manifest: OperationAdapterManifest,
    readonly resource: Row, readonly input: Row, context: EvalContext = {}) {
    this.limits = options.limits ?? bounds.parse({});
    this.redactions = [...options.extraSecrets ?? [], ...[...options.connections.values()].flatMap(c =>
      [...c.allSecrets, ...Object.values(c.secrets)])];
    this.ctx = { reads: {}, steps: {}, ...context, input, resource };
  }

  private connection(binding = this.manifest.binding) {
    const c = this.options.connections.get(binding);
    if (!c || c.envelope.binding !== binding) throw Error('MISSING_CONNECTION');
    return { ...c, fetch: c.fetch ?? this.options.fetch, allSecrets: this.redactions };
  }
  private params() {
    const { input, reads, steps, task, meta } = this.ctx;
    return { input, reads, steps, task, meta, param: this.ctx.state };
  }

  sampleTime() {
    const ptr = this.manifest.freshness?.sampleTimePath;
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

  private async readOne(step: ReadStepSpec, item?: string) {
    const params = this.params();
    if (step.params || item !== undefined) params.param = { ...strings(step.params, this.ctx), ...(item !== undefined && { item }) };
    const proofIds = [this.ctx.meta?.effectId, this.ctx.meta?.requestDigest].filter((v): v is string => typeof v === 'string');
    if (step.carrier === 'pinned-cli') {
      const resourceSlots = this.mappedSlots(step.resourceOverride);
      const args = expandCliArgs(step.args, resourceSlots, { ...this.ctx, state: params.param }, params);
      const result = await executePinnedCli(this.connection(step.binding), {
        operationId: step.operation,
        effect: 'read',
        resourceType: step.resourceType ?? this.manifest.resourceType,
        resourceSlots,
        templateParams: params,
        args,
        env: strings(step.env, this.ctx),
        responseMode: step.responseMode,
        stripSecretFields: step.stripSecretFields,
        timeoutMs: this.limits.timeoutMs,
      }, { extraSecrets: this.redactions, proofIds });
      if (!result.ok) {
        if (step.optional) return null;
        throw Error('CLI_EXIT_' + result.exitCode);
      }
      this.truncated ||= result.truncated;
      const data = result.data ?? (result.stdout || null);
      return step.select ? extractFields(data, step.select) : data;
    }
    const req = { operationId: step.operation, method: step.method, pathTemplate: step.path, effect: 'read' as const,
      resourceType: step.resourceType ?? this.manifest.resourceType, resourceSlots: this.mappedSlots(step.resourceOverride),
      templateParams: params, query: strings(step.query, this.ctx), headers: strings(step.headers, this.ctx),
      responseMode: step.responseMode, stripSecretFields: step.stripSecretFields, paginate: step.paginate };
    const result = await executeHttpExchange(this.connection(step.binding), req, { limits: this.limits, proofIds });
    this.etag = result.etag;
    if (!result.ok) {
      if (step.optional && result.status === 404) return null;
      if (result.status === 401 || result.status === 403) throw Error('UNAUTHORIZED');
      throw Error('READ_HTTP_' + result.status);
    }
    if (result.sampleHeader) this.times.push(timestamp(result.sampleHeader));
    this.truncated ||= !!result.truncated;
    return step.select ? extractFields(result.data, step.select) : result.data ?? null;
  }

  async read(steps: ReadStepSpec[] = []) {
    const reads = this.ctx.reads!;
    for (const step of steps) {
      if (step.when !== undefined && !evaluateExpr(step.when, this.ctx)) continue;
      if (step.forEachInput) {
        const keys = step.forEachInput.flatMap(k => {
          const v = this.input[k];
          return Array.isArray(v) ? z.array(z.string()).parse(v) : Object.keys(asRow(v));
        });
        if (keys.length > 128 || new Set(keys).size !== keys.length) throw Error('INVALID_TARGETS');
        const rows: Row = Object.create(null);
        for (const key of keys) rows[key] = await this.readOne(step, key);
        this.data = reads[step.id] = rows;
      } else this.data = reads[step.id] = await this.readOne(step);
    }
    this.ctx.observed = asRow(this.data);
    return this.data;
  }

  private async archive(spec: ArchiveFetchSpec) {
    const { repoSlot, binding, operation, path, commitSha, resourceType, resourceOverride, query: parameters, ...transform } = spec;
    const oid = commit.parse(commitSha);
    const files = transform.generatedFiles;
    const generated = files && typeof files === 'object' && !Array.isArray(files)
      ? Object.fromEntries(Object.entries(files).filter(([, value]) => value !== undefined)) : files;
    const opts = {
      ...transform, requireFiles: z.array(z.string()).optional().parse(transform.requireFiles),
      generatedFiles: z.record(z.string(), z.string()).optional().parse(generated),
      copyTopLevelDirsToParentOf: z.strictObject({ entryPath: z.string(), dirs: z.array(z.string()).nonempty() })
        .optional().parse(transform.copyTopLevelDirsToParentOf ?? undefined),
    };
    if (repoSlot) {
      const repo = this.options.repos?.get(z.string().parse(this.resource[repoSlot]));
      if (!repo) throw Error('MISSING_REPO');
      return buildPinnedGitArchiveFromRepo(repo, oid, opts);
    }
    const query = strings(parameters, this.ctx);
    for (const key of Object.keys(query)) if (query[key] === '{input.commitSha}') query[key] = oid;
    if (!binding || !operation || !path || !path.includes('{input.commitSha}') && !Object.values(query).includes(oid))
      throw Error('UNPINNED_ARCHIVE');
    const c = this.connection(binding);
    const { url, pathWithQuery, recipe, values } = httpAccess(c, { operationId: operation, method: 'GET', effect: 'read',
      pathTemplate: path, query, resourceType: resourceType ?? this.manifest.resourceType, resourceSlots: this.mappedSlots(resourceOverride),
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
      method: 'GET', headers, timeoutMs: this.limits.timeoutMs,
    });
    if (!res.ok) throw Error('ARCHIVE_READ_FAILED');
    return buildPinnedGitArchiveFromZip(await responseBytes(res, 64 << 20), oid, opts);
  }

  async run(steps: PipelineStepSpec[], targetId: string, check: () => Promise<void>,
    save?: (taskId: string, outputs: Row) => void) {
    const { ctx, manifest: m, limits } = this;
    let result: HttpExchangeResult | undefined;
    let wrote = false;
    const write = m.effect === 'write';
    try {
      for (const [index, step] of steps.entries()) {
        if (step.when !== undefined && !evaluateExpr(step.when, ctx)) continue;
        const c = this.connection(step.binding);
        const outputs = ctx.steps!;
        if (Object.hasOwn(outputs, step.id) || this.handles.has(step.id)) throw Error('DUPLICATE_STEP');
        if (step.carrier === 'ssh') {
          const isStaticKey = c.envelope.carrier === 'ssh' && c.envelope.auth?.kind === 'static-key';
          const handle = isStaticKey ? undefined : (step.authFromStep ? this.handles.get(step.authFromStep) : undefined);
          if (!isStaticKey && !handle) throw Error('MISSING_SECRET');
          const spec = step.command;
          const command = typeof spec === 'string' ? spec : 'fromInput' in spec ? z.string().parse(this.input[spec.fromInput]) :
            renderCommandTemplate(spec.template, { ...this.input, ...this.resource,
              ...(spec.fromResource && { value: this.resource[spec.fromResource] }) });
          const usernameVal = step.username !== undefined ? evaluateExpr(step.username, ctx) : undefined;
          const username = typeof usernameVal === 'string' ? usernameVal : undefined;
          await check();
          const ssh = await new SshExchangeCarrier(c, this.options.secrets).execute({ handle, username, command, targetId,
            operationId: step.operation, effect: write ? 'write' : 'read', resourceType: step.resourceType ?? m.resourceType, timeoutMs: limits.timeoutMs });
          result = { status: 200, ok: write || ssh.exitCode === 0, definitive: false, data: ssh };
          if (step.saveTask) save?.('ssh:' + targetId, { ...outputs, [step.id]: { exitCode: ssh.exitCode } });
          if (!result.ok) return result;
          wrote ||= write;
        } else if (step.carrier === 'pinned-cli') {
          const params = this.params();
          const args = expandCliArgs(step.args, this.resource, ctx, params);
          const proofIds = [ctx.meta?.effectId, ctx.meta?.requestDigest].filter((v): v is string => typeof v === 'string');
          await check();
          const cli = await executePinnedCli(c, {
            operationId: step.operation,
            effect: write ? 'write' : 'read',
            resourceType: step.resourceType ?? m.resourceType,
            resourceSlots: this.resource,
            templateParams: params,
            args,
            env: strings(step.env, ctx),
            responseMode: step.responseMode,
            timeoutMs: limits.timeoutMs,
          }, { beforeSend: check, extraSecrets: this.redactions, proofIds });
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
            save?.(taskId, { ...outputs, [step.id]: { exitCode: cli.exitCode, data: cli.data ?? null } });
          }
          if (!result.ok) return wrote ? { ...result, definitive: false } : result;
          wrote ||= write;
        } else {
          const effect = step.effect ?? (['GET', 'HEAD'].includes(step.method) ? 'read' : 'write');
          if (!write && effect === 'write') throw Error('WRITE_DENIED');
          const consumer = steps.slice(index + 1).find(s => s.carrier === 'ssh' && s.authFromStep === step.id);
          const headers = strings(step.headers, ctx);
          if (step.idempotencyHeader) headers[step.idempotencyHeader] = digest([ctx.meta?.effectId, targetId, step.id]);
          const etag = ctx.meta?.etag;
          if (step.ifMatchHeader && typeof etag === 'string' && etag && !etag.startsWith('W/')) headers['If-Match'] = etag;
          const body = evaluateExpr({ json: step.json, form: step.form, multipart: step.multipart }, ctx);
          await check();
          result = await executeHttpExchange(c, { ...asRow(body), operationId: step.operation ?? m.id, method: step.method,
            pathTemplate: step.path, effect, resourceType: step.resourceType ?? m.resourceType, resourceSlots: this.resource, templateParams: this.params(),
            query: strings(step.query, ctx), headers, responseMode: step.responseMode,
            secretInjections: step.secretInjections, secretOutput: step.secretOutput },
          { limits, secrets: this.options.secrets, targetId, consumerOperationId: consumer?.operation,
            beforeSend: check, fetchArchive: spec => this.archive(spec) });
          if (result.handle) { this.handles.set(step.id, result.handle); continue; }
          // A later rejection cannot prove that an earlier mutation had no effect.
          if (!result.ok) return wrote ? { ...result, definitive: false } : result;
          wrote ||= effect === 'write';
          if (step.saveTask) {
            const task = [step.saveTask.idPath, ...step.saveTask.fallbackIdPaths ?? []]
              .map(ptr => getJsonPointer(result!.data, ptr)).find(v => typeof v === 'string' && v || Number.isSafeInteger(v));
            if (task !== undefined) {
              ctx.task = { taskId: String(task), id: String(task) };
              save?.(String(task), { ...outputs, [step.id]: result.data ?? null });
            } else if (!step.saveTask.ifPresent) throw Error('MISSING_TASK');
          }
        }
        if (result.sampleHeader) this.times.push(timestamp(result.sampleHeader));
        this.truncated ||= !!result.truncated;
        this.data = outputs[step.id] = scrub(result.data ?? null, this.redactions);
        ctx.observed = asRow(this.data);
      }
      return result;
    } finally {
      for (const handle of this.handles.values()) this.options.secrets.revoke(handle.internalId);
    }
  }
}
