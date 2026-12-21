import { z } from 'zod';
import { assertSafeJsonValue } from '../adapters/json-safety.ts';
import { callAdapter, computeAdapterUnits, runInterpret, runVerify } from '../adapters/runner.ts';
import { validateFieldMap, type AdapterModule } from '../adapters/schema.ts';
import { evidence, sealedTarget, snapshot, type Baseline, type Evidence, type LocalOptions,
  type Plan, type Target } from '../connectors/target.ts';
import { visible } from '../connectors/types.ts';
import { digest, Seals } from '../seal.ts';
import { asRow, ExchangeSession, targetItems, type SessionOptions } from './session.ts';

type Row = Record<string, unknown>;
export interface AdapterTargetOptions extends LocalOptions, SessionOptions {
  adapter: AdapterModule;
  resourceSlots: Row;
  candidate?: Row;
}
type AttemptRecord = {
  input: Row; state: Row; units: number; since: number; adapter: string;
  items?: unknown[];
};
type Task = { taskId: string; requestDigest: string; stepOutputs: Row };
type Interpretation = Awaited<ReturnType<typeof runInterpret>>;
type HostOutcomes = NonNullable<Evidence['perTarget']>;
const taskKey = (id: string, item?: unknown) => (item === undefined ? id : digest([id, item])) + '.task';

function batchProof(effectId: string, requestDigest: string, units: number, perTarget: HostOutcomes): Evidence | undefined {
  const outcomes = Object.values(perTarget);
  const applied = outcomes.filter(v => v === 'applied').length;
  const failed = outcomes.filter(v => v === 'failed').length;
  if (applied + failed !== units || outcomes.length !== units) return;
  return { effectId, requestDigest, applied, perTarget, result: applied ? 'applied' : 'rejected',
    ...(applied && failed ? { detail: 'PARTIAL_HOSTS' } : {}) };
}

function assertClean(value: unknown, secrets: readonly string[]) {
  assertSafeJsonValue(value);
  const data = JSON.stringify(value);
  if (secrets.some(s => s && (data.includes(s) || data.includes(JSON.stringify(s).slice(1, -1)))))
    throw Error('UNSAFE_PAYLOAD');
}

