import { once } from 'node:events';
import { z } from 'zod';
import { jsonBody, listen, Tokens } from '../server.ts';

const positive = z.int().positive();
const policy = z.object({
  sessionId: z.string().min(1), allowedModels: z.array(z.string().min(1)).nonempty(),
  maxRequests: positive, maxOutputTokensPerRequest: positive, maxTotalOutputTokens: positive, ttlMs: positive.max(4 * 3600000),
  maxTotalInputTokens: positive.optional(),
});
const request = z.object({
  model: z.string(), max_tokens: positive, stream: z.literal(true), messages: z.array(z.object({
    role: z.enum(['user', 'assistant', 'system']), content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
  }).passthrough()),
  system: z.unknown().optional(), thinking: z.unknown().optional(), temperature: z.number().optional(),
  top_p: z.number().optional(), top_k: z.number().optional(), stop_sequences: z.array(z.string()).optional(),
  tools: z.array(z.object({ name: z.string(), input_schema: z.object({}).passthrough(),
    type: z.literal('custom').optional() }).passthrough()).optional(),
  tool_choice: z.unknown().optional(), output_config: z.unknown().optional(), metadata: z.unknown().optional(),
});
const chatRequest = z.object({
  model: z.string(), stream: z.literal(true), max_tokens: positive.optional(), max_completion_tokens: positive.optional(),
  messages: z.array(z.object({
    role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
    content: z.union([z.string(), z.null(), z.array(z.record(z.string(), z.unknown()))]).optional(),
  }).passthrough()),
  temperature: z.number().optional(), top_p: z.number().optional(), stop: z.unknown().optional(),
  stream_options: z.unknown().optional(), tools: z.array(z.object({ type: z.literal('function'),
    function: z.object({ name: z.string() }).passthrough() }).passthrough()).optional(),
  tool_choice: z.unknown().optional(), parallel_tool_calls: z.boolean().optional(),
  reasoning_effort: z.unknown().optional(), enable_thinking: z.boolean().optional(),
  thinking_budget: positive.optional(), prompt_cache_key: z.string().optional(),
});

