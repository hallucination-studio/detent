import { runIsolatedModule } from '../adapters/isolate.ts';
import { runInterpret, runVerify } from '../adapters/runner.ts';
import { validateFieldMap, type OperationAdapterManifest } from '../adapters/schema.ts';
import { assertSafeJsonValue } from '../adapters/json-safety.ts';
import { observation, visible, type Classification, type ObservationEnvelope } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { scrub } from './http.ts';
import { asRow, ExchangeSession, renderSteps, batches, type SessionOptions } from './session.ts';

type Row = Record<string, unknown>;
export class AdapterObserver {
  private readonly last = new Map<string, { time: number; seen: number }>();
  constructor(private readonly options: SessionOptions) {}

  async read(manifest: OperationAdapterManifest, moduleSource: string | undefined, resourceSlots: Row,
    input: unknown, audience: Classification, options: Pick<SessionOptions, 'limits' | 'extraSecrets'> = {}): Promise<ObservationEnvelope> {
    const source = manifest.id;
    const connection = this.options.connections.get(manifest.binding);
    const level = connection?.envelope.level;
    if (manifest.effect === 'write' || !visible(manifest.level ?? level ?? 'restricted', audience) ||
        level && !visible(level, audience))
      return observation('adapter', source, 'unauthorized', '来源或范围未获授权');
    if (!connection)
      return observation('adapter', source, 'unconfigured', '尚未配置连接');
    try {
      assertSafeJsonValue(resourceSlots);
      const validated = validateFieldMap(manifest.input, input);
      const runtime = { ...this.options, limits: options.limits ?? this.options.limits,
        extraSecrets: [...this.options.extraSecrets ?? [], ...options.extraSecrets ?? []] };
      const session = new ExchangeSession(runtime, manifest, resourceSlots, validated);
      const raw = JSON.stringify(validated);
      if (session.redactions.some(v => v && raw.includes(v))) throw Error('UNSAFE_INPUT');
      await session.read(manifest.reads);
      const steps = await renderSteps(manifest, moduleSource, session.ctx);
      const times: number[] = [];
      let data = session.data;
      if (manifest.reads?.length) times.push(session.sampleTime());
      if (steps.length) {
        const { groups, items } = batches(steps, resourceSlots);
        const results: unknown[] = [];
        for (const group of groups) {
          const { resource, item } = group;
          const run = new ExchangeSession(runtime, manifest, resource, validated, { reads: session.ctx.reads, steps: group.outputs() });
          const response = await run.run(group.steps, String(item ?? digest(resource)), async () => undefined);
          group.remember(run.ctx.steps!);
          if (response?.status === 401 || response?.status === 403) throw Error('UNAUTHORIZED');
          if (!response?.ok || response.handle) throw Error('READ_HTTP_' + (response?.status ?? 'FAILED'));
          times.push(run.sampleTime());
          session.truncated ||= run.truncated;
          session.ctx.steps = run.ctx.steps;
          if (!items || item !== undefined) results.push(run.data);
        }
        data = items ? results : results[0];
      } else if (!manifest.reads?.length) throw Error('NO_READ');
      if (manifest.transform)
        data = await runIsolatedModule(moduleSource ?? '', manifest.transform.hook, { ...session.ctx, data },
          { allowArray: true, maxInputBytes: 2 << 20, maxOutputBytes: 2 << 20 });
      data = scrub(data, session.redactions);
      const limits = session.limits;
      let truncated = session.truncated;
      if (Array.isArray(data) && data.length > limits.maxRows) { truncated = true; data = data.slice(0, limits.maxRows); }
      if (typeof data === 'string') {
        if (Buffer.byteLength(data) > limits.maxBytes) {
          truncated = true;
          data = Buffer.from(data).subarray(0, limits.maxBytes).toString().replace(/\ufffd$/, '');
        }
      } else if (Array.isArray(data)) {
        let bytes = 2;
        const end = data.findIndex((row, i) => (bytes += Buffer.byteLength(JSON.stringify(row)) + Number(i > 0)) > limits.maxBytes);
        if (end >= 0) { truncated = true; data = data.slice(0, end); }
      } else if (Buffer.byteLength(JSON.stringify(data)) > limits.maxBytes) { truncated = true; data = undefined; }
      const time = Math.min(...times);
      const maxStalenessSeconds = manifest.freshness?.maxStalenessSeconds;
      if (!Number.isFinite(time) || Math.abs(time) > 8.64e15)
        return observation('adapter', source, 'ok', '采样时间未知', {
          data, truncated, ...(maxStalenessSeconds !== undefined && { maxStalenessSeconds }),
          coverage: '仅核实读取结果',
        });
      const key = digest([source, resourceSlots, validated, audience]);
      const now = Date.now(), previous = this.last.get(key);
      const maxAge = maxStalenessSeconds ?? 120;
      const stopped = previous && time <= previous.time && now - previous.seen >= maxAge * 1000;
      const sampleAgeSeconds = (now - time) / 1000;
      const stale = !!stopped || sampleAgeSeconds < -5 || sampleAgeSeconds > maxAge;
      const details = { data, truncated, sampleTime: new Date(time).toISOString(), sampleAgeSeconds,
        maxStalenessSeconds: maxAge, stale };
      if (previous && time < previous.time)
        return observation('adapter', source, 'conflicting_evidence', '样本时间比上一次更早', details);
      if (!previous || time > previous.time) this.last.set(key, { time, seen: now });
      return observation('adapter', source, 'ok', stale ? '无法据此判断现状' : '取得带时间的样本',
        { ...details, coverage: stopped ? '样本时间已停止推进' : source });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (['MISSING_CONNECTION', 'MISSING_READ_IDENTITY', 'MISSING_WRITE_IDENTITY'].includes(code))
        return observation('adapter', source, 'unconfigured', '尚未配置连接或凭据');
      if (['UNAUTHORIZED', 'OPERATION_DENIED', 'QUERY_DENIED', 'COMMAND_DENIED', 'ARG_DENIED', 'SUBCOMMAND_DENIED', 'ENV_DENIED'].includes(code))
        return observation('adapter', source, 'unauthorized', '来源或范围未获授权');
      if (code === 'READ_HTTP_404')
        return observation('adapter', source, 'unavailable', '目标资源不存在或仓库为空（HTTP 404）');
      if (code === 'READ_HTTP_400' || code === 'READ_HTTP_422')
        return observation('adapter', source, 'unavailable', '上游拒绝请求参数或引用尚未就绪（' + code.replace('READ_', '') + '）');
      if (['INVALID_FIELD', 'MISSING_FIELD', 'UNEXPECTED_FIELD'].includes(code))
        return observation('adapter', source, 'unavailable', '观测输入字段不符合适配器契约（' + code + '）');
      if (code === 'SSH_UNCERTAIN')
        return observation('adapter', source, 'unavailable', 'SSH 会话连接失败或超时（SSH_UNCERTAIN）');
      if (['CLI_TIMEOUT', 'CLI_NOT_EXECUTABLE', 'CLI_FAILED', 'INVALID_CLI_JSON'].includes(code) || code.startsWith('CLI_EXIT_'))
        return observation('adapter', source, 'unavailable', '命令执行失败或超时（' + code + '）');
      return observation('adapter', source, 'unavailable', '未能读取来源');
    }
  }