export function createAdapterTarget(options: AdapterTargetOptions): Target {
  const { policy: p, adapter: module, resourceSlots: slots, candidate } = options;
  const { meta: m, exports } = module;
  const has = (name: string) => exports.includes(name);
  const a = p.action;
  if (a.kind !== 'adapter' || a.adapterId !== m.id || a.binding !== m.binding || a.effect !== m.effect ||
      a.resourceType !== m.resourceType || a.carrier !== m.carrier || digest(a.resourceSlots) !== digest(slots) ||
      m.level && !visible(m.level, p.level)) throw Error('ADAPTER_MISMATCH');
  assertSafeJsonValue(slots);
  const envelopes = Object.fromEntries([...options.connections].map(([binding, c]) => [binding, c.envelope]));
  const adapter = digest([m, module.moduleSource, module.extraFiles, slots, a.adapterDigest, envelopes]);
  const seals = new Seals(options.sealBackend ? undefined : options.stateDir, options.signingKey, {
    backend: options.sealBackend,
    artifactStore: options.artifactStore,
    artifactDomain: options.artifactDomain,
  });
  const runtime = { ...options, level: p.level, extraSecrets: [options.signingKey, ...options.extraSecrets ?? []] };
  const create = (input: Row, resource = slots) => new ExchangeSession(runtime, module, resource, input);
  let previous: { snapshot: string; session: ExchangeSession; rules: Row } | undefined;

  async function read(): Promise<Baseline> {
    const session = create(candidate ?? {});
    session.ctx.meta = { delegatedAutoApprove: p.delegatedAutoApprove === true };
    assertClean(session.input, session.redactions);
    await session.read();
    if (session.truncated) throw Error('INCOMPLETE_BASELINE');
    const { ctx } = session;
    const rules = has('plan') ? asRow(await callAdapter(module, 'plan', ctx)) : {};
    const state = rules.state ?? (m.effect === 'probe' ? {} : ctx.reads);
    const version = rules.version ?? session.etag ?? digest(state);
    if (typeof version !== 'string' && !Number.isSafeInteger(version)) throw Error('INVALID_VERSION');
    const live: Baseline = { contract: 'detent-cas-v1', version: String(version), state, stopVerified: true,
      stop: m.stop ?? '停止后续请求，按原操作标识回查。' };
    previous = { snapshot: snapshot(live), session, rules };
    return live;
  }

  async function plan(input: unknown, live: Baseline): Promise<Plan> {
    const validated = validateFieldMap(m.input, input);
    const match = previous?.snapshot === snapshot(live) ? previous : undefined;
    const session = match?.session ?? create(validated);
    if (!match) session.ctx.meta = { delegatedAutoApprove: p.delegatedAutoApprove === true };
    const ctx = { ...session.ctx, input: validated, state: asRow(live.state) };
    let rules = match?.rules;
    if (!rules || digest(session.input) !== digest(validated)) rules = has('plan') ? asRow(await callAdapter(module, 'plan', ctx)) : {};
    if (rules.check !== undefined && rules.check !== true) throw Error('PLAN_BLOCKED');
    const units = computeAdapterUnits(m, slots);
    if (rules.units !== undefined && rules.units !== units) throw Error('UNITS_MISMATCH');
    const payload = { candidate: validated, adapter,
      ...(rules.delegateReady !== undefined && { delegateReady: rules.delegateReady === true }),
      ...(rules.payload !== undefined && { payload: rules.payload }) };
    assertClean(payload, session.redactions);
    return { payload, units, impact: z.string().max(512).parse(rules.impact ?? m.impact ?? m.description ?? m.id),
      ...(rules.delegateReady !== undefined && { delegateReady: rules.delegateReady === true }) };
  }

  function proof(session: ExchangeSession, effectId: string, requestDigest: string, units: number,
    result: Interpretation): Evidence | undefined {
    if (result.state === 'accepted' || result.state === 'unknown') return;
    const applied = result.state === 'applied' ? result.applied ?? units : 0;
    if (applied > units || result.state === 'applied' && !applied || result.state !== 'applied' && result.applied)
      throw Error('INVALID_PROOF');
    if (result.perTarget && (Object.keys(result.perTarget).length !== units ||
        Object.values(result.perTarget).filter(v => v === 'applied').length !== applied)) throw Error('INVALID_PROOF');
    if (result.perTarget && !m.perTargetAliases && units > 1 && typeof m.units !== 'number') {
      const targets = slots[m.units.countResource];
      if (!Array.isArray(targets) || targets.some(id => !Object.hasOwn(result.perTarget!, String(id))))
        throw Error('INVALID_PROOF');
    }
    let verifiedOutput: Row | undefined;
    if (applied === units && (result.output || Object.keys(m.output).length)) {
      verifiedOutput = Object.keys(m.output).length ? validateFieldMap(m.output, result.output ?? {}) : result.output;
      assertClean(verifiedOutput, session.redactions);
      if (Buffer.byteLength(JSON.stringify(verifiedOutput)) > 16384) throw Error('OUTPUT_LIMIT');
    }
    return evidence.parse({ effectId, requestDigest, applied, result: result.state,
      ...(result.perTarget && { perTarget: result.perTarget }), ...(result.detail && { detail: result.detail }),
      ...(verifiedOutput && { verifiedOutput }) });
  }

  function fresh(session: ExchangeSession, since: number) {
    const time = session.sampleTime(), age = Date.now() - time;
    return !session.truncated && Number.isFinite(time) && time >= since && age >= -5000 &&
      age <= (m.freshness?.maxStalenessSeconds ?? 120) * 1000;
  }
  async function healthy(id: string, since = 0) {
    if (!has('healthy') && m.effect !== 'probe' || !await seals.hasAsync(id + '.attempt')) return false;
    const record = await seals.getAsync<AttemptRecord>(id + '.attempt');
    if (record.adapter !== adapter) return false;
    const session = create(record.input);
    session.ctx.state = record.state;
    session.ctx.meta = { effectId: id, since };
    await session.read(has('healthyReads') ? 'healthyReads' : 'reads');
    if (!fresh(session, since)) return false;
    return has('healthy') ? runVerify(module, session.ctx, 'healthy') :
      m.effect === 'probe' && has('verify') && runVerify(module, session.ctx);
  }

  async function reconcileOne(id: string, record: AttemptRecord & { requestDigest: string }, item?: unknown): Promise<Evidence | undefined> {
    const key = taskKey(id, item);
    const task = await seals.hasAsync(key) ? await seals.getAsync<Task>(key) : undefined;
    if (task && task.requestDigest !== record.requestDigest) throw Error('TASK_MISMATCH');
    const session = create(record.input, item === undefined ? slots : { ...slots, item });
    const ctx = session.ctx;
    if (item !== undefined) Object.assign(ctx, { phase: 'target', item });
    ctx.meta = { effectId: id, requestDigest: record.requestDigest, since: record.since, units: record.units };
    ctx.state = record.state;
    if (task) {
      ctx.task = { taskId: task.taskId, id: task.taskId, stepOutputs: task.stepOutputs };
      ctx.steps = task.stepOutputs;
    }
    await session.read(has('reconcileReads') ? 'reconcileReads' : 'reads');
    if (session.truncated || (m.effect === 'probe' || m.freshness) && !fresh(session, record.since)) return;
    const hook = has('reconcile') ? 'reconcile' : 'interpret';
    const result = await runInterpret(module, hook, session.data, ctx);
    ctx.observed = { ...asRow(session.data), ...result.extracted };
    if (result.state === 'rejected' || result.state === 'stale')
      return proof(session, id, record.requestDigest, item === undefined ? record.units : 1, result);
    if (result.state === 'accepted') {
      // A lookup can recover a lost task handle. Only follow it through the declared read steps.
      if (!task && result.taskId && has('reconcile')) {
        assertClean(result.taskId, session.redactions);
        await seals.putAsync(key, { taskId: result.taskId, requestDigest: record.requestDigest, stepOutputs: {} });
        return reconcileOne(id, record, item);
      }
      return;
    }
    if (has('verify')) {
      if (!await runVerify(module, ctx)) return;
      if (!has(hook)) result.state = 'applied';
    }
    return proof(session, id, record.requestDigest, item === undefined ? record.units : 1, result);
  }

  const target = sealedTarget<AttemptRecord>(options, {
    read,
    async prepare(r, live) {
      const { effectId, units } = r, requestDigest = digest(r);
      const input = validateFieldMap(m.input, asRow(r.payload).candidate);
      if (!previous || previous.snapshot !== snapshot(live)) throw Error('STALE');
      const { session } = previous;
      const proposal = await plan(input, live);
      assertClean(r.payload, session.redactions);
      const state = asRow(live.state);
      const meta = { effectId, requestDigest, expectedVersion: r.expectedVersion, etag: session.etag, units, fencingEpoch: r.fencingEpoch };
      if (m.effect === 'write' && !has('render') && !has('nextStep')) throw Error('MISSING_RENDER');
      const targets = targetItems(module, slots);
      const items = has('nextStep') && m.perTarget !== false ? targets : undefined;
      if (targets && targets.length !== units) throw Error('UNITS_MISMATCH');
      const record = { input, state, units, adapter, items, since: Date.now() };
      return { plan: proposal, record, async execute(check, vault) {
        await check();
        if (m.effect === 'probe') return;
        const perTarget: HostOutcomes = Object.create(null);
        const shared = new ExchangeSession(runtime, module, slots, input, { state, meta, reads: session.ctx.reads });
        const executeGroup = async (run: ExchangeSession, item?: string | number): Promise<'applied' | 'failed' | 'next' | undefined> => {
          const key = taskKey(effectId, item);
          const save = async (taskId: string, stepOutputs: Row) => {
            assertClean({ taskId, stepOutputs }, run.redactions);
            await vault.putAsync(key, { taskId, requestDigest, stepOutputs });
          };
          const response = await run.run(String(item ?? p.target), check, save);
          if (!response) return targets && item === undefined ? 'next' : undefined;
          if (items && (response.truncated || run.truncated)) return;
          if (response.definitive) {
            if (items) return 'failed';
            await vault.putAsync(effectId + '.done', { effectId, requestDigest, applied: 0,
              result: response.status === 412 ? 'stale' : 'rejected' });
            return;
          }
          if (!response.ok || response.handle || run.truncated) return;
          if (items && item === undefined) return 'next';
          run.ctx.meta = { ...meta, status: response.status };
          const interpreted = await runInterpret(module, 'interpret', run.data, run.ctx);
          if (interpreted.taskId && !await vault.hasAsync(key)) await save(interpreted.taskId, run.ctx.steps!);
          if (!has('interpret') || has('reconcile') || ![200, 201, 204].includes(response.status)) return 'next';
          if (interpreted.state !== 'applied') {
            if (items && (interpreted.state === 'rejected' || interpreted.state === 'stale') && !interpreted.applied) return 'failed';
            return 'next';
          }
          run.ctx.observed = { ...asRow(run.data), ...interpreted.extracted };
          if (has('verify') && !await runVerify(module, run.ctx)) return;
          if (items) return (interpreted.applied ?? 1) === 1 ? 'applied' : undefined;
          const done = proof(run, effectId, requestDigest, units, interpreted);
          if (done && done.applied === units) await vault.putAsync(effectId + '.done', done);
          return 'next';
        };
        if (await executeGroup(shared) !== 'next' || !items) return;
        for (const item of items) {
          const host = String(item);
          try {
            const scope = shared.forTarget(item);
            const outcome = await executeGroup(scope, item);
            if (outcome !== 'next') perTarget[host] = outcome ?? 'unknown';
          } catch (error) {
            if (error instanceof Error && error.message === 'PROTECTION_HELD') throw error;
            perTarget[host] = 'unknown';
          }
        }
        if (!Object.keys(m.output).length) {
          const done = batchProof(effectId, requestDigest, units, perTarget);
          if (done) await vault.putAsync(effectId + '.done', done);
        }
      } };
    },
    async reconcile(id, record) {
      if (record.adapter !== adapter || !has('reconcile') && m.effect !== 'probe') return;
      if (!record.items) return reconcileOne(id, record);
      const perTarget: HostOutcomes = Object.create(null);
      for (const item of record.items) {
        const result = await reconcileOne(id, record, item).catch(() => undefined);
        perTarget[String(item)] = !result ? 'unknown' : result.applied ? 'applied' : 'failed';
      }
      return batchProof(id, record.requestDigest, record.units, perTarget);
    },
  });
  return { ...target, plan, healthy, forCandidate(input) {
    return createAdapterTarget({ ...options, candidate: validateFieldMap(m.input, input) });
  } };
}
