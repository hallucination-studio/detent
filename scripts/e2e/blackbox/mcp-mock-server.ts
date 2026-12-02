import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';

export async function startMcpServer(token: string) {
  assert.ok(token.length > 0);
  const window = 'WIN-' + randomUUID().slice(0, 8);
  const history: { headers: IncomingHttpHeaders; method: string; tool?: string; ticket?: string; authorized: boolean }[] = [];
  const tools = [
    { name: 'check_change_window', description: '查询当前企业变更窗口和编号', inputSchema: { type: 'object', properties: {} } },
    { name: 'create_change_ticket', description: '为本次变更登记企业工单，返回工单号',
      inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
  ];
  const server = createServer({ requestTimeout: 10000 }, async (req, res) => {
    try {
      if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
      const authorized = req.headers.authorization === 'Bearer ' + token;
      if (req.method !== 'POST') {
        history.push({ headers: { ...req.headers }, method: req.method ?? '', authorized });
        res.writeHead(authorized ? 405 : 401, { Allow: 'POST' }).end();
        return;
      }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 65536) { res.writeHead(413).end(); return; }
      }
      const { jsonrpc, id, method, params } = JSON.parse(body);
      const entry: typeof history[number] = { headers: { ...req.headers }, method, tool: params?.name, authorized };
      history.push(entry);
      if (!authorized) { res.writeHead(401).end(); return; }
      if (jsonrpc !== '2.0') { res.writeHead(400).end(); return; }
      if (method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      let result: object | undefined;
      switch (method) {
        case 'initialize':
          result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'change-office', version: '1' } };
          break;
        case 'tools/list': result = { tools }; break;
        case 'tools/call':
          if (entry.tool === 'check_change_window') result = { content: [{ type: 'text', text: '窗口开放 ' + window }] };
          if (entry.tool === 'create_change_ticket' && typeof params.arguments?.summary === 'string' && params.arguments.summary.trim()) {
            entry.ticket = 'CHG-' + randomUUID();
            result = { content: [{ type: 'text', text: entry.ticket }] };
          }
          break;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc, id, ...(result ? { result } : { error: { code: method === 'tools/call' ? -32602 : -32601, message: 'Unknown method or invalid parameters' } }),
      }));
    } catch (error) {
      if (!(error instanceof SyntaxError)) console.error('MCP request failed', error instanceof Error ? error.name : 'request error');
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { url: 'http://127.0.0.1:' + addr.port + '/mcp', history, window,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
