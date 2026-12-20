import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { assertSafeJsonValue, evaluateExpr, getJsonPointer, parseSafeJson } from '../adapters/json-safety.ts';
import type { MultipartPartSpec, SecretExtractSpec } from '../adapters/schema.ts';
import { bounds, redactSecretsOnly, responseBytes, type Limits } from '../connectors/types.ts';
import { commit } from '../connectors/git.ts';
import type { PinnedGitArchiveBlob } from './archive.ts';
import { applyAuthRecipe, exchangeOAuth2ClientCredentials } from './auth-recipes.ts';
import { admitHttpRequest, type AuthRecipe, type HttpAdmission, type ResolvedConnection } from './envelope.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore } from './secrets.ts';

export type ArchiveFetchSpec = Extract<MultipartPartSpec, { archive: unknown }>['archive'];
export interface HttpExchangeRequest extends HttpAdmission {
  json?: unknown;
  form?: Record<string, unknown>;
  multipart?: MultipartPartSpec[];
  responseMode?: 'json' | 'text' | 'tail';
  paginate?: {
    mode?: 'page' | 'cursor' | 'link';
    maxPages: number;
    pageParam: string;
    perPageParam: string;
    perPage: number;
    nextHeader: string;
    itemsPath?: string;
    nextCursorPath?: string;
    cursorParam?: string;
    linkRel?: string;
    stopWhen?: unknown;
  };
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
    const clean = redactSecretsOnly(value, secrets);
    // Only restore exact sealed hashes when there was no other redaction. Observers have no proof IDs.
    if (proofIds?.length && clean !== value && !secrets.some(s => s && value.includes(s)) &&
        clean === value.replace(/\b[a-f0-9]{64}\b/g, id => proofIds.includes(id) ? '[redacted]' : id)) return value;
    return clean;
  }
  if (Array.isArray(value)) return value.map(v => scrub(v, secrets, strip, proofIds));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([k]) => !strip || !/(?:token|password|secret|private_key)$/i.test(k))
    .map(([k, v]) => [redactSecretsOnly(k, secrets), scrub(v, secrets, strip, proofIds)]));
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
  const clean = Buffer.from(redactSecretsOnly(tail.toString(), secrets));
  return { data: clean.subarray(-maxBytes).toString().replace(/^\ufffd+/, ''),
    truncated: totalSize > maxBytes || clean.length > maxBytes };
}

async function mtlsRequest(
  url: URL,
  init: {
    method: string;
    headers: Headers;
    body?: string | Uint8Array;
    cert: string;
    key: string;
    ca?: string;
    signal: AbortSignal;
  },
): Promise<Response> {
  if (url.protocol !== 'https:') throw Error('MTLS_REQUIRES_HTTPS');
  if (!init.cert?.trim() || !init.key?.trim()) throw Error('MISSING_MTLS_CREDENTIALS');
  const reqHeaders: Record<string, string> = {};
  init.headers.forEach((v, k) => { reqHeaders[k] = v; });
  const payload = init.body === undefined ? undefined
    : typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body);
  if (payload !== undefined) reqHeaders['content-length'] = String(payload.byteLength);
  return await new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(url, {
      method: init.method,
      headers: reqHeaders,
      cert: init.cert,
      key: init.key,
      ...(init.ca ? { ca: init.ca } : {}),
      rejectUnauthorized: true,
    }, res => {
      const status = res.statusCode ?? 502;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);
        else resHeaders.set(k, v);
      }
      if (status >= 300 && status < 400) {
        res.resume();
        reject(Error('REDIRECT_DENIED'));
        return;
      }
      const noBody = status < 200 || status === 204 || status === 205 || status === 304 || init.method === 'HEAD';
      if (noBody) {
        res.resume();
        resolve(new Response(null, { status, statusText: res.statusMessage, headers: resHeaders }));
        return;
      }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        status, statusText: res.statusMessage, headers: resHeaders,
      }));
    });
    const onAbort = () => { req.destroy(init.signal.reason instanceof Error ? init.signal.reason : Error('ABORTED')); };
    if (init.signal.aborted) { onAbort(); return; }
    init.signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => init.signal.removeEventListener('abort', onAbort));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function prepareAuthHeaders(
  connection: ResolvedConnection,
  recipe: AuthRecipe | undefined,
  values: Record<string, string> | undefined,
  req: { method: string; pathWithQuery: string; host: string; bodySha256?: string; date?: string },
  extraSecrets: string[],
  timeoutMs: number,
): Promise<Record<string, string>> {
  if (!recipe) return {};
  if (!values) throw Error('MISSING_AUTH_VALUES');
  let effectiveValues = values;
  if (recipe.kind === 'oauth2-client-credentials' && !values.accessToken) {
    const accessToken = await exchangeOAuth2ClientCredentials(recipe, values, {
      fetch: connection.fetch,
      timeoutMs: Math.min(timeoutMs, 15_000),
    });
    extraSecrets.push(accessToken);
    if (!connection.allSecrets.includes(accessToken)) connection.allSecrets.push(accessToken);
    effectiveValues = { ...values, accessToken };
  }
  return applyAuthRecipe(recipe, effectiveValues, req);
}

