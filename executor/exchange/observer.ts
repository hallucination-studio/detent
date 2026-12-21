import { callAdapter, runInterpret, runVerify } from '../adapters/runner.ts';
import { validateFieldMap, type AdapterModule } from '../adapters/schema.ts';
import { assertSafeJsonValue } from '../adapters/json-safety.ts';
import { observation, visible, type Classification, type Limits, type ObservationEnvelope } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { scrub } from './http.ts';
import { asRow, ExchangeSession, readHttpError, targetItems, type SessionOptions } from './session.ts';

type Row = Record<string, unknown>;
// Apply the response budget only after redaction and any private transforms.
export function boundObservation(data: unknown, limits: Limits, truncated = false) {
  if (Array.isArray(data)) {
    let bytes = 2;
    const end = data.findIndex((row, i) => i >= limits.maxRows ||
      (bytes += Buffer.byteLength(JSON.stringify(row)) + Number(i > 0)) > limits.maxBytes);
    if (end >= 0) return { data: data.slice(0, end), truncated: true };
  } else if (typeof data === 'string') {
    if (Buffer.byteLength(data) > limits.maxBytes)
      return { data: Buffer.from(data).subarray(0, limits.maxBytes).toString().replace(/\ufffd$/, ''), truncated: true };
  } else if (data !== undefined) {
    const raw = JSON.stringify(data);
    const byteLength = Buffer.byteLength(raw);
    if (byteLength > limits.maxBytes) {
      const preview = { _truncated: true, byteLength, keys: [] as string[], excerpt: '' };
      let remaining = limits.maxBytes - Buffer.byteLength(JSON.stringify(preview));
      if (remaining < 0) return { data: undefined, truncated: true };
      for (const key of Object.keys(data ?? {}).slice(0, 64)) {
        const size = Buffer.byteLength(JSON.stringify(key)) + Number(preview.keys.length > 0);
        if (size > remaining) break;
        preview.keys.push(key);
        remaining -= size;
      }
      // Budget the JSON-escaped excerpt, stopping at a Unicode code point boundary.
      let end = 0;
      for (const ch of raw) {
        remaining -= Buffer.byteLength(JSON.stringify(ch)) - 2;
        if (remaining < 0) break;
        end += ch.length;
      }
      preview.excerpt = raw.slice(0, end);
      return { data: preview, truncated: true };
    }
  }
  return { data, truncated };
}

export class AdapterObserver {
  private readonly last = new Map<string, { time: number; seen: number }>();
  constructor(private readonly options: SessionOptions) {}