export async function createModelProxy(options: {
  apiKey: string; baseUrl?: string; provider?: 'deepseek-official' | 'anthropic' | 'openai-compatible';
  allowedPlaintextOrigin?: string;
  upstreamTimeoutMs?: number;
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
  const allowHttpOrigin = options.allowedPlaintextOrigin?.trim() || process.env.DETENT_MODEL_ALLOW_HTTP_ORIGIN?.trim();
  const explicitlyAllowedHttp = upstream.protocol === 'http:' && !!allowHttpOrigin && upstream.origin === URL.parse(allowHttpOrigin)?.origin;
  if (upstream.search || upstream.hash || upstream.username || upstream.password ||
      !(upstream.protocol === 'https:' || upstream.protocol === 'http:' && (upstream.hostname === '127.0.0.1' || explicitlyAllowedHttp)))
    throw Error('INVALID_MODEL_ROOT');
  upstream.pathname = compat ? (upstream.pathname.replace(/\/$/, '') || '/v1') + '/chat/completions'
    : upstream.pathname.replace(/(?:\/v1)?\/?$/, '') + '/v1/messages';
  const grants = new Tokens<z.infer<typeof policy> & {
    expiresAt: number; requests: number; charged: number; inputCharged: number;
  }>();
  const server = await listen(async (req, res) => {
    const validRoute = compat ? req.url === '/chat/completions' || req.url === '/v1/chat/completions'
      : req.url === '/v1/messages';
    if (req.method !== 'POST' || !validRoute) { res.writeHead(404).end(); return; }
    const bearer = String(req.headers.authorization ?? '');
    const raw = compat ? (bearer.startsWith('Bearer ') ? bearer.slice(7) : '') : String(req.headers['x-api-key'] ?? '');
    const grant = grants.get(raw);
    if (!grant) { res.writeHead(401).end(); return; }
    const incoming = await jsonBody(req, 8 * 1024 * 1024);
    let modelName: string, requestedTokens: number;
    let upstreamBody: Record<string, unknown>;
    if (compat) {
      const parsed = chatRequest.safeParse(incoming);
      if (!parsed.success || !grant.allowedModels.includes(parsed.data.model)) { res.writeHead(403).end(); return; }
      const validPart = (part: Record<string, unknown>) => part.type === 'text' ||
        part.type === 'image_url' && String((part.image_url as { url?: string })?.url ?? '').startsWith('data:');
      if (parsed.data.messages.some(m => Array.isArray(m.content) && !m.content.every(validPart))) {
        res.writeHead(403).end();
        return;
      }
      modelName = parsed.data.model;
      requestedTokens = parsed.data.max_tokens ?? parsed.data.max_completion_tokens ?? grant.maxOutputTokensPerRequest;
      // Reconstruct strictly from allowlisted fields; drop any undeclared keys (e.g. plugin inventories).
      const d = parsed.data;
      const streamOpts = d.stream_options && typeof d.stream_options === 'object' && !Array.isArray(d.stream_options)
        ? { ...d.stream_options as Record<string, unknown>, include_usage: true }
        : { include_usage: true };
      upstreamBody = {
        model: d.model,
        stream: d.stream,
        messages: d.messages.map(m => ({
          role: m.role,
          ...(m.content !== undefined ? { content: m.content } : {}),
          ...(m.role === 'assistant' && (typeof m.reasoning_content === 'string' || m.reasoning_content === null)
            ? { reasoning_content: m.reasoning_content } : {}),
          ...('name' in m && typeof m.name === 'string' ? { name: m.name } : {}),
          ...('tool_call_id' in m && typeof m.tool_call_id === 'string' ? { tool_call_id: m.tool_call_id } : {}),
          ...('tool_calls' in m && Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls } : {}),
        })),
        stream_options: streamOpts,
        ...(d.max_tokens !== undefined ? { max_tokens: d.max_tokens } : {}),
        ...(d.max_completion_tokens !== undefined ? { max_completion_tokens: d.max_completion_tokens } : {}),
        ...(d.temperature !== undefined ? { temperature: d.temperature } : {}),
        ...(d.top_p !== undefined ? { top_p: d.top_p } : {}),
        ...(d.stop !== undefined ? { stop: d.stop } : {}),
        ...(d.tools !== undefined ? { tools: d.tools.map(t => ({
          type: t.type,
          function: {
            name: t.function.name,
            ...('description' in t.function && typeof t.function.description === 'string' ? { description: t.function.description } : {}),
            ...('parameters' in t.function && t.function.parameters !== undefined ? { parameters: t.function.parameters } : {}),
            ...('strict' in t.function && typeof t.function.strict === 'boolean' ? { strict: t.function.strict } : {}),
          },
        })) } : {}),
        ...(d.tool_choice !== undefined ? { tool_choice: d.tool_choice } : {}),
        ...(d.parallel_tool_calls !== undefined ? { parallel_tool_calls: d.parallel_tool_calls } : {}),
        ...(d.reasoning_effort !== undefined ? { reasoning_effort: d.reasoning_effort } : {}),
        ...(d.enable_thinking !== undefined ? { enable_thinking: d.enable_thinking } : {}),
        ...(d.thinking_budget !== undefined ? { thinking_budget: d.thinking_budget } : {}),
        ...(d.prompt_cache_key !== undefined ? { prompt_cache_key: d.prompt_cache_key } : {}),
      };
    } else {
      const parsed = request.safeParse(incoming);
      if (!parsed.success || !grant.allowedModels.includes(parsed.data.model)) { res.writeHead(403).end(); return; }
      // Stock DSH only sends text, tool calls/results and inline images. Never release another session's file.
      const valid = (block: Record<string, unknown>): boolean => {
        if (block.type === 'image') return (block.source as { type?: string })?.type === 'base64';
        if (block.type === 'tool_result') return typeof block.content === 'string' ||
          Array.isArray(block.content) && block.content.every(valid);
        return ['text', 'tool_addition', 'tool_removal', 'tool_use', 'thinking'].includes(String(block.type));
      };
      if (parsed.data.messages.some(m => Array.isArray(m.content) && !m.content.every(valid))) {
        res.writeHead(403).end();
        return;
      }
      modelName = parsed.data.model;
      requestedTokens = parsed.data.max_tokens;
      // Reconstruct strictly from allowlisted fields; drop any undeclared keys (e.g. dsh_plugin_packages).
      const d = parsed.data;
      upstreamBody = {
        model: d.model,
        max_tokens: d.max_tokens,
        stream: d.stream,
        messages: d.messages.map(m => ({ role: m.role, content: m.content })),
        ...(d.system !== undefined ? { system: d.system } : {}),
        ...(d.thinking !== undefined ? { thinking: d.thinking } : {}),
        ...(d.temperature !== undefined ? { temperature: d.temperature } : {}),
        ...(d.top_p !== undefined ? { top_p: d.top_p } : {}),
        ...(d.top_k !== undefined ? { top_k: d.top_k } : {}),
        ...(d.stop_sequences !== undefined ? { stop_sequences: d.stop_sequences } : {}),
        ...(d.tools !== undefined ? { tools: d.tools.map(t => ({
          name: t.name,
          input_schema: t.input_schema,
          ...(t.type !== undefined ? { type: t.type } : {}),
          ...('description' in t && typeof t.description === 'string' ? { description: t.description } : {}),
        })) } : {}),
        ...(d.tool_choice !== undefined ? { tool_choice: d.tool_choice } : {}),
        ...(d.output_config !== undefined ? { output_config: d.output_config } : {}),
        ...(d.metadata !== undefined ? { metadata: d.metadata } : {}),
      };
    }
    let eligible = false;
    try {
      eligible = !!modelName && (!options.eligible || await options.eligible());
    } catch (error) {
      const transient = (error as { code?: unknown })?.code === 'GITLAB_TRANSIENT' ||
        error instanceof Error && error.message === 'GITLAB_TRANSIENT';
      if (transient && grants.get(raw) === grant) {
        res.writeHead(503, { 'retry-after': '1' }).end();
        return;
      }
    }
    if (!eligible || grants.get(raw) !== grant) {
      res.writeHead(401).end();
      return;
    }
    // Reserve synchronously. Ambiguous or interrupted completions keep the entire charge.
    if (grant.requests >= grant.maxRequests || requestedTokens > grant.maxOutputTokensPerRequest ||
        (grant.maxTotalInputTokens !== undefined && grant.inputCharged >= grant.maxTotalInputTokens) ||
        grant.charged + requestedTokens > grant.maxTotalOutputTokens) { res.writeHead(429).end(); return; }
    grant.requests++;
    grant.charged += requestedTokens;
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const headers: Record<string, string> = compat
      ? { authorization: 'Bearer ' + options.apiKey, 'content-type': 'application/json' }
      : { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01',
        ...(String(req.headers['anthropic-beta']).split(',').includes('mid-conversation-tool-changes-2026-07-01')
          ? { 'anthropic-beta': 'mid-conversation-tool-changes-2026-07-01' } : {}), 'content-type': 'application/json' };
    const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 120_000;
    const refundReservation = () => {
      grant.requests = Math.max(0, grant.requests - 1);
      grant.charged = Math.max(0, grant.charged - requestedTokens);
    };
    let response: Response;
    const timeout = Error('MODEL_HEADER_TIMEOUT');
    const headerTimer = setTimeout(() => abort.abort(timeout), upstreamTimeoutMs).unref();
    try {
      response = await fetch(upstream, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers,
        body: [raw, ...options.secrets ?? []].reduce((payload, secret) =>
          secret ? payload.replaceAll(secret, '[redacted]') : payload, JSON.stringify(upstreamBody)),
      });
    } catch {
      const timedOut = abort.signal.reason === timeout;
      if (timedOut) refundReservation();
      if (!res.headersSent && !res.destroyed) res.writeHead(timedOut ? 504 : 502).end();
      return;
    } finally { clearTimeout(headerTimer); }
    const isStream = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream';
    if (!response.ok || !response.body || !isStream) {
      if ((!isStream && response.status === 200) || (response.status >= 400 && response.status <= 599)) refundReservation();
      try { await response.body?.cancel(); }
      catch { abort.abort(); }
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
    const secrets = [...new Set([options.apiKey, ...options.secrets ?? []].filter(Boolean))];
    const scan = (value: string) => {
      if (secrets.some(secret => value.includes(secret))) throw Error('MODEL_ERROR');
    };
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
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
          if (data && data.trim() === '[DONE]') stopped = true;
          else if (data) {
            const event = JSON.parse(data, (key, value) => {
              scan(key);
              if (typeof value === 'string') scan(value);
              return value;
            });
            scan(JSON.stringify(event));
            if (event.type === 'error' || event.error) throw Error('MODEL_ERROR');
            const input = compat ? event.usage?.prompt_tokens : event.type === 'message_start'
              ? event.message?.usage?.input_tokens ?? event.usage?.input_tokens : undefined;
            // Usage events are cumulative for a single stream. Charge only the new portion.
            if (Number.isSafeInteger(input) && input > inputUsed) {
              grant.inputCharged += input - inputUsed;
              inputUsed = input;
            }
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
    // Only settle after a clean terminal frame and EOF. Interrupted streams keep the reservation.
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