export async function dispatchHttpWithConnection(
  connection: ResolvedConnection,
  recipe: AuthRecipe | undefined,
  values: Record<string, string> | undefined,
  url: URL,
  init: { method: string; headers: Headers; body?: string | Uint8Array; timeoutMs: number },
): Promise<Response> {
  const signal = AbortSignal.timeout(init.timeoutMs);
  if (recipe?.kind === 'mtls' && !connection.fetch) {
    return await mtlsRequest(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      cert: values?.cert ?? '',
      key: values?.key ?? '',
      ca: values?.ca,
      signal,
    });
  }
  const body: BodyInit | undefined = init.body === undefined ? undefined
    : typeof init.body === 'string' ? init.body : Uint8Array.from(init.body);
  return await (connection.fetch ?? fetch)(url.href, {
    method: init.method,
    body,
    headers: init.headers,
    redirect: 'error',
    signal,
  });
}

function parseLinkHeader(header: string | null | undefined, rel: string): string | undefined {
  if (!header) return undefined;
  const entries: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === ',' && !inQuotes) {
      entries.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current.trim());
  for (const entry of entries) {
    const urlMatch = /^<([^>]+)>/.exec(entry);
    if (!urlMatch) continue;
    const relMatch = /;\s*rel\s*=\s*(?:"([^"]+)"|([^;\s,]+))/i.exec(entry);
    const relValue = (relMatch?.[1] ?? relMatch?.[2] ?? '').split(/\s+/);
    if (relValue.includes(rel)) return urlMatch[1];
  }
  return undefined;
}

async function page(connection: ResolvedConnection, req: HttpExchangeRequest, runtime: Runtime) {
  const { url, pathWithQuery, recipe, values } = httpAccess(connection, req);
  const { method, effect, secretOutput, responseMode = 'json' } = req;
  const limits = runtime.limits ?? bounds.parse({});
  if (secretOutput && (!runtime.secrets || !runtime.targetId || responseMode !== 'json')) throw Error('MISSING_SECRET_STORE');
  const headers = new Headers(req.headers);
  const body = await serialize(req, connection, runtime, headers);
  const bodySha256 = createHash('sha256').update(body ?? '').digest('hex');
  const dynamicSecrets: string[] = [];
  const auth = await prepareAuthHeaders(connection, recipe, values,
    { method, pathWithQuery, host: url.host, bodySha256 }, dynamicSecrets, limits.timeoutMs);
  for (const [name, v] of Object.entries(auth)) {
    if (name.toLowerCase() === 'host') continue;
    headers.set(name, v);
  }
  const secrets = [...connection.allSecrets, ...Object.values(connection.secrets), ...dynamicSecrets];
  if (recipe?.kind === 'basic') secrets.push(auth.Authorization, auth.Authorization.slice(6));
  const read = effect === 'read';
  await runtime.beforeSend?.();
  try {
    const response = await dispatchHttpWithConnection(connection, recipe, values, url, {
      method, body, headers, timeoutMs: limits.timeoutMs,
    });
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
        catch { data = redactSecretsOnly(raw.toString(), secrets); }
      }
      return { result: { status, ok, definitive, data }, url };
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
      return { result: { status, ok, definitive: false, handle }, url };
    }
    const clean = (name: string) => {
      const v = response.headers.get(name);
      if (!v) return undefined;
      if (name === 'etag' && !secrets.some(s => s && v.includes(s)) && /^(?:W\/)?"[A-Za-z0-9._:-]{1,128}"$/.test(v)) return v;
      return redactSecretsOnly(v, secrets);
    };
    const result: HttpExchangeResult = { status, ok, definitive, truncated, etag: clean('etag'),
      sampleHeader: clean('x-sample-timestamp'), data: scrub(data, secrets, req.stripSecretFields !== false, runtime.proofIds) };
    return {
      result,
      url,
      next: req.paginate && response.headers.get(req.paginate.nextHeader),
      link: req.paginate && response.headers.get('link'),
    };
  } catch (err) {
    if (err instanceof Error && err.message === 'SEND_UNCERTAIN') throw err;
    throw Error(read ? 'READ_FAILED' : 'SEND_UNCERTAIN');
  }
}

