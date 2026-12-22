import { createHash, createHmac, createPrivateKey, createSign, randomUUID } from 'node:crypto';
import { responseBytes } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import type { AuthRecipe } from '../contracts.ts';
import { isPermittedKeyringOrigin } from '../keyring/origin.ts';

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function canonicalQueryString(rawQuery: string): string {
  if (!rawQuery) return '';
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of new URLSearchParams(rawQuery).entries()) {
    pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

const oauthTokenCache = new Map<string, { accessToken: string; expiresAtMs: number }>();

export function clearOAuth2TokenCache() {
  oauthTokenCache.clear();
}

interface TokenOptions {
  fetch?: typeof fetch; now?: () => number; timeoutMs?: number; forceRefresh?: boolean;
  ca?: string; cert?: string; key?: string;
  allowInsecureHttp?: boolean; allowedInsecureHosts?: readonly string[];
}
type OAuthRecipe = Extract<AuthRecipe, { tokenUrl: string }>;

function tokenCacheKey(recipe: OAuthRecipe, values: Record<string, string>, { ca, cert, key }: TokenOptions) {
  return digest([recipe, values, ca, cert, key]);
}

export function invalidateOAuth2TokenFor(recipe: OAuthRecipe, values: Record<string, string>,
  options: TokenOptions, rejectedToken: string) {
  const key = tokenCacheKey(recipe, values, options);
  if (oauthTokenCache.get(key)?.accessToken === rejectedToken) oauthTokenCache.delete(key);
}

export async function exchangeOAuth2ClientCredentials(
  recipe: Extract<AuthRecipe, { kind: 'oauth2-client-credentials' }>,
  resolvedValues: Record<string, string>,
  options: TokenOptions = {},
): Promise<string> {
  const clientId = resolvedValues.clientId;
  const clientSecret = resolvedValues.clientSecret;
  if (!clientId || /[\r\n\0]/.test(clientId) || !clientSecret || /[\r\n\0]/.test(clientSecret)) {
    throw Error('INVALID_IDENTITY');
  }
  const basic = recipe.authMethod === 'basic';
  if (Object.keys(recipe.extraParams ?? {}).some(k => ['grant_type', 'client_id', 'client_secret'].includes(k)))
    throw Error('INVALID_TOKEN_PARAMS');
  return exchangeToken(recipe, resolvedValues, options, () => ({
    ...recipe.extraParams,
    grant_type: 'client_credentials',
    ...(!basic && { client_id: clientId, client_secret: clientSecret }),
    ...(recipe.scope ? { scope: recipe.scope } : {}),
    ...(recipe.audience ? { audience: recipe.audience } : {}),
  }), basic ? 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64') : undefined);
}

export async function exchangeOAuth2PrivateKeyJwt(
  recipe: Extract<AuthRecipe, { kind: 'oauth2-private-key-jwt' }>,
  resolvedValues: Record<string, string>,
  options: TokenOptions = {},
): Promise<string> {
  const { issuer, privateKey, keyId, subject = issuer } = resolvedValues;
  const { tokenUrl, audience = tokenUrl, algorithm = 'RS256', scope } = recipe;
  if (!issuer || !subject || !privateKey) throw Error('INVALID_IDENTITY');
  return exchangeToken(recipe, resolvedValues, options, now => {
    const encode = (object: object) => Buffer.from(JSON.stringify(object)).toString('base64url');
    const iat = Math.floor(now / 1000);
    const header = encode({ alg: algorithm, typ: 'JWT', ...(keyId && { kid: keyId }) });
    const claims = encode({ iss: issuer, sub: subject, aud: audience, iat, exp: iat + 300, jti: randomUUID(),
      ...(scope && { scope }) });
    const unsigned = header + '.' + claims;
    let signature: string;
    try {
      const key = createPrivateKey(privateKey);
      if (algorithm === 'RS256' ? key.asymmetricKeyType !== 'rsa'
        : key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
        throw Error('INVALID_KEY_TYPE');
      signature = createSign('SHA256').update(unsigned).sign({ key, dsaEncoding: 'ieee-p1363' }, 'base64url');
    } catch { throw Error('INVALID_IDENTITY'); }
    return { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature,
      ...(scope ? { scope } : {}) };
  });
}

async function exchangeToken(recipe: OAuthRecipe, values: Record<string, string>, options: TokenOptions,
  createForm: (now: number) => Record<string, string>, authorization?: string) {
  const { tokenUrl } = recipe;
  if (!isPermittedKeyringOrigin(tokenUrl, options)) throw Error('INVALID_TOKEN_URL');
  const now = options.now ?? Date.now;
  const cacheKey = tokenCacheKey(recipe, values, options);
  const cached = oauthTokenCache.get(cacheKey);
  if (!options.forceRefresh && cached && cached.expiresAtMs > now()) return cached.accessToken;
  const form = new URLSearchParams(createForm(now()));
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(tokenUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json',
        ...(authorization && { Authorization: authorization }) },
      body: form.toString(),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch {
    throw Error('OAUTH2_TOKEN_FAILED');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('OAUTH2_TOKEN_FAILED');
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = (await responseBytes(response, 65_536)).toString('utf8');
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw Error('OAUTH2_TOKEN_FAILED');
  }
  const accessToken = parsed?.access_token;
  if (typeof accessToken !== 'string' || !accessToken || /[\r\n\0]/.test(accessToken)) {
    throw Error('OAUTH2_TOKEN_FAILED');
  }
  const rawExpires = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0
    ? Math.min(86_400, parsed.expires_in) : 300;
  const ttlMs = rawExpires * 1000;
  const skewMs = rawExpires > 60 ? 30_000 : Math.floor(ttlMs * 0.2);
  oauthTokenCache.delete(cacheKey);
  oauthTokenCache.set(cacheKey, { accessToken, expiresAtMs: now() + Math.max(0, ttlMs - skewMs) });
  if (oauthTokenCache.size > 256) oauthTokenCache.delete(oauthTokenCache.keys().next().value!);
  return accessToken;
}

export function applyAuthRecipe(recipe: AuthRecipe, resolvedValues: Record<string, string>, req: {
  method: string; pathWithQuery: string; host?: string; bodySha256?: string; date?: string;
  extraHeaders?: Record<string, string>;
}): Record<string, string> {
  function value(key: string) {
    const v = resolvedValues[key];
    if (!v || /[\r\n\0]/.test(v)) throw Error('INVALID_IDENTITY');
    return v;
  }
  switch (recipe.kind) {
    case 'none': return {};
    case 'bearer': return { Authorization: 'Bearer ' + value('token') };
    case 'header': return { [recipe.headerName]: value('value') };
    case 'headers': return Object.fromEntries(Object.keys(recipe.headers).map(name => [name, value(name)]));
    case 'basic': return { Authorization: 'Basic ' + Buffer.from(value('username') + ':' + value('password')).toString('base64') };
    case 'oauth2-private-key-jwt':
    case 'oauth2-client-credentials': {
      return { Authorization: 'Bearer ' + value('accessToken') };
    }
    case 'mtls': return {};
    case 'sigv4': {
      const accessKeyId = value('accessKeyId');
      const secretAccessKey = value('secretAccessKey');
      const host = req.host?.trim();
      if (!host || /[\r\n\0]/.test(host)) throw Error('HOST_REQUIRED');
      const dateIso = (req.date ? new Date(req.date) : new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
      const dateStamp = dateIso.slice(0, 8);
      const bodyHash = req.bodySha256 ?? createHash('sha256').digest('hex');
      if (!/^[a-f0-9]{64}$/.test(bodyHash)) throw Error('INVALID_BODY_HASH');
      const qIdx = req.pathWithQuery.indexOf('?');
      const canonicalUri = qIdx >= 0 ? req.pathWithQuery.slice(0, qIdx) : req.pathWithQuery;
      const canonicalQuery = qIdx >= 0 ? canonicalQueryString(req.pathWithQuery.slice(qIdx + 1)) : '';
      const sessionToken = resolvedValues.sessionToken;
      const headers: Record<string, string> = {
        host,
        'x-amz-date': dateIso,
        'x-amz-content-sha256': bodyHash,
        ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
      };
      for (const [name, v] of Object.entries(req.extraHeaders ?? {})) {
        const key = name.toLowerCase();
        if (key !== 'content-type' && !key.startsWith('x-amz-')) continue;
        if (['x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256'].includes(key)) continue;
        if (Object.hasOwn(headers, key) || /[\r\n\0]/.test(v)) throw Error('HEADER_DENIED');
        headers[key] = v.trim().replace(/[ \t]+/g, ' ');
      }
      const signedKeys = Object.keys(headers).sort();
      const signedHeaders = signedKeys.join(';');
      const canonicalHeaders = signedKeys.map(k => `${k}:${headers[k].trim()}\n`).join('');
      const canonicalReq = [req.method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, bodyHash].join('\n');
      const scope = `${dateStamp}/${recipe.region}/${recipe.service}/aws4_request`;
      const stringToSign = ['AWS4-HMAC-SHA256', dateIso, scope, createHash('sha256').update(canonicalReq).digest('hex')].join('\n');
      const hmac = (k: Buffer | string, msg: string) => createHmac('sha256', k).update(msg).digest();
      const kSigning = hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, dateStamp), recipe.region), recipe.service), 'aws4_request');
      const sig = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
      headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
      return headers;
    }
    case 'http-signature-hmac-sha256': {
      const keyId = value('keyId');
      if (!/^[\w.-]+$/.test(keyId)) throw Error('INVALID_IDENTITY');
      const hash = req.bodySha256 ?? createHash('sha256').digest('hex');
      if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('INVALID_BODY_HASH');
      const result: Record<string, string> = { ...recipe.staticHeaders, Accept: recipe.accept, Date: req.date ?? new Date().toUTCString() };
      const names = recipe.headers.map(name => name.toLowerCase());
      const lines = names.map(name => {
        let v: string;
        switch (name) {
          case '(request-target)': v = req.method.toLowerCase() + ' ' + req.pathWithQuery; break;
          case 'accept': v = result.Accept; break;
          case 'date': v = result.Date; break;
          case 'digest': v = result.Digest = 'SHA-256=' + Buffer.from(hash, 'hex').toString('base64'); break;
          case 'x-content-sha256': v = result['X-Content-SHA256'] = hash; break;
          default: {
            const key = Object.keys(result).find(k => k.toLowerCase() === name);
            if (!key) throw Error('UNKNOWN_SIGNED_HEADER');
            v = result[key];
          }
        }
        return name + ': ' + v;
      });
      const signature = createHmac('sha256', value('secret')).update(lines.join('\n')).digest('base64');
      result[recipe.headerName] = recipe.format.replaceAll('{keyId}', keyId).replaceAll('{headers}', names.join(' '))
        .replaceAll('{signature}', signature);
      return result;
    }
  }
}
