import { z } from 'zod';
import { assertSafeJsonValue, evaluateExpr } from '../adapters/json-safety.ts';
import { computeAdapterUnits, extractFields, runAdapterHook, runInterpret, runVerify } from '../adapters/runner.ts';
import { validateFieldMap, type OperationAdapterManifest } from '../adapters/schema.ts';
import { evidence, sealedTarget, snapshot, type Baseline, type Evidence, type LocalOptions,
  type Plan, type Target } from '../connectors/target.ts';
import { visible } from '../connectors/types.ts';
import { digest, Seals } from '../seal.ts';
import { asRow, ExchangeSession, renderSteps, batches, type SessionOptions } from './session.ts';

type Row = Record<string, unknown>;
export interface AdapterTargetOptions extends LocalOptions, SessionOptions {
  manifest: OperationAdapterManifest;
  moduleSource?: string;
  resourceSlots: Row;
  candidate?: Row;
}
type AttemptRecord = {
  input: Row; state: Row; units: number; since: number; adapter: string;
  items?: unknown[];
};
type Task = { taskId: string; requestDigest: string; stepOutputs: Row };
type Interpretation = Awaited<ReturnType<typeof runInterpret>>;
const taskKey = (id: string, item?: unknown) => (item === undefined ? id : digest([id, item])) + '.task';

function assertClean(value: unknown, secrets: readonly string[]) {
  assertSafeJsonValue(value);
  const data = JSON.stringify(value);
  if (secrets.some(s => s && (data.includes(s) || data.includes(JSON.stringify(s).slice(1, -1)))))
    throw Error('UNSAFE_PAYLOAD');
}

