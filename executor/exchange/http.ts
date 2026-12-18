import { createHash } from 'node:crypto';
import { assertSafeJsonValue, evaluateExpr, getJsonPointer, parseSafeJson } from '../adapters/json-safety.ts';
import type { MultipartPartSpec, ReadStepSpec, SecretExtractSpec } from '../adapters/schema.ts';
import { bounds, redactOutbound, responseBytes, type Limits } from '../connectors/types.ts';
import { commit } from '../connectors/git.ts';
import type { PinnedGitArchiveBlob } from './archive.ts';
import { applyAuthRecipe } from './auth-recipes.ts';
import { admitHttpRequest, type HttpAdmission, type ResolvedConnection } from './envelope.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore } from './secrets.ts';

export type ArchiveFetchSpec = Extract<MultipartPartSpec, { archive: unknown }>['archive'];
export interface HttpExchangeRequest extends HttpAdmission {
  json?: unknown;
  form?: Record<string, unknown>;
  multipart?: MultipartPartSpec[];
  responseMode?: 'json' | 'text' | 'tail';
  paginate?: ReadStepSpec['paginate'];
  stripSecretFields?: boolean;
}
export interface HttpExchangeResult {
  status: number; ok: boolean; definitive: boolean; data?: unknown; handle?: EphemeralSecretHandle;
  etag?: string; sampleHeader?: string; truncated?: boolean;
}
interface Runtime {
  proofIds?: readonly string[];
  secrets?: EphemeralSecretStore; limits?: Limits; targetId?: string; consumerOperationId?: string;
  beforeSend?: () => Promise<void>;
  fetchArchive?: (spec: ArchiveFetchSpec) => Promise<PinnedGitArchiveBlob>;
}

export function scrub(value: unknown, secrets: readonly string[], strip = true, proofIds?: readonly string[]): unknown {
  if (typeof value === 'string') {
    const clean = redactOutbound(value, secrets, true);
    // Only restore exact sealed hashes when there was no other redaction. Observers have no proof IDs.
    if (proofIds?.length && clean !== value && !secrets.some(s => s && value.includes(s)) &&
        clean === value.replace(/\b[a-f0-9]{64}\b/g, id => proofIds.includes(id) ? '[redacted]' : id)) return value;
    return clean;
  }
  if (Array.isArray(value)) return value.map(v => scrub(v, secrets, strip, proofIds));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([k]) => !strip || !/(?:token|password|secret|private_key)$/i.test(k))
    .map(([k, v]) => [redactOutbound(k, secrets, true), scrub(v, secrets, strip, proofIds)]));
}

function inject(body: unknown, path: string, value: string) {
  const at = path.startsWith('/') ? path.lastIndexOf('/') : -1;
  const parent = at < 0 ? body : getJsonPointer(body, path.slice(0, at));
  const key = path.slice(at + 1).replaceAll('~1', '/').replaceAll('~0', '~');
  if (at >= 0) getJsonPointer(body, path);
  if (!key || !parent || typeof parent !== 'object' || ['__proto__', 'prototype', 'constructor'].includes(key) ||
      Array.isArray(parent) && !Object.hasOwn(parent, key)) throw Error('INVALID_INJECTION');
  (parent as Record<string, unknown>)[key] = value;
}
function scalar(v: unknown) {
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return String(v);
  throw Error('INVALID_FORM');
}