export async function executeHttpExchange(connection: ResolvedConnection, req: HttpExchangeRequest,
  runtime: Runtime = {}): Promise<HttpExchangeResult> {
  const p = req.paginate;
  if (!p) return (await page(connection, req, runtime)).result;
  if (req.effect !== 'read' || req.method !== 'GET' || !Number.isInteger(p.maxPages) || p.maxPages < 1 || p.maxPages > 10)
    throw Error('INVALID_PAGINATION');
  const mode = p.mode ?? 'page';
  const extractItems = (data: unknown) => {
    const items = p.itemsPath ? getJsonPointer(data, p.itemsPath) : data;
    if (!Array.isArray(items)) throw Error('INVALID_PAGE');
    return items;
  };
  const rows: unknown[] = [];
  const seenCursors = new Set<string>();
  const seenQueries = new Set<string>();
  let cursor: string | undefined;
  let linkQuery: Record<string, string> | undefined;

  for (let i = 1; i <= p.maxPages; i++) {
    let query: Record<string, string>;
    if (mode === 'page') {
      query = { ...req.query, [p.pageParam]: String(i), [p.perPageParam]: String(p.perPage) };
    } else if (mode === 'cursor') {
      query = { ...req.query, ...(cursor !== undefined ? { [p.cursorParam ?? 'cursor']: cursor } : {}) };
    } else {
      query = linkQuery ?? { ...req.query };
    }

    const { result, url, next, link } = await page(connection, { ...req, query }, runtime);
    if (!result.ok) return result;
    const items = extractItems(result.data);
    rows.push(...items);
    const stop = p.stopWhen && evaluateExpr(p.stopWhen, { observed: { rows, page: items } });

    if (mode === 'page') {
      if (next && next !== String(i + 1)) throw Error('PAGINATION_GAP');
      if (!next || stop) return { ...result, data: rows };
    } else if (mode === 'cursor') {
      if (!p.nextCursorPath) throw Error('INVALID_PAGINATION');
      const nextVal = getJsonPointer(result.data, p.nextCursorPath);
      const nextCursor = typeof nextVal === 'string' && nextVal.length > 0 ? nextVal
        : Number.isSafeInteger(nextVal) ? String(nextVal) : undefined;
      if (!nextCursor || stop) return { ...result, data: rows };
      if (seenCursors.has(nextCursor)) throw Error('PAGINATION_GAP');
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    } else {
      const nextHref = parseLinkHeader(link, p.linkRel ?? 'next');
      if (!nextHref || stop) return { ...result, data: rows };
      let nextUrl: URL;
      try {
        nextUrl = new URL(nextHref, url);
      } catch {
        throw Error('PAGINATION_GAP');
      }
      if (nextUrl.origin !== url.origin || nextUrl.pathname !== url.pathname || nextUrl.username || nextUrl.password) {
        throw Error('PAGINATION_GAP');
      }
      const nextKey = nextUrl.search;
      if (!nextKey || seenQueries.has(nextKey)) throw Error('PAGINATION_GAP');
      seenQueries.add(nextKey);
      linkQuery = Object.fromEntries(nextUrl.searchParams.entries());
    }
    if (i === p.maxPages) return { ...result, data: rows, truncated: true };
  }
  throw Error('PAGINATION_GAP');
}
