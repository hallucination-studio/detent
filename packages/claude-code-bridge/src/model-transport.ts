import { formatHttpError, logError, mcpToolPolicy, redactGitUrl, scrubJson, type McpServerSpec } from '@detent/core';
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';

async function readModelError(response: IncomingMessage, status: number, secrets: readonly string[]) {
  const buffer = Buffer.alloc(2048);
  let size = 0;
  let incomplete = false;
  try {
    for await (const chunk of response) {
      size += (chunk as Buffer).copy(buffer, size);
      if (size === buffer.length) { incomplete = true; break; }
    }
  } catch (error) {
    const detail = logError('model-transport', error, secrets, 'Model HTTP ' + status);
    if (!size) return detail;
    incomplete = true;
  }
  const text = new TextDecoder().decode(buffer.subarray(0, size), { stream: incomplete });
  if (!incomplete) return text;

  // The last retained bytes may be only a prefix of a credential.
  let end = text.length;
  for (const secret of secrets) {
    for (let i = Math.max(0, text.length - secret.length); i < end; i++) {
      if (secret.startsWith(text.slice(i))) { end = i; break; }
    }
  }
  return text.slice(0, end) + (end < text.length ? '***…' : '…');
}

// Claude Code runs shell tools with its own environment. Authenticate only the
// upstream Messages request in the parent and stream SSE back to this turn.
export async function openModelTransport(baseUrl: string, apiKey: string, secrets: readonly string[], modelName?: string, disallowedTools: readonly string[] = [], externalMcpServers: readonly McpServerSpec[] = []) {
  const base = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw Error('Invalid AGENT_BASE_URL');
  const credentials = [apiKey, ...secrets].filter(Boolean);
  const server = createServer(async (req, res) => {
    const path = req.url ?? '';
    if (req.method !== 'POST' || !/^\/v1\/messages(?:\/count_tokens)?(?:\?[^#]*)?$/.test(path) ||
        req.headers.authorization !== 'Bearer detent-local') {
      res.writeHead(404).end();
      return;
    }
    // The CLI can add file contents and earlier tool results after our turn prompt was redacted.
    // Scrub its assembled Messages payload before sending it to the model.
    let body: string;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (Array.isArray(message.messages)) {
        for (const turn of message.messages) {
          if (!Array.isArray(turn?.content)) continue;
          // Empty sibling text blocks can accompany tool results in resumed CLI messages.
          const blocks = turn.content.filter((block: { type?: string; text?: string } | null) =>
            block?.type !== 'text' || block.text !== '');
          if (blocks.length) turn.content = blocks;
        }
      }
      if (Array.isArray(message.tools)) {
        message.tools = message.tools.filter((tool: { name?: string } | null) => {
          const name = tool?.name ?? '';
          if (disallowedTools.includes(name)) return false;
          if (!name.startsWith('mcp__') || name.startsWith('mcp__detent__')) return true;
          return externalMcpServers.some(server => mcpToolPolicy(server, name.slice(5)));
        });
        const question = message.tools.find((tool: { name?: string } | null) => tool?.name === 'AskUserQuestion');
        if (question) question.description += '\n向指定收件人提问时，在 metadata.source 中填写 recipient:@用户名，可用逗号分隔多个用户名或 user:/group:/role: 引用。';
      }
      for (const key of ['messages', 'system', 'tools', 'metadata']) {
        if (Object.hasOwn(message, key)) message[key] = scrubJson(message[key], value => redactGitUrl(value, credentials));
      }
      if (typeof modelName === 'string' && modelName.trim()) message.model = modelName;
      body = JSON.stringify(message);
    } catch (error) {
      const detail = logError('model-transport', error, credentials);
      res.writeHead(400).end('Invalid model request: ' + detail);
      return;
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers['x-api-key'] = apiKey;
    for (const name of ['anthropic-version', 'anthropic-beta', 'accept']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const send = base.protocol === 'https:' ? httpsRequest : httpRequest;
    function socketError(error: unknown) {
      const detail = logError('model-transport', error, credentials);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end('Model request failed: ' + detail);
    }
    const upstream = send(base.href.replace(/\/$/, '') + path, { method: 'POST', headers }, async response => {
      const status = response.statusCode ?? 502;
      if (path.split('?', 1)[0] === '/v1/messages/count_tokens' && [400, 404, 405, 501].includes(status)) {
        response.destroy();
        const input_tokens = Math.max(1, Math.ceil(Buffer.byteLength(body) / 3));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens }));
        return;
      }
      if (status >= 300) {
        if (status === 429 || status === 503) {
          const retry = response.headers['retry-after'];
          if (retry && /^\d+$/.test(retry)) res.setHeader('Retry-After', retry);
          else if (retry && Number.isFinite(Date.parse(retry))) res.setHeader('Retry-After', new Date(retry).toUTCString());
        }
        const raw = await readModelError(response, status, credentials);
        logError('model-transport', 'Model HTTP ' + status, credentials, raw);
        res.writeHead(status).end(formatHttpError('Model', status, raw, credentials));
        return;
      }
      res.writeHead(status, { 'content-type': response.headers['content-type'] ?? 'application/json' });
      response.on('error', socketError);
      response.pipe(res);
    });
    upstream.on('error', socketError);
    res.on('close', () => upstream.destroy());
    upstream.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    // Compatible Messages gateways accept the current tool list at the top level.
    // Let the SDK assemble it instead of inserting beta tool changes into resumed turns.
    sdkEnv: base.hostname === 'api.anthropic.com' ? {} : { CLAUDE_CODE_MODEL_CAPABILITIES: '-mid_conv_tool_change' },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
