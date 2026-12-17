import { isPermittedServiceOrigin, type Classification } from '../../gitlab/src/index.ts';
import { observation, queryString, readEndpoint, responseBytes, visible, type Limits } from './types.ts';
import { z } from 'zod';
import { digest } from '../seal.ts';
import { sealedTarget, type Baseline, type LocalOptions, type Plan, type Target } from './target.ts';

export interface HttpSource {
  name: string;
  baseUrl: string;
  paths: string[];
  allowedParams?: string[];
  level: Classification;
  readToken?: string;
  readTokenEnv?: string;
  maxStalenessSeconds: number;
  windowSeconds?: number;
}

function timestamp(raw: unknown) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(raw));
}

// Use the oldest latest sample across series. A live neighbour must not hide a stopped collector.
function samples(value: unknown, result: number[], depth = 0) {
  if (!value || typeof value !== 'object' || depth > 12) return;
  for (const [key, item] of Object.entries(value)) {
    if (['timestamp', 'sampledAt', 'lastSampleAt'].includes(key)) result.push(timestamp(item));
    else if (key === 'timestamps' && Array.isArray(item)) result.push(Math.max(...item.map(timestamp)));
    else if (key === 'value' && Array.isArray(item)) result.push(timestamp(item[0]));
    else if (key === 'values' && Array.isArray(item) && Array.isArray(item[0]))
      result.push(Math.max(...item.map(pair => timestamp(pair[0]))));
    else samples(item, result, depth + 1);
  }
}

export class HttpObserver {
  private readonly last = new Map<string, { time: number; seen: number }>();
  constructor(readonly sources: HttpSource[], private readonly limits: Limits) {}

  async read(name: string, path: string, audience: Classification, method: 'GET' | 'HEAD' = 'GET',
    query: Record<string, string | number> = {}) {
    const config = this.sources.find(item => item.name === name);
    const source = name + path;
    if (!config || !visible(config.level, audience) || !config.paths.includes(path) ||
        !['GET', 'HEAD'].includes(method) || !Number.isFinite(config.maxStalenessSeconds) || config.maxStalenessSeconds < 0 ||
        !Number.isSafeInteger(config.windowSeconds ?? 0) || (config.windowSeconds ?? 0) < 0 ||
        (config.windowSeconds ?? 0) > this.limits.maxWindowSeconds)
      return observation('http', source, 'unauthorized', '来源或范围未获授权');
    let normalized: Record<string, string>, search: string;
    try {
      const entries = Object.entries(query);
      if (Array.isArray(query) || typeof query !== 'object' || entries.length > 16 ||
          entries.some(([key, value]) => !config.allowedParams?.includes(key) ||
            typeof value !== 'string' && !Number.isFinite(value))) throw Error('INVALID_QUERY');
      normalized = Object.fromEntries(entries.map(([key, value]) => [key, String(value)]));
      search = queryString(normalized);
    } catch { return observation('http', source, 'unauthorized', '查询参数未获授权'); }
    if (config.readTokenEnv && !config.readToken?.trim())
      return observation('http', source, 'unconfigured', '只读凭据尚未在宿主配置', { missingLayers: [config.readTokenEnv] });
    const key = source + (search ? '?' + search : '');
    try {
      const response = await readEndpoint(config.baseUrl, path, config.readToken, this.limits, method, normalized);
      const { data, truncated, status } = response;
      if (status === 401 || status === 403) return observation('http', source, 'unauthorized', '只读身份被拒绝');
      if (status < 200 || status >= 300) throw Error('UPSTREAM');
      const times: number[] = [];
      samples(data, times);
      if (response.sample) times.push(timestamp(response.sample));
      const time = Math.min(...times);
      if (!Number.isFinite(time) || Math.abs(time) > 8.64e15)
        return observation('http', source, 'ok', '采样时间未知', { data, truncated, coverage: '仅核实 HTTP ' + status });
      const now = Date.now();
      const sampleAgeSeconds = (now - time) / 1000;
      const previous = this.last.get(key);
      const stopped = previous && time <= previous.time && now - previous.seen >= config.maxStalenessSeconds * 1000;
      if (!previous || time > previous.time) this.last.set(key, { time, seen: now });
      const stale = !!stopped || sampleAgeSeconds < -5 || sampleAgeSeconds > config.maxStalenessSeconds;
      if (previous && time < previous.time) return observation('http', source, 'conflicting_evidence',
        '样本时间比上一次更早', { truncated, sampleTime: new Date(time).toISOString(), sampleAgeSeconds, stale,
          coverage: '上次采样 ' + new Date(previous.time).toISOString(), data });
      return observation('http', source, 'ok', stale ? '无法据此判断现状' : '取得带时间的样本', {
        data, truncated, sampleTime: new Date(time).toISOString(), sampleAgeSeconds, stale,
        coverage: stopped ? '样本时间已停止推进' : stale ? '样本过期或时钟异常' : source,
      });
    } catch { return observation('http', source, 'unavailable', '未能读取来源'); }
  }
}

