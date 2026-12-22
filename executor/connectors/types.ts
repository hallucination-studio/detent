import { z } from 'zod';
import { isPermittedServiceOrigin, redactOutbound, redactSecretsOnly, type Classification } from '../../gitlab/src/index.ts';

export { isPermittedServiceOrigin, redactOutbound, redactSecretsOnly, type Classification };

export const classification = z.enum(['public', 'internal', 'confidential', 'restricted']);
export function visible(level: Classification, ceiling: Classification) {
  return classification.options.indexOf(classification.parse(level)) <= classification.options.indexOf(classification.parse(ceiling));
}

export function ancestorScopes(resourceScope: string): string[] {
  const segments = resourceScope.split(':');
  const parents: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    const parent = segments.slice(0, i).join(':');
    if (parent) parents.push(parent);
  }
  return parents;
}

export interface ObservationEnvelope {
  status: 'ok' | 'unconfigured' | 'unauthorized' | 'unavailable' | 'conflicting_evidence';
  connector: 'adapter' | 'http' | 'ssh' | 'git' | 'observe' | 'db' | 'deploy' | 'pinned-cli' | 'sql';
  source: string;
  observedAt: string;
  sampleTime?: string;
  sampleAgeSeconds?: number;
  maxStalenessSeconds?: number;
  stale?: boolean;
  coverage: string;
  truncated: boolean;
  missingLayers?: string[];
  summary: string;
  data?: unknown;
}

export const bounds = z.object({
  timeoutMs: z.int().positive().max(300000).default(30000),
  maxBytes: z.int().positive().max(262144).default(32768),
  maxRows: z.int().positive().max(1000).default(100),
  maxWindowSeconds: z.int().positive().max(86400).default(3600),
  maxRequestsPerMinute: z.int().positive().max(120).default(30),
});
export type Limits = z.output<typeof bounds>;

export function observation(connector: ObservationEnvelope['connector'], source: string,
  status: ObservationEnvelope['status'], summary: string, details: Partial<ObservationEnvelope> = {}): ObservationEnvelope {
  return { connector, source, status, summary, observedAt: new Date().toISOString(),
    coverage: status === 'ok' ? source : '未核实', truncated: false, ...details };
}

export function bounded(raw: string, limits: Limits, secrets: string[] = []) {
  const bytes = Buffer.from(raw);
  const lines = bytes.subarray(0, limits.maxBytes).toString().split(/\r?\n/);
  const truncated = bytes.length > limits.maxBytes || lines.length > limits.maxRows;
  return { data: redactSecretsOnly(lines.slice(0, limits.maxRows).join('\n'), secrets), truncated };
}

export function queryString(query: Record<string, string>) {
  const entries = Object.entries(query);
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z$][a-zA-Z0-9_.\-\[\]$]{0,95}$/.test(key) || typeof value !== 'string' ||
        !value.length || Buffer.byteLength(value) > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw Error('INVALID_QUERY');
  }
  return new URLSearchParams(entries.sort(([a], [b]) => a.localeCompare(b))).toString();
}

// Routes and credentials are always host-owned. Query values cannot modify the path.
export async function readEndpoint(root: string, path: string, token: string | undefined, limits: Limits,
  method: 'GET' | 'HEAD' = 'GET', query?: Record<string, string>) {
  const url = new URL(root);
  if (!isPermittedServiceOrigin(root)
      || !/^\/(?!\/)/.test(path) || /[\\?#]|\.\.|%(?:2e|2f|5c)/i.test(path)) throw Error('INVALID_SOURCE');
  url.pathname = url.pathname.replace(/\/$/, '') + path;
  if (query && Object.keys(query).length) url.search = queryString(query);
  const response = await fetch(url, { method, signal: AbortSignal.timeout(limits.timeoutMs), redirect: 'error',
    headers: token ? { Authorization: 'Bearer ' + token } : {} });
  const chunks: Buffer[] = [];
  let remaining = limits.maxBytes;
  let truncated = false;
  if (response.body) for await (const chunk of response.body) {
    if (!response.ok) break;
    chunks.push(Buffer.from(chunk.subarray(0, remaining)));
    remaining -= chunk.length;
    if (remaining < 0) { truncated = true; break; }
  }
  const raw = Buffer.concat(chunks).toString();
  // Do not return a cut credential or an incomplete structured record.
  const clean = bounded(truncated ? raw.slice(0, Math.max(0, raw.lastIndexOf('\n'))) : raw, limits, token ? [token] : []);
  let data: unknown = clean.data;
  try {
    data = JSON.parse(clean.data, (_, entry) => {
      if (!Array.isArray(entry) || entry.length <= limits.maxRows) return entry;
      truncated = true;
      return entry.slice(-limits.maxRows);
    });
  } catch { data = clean.data; }
  return { status: response.status, data, truncated: truncated || clean.truncated,
    sample: response.headers.get('x-sample-timestamp') };
}

export async function responseBytes(response: Response, limit: number) {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    if ((size += chunk.length) > limit) throw Error('RESPONSE_LIMIT');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
