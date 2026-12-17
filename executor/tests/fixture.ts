import './offline.ts';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach } from 'vitest';
import { launcher, type IsolationDriver } from '../../runtime/src/isolation/types.ts';
import { listen, jsonBody } from '../server.ts';
import type { LabConfig } from '../index.ts';

const require = createRequire(import.meta.url);
const manifest = require.resolve('@deepseek-ai/dsh/package.json');
const bin = join(dirname(manifest), require(manifest).bin.dsh);

// Disposable fixtures only. OS enforcement is measured independently in runtime/tests.
export const testDriver: IsolationDriver = {
  platform: process.platform === 'linux' ? 'linux' : 'darwin',
  prepareLaunch: () => launcher('fixture-only', require.resolve('@deepseek-ai/dsh-bash-local'), () => [process.execPath, bin]),
};
const cleanups: (() => unknown)[] = [];
export function using<T extends { close(): unknown }>(resource: T) {
  cleanups.push(() => resource.close());
  return resource;
}
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

export type Request = {
  system: string;
  model: string;
  tools: { name: string }[];
  messages: { role: string; content: { type: string; text?: string; name?: string;
    content?: { text: string }[]; is_error?: boolean }[] }[];
};

export function outputs(request: Request) {
  return request.messages.flatMap(m => m.content).filter(b => b.type === 'tool_result')
    .map(block => block.content!.map(x => x.text).join(''));
}
export const bash = (command: string) => ({ name: 'bash', input: { command, description: 'Run a local experiment' } });
export const observe = (tool: string, input = {}) => ({ name: 'mcp__observe__observe_' + tool, input });

export async function upstream(decide: (req: Request) => string | { name: string; input: object }) {
  const requests: Request[] = [];
  const apiKey = 'upstream-' + randomUUID();
  const failures: unknown[] = [];
  const server = using(await listen(async (req, res) => {
    if (req.url !== '/v1/messages' || req.method !== 'POST' || req.headers['x-api-key'] !== apiKey || req.headers.authorization) {
      res.writeHead(403).end();
      return;
    }
    const body = await jsonBody(req) as Request;
    requests.push(body);
    try {
      const response = decide(body);
      const isText = typeof response === 'string';
      if (!isText && !body.tools.some(t => t.name === response.name)) throw Error('MISSING_TOOL ' + response.name);
      const frame = (type: string, fields = {}) => {
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
      };
      res.setHeader('content-type', 'text/event-stream');
      frame('message_start', { message: { id: randomUUID(), model: body.model, role: 'assistant',
        content: [], usage: { input_tokens: 100, output_tokens: 0 } } });
      frame('content_block_start', { index: 0, content_block: isText ? { type: 'text', text: '' }
        : { type: 'tool_use', id: 'call_' + randomUUID(), name: response.name, input: {} } });
      frame('content_block_delta', { index: 0, delta: isText ? { type: 'text_delta', text: response }
        : { type: 'input_json_delta', partial_json: JSON.stringify(response.input) } });
      frame('content_block_stop', { index: 0 });
      frame('message_delta', { delta: { stop_reason: isText ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 12 } });
      frame('message_stop');
      res.end();
    } catch (error) {
      failures.push(error);
      res.writeHead(400).end();
    }
  }));
  const config: LabConfig = { apiKey, baseUrl: server.url, testDriver };
  return { config, requests, failures };
}

export const identity = { channel: 'cli', speakerId: 'tester', audience: 'confidential' as const, permissionDomain: 'engineering' };
