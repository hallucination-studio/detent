import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { AuthRecipe, GatewayActionRequest } from '../contracts.ts';
import { checkedPath } from '../connectors/http.ts';
import { queryString, redactSecretsOnly, responseBytes } from '../connectors/types.ts';
import type { Service } from '../keyring/index.ts';
import { isPermittedKeyringOrigin } from '../keyring/origin.ts';
import { assertSafeJsonValue, parseSafeJson } from '../seal.ts';
import { applyAuthRecipe, exchangeOAuth2ClientCredentials, exchangeOAuth2PrivateKeyJwt, invalidateOAuth2TokenFor } from './auth-recipes.ts';

type HttpRequest = Extract<GatewayActionRequest, { carrier: 'http' }>;
export interface ExchangeResult {
  status: number;
  data: unknown;
  headers?: Headers;
  truncated?: boolean;
  exitCode?: number;
}

export function scrubBytes(bytes: Buffer, secrets: readonly string[]): Buffer {
  const active = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!active.length) return bytes;
  let buf = bytes;
  for (const secret of active) {
    const needle = Buffer.from(secret, 'utf8');
    if (!needle.length || !buf.includes(needle)) continue;
    const replacement = Buffer.from('[redacted]', 'utf8');
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < buf.length) {
      const idx = buf.indexOf(needle, offset);
      if (idx === -1) {
        parts.push(buf.subarray(offset));
        break;
      }
      parts.push(buf.subarray(offset, idx), replacement);
      offset = idx + needle.length;
    }
    buf = Buffer.concat(parts);
  }
  return buf;
}

export async function errorResponse(response: Response, limit = 262144, text = false,
  options?: { preserveUnsafeIntegersAsStrings?: boolean }, secrets: readonly string[] = []): Promise<ExchangeResult> {
  const cap = Math.min(limit, 262144);
  const full = await responseBytes(response, cap);
  if (full.byteLength > 0 && !text) {
    try {
      const parsed = scrub(parseSafeJson(full.toString('utf8'), options), secrets);
      return { status: response.status, headers: response.headers, data: parsed };
    } catch { /* fall through to redacted text */ }
  }
  const raw = redactSecretsOnly(full.toString('utf8'), secrets);
  const truncated = full.byteLength >= cap;
  return { status: response.status, headers: response.headers, data: raw || null, ...(truncated && { truncated }) };
}

async function readTail(response: Response, maxBytes: number, secrets: readonly string[]) {
  const buf = await responseBytes(response, maxBytes);
  const clean = Buffer.from(redactSecretsOnly(buf.toString('utf8'), secrets), 'utf8');
  return {
    data: clean.subarray(-maxBytes).toString('utf8').replace(/^\ufffd+/, ''),
    truncated: buf.byteLength >= maxBytes || clean.length > maxBytes,
  };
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
    insecureSkipVerify?: boolean;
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
      rejectUnauthorized: !init.insecureSkipVerify,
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

const nonCredentialTokens = new Set([
  'page', 'next', 'prev', 'previous', 'continuation', 'cursor', 'resume', 'sync', 'cancel', 'cancellation',
  'prompt', 'completion', 'input', 'output', 'total', 'cached', 'reasoning', 'max', 'min', 'num', 'count',
  'budget', 'limit', 'used', 'remaining', 'lexer', 'syntax', 'ast',
]);

function isSensitiveCredentialKey(key: string): boolean {
  const parts = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const last = parts.at(-1), prev = parts.at(-2);
  if (last === 'token' || last === 'tokens') return !prev || !nonCredentialTokens.has(prev);
  if (!last || ['has', 'is', 'requires', 'require', 'allow', 'allows', 'enable', 'enabled', 'disable',
    'disabled', 'count', 'total', 'max', 'min', 'num'].includes(parts[0])) return false;
  if (['password', 'passwd', 'passphrase', 'secret', 'secrets', 'apikey', 'privatekey', 'secretkey', 'accesskey',
    'signingkey', 'clientsecret', 'webhooksecret', 'authtoken', 'accesstoken', 'refreshtoken', 'idtoken',
    'bearertoken', 'sessiontoken', 'privatetoken', 'bottoken', 'apitoken', 'authorization', 'cookie', 'cookies',
    'credential', 'credentials'].includes(last)) return true;
  return last === 'key' && prev !== undefined && ['private', 'api', 'secret', 'access', 'signing', 'client', 'master',
    'encryption', 'ssh', 'tls', 'hmac'].includes(prev);
}

export function scrub(value: unknown, secrets: readonly string[], forceMaskStrings = false): unknown {
  if (typeof value === 'string') return forceMaskStrings ? '[redacted]' : redactSecretsOnly(value, secrets);
  if (Array.isArray(value)) return value.map(v => scrub(v, secrets, forceMaskStrings));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    const cleanKey = redactSecretsOnly(k, secrets);
    return [cleanKey, scrub(v, secrets, forceMaskStrings || isSensitiveCredentialKey(k))];
  }));
}

