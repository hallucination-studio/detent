import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MUX_FRAME_TYPE,
  MuxSession,
  assertSafeJsonPayload,
  type MuxLimits,
} from '../src/execution/index.js';
import { runHelperPreflight } from '../src/helper/preflight.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createDuplexPair(): [Duplex, Duplex] {
  const aRef: { current?: Duplex } = {};
  const bRef: { current?: Duplex } = {};
  const make = (peerRef: { current?: Duplex }) =>
    new Duplex({
      allowHalfOpen: true,
      read() {},
      write(chunk: Buffer | string, encoding: BufferEncoding, cb: (err?: Error | null) => void) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        const peer = peerRef.current!;
        if (peer.destroyed) {
          cb(new Error('peer destroyed'));
          return;
        }
        peer.push(buf);
        cb();
      },
      final(cb: (err?: Error | null) => void) {
        const peer = peerRef.current!;
        if (!peer.destroyed) peer.push(null);
        cb();
      },
    });
  const a = make(bRef);
  const b = make(aRef);
  aRef.current = a;
  bRef.current = b;
  a.on('error', () => undefined);
  b.on('error', () => undefined);
  return [a, b];
}

function writeRawFrame(stream: Duplex, type: number, streamId: number, payload: Buffer): void {
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(streamId, 1);
  header.writeUInt32BE(payload.length, 5);
  stream.write(Buffer.concat([header, payload]));
}

describe('MuxSession', () => {
  it('multiplexes bidirectional streams with allowHalfOpen FIN and keepalive PING/PONG', async () => {
    const [left, right] = createDuplexPair();
    const server = new MuxSession(right, {
      role: 'server',
      onOpen: async (_req, stream) => {
        const parts: Buffer[] = [];
        stream.on('data', (c: Buffer) => parts.push(c));
        stream.once('end', () => {
          stream.end(Buffer.concat([Buffer.from('echo:'), ...parts]));
        });
      },
    });
    const client = new MuxSession(left, { role: 'client' });
    cleanups.push(() => {
      client.destroy();
      server.destroy();
    });

    await client.ping(2000);
    const id = randomUUID();
    const s = await client.openStream(id, 'stdout');
    const received = new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      s.on('data', (c: Buffer) => chunks.push(c));
      s.once('end', () => resolve(Buffer.concat(chunks)));
      s.once('error', reject);
    });
    s.end(Buffer.from('hello-mux'));
    expect((await received).toString('utf8')).toBe('echo:hello-mux');
    await client.ping(2000);
  });

  it('enforces credit-based backpressure for slow consumers without losing bytes', async () => {
    const [left, right] = createDuplexPair();
    const limits: Partial<MuxLimits> = {
      maxDataFrameBytes: 4 * 1024,
      initialStreamCredit: 16 * 1024,
      maxConnectionCredit: 64 * 1024,
    };
    const total = 128 * 1024;
    const source = Buffer.alloc(total);
    for (let i = 0; i < total; i++) source[i] = i % 251;

    let serverStream!: Duplex;
    const serverReady = new Promise<void>(resolve => {
      const server = new MuxSession(right, {
        role: 'server',
        limits,
        onOpen: async (_req, stream) => {
          serverStream = stream;
          serverStream.pause();
          resolve();
        },
      });
      cleanups.push(() => server.destroy());
    });
    const client = new MuxSession(left, { role: 'client', limits });
    cleanups.push(() => client.destroy());

    const clientStream = await client.openStream(randomUUID(), 'stdout');
    await serverReady;

    const writeDone = new Promise<void>((resolve, reject) => {
      clientStream.end(source, (err?: Error | null) => (err ? reject(err) : resolve()));
    });

    // Wait briefly so credit exhausts while consumer is paused.
    await new Promise(r => setTimeout(r, 40));
    const chunks: Buffer[] = [];
    const readDone = new Promise<Buffer>((resolve, reject) => {
      serverStream.on('data', (c: Buffer) => chunks.push(c));
      serverStream.once('end', () => resolve(Buffer.concat(chunks)));
      serverStream.once('error', reject);
    });
    serverStream.resume();

    await writeDone;
    const actual = await readDone;
    expect(actual.length).toBe(source.length);
    expect(actual.equals(source)).toBe(true);
  });

  it('rejects forged OPEN payloads with raw paths, invalid UUIDs, or unknown channels', async () => {
    const [left, right] = createDuplexPair();
    const server = new MuxSession(right, {
      role: 'server',
      onOpen: async () => {
        throw new Error('must not be called');
      },
    });
    cleanups.push(() => server.destroy());

    const replies: Array<{ streamId: number; type: number; payload: string }> = [];
    left.on('data', (chunk: Buffer) => {
      let off = 0;
      while (off + 9 <= chunk.length) {
        const type = chunk.readUInt8(off);
        const streamId = chunk.readUInt32BE(off + 1);
        const len = chunk.readUInt32BE(off + 5);
        replies.push({ streamId, type, payload: chunk.subarray(off + 9, off + 9 + len).toString('utf8') });
        off += 9 + len;
      }
    });

    writeRawFrame(left, MUX_FRAME_TYPE.OPEN, 1, Buffer.from(JSON.stringify({ path: '/etc/passwd' })));
    writeRawFrame(left, MUX_FRAME_TYPE.OPEN, 3, Buffer.from(JSON.stringify({ processId: '../escape', channel: 'stdout' })));
    writeRawFrame(left, MUX_FRAME_TYPE.OPEN, 5, Buffer.from(JSON.stringify({ processId: randomUUID(), channel: 'exec' })));
    await new Promise(r => setTimeout(r, 30));
    expect(replies).toHaveLength(3);
    expect(replies.every(r => r.type === MUX_FRAME_TYPE.OPEN_ERR)).toBe(true);
  });

  it('closes cleanly on oversized DATA frames and fails pending streams without replay', async () => {
    const [left, right] = createDuplexPair();
    const limits: Partial<MuxLimits> = { maxDataFrameBytes: 1024, initialStreamCredit: 4096 };
    const closed = new Promise<Error>(resolve => {
      const server = new MuxSession(right, {
        role: 'server',
        limits,
        onOpen: async () => undefined,
      });
      server.once('close', (err: Error) => resolve(err));
      cleanups.push(() => server.destroy());
    });
    const client = new MuxSession(left, { role: 'client', limits });
    cleanups.push(() => client.destroy());
    const s = await client.openStream(randomUUID(), 'stdin');
    expect(s.destroyed).toBe(false);
    // Send a frame exceeding maxDataFrameBytes directly on the wire.
    writeRawFrame(left, MUX_FRAME_TYPE.DATA, 1, Buffer.alloc(2048));
    const err = await closed;
    expect(err.message).toContain('exceeded');
  });

  it('enforces maxActiveStreams limit', async () => {
    const [left, right] = createDuplexPair();
    const limits: Partial<MuxLimits> = { maxActiveStreams: 2, initialStreamCredit: 4096, maxConnectionCredit: 64 * 1024 };
    const server = new MuxSession(right, { role: 'server', limits, onOpen: async () => undefined });
    const client = new MuxSession(left, { role: 'client', limits });
    cleanups.push(() => {
      client.destroy();
      server.destroy();
    });
    await client.openStream(randomUUID(), 'stdout');
    await client.openStream(randomUUID(), 'stderr');
    await expect(client.openStream(randomUUID(), 'stdin')).rejects.toThrow('limit');
  });
});

