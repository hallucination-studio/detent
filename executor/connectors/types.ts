import { z } from 'zod';
import { isPermittedServiceOrigin, redactOutbound, redactSecretsOnly } from '../../gitlab/src/index.ts';
export { classification, visible, ancestorScopes, type Classification } from '../contracts.ts';
export { isPermittedServiceOrigin, redactOutbound, redactSecretsOnly };

export interface ObservationEnvelope {
  status: 'ok' | 'unconfigured' | 'unauthorized' | 'unavailable' | 'conflicting_evidence';
  connector: 'http' | 'ssh' | 'git' | 'cli' | 'sql';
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
  const bytes = Buffer.from(redactSecretsOnly(raw, secrets));
  const lines = bytes.subarray(0, limits.maxBytes).toString().split(/\r?\n/);
  const truncated = bytes.length > limits.maxBytes || lines.length > limits.maxRows;
  return { data: lines.slice(0, limits.maxRows).join('\n'), truncated };
}

export function queryString(query: Record<string, string>) {
  const entries = Object.entries(query);
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z$][a-zA-Z0-9_.\-\[\]$]{0,95}$/.test(key) || typeof value !== 'string' ||
        !value.length || Buffer.byteLength(value) > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw Error('INVALID_QUERY');
  }
  return new URLSearchParams(entries.sort(([a], [b]) => a.localeCompare(b))).toString();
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