export function createAdapterTarget(options: AdapterTargetOptions): Target {
  const { policy: p, manifest: m, moduleSource: source, resourceSlots: slots, candidate } = options;
  const a = p.action;
  if (a.kind !== 'adapter' || a.adapterId !== m.id || a.binding !== m.binding || a.effect !== m.effect ||
      a.resourceType !== m.resourceType || a.carrier !== m.carrier || digest(a.resourceSlots) !== digest(slots) ||
      m.level && !visible(m.level, p.level)) throw Error('ADAPTER_MISMATCH');
  assertSafeJsonValue(slots);
  const envelopes = Object.fromEntries([...options.connections].map(([binding, c]) => [binding, c.envelope]));
  const adapter = digest([m, source, slots, a.adapterDigest, envelopes]);
  const seals = new Seals(options.stateDir, options.signingKey, { artifactStore: options.artifactStore });
  const runtime = { ...options, extraSecrets: [options.signingKey, ...options.extraSecrets ?? []] };
  const create = (input: Row, resource = slots) => new ExchangeSession(runtime, m, resource, input);
  let previous: { snapshot: string; session: ExchangeSession; rules: Row } | undefined;

  async function read(): Promise<Baseline> {
    const session = create(candidate ?? {});
    session.ctx.meta = { delegatedAutoApprove: p.delegatedAutoApprove === true };
    assertClean(session.input, session.redactions);
    await session.read(m.reads);
    if (session.truncated) throw Error('INCOMPLETE_BASELINE');
    const { ctx } = session;
    const rules = asRow(m.plan && 'hook' in m.plan ? await runAdapterHook(source, m.plan.hook, ctx) :
      evaluateExpr(m.plan ?? {}, ctx));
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
    const ctx = { ...session.ctx, input: validated, state: asRow(live.state) };
    let rules = match?.rules;
    if (!rules || digest(session.input) !== digest(validated)) rules = asRow(m.plan && 'hook' in m.plan ?
      await runAdapterHook(source, m.plan.hook, ctx) : evaluateExpr(m.plan ?? {}, ctx));
    if (rules.check !== undefined && rules.check !== true) throw Error('PLAN_BLOCKED');
    const units = z.int().positive().parse(rules.units ?? computeAdapterUnits(m, slots));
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
    if (!m.healthy && m.effect !== 'probe' || !seals.has(id + '.attempt')) return false;
    const record = seals.get<AttemptRecord>(id + '.attempt');
    if (record.adapter !== adapter) return false;
    const session = create(record.input);
    session.ctx.state = record.state;
    session.ctx.meta = { effectId: id, since };
    await session.read(m.healthy?.reads ?? m.reads);
    if (!fresh(session, since)) return false;
    if (m.healthy?.extract) session.ctx.observed = extractFields(session.data, m.healthy.extract);
    const verify = m.healthy?.hook ? { hook: m.healthy.hook } : m.healthy?.verify ?? (m.effect === 'probe' ? m.verify : undefined);
    return verify !== undefined && runVerify(verify, source, session.ctx);
  }

  async function reconcileOne(id: string, record: AttemptRecord & { requestDigest: string }, item?: unknown): Promise<Evidence | undefined> {
    const key = taskKey(id, item);
    const task = seals.has(key) ? seals.get<Task>(key) : undefined;
    if (task && task.requestDigest !== record.requestDigest) throw Error('TASK_MISMATCH');
    const field = m.pipeline?.find(s => s.forEachResource)?.forEachResource ??
      (m.render && 'forEachResource' in m.render ? m.render.forEachResource : undefined);
    const session = create(record.input, item === undefined ? slots : { ...slots, item, ...(field && { [field + '_item']: item }) });
    const ctx = session.ctx;
    ctx.meta = { effectId: id, requestDigest: record.requestDigest, since: record.since, units: record.units };
    ctx.state = record.state;
    if (task) {
      ctx.task = { taskId: task.taskId, id: task.taskId, stepOutputs: task.stepOutputs };
      ctx.steps = task.stepOutputs;
    }
    await session.read(m.reconcile?.reads ?? m.reads);
    if (session.truncated || (m.effect === 'probe' || m.freshness) && !fresh(session, record.since)) return;
    const spec = m.reconcile ?? m.interpret;
    const result = await runInterpret(spec, source, session.data, ctx);
    ctx.observed = { ...asRow(session.data), ...result.extracted };
    if (result.state === 'rejected' || result.state === 'stale')
      return proof(session, id, record.requestDigest, item === undefined ? record.units : 1, result);
    if (result.state === 'accepted') {
      // A lookup can recover a lost task handle. Only follow it through the declared read steps.
      if (!task && result.taskId && m.reconcile) {
        assertClean(result.taskId, session.redactions);
        seals.put(key, { taskId: result.taskId, requestDigest: record.requestDigest, stepOutputs: {} });
        return reconcileOne(id, record, item);
      }
      return;
    }
    const verified = m.verify !== undefined && await runVerify(m.verify, source, ctx);
    if (m.verify !== undefined && !verified) return;
    if (verified && result.state === 'unknown' && (!spec || !('hook' in spec && spec.hook) && !('phasePath' in spec && spec.phasePath)))
      result.state = 'applied';
    if (!spec && !verified) return;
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
      const ctx = { ...session.ctx, input, state, meta };
      const steps = m.effect === 'probe' ? [] : await renderSteps(m, source, ctx);
      if (!steps.length && m.effect !== 'probe') throw Error('MISSING_RENDER');
      const { items, groups } = batches(steps, slots);
      if (items && items.length !== units) throw Error('UNITS_MISMATCH');
      const record = { input, state, units, adapter, items, since: Date.now() };
      return { plan: proposal, record, async execute(check, vault) {
        await check();
        if (m.effect === 'probe') return;
        const completed = new Set<unknown>();
        for (const group of groups) {
          const { resource, item } = group;
          const run = new ExchangeSession(runtime, m, resource, input, { state, meta, reads: ctx.reads, steps: group.outputs() });
          const key = taskKey(effectId, item);
          const save = (taskId: string, stepOutputs: Row) => {
            assertClean({ taskId, stepOutputs }, run.redactions);
            vault.put(key, { taskId, requestDigest, stepOutputs });
          };
          const response = await run.run(group.steps, String(item ?? p.target), check, save);
          group.remember(run.ctx.steps!);
          if (!response) return;
          if (response.definitive) {
            if (!items) vault.put(effectId + '.done', { effectId, requestDigest, applied: 0,
              result: response.status === 412 ? 'stale' : 'rejected' });
            return;
          }
          if (!response.ok || response.handle || run.truncated) return;
          run.ctx.meta = { ...meta, status: response.status };
          const interpreted = await runInterpret(m.interpret, source, run.data, run.ctx);
          if (interpreted.taskId && !vault.has(key)) save(interpreted.taskId, run.ctx.steps!);
          if (!m.interpret || m.reconcile || ![200, 201, 204].includes(response.status) || interpreted.state !== 'applied') continue;
          run.ctx.observed = { ...asRow(run.data), ...interpreted.extracted };
          if (m.verify !== undefined && !await runVerify(m.verify, source, run.ctx)) return;
          if (items) {
            if (item !== undefined && (interpreted.applied ?? 1) === 1) completed.add(item);
            continue;
          }
          const done = proof(run, effectId, requestDigest, units, interpreted);
          if (done && done.applied === units) vault.put(effectId + '.done', done);
        }
        if (items && completed.size === items.length && groups.length === items.length && !Object.keys(m.output).length)
          vault.put(effectId + '.done', { effectId, requestDigest, applied: units, result: 'applied',
            perTarget: Object.fromEntries(items.map(item => [String(item), 'applied'])) });
      } };
    },
    async reconcile(id, record) {
      if (record.adapter !== adapter || !m.reconcile && m.effect !== 'probe') return;
      if (!record.items) return reconcileOne(id, record);
      const perTarget: NonNullable<Evidence['perTarget']> = Object.create(null);
      let applied = 0;
      for (const item of record.items) {
        const result = await reconcileOne(id, record, item);
        if (!result) return;
        applied += result.applied;
        perTarget[String(item)] = result.applied ? 'applied' : 'failed';
      }
      return { effectId: id, requestDigest: record.requestDigest, applied, perTarget, result: applied ? 'applied' : 'rejected',
        ...(applied && applied < record.units ? { detail: 'PARTIAL_HOSTS' } : {}) };
    },
  });
  return { ...target, plan, healthy, forCandidate(input) {
    return createAdapterTarget({ ...options, candidate: validateFieldMap(m.input, input) });
  } };
}