export const fields = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/),
  z.union([z.array(z.string().min(1).max(128)).nonempty(), z.strictObject({ min: z.int(), max: z.int() })]));

export function parameters(schema: z.infer<typeof fields>, input: unknown) {
  const shape = Object.fromEntries(Object.entries(schema).map(([key, rule]) => [key, Array.isArray(rule)
    ? z.enum(rule) : z.int().min(rule.min).max(rule.max)]));
  return z.strictObject(shape).parse(input);
}

export const destination = z.strictObject({
  url: z.url({ protocol: /^https$/ }), method: z.enum(['POST', 'PUT', 'PATCH']), fields, quota: z.int().positive(),
});

export function httpPlan(policy: z.infer<typeof destination>, input: unknown): Plan {
  const url = new URL(policy.url);
  if (url.username || url.password || url.hash || url.search) throw Error('INVALID_DESTINATION');
  const { method, quota } = policy;
  return { payload: { url: url.href, method, quota, body: parameters(policy.fields, input) }, units: 1,
    impact: '向登记地址发 1 次 ' + method + ' 请求，目标累计限额 ' + quota + ' 次。' };
}

export const httpRoutes = z.strictObject({
  readPath: z.string(), writePath: z.string(), writeMethod: z.enum(['POST', 'PUT', 'PATCH']).optional(),
  reconcilePath: z.string().optional(), idempotencyHeader: z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/).optional(),
});
type HttpOptions = LocalOptions & z.infer<typeof httpRoutes> & { baseUrl: string; readToken?: string; writeToken?: string };