  async read(adapter: AdapterModule, resourceSlots: Row,
    input: unknown, audience: Classification, options: Pick<SessionOptions, 'limits' | 'extraSecrets' | 'canReadRepo'> = {}): Promise<ObservationEnvelope> {
    const { meta, exports } = adapter;
    const source = meta.id;
    const connection = this.options.connections.get(meta.binding);
    const level = connection?.envelope.level;
    if (meta.effect === 'write' || !visible(meta.level ?? level ?? 'restricted', audience) ||
        level && !visible(level, audience))
      return observation('adapter', source, 'unauthorized', '来源或范围未获授权');
    if (!connection)
      return observation('adapter', source, 'unconfigured', '尚未配置连接');
    try {
      assertSafeJsonValue(resourceSlots);
      const validated = validateFieldMap(meta.input, input);
      const runtime = { ...this.options, level: meta.level ?? level ?? audience, limits: options.limits ?? this.options.limits,
        canReadRepo: options.canReadRepo ?? this.options.canReadRepo,
        extraSecrets: [...this.options.extraSecrets ?? [], ...options.extraSecrets ?? []] };
      const session = new ExchangeSession(runtime, adapter, resourceSlots, validated);
      const raw = JSON.stringify(validated);
      if (session.redactions.some(v => v && raw.includes(v))) throw Error('UNSAFE_INPUT');
      await session.read();
      const times: number[] = [];
      const hasReads = Object.keys(session.ctx.reads!).length > 0;
      if (hasReads) times.push(session.sampleTime());
      let data = session.data;
      if (exports.includes('render') || exports.includes('nextStep')) {
        const items = targetItems(adapter, resourceSlots);
        const run = async (scope: ExchangeSession, target: string) => {
          const response = await scope.run(target, async () => undefined);
          if (!response && items && scope === session) return;
          if (response?.status === 401 || response?.status === 403) throw Error('UNAUTHORIZED');
          if (!response?.ok || response.handle) throw readHttpError(response);
          times.push(scope.sampleTime());
          session.truncated ||= scope.truncated;
          return scope.data;
        };
        data = await run(session, digest(resourceSlots));
        if (items && meta.perTarget !== false && exports.includes('nextStep')) {
          const results = [];
          for (const item of items) results.push(await run(session.forTarget(item), String(item)));
          data = results;
        }
      } else if (!hasReads) throw Error('NO_READ');
      if (exports.includes('transform')) data = await callAdapter(adapter, 'transform', { ...session.ctx, data }, true);
      const bounded = boundObservation(scrub(data, session.redactions), session.limits, session.truncated);
      data = bounded.data;
      const { truncated } = bounded;
      const time = Math.min(...times);
      const maxStalenessSeconds = meta.freshness?.maxStalenessSeconds;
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
      const rejected = /^READ_HTTP_(400|422)(?::([a-zA-Z0-9_.-]{1,64}))?$/.exec(code);
      if (rejected) {
        const [, status, detail] = rejected;
        return observation('adapter', source, 'unavailable',
          '上游拒绝请求参数或引用尚未就绪（HTTP_' + status + (detail ? ':' + detail : '') + '）',
          detail ? { data: { code: detail } } : {});
      }
      if (['INVALID_FIELD', 'MISSING_FIELD', 'UNEXPECTED_FIELD'].includes(code))
        return observation('adapter', source, 'unavailable', '观测输入字段不符合适配器契约（' + code + '）');
      if (code === 'SSH_UNCERTAIN')
        return observation('adapter', source, 'unavailable', 'SSH 会话连接失败或超时（SSH_UNCERTAIN）');
      if (['CLI_TIMEOUT', 'CLI_NOT_EXECUTABLE', 'CLI_FAILED', 'INVALID_CLI_JSON'].includes(code) || code.startsWith('CLI_EXIT_'))
        return observation('adapter', source, 'unavailable', '命令执行失败或超时（' + code + '）');
      return observation('adapter', source, 'unavailable', '未能读取来源');
    }
  }

  async evaluateWatch(adapter: AdapterModule, resourceSlots: Row,
    input: unknown, audience: Classification, expected?: unknown) {
    const { meta, exports } = adapter;
    const sample = await this.read(adapter, resourceSlots, input, audience);
    const unknown = { terminal: false, state: 'unknown', summary: sample.summary };
    if (sample.status !== 'ok' || sample.truncated || sample.stale || meta.freshness && !sample.sampleTime) return unknown;
    const ctx = { input: validateFieldMap(meta.input, input), resource: resourceSlots,
      observed: asRow(sample.data), meta: { expected } };
    const result = await runInterpret(adapter, 'interpret', sample.data, ctx);
    ctx.observed = { ...ctx.observed, ...result.extracted };
    if (result.state === 'rejected' || result.state === 'stale')
      return { terminal: true, state: result.state, summary: '已核实目标未生效。', data: sample.data };
    const passed = exports.includes('verify') ? await runVerify(adapter, ctx) : undefined;
    if (passed === false) return unknown;
    const state = passed && !exports.includes('interpret') ? 'applied' : result.state;
    return { terminal: ['applied', 'rejected', 'stale'].includes(state), state, summary: sample.summary, data: sample.data };
  }
}