async function serialize(req: HttpExchangeRequest, connection: ResolvedConnection, runtime: Runtime, headers: Headers) {
  const { json, form, multipart, secretInjections } = req;
  if ([json, form, multipart].filter(v => v !== undefined).length > 1 || secretInjections && json === undefined)
    throw Error('INVALID_BODY');
  if (json !== undefined) {
    assertSafeJsonValue(json);
    const body = structuredClone(json);
    for (const [path, name] of Object.entries(secretInjections ?? {})) {
      if (!Object.hasOwn(connection.secrets, name) || !connection.secrets[name]) throw Error('MISSING_SECRET');
      inject(body, path, connection.secrets[name]);
    }
    headers.set('Content-Type', 'application/json');
    return JSON.stringify(body);
  }
  if (form) {
    headers.set('Content-Type', 'application/x-www-form-urlencoded');
    return new URLSearchParams(Object.entries(form).map(([k, v]) => [k, scalar(v)])).toString();
  }
  if (multipart) {
    const data = new FormData();
    for (const part of multipart) {
      if ('value' in part) data.append(part.name, scalar(part.value));
      else {
        const sha = commit.parse(part.archive.commitSha);
        const archive = await runtime.fetchArchive?.(part.archive);
        if (!archive || archive.commitOid !== sha ||
            createHash('sha256').update(archive.bytes).digest('hex') !== archive.blobDigest) throw Error('ARCHIVE_MISMATCH');
        data.append(part.name, new Blob([Uint8Array.from(archive.bytes)], { type: part.contentType }), part.filename);
      }
    }
    const serialized = new Response(data);
    headers.set('Content-Type', serialized.headers.get('Content-Type')!);
    return new Uint8Array(await serialized.arrayBuffer());
  }
}

function credential(doc: unknown, field?: SecretExtractSpec) {
  if (!field) return;
  for (const path of [field.path, ...field.fallbackPaths ?? []]) {
    const v = getJsonPointer(doc, path);
    if (typeof v === 'string' && v) return (field.prefix ?? '') + v;
  }
  throw Error('MISSING_SECRET');
}

export function httpAccess(connection: ResolvedConnection, req: HttpAdmission) {
  const admission = admitHttpRequest(connection.envelope, req);
  const { envelope } = connection;
  if (envelope.carrier !== 'http') throw Error('WRONG_CARRIER');
  const useWrite = admission.op.credentialClass ? admission.op.credentialClass === 'write' : req.effect === 'write';
  if (req.effect === 'read' && useWrite) throw Error('OPERATION_DENIED');
  const recipe = useWrite ? envelope.write : envelope.read;
  const values = useWrite ? connection.writeAuth : connection.readAuth;
  if (useWrite && (!recipe || !values)) throw Error('MISSING_WRITE_IDENTITY');
  if (recipe && !values) throw Error('MISSING_READ_IDENTITY');
  return { ...admission, recipe, values };
}

export async function readTail(response: Response, maxBytes: number, secrets: readonly string[]) {
  const size = maxBytes + Math.max(65536, ...secrets.map(s => Buffer.byteLength(s)));
  const ring = Buffer.allocUnsafe(size);
  let totalSize = 0, cursor = 0;
  if (response.body) for await (const chunk of response.body) {
    totalSize += chunk.length;
    const bytes = chunk.subarray(-size);
    const first = Math.min(bytes.length, size - cursor);
    ring.set(bytes.subarray(0, first), cursor);
    ring.set(bytes.subarray(first));
    cursor = (cursor + bytes.length) % size;
  }
  const tail = totalSize < size ? ring.subarray(0, cursor) : Buffer.concat([ring.subarray(cursor), ring.subarray(0, cursor)]);
  const clean = Buffer.from(redactOutbound(tail.toString(), secrets, true));
  return { data: clean.subarray(-maxBytes).toString().replace(/^\ufffd+/, ''),
    truncated: totalSize > maxBytes || clean.length > maxBytes };
}

