import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { FORBIDDEN_REQUEST_HEADERS, type AuthRecipe, type GatewayActionRequest } from '../contracts.ts';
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

export async function readResponse(response: Response, method: string, mode: HttpRequest['responseMode'] | undefined,
  service: Service<'http'> | Service<'git'>, binarySecrets?: () => readonly string[]): Promise<ExchangeResult> {
  const { status, headers, ok } = response;
  const result = { status, headers };
  if (method === 'HEAD' || [204, 205, 304].includes(status)) {
    await response.body?.cancel();
    return { ...result, data: null };
  }
  const max = service.kind === 'http' ? service.maxResponseBytes ?? (2 << 20) : mode === 'base64' ? 64 << 20 : 8 << 20;
  const limit = ok ? max : Math.min(max, 262144);
  const bytes = await responseBytes(response, limit);
  const secrets = service.allSecrets;
  if (ok && mode === 'base64') {
    // Latin-1 maps every byte one-to-one, including invalid UTF-8.
    let binary = bytes.toString('latin1');
    const values = new Set([...secrets, ...(binarySecrets?.() ?? [])].filter(Boolean));
    for (const value of [...values].sort((a, b) => b.length - a.length))
      binary = binary.replaceAll(Buffer.from(value).toString('latin1'), '[redacted]');
    return { ...result, data: Buffer.from(binary, 'latin1').toString('base64') };
  }
  const raw = bytes.toString();
  if (ok && mode === 'tail') {
    const clean = Buffer.from(redactSecretsOnly(raw, secrets));
    return { ...result, data: clean.subarray(-limit).toString().replace(/^\ufffd+/, ''),
      truncated: bytes.length >= limit || clean.length > limit };
  }
  if (mode !== 'text' && (raw || mode === 'json')) {
    try {
      const data = parseSafeJson(raw, service.kind === 'http' ? service : undefined);
      return { ...result, data: ok ? data : scrub(data, secrets) };
    } catch (error) {
      if (ok && (service.kind === 'git' || method === 'GET') && (mode === 'json' || !(error instanceof SyntaxError)))
        throw Error('INVALID_RESPONSE');
    }
  }
  return { ...result, data: redactSecretsOnly(raw, secrets) || null, ...(!ok && bytes.length >= limit && { truncated: true }) };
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
        FORBIDDEN_REQUEST_HEADERS.has(lower) || PROTECTED_AUTH_HEADERS.test(lower) || authNames.has(lower))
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
  try {
    if (url.protocol !== 'https:' || !(tls.ca || tls.cert || tls.key || tls.insecureSkipVerify))
      return await (service.fetch ?? fetch)(url.href, { method, headers, body, signal, redirect: 'manual' });
    if ((tls.cert !== undefined || tls.key !== undefined) && (!tls.cert?.trim() || !tls.key?.trim()))
      throw Error('MISSING_MTLS_CREDENTIALS');
    if (body !== undefined) headers.set('content-length', String(Buffer.byteLength(body)));
    return await new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(url, { method, headers: Object.fromEntries(headers), signal,
        ca: tls.ca, key: tls.key, cert: tls.cert, rejectUnauthorized: !tls.insecureSkipVerify }, res => {
        const status = res.statusCode ?? 502;
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        const empty = method === 'HEAD' || [204, 205, 304].includes(status);
        if (empty) res.resume();
        resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      });
      req.on('error', reject).end(body);
    });
  } catch (error) {
    const cause = (error as Error)?.cause ?? error;
    const { code, syscall } = (cause ?? {}) as NodeJS.ErrnoException;
    if (code === 'UND_ERR_CONNECT_TIMEOUT' || (syscall === 'connect' || syscall === 'getaddrinfo') &&
        ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code ?? ''))
      throw Error('CONNECT_FAILED');
    throw error;
  }
}

const transportTls = (s: Service<'http'>) => ({ ca: s.ca, ...s.tls, insecureSkipVerify: s.insecureSkipVerify });

async function authenticate(s: Service<'http'>, recipe: AuthRecipe, values: Record<string, string>,
  url: URL, req: HttpRequest, body: string | Uint8Array | undefined, headers: Headers, timeoutMs: number) {
  if (recipe.kind === 'oauth2-client-credentials' || recipe.kind === 'oauth2-private-key-jwt') {
    const transport: typeof fetch = async (input, init) => {
      if (typeof init?.body !== 'string' || !init.signal) throw Error('INVALID_TOKEN_REQUEST');
      return send(s, new URL(String(input)), 'POST', new Headers(init.headers), init.body, init.signal,
        transportTls(s));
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
  noRedirects?: boolean;
  effectId?: string;
  fencingEpoch?: number;
  beforeSend?: () => Promise<void>;
}
export function guardHeaders(headers: Headers, guards: WriteGuards) {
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
        : transportTls(s);
      if (recipe) await authenticate(s, recipe, values!, url, req, body, headers, timeoutMs);
      if (!read) guardHeaders(headers, guards);
    }
    if (!hop) await guards.beforeSend?.();
    const response = await send(s, url, req.method, headers, body, signal, tls);
    const { status } = response;
    if (status === 401 && trusted && recipe && 'tokenUrl' in recipe)
      invalidateOAuth2TokenFor(recipe, values!, tls, headers.get('authorization')?.slice(7) ?? '');
    if (read && status >= 300 && status < 400 && status !== 304) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (guards.noRedirects || s.allowRedirects === false || hop >= 3 || ![301, 302, 303, 307, 308].includes(status) ||
          !location || /[\\\x00-\x1f\x7f]/.test(location)) throw Error('REDIRECT_DENIED');
      const next = URL.parse(location, url);
      if (!next || !['https:', 'http:'].includes(next.protocol) || next.username || next.password ||
          !isPermittedKeyringOrigin(next.origin, s)) throw Error('REDIRECT_DENIED');
      const same = next.origin === base.origin;
      if (same ? !trusted : s.allowRedirects !== true) throw Error('REDIRECT_DENIED');
      checkedPath(next.pathname);
      trusted = same;
      url = next;
      continue;
    }
    return readResponse(response, req.method, req.responseMode, s, binarySecrets);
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
