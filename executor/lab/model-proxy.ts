import { once } from 'node:events';
import { z } from 'zod';
import { jsonBody, listen, Tokens } from '../server.ts';

const positive = z.int().positive();
const policy = z.object({
  sessionId: z.string().min(1), allowedModels: z.array(z.string().min(1)).nonempty(),
  maxRequests: positive, maxOutputTokensPerRequest: positive, maxTotalOutputTokens: positive,
  ttlMs: positive.max(4 * 3600000), maxTotalInputTokens: positive.optional(),
});
const envelope = z.object({
  model: z.string().min(1), stream: z.literal(true), messages: z.array(z.unknown()),
  max_tokens: positive.optional(), max_completion_tokens: positive.optional(),
}).passthrough();

export async function createModelProxy(options: {
  apiKey: string; baseUrl?: string; provider?: 'deepseek-official' | 'anthropic' | 'openai-compatible';
  allowedPlaintextOrigin?: string; upstreamTimeoutMs?: number;
  eligible?: () => Promise<boolean>; secrets?: readonly string[];
}) {
  if (!options.apiKey?.trim()) throw Error('MISSING_MODEL_KEY');
  const compat = options.provider === 'openai-compatible';
  const defaults = {
    'deepseek-official': 'https://api.deepseek.com/anthropic',
    anthropic: 'https://api.anthropic.com',
    'openai-compatible': 'https://api.openai.com/v1',
  };
  const upstream = new URL(options.baseUrl || defaults[options.provider ?? 'deepseek-official']);
  if (upstream.search || upstream.hash || upstream.username || upstream.password ||
      (upstream.protocol !== 'https:' && upstream.protocol !== 'http:'))
    throw Error('INVALID_MODEL_ROOT');
  upstream.pathname = compat ? (upstream.pathname.replace(/\/$/, '') || '/v1') + '/chat/completions'
    : upstream.pathname.replace(/(?:\/v1)?\/?$/, '') + '/v1/messages';

  const grants = new Tokens<z.infer<typeof policy> & {
    expiresAt: number; requests: number; charged: number; inputCharged: number;
  }>();
  const secrets = [...new Set([options.apiKey, ...options.secrets ?? []].filter(Boolean))];
  const scan = (value: string) => { if (secrets.some(s => value.includes(s))) throw Error('MODEL_ERROR'); };
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 120_000;

  const server = await listen(async (req, res) => {
    const validRoute = compat ? req.url === '/chat/completions' || req.url === '/v1/chat/completions'
      : req.url === '/v1/messages';
    if (req.method !== 'POST' || !validRoute) { res.writeHead(404).end(); return; }
    const bearer = String(req.headers.authorization ?? '');
    const raw = compat ? (bearer.startsWith('Bearer ') ? bearer.slice(7) : '') : String(req.headers['x-api-key'] ?? '');
    const grant = grants.get(raw);
    if (!grant) { res.writeHead(401).end(); return; }

    const parsed = envelope.safeParse(await jsonBody(req, 8 * 1024 * 1024));
    if (!parsed.success || !grant.allowedModels.includes(parsed.data.model) || (!compat && parsed.data.max_tokens === undefined)) {
      res.writeHead(403).end();
      return;
    }
    const body = parsed.data;
    const requestedTokens = compat
      ? Math.max(body.max_tokens ?? 0, body.max_completion_tokens ?? 0) || grant.maxOutputTokensPerRequest
      : body.max_tokens!;
    const upstreamBody = compat
      ? { ...body, ...(!body.max_tokens && !body.max_completion_tokens && { max_tokens: requestedTokens }), stream_options: body.stream_options && typeof body.stream_options === 'object' && !Array.isArray(body.stream_options)
        ? { ...body.stream_options as Record<string, unknown>, include_usage: true } : { include_usage: true } }
      : body;

    let eligible = false;
    try { eligible = !options.eligible || await options.eligible(); }
    catch (error) {
      const transient = (error as { code?: unknown })?.code === 'GITLAB_TRANSIENT' ||
        error instanceof Error && error.message === 'GITLAB_TRANSIENT';
      if (transient && grants.get(raw) === grant) { res.writeHead(503, { 'retry-after': '1' }).end(); return; }
    }
    if (!eligible || grants.get(raw) !== grant) { res.writeHead(401).end(); return; }

    if (grant.requests >= grant.maxRequests || requestedTokens > grant.maxOutputTokensPerRequest ||
        (grant.maxTotalInputTokens !== undefined && grant.inputCharged >= grant.maxTotalInputTokens) ||
        grant.charged + requestedTokens > grant.maxTotalOutputTokens) { res.writeHead(429).end(); return; }
    grant.requests++;
    grant.charged += requestedTokens;
    const refund = () => { grant.requests = Math.max(0, grant.requests - 1); grant.charged = Math.max(0, grant.charged - requestedTokens); };

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const headers: Record<string, string> = compat
      ? { authorization: 'Bearer ' + options.apiKey, 'content-type': 'application/json' }
      : { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01',
        ...(String(req.headers['anthropic-beta']).split(',').includes('mid-conversation-tool-changes-2026-07-01')
          ? { 'anthropic-beta': 'mid-conversation-tool-changes-2026-07-01' } : {}), 'content-type': 'application/json' };
    const payload = [raw, ...options.secrets ?? []].reduce(
      (text, secret) => secret ? text.replaceAll(secret, '[redacted]') : text, JSON.stringify(upstreamBody));

    let response: Response;
    const timeout = Error('MODEL_HEADER_TIMEOUT');
    const headerTimer = setTimeout(() => abort.abort(timeout), upstreamTimeoutMs).unref();
    try {
      response = await fetch(upstream, { method: 'POST', redirect: 'error', signal: abort.signal, headers, body: payload });
    } catch {
      const timedOut = abort.signal.reason === timeout;
      if (timedOut) refund();
      if (!res.headersSent && !res.destroyed) res.writeHead(timedOut ? 504 : 502).end();
      return;
    } finally { clearTimeout(headerTimer); }

    const isStream = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream';
    if (!response.ok || !response.body || !isStream) {
      if ((!isStream && response.status === 200) || (response.status >= 400 && response.status <= 599)) refund();
      try { await response.body?.cancel(); } catch { abort.abort(); }
      if (!res.headersSent && !res.destroyed) {
        const status = [429, 503, 504].includes(response.status) ? response.status : 502;
        const retryAfter = response.headers.get('retry-after')?.trim() ?? '';
        if ((status === 429 || status === 503) && /^\d{1,4}$/.test(retryAfter))
          res.writeHead(status, { 'retry-after': retryAfter }).end();
        else res.writeHead(status).end();
      }
      return;
    }

    res.setHeader('content-type', 'text/event-stream');
    let pending = '', used = -1, inputUsed = 0, stopped = false;
    const idle = setTimeout(() => abort.abort(), upstreamTimeoutMs).unref();
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        idle.refresh();
        pending += chunk;
        if (pending.length > 4_194_304) throw Error('FRAME_LIMIT');
        let end;
        while ((end = /\r?\n\r?\n/.exec(pending))) {
          const frame = pending.slice(0, end.index + end[0].length);
          pending = pending.slice(frame.length);
          scan(frame);
          const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n');
          if (data && data.trim() === '[DONE]') stopped = true;
          else if (data) {
            const event = JSON.parse(data, (k, v) => { scan(k); if (typeof v === 'string') scan(v); return v; });
            scan(JSON.stringify(event));
            if (event.type === 'error' || event.error) throw Error('MODEL_ERROR');
            const input = compat ? event.usage?.prompt_tokens : event.type === 'message_start'
              ? event.message?.usage?.input_tokens ?? event.usage?.input_tokens : undefined;
            if (Number.isSafeInteger(input) && input > inputUsed) { grant.inputCharged += input - inputUsed; inputUsed = input; }
            if (event.type === 'message_delta' && Number.isSafeInteger(event.usage?.output_tokens))
              used = Math.max(used, event.usage.output_tokens);
            if (compat && Number.isSafeInteger(event.usage?.completion_tokens))
              used = Math.max(used, event.usage.completion_tokens);
            if (event.type === 'message_stop') stopped = true;
          }
          if (!res.write(frame)) await once(res, 'drain', { signal: abort.signal });
        }
      }
    } finally { clearTimeout(idle); }
    if (stopped && used >= 0 && !pending.trim() && !abort.signal.aborted) grant.charged += used - requestedTokens;
    res.end();
  });

  return { ...server, issue(input: z.input<typeof policy>) {
    const limits = policy.parse(input);
    const grant = { ...limits, expiresAt: Date.now() + limits.ttlMs, requests: 0, charged: 0, inputCharged: 0 };
    return { ...grants.issue(grant), usage: () => ({
      requests: grant.requests, outputTokens: grant.charged, inputTokens: grant.inputCharged,
    }) };
  } };
}