  async evaluateWatch(manifest: OperationAdapterManifest, moduleSource: string | undefined, resourceSlots: Row,
    input: unknown, audience: Classification, expected?: unknown) {
    const sample = await this.read(manifest, moduleSource, resourceSlots, input, audience);
    const unknown = { terminal: false, state: 'unknown', summary: sample.summary };
    if (sample.status !== 'ok' || sample.truncated || sample.stale || manifest.freshness && !sample.sampleTime) return unknown;
    const ctx = { input: validateFieldMap(manifest.input, input), resource: resourceSlots,
      observed: asRow(sample.data), meta: { expected } };
    const result = await runInterpret(manifest.interpret, moduleSource, sample.data, ctx);
    ctx.observed = { ...ctx.observed, ...result.extracted };
    if (result.state === 'rejected' || result.state === 'stale')
      return { terminal: true, state: result.state, summary: '已核实目标未生效。', data: sample.data };
    const passed = manifest.verify === undefined ? undefined : await runVerify(manifest.verify, moduleSource, ctx);
    if (passed === false) return unknown;
    const spec = manifest.interpret;
    const extractOnly = spec && !('hook' in spec) && !spec.phasePath && !spec.map && spec.extract;
    const state = passed && (!spec || extractOnly && result.state === 'unknown') ? 'applied' : result.state;
    return { terminal: ['applied', 'rejected', 'stale'].includes(state), state, summary: sample.summary, data: sample.data };
  }
}