export function declarativeHttpTarget(options: HttpOptions): Target {
  const { baseUrl, readToken, writeToken, readPath, writePath, reconcilePath, policy: { action },
    writeMethod = 'POST', idempotencyHeader = 'Idempotency-Key', fetch: send = fetch } = options;
  if (readToken && readToken === writeToken || !isPermittedServiceOrigin(baseUrl) || action.kind !== 'http' || action.method !== writeMethod ||
      !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(idempotencyHeader) ||
      ['authorization', 'content-type', 'content-length', 'cookie', 'host', 'if-match', 'transfer-encoding',
        'connection', 'proxy-authorization'].includes(idempotencyHeader.toLowerCase())) throw Error('INVALID_HTTP_TARGET');
  const endpoint = (path: string) => {
    if (!/^\/(?!\/)/.test(path) || /[\\?#\s\u0000-\u001f]|\.\.|%(?:25|2e|2f|5c)/i.test(path)) throw Error('INVALID_HTTP_PATH');
    return baseUrl.replace(/\/$/, '') + path;
  };
  const readUrl = endpoint(readPath), writeUrl = endpoint(writePath);
  const reconcileUrl = reconcilePath === undefined ? undefined : endpoint(reconcilePath);
  if (new URL(writeUrl).href !== new URL(action.url).href) throw Error('HTTP_DESTINATION_MISMATCH');
  const auth = (token?: string): Record<string, string> => token ? { Authorization: 'Bearer ' + token } : {};
  async function get(url: string) {
    try {
      const response = await send(url, { method: 'GET', headers: auth(readToken), signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (response.status !== 200) { await response.body?.cancel(); throw Error('NO_PROOF'); }
      const raw = (await responseBytes(response, 2 << 20)).toString();
      if ([readToken, writeToken, options.signingKey].some(key => key && raw.includes(key))) throw Error('UNSAFE_RESPONSE');
      return { data: JSON.parse(raw) as unknown, etag: response.headers.get('etag') };
    } catch { throw Error('HTTP_READ_FAILED'); }
  }
  return sealedTarget(options, {
    async read(): Promise<Baseline> {
      const { data, etag } = await get(readUrl);
      return { contract: 'detent-cas-v1', version: digest(data), state: data, metrics: { etag },
        stopVerified: true, stop: '停止后续请求，通过登记的只读地址核实当前状态' };
    },
    async prepare(r, live) {
      const { effectId } = r;
      const plan = httpPlan(action, (r.payload as { body: unknown }).body);
      const { etag } = live.metrics as { etag: string | null };
      const body = JSON.stringify((plan.payload as { body: unknown }).body);
      if ([readToken, writeToken, options.signingKey].some(key => key && body.includes(key))) return;
      return { plan, record: {}, async execute(check, seals) {
        await check();
        const res = await send(writeUrl, { method: writeMethod, redirect: 'error', signal: AbortSignal.timeout(8000),
          body, headers: { ...auth(writeToken), 'Content-Type': 'application/json', [idempotencyHeader]: effectId,
            ...(etag && !etag.startsWith('W/') && { 'If-Match': etag }) } }).catch(() => { throw Error('SEND_UNCERTAIN'); });
        await res.body?.cancel();
        const definitive = res.status >= 400 && res.status < 500 && ![408, 409, 425, 429].includes(res.status);
        if (!res.ok && !definitive) throw Error('SEND_UNCERTAIN');
        if (res.status === 202) return;
        seals.put(effectId + '.done', { effectId, requestDigest: digest(r), applied: res.ok ? 1 : 0,
          result: res.ok ? 'applied' : res.status === 412 ? 'stale' : 'rejected' });
      } };
    },
    async reconcile(effectId, { requestDigest }) {
      if (!reconcileUrl) return;
      const result = await get(reconcileUrl.replaceAll('{effectId}', effectId)).catch(() => undefined);
      const proof = z.object({ effectId: z.string().optional(), applied: z.union([z.boolean(), z.number()]).optional(),
        status: z.string().optional(), result: z.string().optional() }).safeParse(result?.data);
      if (!proof.success || (proof.data.effectId !== undefined || !reconcileUrl.includes('{effectId}')) &&
          proof.data.effectId !== effectId) return;
      const status = proof.data.status ?? proof.data.result;
      if (status && !['applied', 'success', 'rejected'].includes(status)) return;
      if (status === 'rejected' && proof.data.applied) return;
      if (status === 'rejected') return { effectId, requestDigest, applied: 0, result: 'rejected' };
      if (proof.data.applied === false || proof.data.applied === 0) return;
      if (proof.data.applied === true || proof.data.applied === 1 || status === 'applied' || status === 'success')
        return { effectId, requestDigest, applied: 1, result: 'applied' };
    },
  });
}

export const probe = z.strictObject({ kind: z.literal('http_probe'), source: z.string().min(1),
  path: z.string().startsWith('/'), expectedFields: z.record(z.string(), z.unknown()) });

export function probePlan(action: z.infer<typeof probe>, input: unknown): Plan {
  const candidate = z.strictObject({ version: z.string().min(1).max(256).optional() }).parse(input);
  return { units: 1, payload: { ...action, ...candidate }, impact: '只读回查 ' + action.source + ' 的新鲜样本与预期字段。' };
}

export function probeTarget(options: LocalOptions, source: HttpSource): Target {
  const action = probe.parse(options.policy.action);
  const observer = new HttpObserver([source], { timeoutMs: 8000, maxBytes: 65536, maxRows: 100,
    maxWindowSeconds: 86400, maxRequestsPerMinute: 30 });
  if (action.source !== source.name || !source.paths.includes(action.path) ||
      !visible(source.level, options.policy.level) || !Object.keys(action.expectedFields).length) throw Error('INVALID_PROBE');
  async function sample(since: number, version?: string) {
    const r = await observer.read(action.source, action.path, options.policy.level);
    if (r.status !== 'ok' || r.truncated || r.stale !== false || !r.sampleTime ||
        Date.parse(r.sampleTime) < since || !r.data || typeof r.data !== 'object') return;
    const data = r.data as Record<string, unknown>;
    return (!version || data.version === version) && Object.entries(action.expectedFields)
      .every(([key, value]) => Object.hasOwn(data, key) && digest(data[key]) === digest(value));
  }
  const state = { ...action, origin: source.baseUrl, freshness: source.maxStalenessSeconds };
  const target = sealedTarget<{ since: number; version?: string }>(options, {
    async read() { return { contract: 'detent-cas-v1', state, version: digest(state), stopVerified: true, stop: '停止后续操作' }; },
    async prepare(r) {
      const version = z.string().optional().parse((r.payload as { version?: string }).version);
      return { plan: probePlan(action, { version }), record: { since: Date.now(), version }, async execute(check) { await check(); } };
    },
    async reconcile(effectId, { since, version, requestDigest }) {
      const ok = await sample(since, version);
      if (ok === undefined) return;
      return { effectId, requestDigest, applied: ok ? 1 : 0, result: ok ? 'applied' : 'rejected' };
    },
  });
  target.healthy = async effectId => (await target.lookup(effectId))?.result === 'applied';
  return target;
}
