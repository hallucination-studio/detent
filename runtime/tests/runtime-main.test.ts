import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const entry = resolve('runtime/src/runtime/main.ts');
const tsxArgs = ['--import', 'tsx', entry];

function spawnRuntime(env: Record<string, string>) {
  return spawn(process.execPath, tsxArgs, {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

describe('runtime/src/runtime/main.ts real subprocess stdio JSON-RPC', () => {
  it('exits non-zero when Zone 1 secrets leak or lease capability is missing', async () => {
    const leaked = spawnRuntime({
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321',
      DETENT_MODEL_SESSION_TOKEN: 'cap-only',
      DEEPSEEK_API_KEY: 'must-not-exist',
    });
    let leakedStderr = '';
    leaked.stderr.on('data', (c: Buffer) => { leakedStderr += c.toString('utf8'); });
    const leakedCode = await new Promise<number | null>(r => leaked.once('close', r));
    expect(leakedCode).toBe(1);
    expect(JSON.parse(leakedStderr.trim())).toMatchObject({ code: 'RUNTIME_SECRET_LEAK' });

    const missingCap = spawnRuntime({
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321',
    });
    let missingStderr = '';
    missingCap.stderr.on('data', (c: Buffer) => { missingStderr += c.toString('utf8'); });
    const missingCode = await new Promise<number | null>(r => missingCap.once('close', r));
    expect(missingCode).toBe(1);
    expect(JSON.parse(missingStderr.trim())).toMatchObject({ code: 'MISSING_LEASE_CAPABILITY' });
  }, 15_000);

  it('serves health, fenced session lifecycle, unknown method error, and clean close over stdio JSON-RPC', async () => {
    const child = spawnRuntime({
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:4321',
      DETENT_MODEL_SESSION_TOKEN: 'scoped-cap',
      DETENT_GATEWAY_URL: 'http://127.0.0.1:4322',
      DETENT_GATEWAY_TOKEN: 'gateway-cap',
    });
    const responses: Array<{ id: number; result?: Record<string, unknown>; error?: { code: number; data?: { code?: string } } }> = [];
    let buffer = '';
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const partition = {
      channel: 'cli',
      permissionDomain: 'ops',
      projectId: 'svc-a',
      topic: 'issue/9',
      threadScope: 'main',
      speakerId: 'u1',
      audience: 'internal',
      internal: true,
    };
    const send = (payload: object) => child.stdin.write(JSON.stringify(payload) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'runtime/health' });
    send({ jsonrpc: '2.0', id: 2, method: 'runtime/session.acquireEpoch', params: { partition } });
    send({ jsonrpc: '2.0', id: 3, method: 'runtime/session.save', params: { partition, writerEpoch: 1, payloadBase64: Buffer.from('snap-v1').toString('base64') } });
    send({ jsonrpc: '2.0', id: 4, method: 'runtime/session.load', params: { partition } });
    send({ jsonrpc: '2.0', id: 5, method: 'runtime/session.revoke', params: { partition } });
    send({ jsonrpc: '2.0', id: 6, method: 'runtime/session.save', params: { partition, writerEpoch: 1, payloadBase64: Buffer.from('stale').toString('base64') } });
    send({ jsonrpc: '2.0', id: 7, method: 'runtime/nonexistent' });
    send({ jsonrpc: '2.0', id: 8, method: 'runtime/close' });

    const code = await new Promise<number | null>(r => child.once('close', r));
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(responses.map(r => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(responses[0]?.result).toMatchObject({ ok: true, logicalCwd: '/workspace/project', sessionReady: false });
    const processCwd = String(responses[0]?.result?.processCwd ?? '');
    expect(processCwd).not.toBe('/workspace/project');
    expect(existsSync(processCwd)).toBe(false);
    expect(responses[1]?.result).toMatchObject({ writerEpoch: 1 });
    expect(responses[2]?.result).toMatchObject({ writerEpoch: 1 });
    expect(Buffer.from(String(responses[3]?.result?.payloadBase64 ?? ''), 'base64').toString('utf8')).toBe('snap-v1');
    expect(responses[4]?.result).toMatchObject({ nextEpoch: 2 });
    expect(responses[5]?.error).toMatchObject({ code: -32000, data: { code: 'STALE_GENERATION' } });
    expect(responses[6]?.error).toMatchObject({ code: -32601 });
    expect(responses[7]?.result).toMatchObject({ ok: true });
  }, 15_000);
});
