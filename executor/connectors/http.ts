import { isPermittedServiceOrigin, type Classification, observation, queryString, readEndpoint, visible, type Limits } from './types.ts';
import { z } from 'zod';
import type { Plan } from './target.ts';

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
      // Legacy source grants retain their original value ceiling. Connection operations may carry long cursors.
      if (Array.isArray(query) || typeof query !== 'object' || entries.length > 16 ||
          entries.some(([key, value]) => !config.allowedParams?.includes(key) ||
            (typeof value === 'string' ? value.length > 256 : !Number.isFinite(value)))) throw Error('INVALID_QUERY');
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
        return observation('http', source, 'ok', '采样时间未知', {
          data, truncated, maxStalenessSeconds: config.maxStalenessSeconds, coverage: '仅核实 HTTP ' + status,
        });
      const now = Date.now();
      const sampleAgeSeconds = (now - time) / 1000;
      const previous = this.last.get(key);
      const stopped = previous && time <= previous.time && now - previous.seen >= config.maxStalenessSeconds * 1000;
      if (!previous || time > previous.time) this.last.set(key, { time, seen: now });
      const stale = !!stopped || sampleAgeSeconds < -5 || sampleAgeSeconds > config.maxStalenessSeconds;
      if (previous && time < previous.time) return observation('http', source, 'conflicting_evidence',
        '样本时间比上一次更早', { truncated, sampleTime: new Date(time).toISOString(), sampleAgeSeconds,
          maxStalenessSeconds: config.maxStalenessSeconds, stale,
          coverage: '上次采样 ' + new Date(previous.time).toISOString(), data });
      return observation('http', source, 'ok', stale ? '无法据此判断现状' : '取得带时间的样本', {
        data, truncated, sampleTime: new Date(time).toISOString(), sampleAgeSeconds,
        maxStalenessSeconds: config.maxStalenessSeconds, stale,
        coverage: stopped ? '样本时间已停止推进' : stale ? '样本过期或时钟异常' : source,
      });
    } catch { return observation('http', source, 'unavailable', '未能读取来源'); }
  }
}

const fields = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/),
  z.union([z.array(z.string().min(1).max(128)).nonempty(), z.strictObject({ min: z.int(), max: z.int() })]));

function parameters(schema: z.infer<typeof fields>, input: unknown) {
  const shape = Object.fromEntries(Object.entries(schema).map(([key, rule]) => [key, Array.isArray(rule)
    ? z.enum(rule) : z.int().min(rule.min).max(rule.max)]));
  return z.strictObject(shape).parse(input);
}

export const destination = z.strictObject({
  url: z.url().refine(isPermittedServiceOrigin), method: z.enum(['POST', 'PUT', 'PATCH']), fields, quota: z.int().positive(),
});

export function httpPlan(policy: z.infer<typeof destination>, input: unknown): Plan {
  const url = new URL(policy.url);
  if (url.username || url.password || url.hash || url.search) throw Error('INVALID_DESTINATION');
  const { method, quota } = policy;
  return { payload: { url: url.href, method, quota, body: parameters(policy.fields, input) }, units: 1,
    impact: '向登记地址发 1 次 ' + method + ' 请求，目标累计限额 ' + quota + ' 次。' };
}