describe('assertSafeJsonPayload', () => {
  it('accepts normal JSON including brackets inside strings and rejects excessive nesting or unterminated strings', () => {
    assertSafeJsonPayload(Buffer.from('{"a":"{{{{{{{{{{{{","b":[1,2,{"c":true}]}'), 8);
    expect(() => assertSafeJsonPayload(Buffer.from('['.repeat(40) + ']'.repeat(40)), 32)).toThrow('nesting depth');
    expect(() => assertSafeJsonPayload(Buffer.from('{"unterminated'), 32)).toThrow('unterminated');
  });
});

describe('runHelperPreflight', () => {
  it('returns exact error codes for musl, old glibc, missing files, and digest mismatches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'detent-pf-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const helper = join(dir, 'helper.js');
    const bootstrap = join(dir, 'bootstrap.js');
    writeFileSync(helper, '// helper');
    writeFileSync(bootstrap, '// bootstrap');
    const helperHash = createHash('sha256').update('// helper').digest('hex');
    const bootstrapHash = createHash('sha256').update('// bootstrap').digest('hex');

    const ok = runHelperPreflight({
      platform: 'linux',
      arch: 'x64',
      glibcVersion: '2.31',
      isMusl: false,
      tmpRoot: dir,
      helperEntry: helper,
      expectedHelperHash: helperHash,
      bootstrapPath: bootstrap,
      expectedBootstrapHash: bootstrapHash,
    });
    expect(ok.helperHash).toBe(helperHash);
    expect(ok.bootstrapHash).toBe(bootstrapHash);

    expect(() => runHelperPreflight({ platform: 'linux', arch: 'x64', isMusl: true, tmpRoot: dir, helperEntry: helper }))
      .toThrowError(expect.objectContaining({ code: 'HELPER_UNSUPPORTED_ABI' }));
    expect(() => runHelperPreflight({ platform: 'linux', arch: 'x64', glibcVersion: '2.17', tmpRoot: dir, helperEntry: helper }))
      .toThrowError(expect.objectContaining({ code: 'HELPER_UNSUPPORTED_ABI' }));
    expect(() => runHelperPreflight({ platform: 'darwin', arch: 'arm64', tmpRoot: join(dir, 'missing'), helperEntry: helper }))
      .toThrowError(expect.objectContaining({ code: 'HELPER_TMP_UNAVAILABLE' }));
    expect(() => runHelperPreflight({ platform: 'darwin', arch: 'arm64', tmpRoot: dir, helperEntry: join(dir, 'missing.js') }))
      .toThrowError(expect.objectContaining({ code: 'HELPER_RUNTIME_INCOMPLETE' }));
    expect(() => runHelperPreflight({ platform: 'darwin', arch: 'arm64', tmpRoot: dir, helperEntry: helper, expectedHelperHash: '0'.repeat(64) }))
      .toThrowError(expect.objectContaining({ code: 'HELPER_PROTOCOL_MISMATCH' }));
    expect(() => runHelperPreflight({ platform: 'darwin', arch: 'arm64', tmpRoot: dir, helperEntry: helper, bootstrapPath: join(dir, 'no-boot.js') }))
      .toThrowError(expect.objectContaining({ code: 'PTC_UNAVAILABLE' }));
    expect(() => runHelperPreflight({ platform: 'darwin', arch: 'arm64', tmpRoot: dir, helperEntry: helper, bootstrapPath: bootstrap, expectedBootstrapHash: '1'.repeat(64) }))
      .toThrowError(expect.objectContaining({ code: 'PTC_UNAVAILABLE' }));
  });
});
