import { once } from 'node:events';
import { z } from 'zod';
import { jsonBody, listen, Tokens } from '../server.ts';

const positive = z.int().positive();
const policy = z.object({
  sessionId: z.string().min(1), allowedModels: z.array(z.string().min(1)).nonempty(),
  maxRequests: positive, maxOutputTokensPerRequest: positive, maxTotalOutputTokens: positive, ttlMs: positive.max(3600000),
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
  apiKey: string; baseUrl?: string; provider?: 'deepseek-official' | 'openai-compatible';
  allowedPlaintextOrigin?: string;
  eligible?: () => Promise<boolean>; secrets?: readonly string[];
}) {
  if (!options.apiKey?.trim()) throw Error('MISSING_MODEL_KEY');
  const compat = options.provider === 'openai-compatible';
  const upstream = new URL(options.baseUrl || 'https://api.deepseek.com/anthropic');
  const allowHttpOrigin = options.allowedPlaintextOrigin?.trim() || process.env.DETENT_MODEL_ALLOW_HTTP_ORIGIN?.trim();
  const explicitlyAllowedHttp = upstream.protocol === 'http:' && !!allowHttpOrigin && upstream.origin === URL.parse(allowHttpOrigin)?.origin;
  if (upstream.search || upstream.hash || upstream.username || upstream.password ||
      !(upstream.protocol === 'https:' || upstream.protocol === 'http:' && (upstream.hostname === '127.0.0.1' || explicitlyAllowedHttp)))
    throw Error('INVALID_MODEL_ROOT');
  upstream.pathname = compat ? upstream.pathname.replace(/\/$/, '') + '/chat/completions'
    : upstream.pathname.replace(/(?:\/v1)?\/?$/, '') + '/v1/messages';
  const grants = new Tokens<z.infer<typeof policy> & { expiresAt: number; requests: number; charged: number }>();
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
    }
    if (!modelName || options.eligible && !await options.eligible() || grants.get(raw) !== grant) {
      res.writeHead(401).end();
      return;
    }
    // Reserve synchronously. Ambiguous or interrupted completions keep the entire charge.
    if (grant.requests >= grant.maxRequests || requestedTokens > grant.maxOutputTokensPerRequest ||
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
    const upstreamBody = compat && incoming && typeof incoming === 'object'
      ? {
        ...incoming as Record<string, unknown>,
        stream_options: {
          ...((incoming as { stream_options?: Record<string, unknown> }).stream_options ?? {}),
          include_usage: true,
        },
      }
      : incoming;
    const response = await fetch(upstream, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]),
      headers,
      body: [raw, ...options.secrets ?? []].reduce((payload, secret) =>
        secret ? payload.replaceAll(secret, '[redacted]') : payload, JSON.stringify(upstreamBody)),
    });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      res.writeHead(502).end();
      return;
    }
    res.setHeader('content-type', 'text/event-stream');
    let pending = '', used = -1, stopped = false, failed = false;
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        if (pending.length > 4_194_304) { failed = true; throw Error('FRAME_LIMIT'); }
        let end;
        while ((end = /\r?\n\r?\n/.exec(pending))) {
          const frame = pending.slice(0, end.index + end[0].length);
          pending = pending.slice(frame.length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
          if (data && data.trim() === '[DONE]') stopped = true;
          else if (data) {
            const event = JSON.parse(data);
            if (event.type === 'error' || event.error || frame.includes(options.apiKey) ||
                JSON.stringify(event).includes(options.apiKey)) { failed = true; throw Error('MODEL_ERROR'); }
            if (event.type === 'message_delta' && Number.isSafeInteger(event.usage?.output_tokens))
              used = Math.max(used, event.usage.output_tokens);
            if (compat && Number.isSafeInteger(event.usage?.completion_tokens))
              used = Math.max(used, event.usage.completion_tokens);
            if (event.type === 'message_stop') stopped = true;
          }
          if (frame.includes(options.apiKey)) { failed = true; throw Error('MODEL_ERROR'); }
          if (!res.write(frame)) await once(res, 'drain', { signal: abort.signal });
        }
      }
    } finally {
      if (!failed && stopped && used >= 0) grant.charged += used - requestedTokens;
    }
    res.end();
  });
  return { ...server, issue(input: z.input<typeof policy>) {
    const limits = policy.parse(input);
    const grant = { ...limits, expiresAt: Date.now() + limits.ttlMs, requests: 0, charged: 0 };
    return { ...grants.issue(grant), usage: () => ({ requests: grant.requests, outputTokens: grant.charged }) };
  } };
}