async function page(connection: ResolvedConnection, req: HttpExchangeRequest, runtime: Runtime) {
  const { url, pathWithQuery, recipe, values } = httpAccess(connection, req);
  const { method, effect, secretOutput, responseMode = 'json' } = req;
  const limits = runtime.limits ?? bounds.parse({});
  if (secretOutput && (!runtime.secrets || !runtime.targetId || responseMode !== 'json')) throw Error('MISSING_SECRET_STORE');
  const headers = new Headers(req.headers);
  const body = await serialize(req, connection, runtime, headers);
  const bodySha256 = createHash('sha256').update(body ?? '').digest('hex');
  const auth = recipe ? applyAuthRecipe(recipe, values!, { method, pathWithQuery, bodySha256 }) : {};
  for (const [name, v] of Object.entries(auth)) headers.set(name, v);
  const secrets = [...connection.allSecrets, ...Object.values(connection.secrets)];
  if (recipe?.kind === 'basic') secrets.push(auth.Authorization, auth.Authorization.slice(6));
  const read = effect === 'read';
  await runtime.beforeSend?.();
  try {
    const response = await (connection.fetch ?? fetch)(url.href,
      { method, body, headers, redirect: 'error', signal: AbortSignal.timeout(limits.timeoutMs) });
    const { status, ok } = response;
    const definitive = !read && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status);
    if (!read && !ok && !definitive) {
      await response.body?.cancel();
      throw Error('SEND_UNCERTAIN');
    }
    if (definitive || read && !ok) {
      const raw = await responseBytes(response, limits.maxBytes).catch(() => undefined);
      let data: unknown;
      if (raw?.length && !secretOutput) {
        try { data = scrub(parseSafeJson(raw.toString()), secrets); }
        catch { data = redactOutbound(raw.toString(), secrets, true); }
      }
      return { result: { status, ok, definitive, data } };
    }
    let data: unknown, truncated = false;
    if (responseMode === 'tail') {
      ({ data, truncated } = await readTail(response, limits.maxBytes, secrets));
    } else {
      const cap = read && responseMode === 'json' ? Math.max(limits.maxBytes, 2 << 20) : limits.maxBytes;
      const raw = (await responseBytes(response, cap)).toString('utf8');
      data = responseMode === 'json' ? raw ? parseSafeJson(raw, { maxBytes: cap }) : undefined : raw;
    }
    if (secretOutput) {
      const { username, password, token, consumerBinding, ttlSeconds } = secretOutput;
      const handle = runtime.secrets!.issue({ issuerBinding: connection.envelope.binding, consumerBinding,
        operationId: runtime.consumerOperationId ?? req.operationId, targetId: runtime.targetId!,
        purpose: password ? 'ssh-auth' : 'http-auth', ttlSeconds },
      { username: credential(data, username), password: credential(data, password), token: credential(data, token) });
      return { result: { status, ok, definitive: false, handle } };
    }
    const clean = (name: string) => {
      const v = response.headers.get(name);
      if (!v) return undefined;
      if (name === 'etag' && !secrets.some(s => s && v.includes(s)) && /^(?:W\/)?"[A-Za-z0-9._:-]{1,128}"$/.test(v)) return v;
      return redactOutbound(v, secrets, true);
    };
    const result: HttpExchangeResult = { status, ok, definitive, truncated, etag: clean('etag'),
      sampleHeader: clean('x-sample-timestamp'), data: scrub(data, secrets, req.stripSecretFields !== false, runtime.proofIds) };
    return { result, next: req.paginate && response.headers.get(req.paginate.nextHeader) };
  } catch { throw Error(read ? 'READ_FAILED' : 'SEND_UNCERTAIN'); }
}

export async function executeHttpExchange(connection: ResolvedConnection, req: HttpExchangeRequest,
  runtime: Runtime = {}): Promise<HttpExchangeResult> {
  const p = req.paginate;
  if (!p) return (await page(connection, req, runtime)).result;
  if (req.effect !== 'read' || req.method !== 'GET' || !Number.isInteger(p.maxPages) || p.maxPages < 1 || p.maxPages > 10)
    throw Error('INVALID_PAGINATION');
  const rows: unknown[] = [];
  for (let i = 1; i <= p.maxPages; i++) {
    const query = { ...req.query, [p.pageParam]: String(i), [p.perPageParam]: String(p.perPage) };
    const { result, next }: { result: HttpExchangeResult; next?: string | null } = await page(connection, { ...req, query }, runtime);
    if (!result.ok) return result;
    if (!Array.isArray(result.data)) throw Error('INVALID_PAGE');
    rows.push(...result.data);
    if (next && next !== String(i + 1)) throw Error('PAGINATION_GAP');
    if (!next || p.stopWhen && evaluateExpr(p.stopWhen, { observed: { rows, page: result.data } }))
      return { ...result, data: rows };
    if (i === p.maxPages) return { ...result, data: rows, truncated: true };
  }
  throw Error('PAGINATION_GAP');
}

export class HttpExchangeCarrier {
  constructor(private readonly connection: ResolvedConnection, private readonly runtime: Runtime = {}) {}
  execute(req: HttpExchangeRequest) { return executeHttpExchange(this.connection, req, this.runtime); }
}
