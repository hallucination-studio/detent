import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { logError, mcpHeaderSecrets, resolveMcpTool, type McpServerSpec } from '@detent/core';

export async function withDiscoveredMcpTool<T>(server: McpServerSpec, name: string, turnSignal: AbortSignal,
  use: (tool: Tool, client: Client, options: { signal: AbortSignal; timeout: number }) => T | Promise<T>) {
  const timeout = server.timeout ?? 30_000;
  const signal = AbortSignal.any([turnSignal, AbortSignal.timeout(timeout)]);
  const url = new URL(server.url);
  const http: typeof fetch = (url, init) => {
    // terminateSession sends DELETE even when the operation or transport has been cancelled.
    if (init?.method === 'DELETE') return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(3000) });
    return fetch(url, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  };
  const options = { requestInit: { headers: server.headers }, fetch: http };
  const transport = server.type === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options);
  const client = new Client({ name: 'detent', version: '1' });
  try {
    await client.connect(transport, { signal, timeout });
    const discovered: Tool[] = [];
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = await client.listTools({ cursor }, { signal, timeout });
      discovered.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return await use(resolveMcpTool(server, name, discovered), client, { signal, timeout });
  } finally {
    const secrets = mcpHeaderSecrets(server.headers);
    try {
      if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) await transport.terminateSession();
    } catch (error) { logError('mcp-terminate', error, secrets); }
    try { await client.close(); }
    catch (error) { logError('mcp-close', error, secrets); }
  }
}

export function executeMcpTool(server: McpServerSpec, name: string, input: Record<string, unknown>, turnSignal: AbortSignal, remoteToolName: string) {
  return withDiscoveredMcpTool(server, name, turnSignal, async (tool, client, options) => {
    if (tool.name !== remoteToolName) throw Error('MCP 工具与审批的原始名称不符，请重新申请审批。');
    if (!new AjvJsonSchemaValidator().getValidator(tool.inputSchema)(input).valid)
      throw Error('原审批参数与当前 MCP 工具定义不符，请重新申请审批。');
    const result = await client.callTool({ name: tool.name, arguments: input }, undefined, options);
    if (result.isError) throw Error('MCP 工具执行失败：' + JSON.stringify(result.content));
    return { content: result.content, structuredContent: result.structuredContent };
  });
}