const SKIPPED_HEADERS = new Set(['host', 'content-length']);
const PROTECTED_AUTH_HEADERS = /^(?:authorization|proxy-authorization|cookie|private-token|job-token|x-auth-token|x-detent-.*|x-amz-(?:security-token|date|content-sha256|credential|signature|algorithm|signedheaders|expires))$/i;

export function validateHttpRequest(service: Service<'http'>, req: HttpRequest) {
  const path = checkedPath(req.path);
  const authNames = new Set<string>();
  for (const recipe of [service.read, service.write]) {
    if (recipe && 'headerName' in recipe) authNames.add(recipe.headerName.toLowerCase());
    if (recipe?.kind === 'headers') for (const key of Object.keys(recipe.headers)) authNames.add(key.toLowerCase());
    if (recipe?.kind === 'http-signature-hmac-sha256')
      for (const key of ['date', 'accept', ...recipe.headers, ...Object.keys(recipe.staticHeaders ?? {})]) authNames.add(key.toLowerCase());
  }
  for (const [key, v] of Object.entries(req.headers ?? {})) {
    const lower = key.toLowerCase();
    if (SKIPPED_HEADERS.has(lower)) continue;
    if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(key) || /[\0\r\n]/.test(v) ||
        PROTECTED_AUTH_HEADERS.test(lower) || authNames.has(lower))
      throw Error('HEADER_DENIED');
  }
  if (req.query) queryString(req.query);
  if ((req.method === 'GET' || req.method === 'HEAD') && (req.body !== undefined || req.multipart) ||
      req.multipart && (req.body !== undefined || req.contentType)) throw Error('INVALID_BODY');
  for (const part of req.multipart ?? []) {
    if ((part.value === undefined) === (part.base64 === undefined) ||
        /[\r\n\0]/.test(part.name + (part.filename ?? '')) ||
        part.base64 !== undefined && Buffer.from(part.base64, 'base64').toString('base64') !== part.base64)
      throw Error('INVALID_MULTIPART');
  }
  return path;
}

async function serialize(req: HttpRequest, headers: Headers) {
  if (req.multipart) {
    const form = new FormData();
    for (const part of req.multipart) {
      if (part.filename || part.contentType || part.base64 !== undefined) {
        const bytes = part.base64 === undefined ? part.value! : Uint8Array.from(Buffer.from(part.base64, 'base64'));
        form.append(part.name, new Blob([bytes], { type: part.contentType }), part.filename ?? 'blob');
      } else form.append(part.name, part.value!);
    }
    const serialized = new Response(form);
    headers.set('content-type', serialized.headers.get('content-type')!);
    return new Uint8Array(await serialized.arrayBuffer());
  }
  if (req.contentType) headers.set('content-type', req.contentType);
  if (req.body === undefined) return;
  assertSafeJsonValue(req.body);
  if (!headers.has('content-type')) headers.set('content-type', typeof req.body === 'string' ? 'text/plain' : 'application/json');
  return typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
}

