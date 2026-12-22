import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { assertSafeJsonValue, getJsonPointer, parseSafeJson } from '../adapters/json-safety.ts';
import type { MultipartPartSpec, SecretExtractSpec } from '../adapters/schema.ts';
import { bounds, redactSecretsOnly, responseBytes, type Limits } from '../connectors/types.ts';
import { commit } from '../connectors/git.ts';
import type { PinnedGitArchiveBlob } from './archive.ts';
import { applyAuthRecipe, exchangeOAuth2ClientCredentials, exchangeOAuth2PrivateKeyJwt, invalidateOAuth2TokenFor } from './auth-recipes.ts';
import { admitHttpRequest, isPermittedConnectionOrigin, type AuthRecipe, type HttpAdmission, type ResolvedConnection } from './envelope.ts';
import type { EphemeralSecretHandle, EphemeralSecretStore } from './secrets.ts';

export type ArchiveFetchSpec = Extract<MultipartPartSpec, { archive: unknown }>['archive'];
export interface HttpExchangeRequest extends HttpAdmission {
  json?: unknown;
  form?: Record<string, unknown>;
  multipart?: MultipartPartSpec[];
  text?: string;
  yaml?: string;
  mergePatchJson?: unknown;
  jsonPatchJson?: unknown;
  contentType?: string;
  responseMode?: 'json' | 'text' | 'tail' | 'auto' | 'digest';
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
  };
  stripSecretFields?: boolean;
}
export interface HttpExchangeResult {
  status: number; ok: boolean; definitive: boolean; data?: unknown; handle?: EphemeralSecretHandle;
  etag?: string; sampleHeader?: string; truncated?: boolean; errorCode?: string;
}
interface Runtime {
  consumerPurpose?: 'http-auth' | 'ssh-auth';
  includeCredentialErrorCode?: boolean;
  proofIds?: readonly string[];
  secrets?: EphemeralSecretStore; limits?: Limits; targetId?: string; consumerOperationId?: string;
  beforeSend?: () => Promise<void>;
  fetchArchive?: (spec: ArchiveFetchSpec) => Promise<PinnedGitArchiveBlob>;
}

const PAGINATION_CURSOR_KEY = /^(?:(?:next|prev(?:ious)?|continuation|page|resume)[_-]?(?:page[_-]?)?(?:token|cursor)|(?:next[_-]?continuation|cursor)[_-]?token)$/i;
const SAFE_CONTENT_TYPE = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*(?:\s*;\s*[a-zA-Z0-9._-]+=[a-zA-Z0-9._-]+)*$/;

export function extractSafeErrorCode(data: unknown, secrets: readonly string[] = []): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const proto = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return;
  for (const key of ['code', 'error_code']) {
    const value = Object.getOwnPropertyDescriptor(data, key)?.value;
    if (typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(value) &&
        redactSecretsOnly(value, secrets) === value) return value;
  }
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
    .filter(([k]) => !strip || PAGINATION_CURSOR_KEY.test(k) || !/(?:token|password|secret|private_key)$/i.test(k))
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

function applyContentType(headers: Headers, explicit: string | undefined, fallback: string) {
  if (explicit !== undefined) {
    if (/[\r\n\0]/.test(explicit) || !SAFE_CONTENT_TYPE.test(explicit)) throw Error('INVALID_CONTENT_TYPE');
    headers.set('Content-Type', explicit);
  } else if (!headers.has('Content-Type')) {
    headers.set('Content-Type', fallback);
  }
}

