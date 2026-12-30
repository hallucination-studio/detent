import { isPermittedServiceOrigin, redactOutbound, redactSecretsOnly } from '../../gitlab/src/index.ts';
export { isPermittedServiceOrigin, redactOutbound, redactSecretsOnly };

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
    const left = limit - size;
    if (left > 0) parts.push(chunk.subarray(0, left));
    size += chunk.length;
    if (size >= limit) break;
  }
  return Buffer.concat(parts);
}