type Tls = { ca?: string; cert?: string; key?: string; insecureSkipVerify?: boolean };
export async function send(service: Service<'http'> | Service<'git'>, url: URL, method: string,
  headers: Headers, body: string | Uint8Array<ArrayBuffer> | undefined, signal: AbortSignal, tls: Tls = {}) {
  if (url.protocol === 'https:' && (tls.ca || tls.cert || tls.key || tls.insecureSkipVerify))
    return tlsRequest(url, { method, headers, body, signal, ...tls });
  return (service.fetch ?? fetch)(url.href, { method, headers, body, signal, redirect: 'manual' });
}

async function authenticate(s: Service<'http'>, recipe: AuthRecipe, values: Record<string, string>,
  url: URL, req: HttpRequest, body: string | Uint8Array | undefined, headers: Headers, timeoutMs: number) {
  if (recipe.kind === 'oauth2-client-credentials' || recipe.kind === 'oauth2-private-key-jwt') {
    const transport: typeof fetch = async (input, init) => {
      if (typeof init?.body !== 'string' || !init.signal) throw Error('INVALID_TOKEN_REQUEST');
      return send(s, new URL(String(input)), 'POST', new Headers(init.headers), init.body, init.signal,
        { ...(s.tls ?? { ca: s.ca }), ...(s.insecureSkipVerify && { insecureSkipVerify: true }) });
    };
    const options = { fetch: transport, ca: s.ca, ...s.tls, timeoutMs, allowInsecureHttp: s.allowInsecureHttp };
    const accessToken = recipe.kind === 'oauth2-client-credentials'
      ? await exchangeOAuth2ClientCredentials(recipe, values, options)
      : await exchangeOAuth2PrivateKeyJwt(recipe, values, options);
    if (!s.allSecrets.includes(accessToken)) s.allSecrets.push(accessToken);
    values = { accessToken };
  }
  const auth = applyAuthRecipe(recipe, values, { method: req.method, host: url.host,
    pathWithQuery: url.pathname + url.search, extraHeaders: Object.fromEntries(headers),
    bodySha256: createHash('sha256').update(body ?? '').digest('hex') });
  for (const [name, v] of Object.entries(auth)) {
    if (name.toLowerCase() === 'host') continue;
    if (recipe.kind === 'basic' && !s.allSecrets.includes(v.slice(6))) s.allSecrets.push(v.slice(6));
    headers.set(name, v);
  }
}

export interface WriteGuards {
  rejectRedirects?: boolean;
  effectId?: string;
  fencingEpoch?: number;
  etag?: string;
  beforeSend?: () => Promise<void>;
}
export function guardHeaders(headers: Headers, guards: WriteGuards) {
  if (guards.etag) headers.set('If-Match', guards.etag);
  if (guards.effectId) headers.set('Idempotency-Key', guards.effectId);
  if (guards.fencingEpoch) headers.set('X-Detent-Fencing-Epoch', String(guards.fencingEpoch));
}