async function serialize(req: HttpExchangeRequest, connection: ResolvedConnection, runtime: Runtime, headers: Headers) {
  const { json, form, multipart, text, yaml, mergePatchJson, jsonPatchJson, contentType, secretInjections } = req;
  const bodies = [json, form, multipart, text, yaml, mergePatchJson, jsonPatchJson];
  if (bodies.filter(v => v !== undefined).length > 1) throw Error('INVALID_BODY');
  const structuredJson = json !== undefined ? { value: json, mime: 'application/json' }
    : mergePatchJson !== undefined ? { value: mergePatchJson, mime: 'application/merge-patch+json' }
    : jsonPatchJson !== undefined ? { value: jsonPatchJson, mime: 'application/json-patch+json' }
    : undefined;
  if (secretInjections && !structuredJson) throw Error('INVALID_BODY');
  if (structuredJson) {
    assertSafeJsonValue(structuredJson.value);
    if (jsonPatchJson !== undefined && !Array.isArray(structuredJson.value)) throw Error('INVALID_BODY');
    const body = structuredClone(structuredJson.value);
    for (const [path, name] of Object.entries(secretInjections ?? {})) {
      if (!Object.hasOwn(connection.secrets, name) || !connection.secrets[name]) throw Error('MISSING_SECRET');
      inject(body, path, connection.secrets[name]);
    }
    applyContentType(headers, contentType, structuredJson.mime);
    return JSON.stringify(body);
  }
  if (text !== undefined) {
    if (typeof text !== 'string' || text.includes('\0')) throw Error('INVALID_BODY');
    applyContentType(headers, contentType, 'text/plain; charset=utf-8');
    return text;
  }
  if (yaml !== undefined) {
    if (typeof yaml !== 'string' || yaml.includes('\0')) throw Error('INVALID_BODY');
    applyContentType(headers, contentType, 'application/yaml');
    return yaml;
  }
  if (form) {
    applyContentType(headers, contentType, 'application/x-www-form-urlencoded');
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
  if (useWrite && (recipe ? !values : !req.authFromStep)) throw Error('MISSING_WRITE_IDENTITY');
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

async function tlsRequest(
  url: URL,
  init: {
    method: string;
    headers: Headers;
    body?: string | Uint8Array;
    cert?: string;
    key?: string;
    ca?: string;
    signal: AbortSignal;
  },
): Promise<Response> {
  if (url.protocol !== 'https:') throw Error('MTLS_REQUIRES_HTTPS');
  if ((init.cert !== undefined || init.key !== undefined) && (!init.cert?.trim() || !init.key?.trim()))
    throw Error('MISSING_MTLS_CREDENTIALS');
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
    req.on('error', reject);
    if (init.signal.aborted) { onAbort(); return; }
    init.signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => init.signal.removeEventListener('abort', onAbort));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function transportTls(connection: ResolvedConnection) {
  const { envelope, tls } = connection;
  if (envelope.carrier !== 'http') throw Error('WRONG_CARRIER');
  const ca = tls?.ca ?? connection.ca;
  if ((envelope.caEnv || envelope.tls?.caEnv) && !ca) throw Error('MISSING_CA');
  if (envelope.tls?.certEnv && (!tls?.cert || !tls.key)) throw Error('MISSING_MTLS_CREDENTIALS');
  return { ca, cert: tls?.cert, key: tls?.key };
}

export async function prepareAuthHeaders(
  connection: ResolvedConnection,
  recipe: AuthRecipe | undefined,
  values: Record<string, string> | undefined,
  req: { method: string; pathWithQuery: string; host: string; bodySha256?: string; date?: string; extraHeaders?: Record<string, string> },
  extraSecrets: string[],
  timeoutMs: number,
  forceRefresh = false,
): Promise<Record<string, string>> {
  if (!recipe) return {};
  if (!values) throw Error('MISSING_AUTH_VALUES');
  let effectiveValues = values;
  if (recipe.kind === 'oauth2-client-credentials' || recipe.kind === 'oauth2-private-key-jwt') {
    const tls = transportTls(connection);
    const { envelope } = connection;
    if (envelope.carrier !== 'http') throw Error('WRONG_CARRIER');
    const send: typeof fetch | undefined = tls.ca || tls.cert ? async (url, init) => {
      if (!init?.signal || typeof init.body !== 'string') throw Error('INVALID_TOKEN_REQUEST');
      return tlsRequest(new URL(String(url)), { method: 'POST', headers: new Headers(init.headers),
        body: init.body, ...tls, signal: init.signal });
    } : connection.fetch;
    const options = { fetch: send, ...tls, timeoutMs: Math.min(timeoutMs, 15_000), forceRefresh,
      allowInsecureHttp: envelope.allowInsecureHttp, allowedInsecureHosts: envelope.allowedInsecureHosts };
    const accessToken = (!forceRefresh && values.accessToken) || await (recipe.kind === 'oauth2-private-key-jwt'
      ? exchangeOAuth2PrivateKeyJwt(recipe, values, options) : exchangeOAuth2ClientCredentials(recipe, values, options));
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
  init: { method: string; headers: Headers; body?: string | Uint8Array; timeoutMs: number;
    effect?: HttpAdmission['effect']; beforeRedirect?: () => Promise<void> },
): Promise<Response> {
  const { envelope } = connection;
  if (envelope.carrier !== 'http') throw Error('WRONG_CARRIER');
  const tls = transportTls(connection);
  const follow = envelope.allowRedirects === true && init.effect === 'read' && ['GET', 'HEAD'].includes(init.method);
  const signal = AbortSignal.timeout(init.timeoutMs);
  const body = init.body === undefined ? undefined
    : typeof init.body === 'string' ? init.body : Uint8Array.from(init.body);
  const seen = new Set([url.href]);
  let headers = init.headers;
  let sendIdentity = true, refreshed = false, hops = 0;
  for (;;) {
    const mtls = sendIdentity && recipe?.kind === 'mtls';
    const response = tls.ca || sendIdentity && tls.cert || mtls && !connection.fetch
      ? await tlsRequest(url, { method: init.method, body, headers, signal, ca: tls.ca ?? (mtls ? values?.ca : undefined),
        ...(sendIdentity && { cert: mtls ? values?.cert ?? '' : tls.cert, key: mtls ? values?.key ?? '' : tls.key }) })
      : await (connection.fetch ?? fetch)(url.href, { method: init.method, body, headers, signal,
        redirect: follow ? 'manual' : 'error' });
    if (response.status === 401 && sendIdentity && recipe && 'tokenUrl' in recipe && values) {
      invalidateOAuth2TokenFor(recipe, values, tls, headers.get('authorization')?.slice(7) ?? '');
      if (init.effect === 'read' && !refreshed) {
        await response.body?.cancel();
        refreshed = true;
        // A concurrent refresh may already have replaced the rejected token. Only bypass
        // the cache when an explicit accessToken would otherwise override the exchange.
        const auth = await prepareAuthHeaders(connection, recipe, values,
          { method: init.method, host: url.host, pathWithQuery: url.pathname + url.search }, [], init.timeoutMs, !!values.accessToken);
        headers = new Headers(headers);
        headers.set('Authorization', auth.Authorization);
        await init.beforeRedirect?.();
        continue;
      }
    }
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!follow || hops++ >= 3 || ![301, 302, 303, 307, 308].includes(response.status) ||
        !location?.trim() || /[\\\x00-\x1f\x7f]/.test(location)) throw Error('REDIRECT_DENIED');
    const next = new URL(location, url);
    next.hash = '';
    if (!['https:', 'http:'].includes(next.protocol) || next.username || next.password ||
        !isPermittedConnectionOrigin(next.origin, envelope) || seen.has(next.href))
      throw Error('REDIRECT_DENIED');
    if (next.origin !== url.origin) {
      if (!envelope.allowedRedirectOrigins?.some(o => new URL(o).origin === next.origin)) throw Error('REDIRECT_DENIED');
      // Neither caller headers nor transport credentials may traverse an origin boundary.
      headers = new Headers();
      sendIdentity = false;
    } else if (sendIdentity && values && (recipe?.kind === 'sigv4' || recipe?.kind === 'http-signature-hmac-sha256')) {
      headers = new Headers(headers);
      const auth = applyAuthRecipe(recipe, values, { method: init.method, pathWithQuery: next.pathname + next.search,
        host: next.host, extraHeaders: Object.fromEntries(headers) });
      for (const [k, v] of Object.entries(auth)) if (k.toLowerCase() !== 'host') headers.set(k, v);
    }
    seen.add(next.href);
    url = next;
    await init.beforeRedirect?.();
  }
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

async function digestResponse(response: Response, maxBytes = 64 << 20) {
  const cap = Math.min(maxBytes, 64 << 20);
  const hash = createHash('sha256');
  let byteLength = 0;
  if (response.body) for await (const chunk of response.body) {
    if ((byteLength += chunk.byteLength) > cap) throw Error('RESPONSE_LIMIT');
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), byteLength, contentType: response.headers.get('content-type') ?? 'application/octet-stream' };
}

async function page(connection: ResolvedConnection, req: HttpExchangeRequest, runtime: Runtime) {
  const { url, pathWithQuery, recipe, values } = httpAccess(connection, req);
  const { method, effect, secretOutput, responseMode = 'json' } = req;
  const limits = runtime.limits ?? bounds.parse({});
  const allowUnsafeIntegerAsString = connection.envelope.carrier === 'http' && connection.envelope.preserveUnsafeIntegersAsStrings;
  if (secretOutput && (!runtime.secrets || !runtime.targetId || responseMode !== 'json')) throw Error('MISSING_SECRET_STORE');
  const headers = new Headers(req.headers);
  const body = await serialize(req, connection, runtime, headers);
  if (body !== undefined && (method === 'GET' || method === 'HEAD')) throw Error('INVALID_BODY');
  const bodySha256 = createHash('sha256').update(body ?? '').digest('hex');
  const dynamicSecrets: string[] = [];
  if (req.authFromStep) {
    const { name = 'Authorization', prefix } = req.authFromStepHeader ?? {};
    if (!runtime.secrets || !runtime.targetId || req.paginate || headers.has(name)) throw Error('OPERATION_DENIED');
    const { username, password, token } = runtime.secrets.consume(req.authFromStep, {
      consumerBinding: connection.envelope.binding, targetId: runtime.targetId, purpose: 'http-auth', operationId: req.operationId,
    });
    for (const value of [username, password, token]) if (value) {
      if (/[\r\n\0]/.test(value)) throw Error('INVALID_IDENTITY');
      dynamicSecrets.push(value);
    }
    const standard = name.toLowerCase() === 'authorization';
    if (token) headers.set(name, (prefix ?? (standard ? 'Bearer ' : '')) + token);
    else if (username && password && !username.includes(':')) {
      const encoded = Buffer.from(username + ':' + password).toString('base64');
      dynamicSecrets.push(encoded);
      headers.set(name, (prefix ?? (standard ? 'Basic ' : '')) + encoded);
    } else throw Error('MISSING_SECRET');
  }
  const auth = await prepareAuthHeaders(connection, recipe, values,
    { method, pathWithQuery, host: url.host, bodySha256, extraHeaders: Object.fromEntries(headers) }, dynamicSecrets, limits.timeoutMs);
  for (const [name, v] of Object.entries(auth)) {
    if (name.toLowerCase() === 'host') continue;
    headers.set(name, v);
  }
  const read = effect === 'read';
  await runtime.beforeSend?.();
  try {
    const response = await dispatchHttpWithConnection(connection, recipe, values, url, {
      method, body, headers, timeoutMs: limits.timeoutMs, effect, beforeRedirect: runtime.beforeSend,
    });
    const { status, ok } = response;
    const secrets = [...connection.allSecrets, ...Object.values(connection.secrets), ...dynamicSecrets];
    if (recipe?.kind === 'basic') secrets.push(auth.Authorization, auth.Authorization.slice(6));
    const definitive = !read && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status);
    if (!read && !ok && !definitive) {
      await response.body?.cancel();
      throw Error('SEND_UNCERTAIN');
    }
    if (definitive || read && !ok) {
      if (responseMode === 'digest') {
        const data = await digestResponse(response, runtime.limits?.maxBytes).catch(() => undefined);
        return { result: { status, ok, definitive, data: scrub(data, secrets), truncated: !data }, url };
      }
      const raw = await responseBytes(response, limits.maxBytes).catch(() => undefined);
      let data: unknown;
      if (raw?.length && !secretOutput) {
        try { data = scrub(parseSafeJson(raw.toString(), { allowUnsafeIntegerAsString }), secrets); }
        catch { data = redactSecretsOnly(raw.toString(), secrets); }
      } else if (raw?.length && secretOutput && runtime.includeCredentialErrorCode && (status === 400 || status === 422)) {
        // Credential responses must never populate data, even on rejection.
        try {
          const errorCode = extractSafeErrorCode(parseSafeJson(raw.toString(), { allowUnsafeIntegerAsString }), secrets);
          if (errorCode) return { result: { status, ok, definitive, errorCode }, url };
        } catch { return { result: { status, ok, definitive }, url }; }
      }
      return { result: { status, ok, definitive, data }, url };
    }
    let data: unknown, truncated = false;
    if (responseMode === 'digest') {
      data = await digestResponse(response, runtime.limits?.maxBytes);
    } else if (responseMode === 'tail') {
      ({ data, truncated } = await readTail(response, limits.maxBytes, secrets));
    } else {
      const json = responseMode === 'json' || responseMode === 'auto' && /[/+]json\b/i.test(response.headers.get('content-type') ?? '');
      const cap = read && json ? Math.max(limits.maxBytes, 2 << 20) : limits.maxBytes;
      const raw = (await responseBytes(response, cap)).toString('utf8');
      data = json ? raw ? parseSafeJson(raw, { maxBytes: cap, allowUnsafeIntegerAsString }) : undefined : raw;
    }
    if (secretOutput) {
      const { username, password, token, consumerBinding, ttlSeconds } = secretOutput;
      const handle = runtime.secrets!.issue({ issuerBinding: connection.envelope.binding, consumerBinding,
        operationId: runtime.consumerOperationId ?? req.operationId, targetId: runtime.targetId!,
        purpose: runtime.consumerPurpose ?? (password ? 'ssh-auth' : 'http-auth'), ttlSeconds },
      { username: credential(data, username), password: credential(data, password), token: credential(data, token) });
      return { result: { status, ok, definitive: false, handle }, url };
    }
    const clean = (name: string) => {
      const v = response.headers.get(name);
      if (!v) return undefined;
      if (name === 'etag' && !secrets.some(s => s && v.includes(s)) && /^(?:W\/)?"[A-Za-z0-9._:-]{1,128}"$/.test(v)) return v;
      return redactSecretsOnly(v, secrets);
    };
    let rawNextCursor: string | undefined;
    if (req.paginate?.mode === 'cursor' && req.paginate.nextCursorPath && data && typeof data === 'object') {
      const nextVal = getJsonPointer(data, req.paginate.nextCursorPath);
      const raw = typeof nextVal === 'string' && nextVal.length > 0 ? nextVal
        : Number.isSafeInteger(nextVal) ? String(nextVal) : undefined;
      if (raw !== undefined) rawNextCursor = redactSecretsOnly(raw, secrets);
    }
    const result: HttpExchangeResult = { status, ok, definitive, truncated, etag: clean('etag'),
      sampleHeader: clean('x-sample-timestamp'), data: scrub(data, secrets, req.stripSecretFields !== false, runtime.proofIds) };
    return {
      result,
      url,
      next: req.paginate && response.headers.get(req.paginate.nextHeader),
      link: req.paginate && response.headers.get('link'),
      nextCursor: rawNextCursor,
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
  if (req.effect !== 'read' || req.method !== 'GET' || req.responseMode === 'digest' ||
      !Number.isInteger(p.maxPages) || p.maxPages < 1 || p.maxPages > 10)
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
  let cursorQuery: Record<string, string> | undefined;
  let linkQuery: Record<string, string> | undefined;

  for (let i = 1; i <= p.maxPages; i++) {
    let query: Record<string, string>;
    if (mode === 'page') {
      query = { ...req.query, [p.pageParam]: String(i), [p.perPageParam]: String(p.perPage) };
    } else if (mode === 'cursor') {
      query = cursorQuery ?? { ...req.query, ...(cursor !== undefined ? { [p.cursorParam ?? 'cursor']: cursor } : {}) };
    } else {
      query = linkQuery ?? { ...req.query };
    }

    const { result, url, next, link, nextCursor: rawNextCursor } = await page(connection, { ...req, query }, runtime);
    if (!result.ok) return result;
    const items = extractItems(result.data);
    rows.push(...items);
    if (mode === 'page') {
      if (next && next !== String(i + 1)) throw Error('PAGINATION_GAP');
      if (!next) return { ...result, data: rows };
    } else if (mode === 'cursor') {
      if (!p.nextCursorPath) throw Error('INVALID_PAGINATION');
      const nextCursor = rawNextCursor;
      if (!nextCursor) return { ...result, data: rows };
      if (/^https?:\/\//i.test(nextCursor) || nextCursor.startsWith('/')) {
        let nextUrl: URL;
        try { nextUrl = new URL(nextCursor, url); }
        catch { throw Error('PAGINATION_GAP'); }
        if (nextUrl.origin !== url.origin || nextUrl.pathname !== url.pathname || nextUrl.username || nextUrl.password) {
          throw Error('PAGINATION_GAP');
        }
        const nextKey = nextUrl.search;
        if (!nextKey || seenQueries.has(nextKey)) throw Error('PAGINATION_GAP');
        seenQueries.add(nextKey);
        cursorQuery = Object.fromEntries(nextUrl.searchParams.entries());
        cursor = undefined;
      } else {
        if (seenCursors.has(nextCursor)) throw Error('PAGINATION_GAP');
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        cursorQuery = undefined;
      }
    } else {
      const nextHref = parseLinkHeader(link, p.linkRel ?? 'next');
      if (!nextHref) return { ...result, data: rows };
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