async function exchange(s: Service<'http'>, req: HttpRequest, guards: WriteGuards,
  timeoutMs: number, mintClass?: 'read' | 'write', binarySecrets?: () => readonly string[]): Promise<ExchangeResult> {
  validateHttpRequest(s, req);
  const read = req.method === 'GET' || req.method === 'HEAD';
  const identity = mintClass ?? (read ? 'read' : 'write');
  const recipe = s[identity];
  const values = identity === 'read' ? s.readAuth : s.writeAuth;
  if (!read && !recipe || recipe && !values) throw Error('MISSING_IDENTITY');
  const base = new URL(s.origin);
  const prefix = base.pathname.replace(/\/$/, '');
  let url = new URL(base);
  url.pathname = prefix + req.path;
  url.search = queryString(req.query ?? {});
  const ordinary = new Headers();
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!SKIPPED_HEADERS.has(k.toLowerCase())) ordinary.set(k, v);
  }
  const body = await serialize(req, ordinary);
  const signal = AbortSignal.timeout(timeoutMs);
  let trusted = true;
  for (let hop = 0; ; hop++) {
    const headers = trusted ? new Headers(ordinary) : new Headers();
    let tls: Tls = {};
    if (trusted) {
      tls = recipe?.kind === 'mtls'
        ? { ca: values?.ca ?? s.ca, cert: values?.cert, key: values?.key, ...(s.insecureSkipVerify && { insecureSkipVerify: true }) }
        : { ...(s.tls ?? { ca: s.ca }), ...(s.insecureSkipVerify && { insecureSkipVerify: true }) };
      if (recipe) await authenticate(s, recipe, values!, url, req, body, headers, timeoutMs);
      if (!read) guardHeaders(headers, guards);
    }
    if (!hop) await guards.beforeSend?.();
    const response = await send(s, url, req.method, headers, body, signal, tls).catch(error => {
      const cause = error?.cause ?? error;
      if (cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || (['connect', 'getaddrinfo'].includes(cause?.syscall) &&
          ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(cause.code)))
        throw Error('CONNECT_FAILED');
      throw error;
    });
    const { status } = response;
    if (status === 401 && trusted && recipe && 'tokenUrl' in recipe)
      invalidateOAuth2TokenFor(recipe, values!, tls, headers.get('authorization')?.slice(7) ?? '');
    if (read && status >= 300 && status < 400 && status !== 304) {
      await response.body?.cancel();
      if (guards.rejectRedirects) return { status, data: null };
      const location = response.headers.get('location');
      if (s.allowRedirects === false || hop >= 3 || ![301, 302, 303, 307, 308].includes(status) ||
          !location || /[\\\x00-\x1f\x7f]/.test(location)) throw Error('REDIRECT_DENIED');
      const next = URL.parse(location, url);
      if (!next || !['https:', 'http:'].includes(next.protocol) || next.username || next.password ||
          !isPermittedKeyringOrigin(next.origin, s)) throw Error('REDIRECT_DENIED');
      if (next.origin === base.origin) {
        if (!trusted) throw Error('REDIRECT_DENIED');
        checkedPath(next.pathname);
      } else {
        if (s.allowRedirects !== true) throw Error('REDIRECT_DENIED');
        trusted = false;
        checkedPath(next.pathname);
      }
      url = next;
      continue;
    }
    if (req.method === 'HEAD' || status < 200 || status === 204 || status === 205 || status === 304) {
      await response.body?.cancel();
      return { status, headers: response.headers, data: null };
    }
    const limit = s.maxResponseBytes ?? (2 << 20);
    if (!response.ok) return errorResponse(response, limit, req.responseMode === 'text', s, s.allSecrets);
    if (req.responseMode === 'base64') {
      const bytes = await responseBytes(response, limit);
      const secrets = binarySecrets ? [...s.allSecrets, ...binarySecrets()] : s.allSecrets;
      return { status, headers: response.headers, data: scrubBytes(bytes, secrets).toString('base64') };
    }
    if (req.responseMode === 'tail') return { status, headers: response.headers, ...await readTail(response, limit, s.allSecrets) };
    const raw = (await responseBytes(response, limit)).toString('utf8');
    let data: unknown = raw || null;
    if ((raw || req.responseMode === 'json') && req.responseMode !== 'text') {
      try { data = parseSafeJson(raw, s); }
      catch (error) {
        if (read && (req.responseMode === 'json' || !(error instanceof SyntaxError))) throw Error('INVALID_RESPONSE');
      }
    }
    return { status, headers: response.headers, data };
  }
}

// The only POST that may use a read identity is an issuer request assembled by the host.
export async function issueCredential(s: Service<'http'>, path: string, body: unknown, identity: 'read' | 'write', timeoutMs: number) {
  const result = await exchange(s, { carrier: 'http', serviceId: s.id, method: 'POST', path, body,
    responseMode: 'json' }, {}, timeoutMs, identity);
  if (result.status < 200 || result.status >= 300) throw Error('MINT_FAILED');
  return result.data;
}

export function executeHttpExchange(s: Service<'http'>, req: HttpRequest, guards: WriteGuards = {},
  binarySecrets?: () => readonly string[]) {
  return exchange(s, req, guards, s.defaultTimeoutMs ?? 30000, undefined, binarySecrets);
}
