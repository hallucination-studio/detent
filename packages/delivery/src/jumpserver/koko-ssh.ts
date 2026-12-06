import { createHash } from 'node:crypto';
import { Socket } from 'node:net';
import { Client, type ClientChannel } from 'ssh2';
import { LogBuffer } from './log-buffer.js';

interface ConnectionToken { id: string; value: string }

export async function execKoko(
  host: string, port: number, hostKey: string | undefined, script: string, signal: AbortSignal,
  issueToken: () => Promise<ConnectionToken>, redact: (text: string, truncated: boolean, secret: string) => string,
) {
  let stage = 'koko:token';
  let secret = '';
  let exitCode: number | null = null;
  let exitSignal: string | undefined;
  let error: string | undefined;
  const output = new LogBuffer();
  try {
    signal.throwIfAborted();
    const token = await issueToken();
    secret = token.value;
    stage = 'koko:connect';
    signal.throwIfAborted();
    const conn = new Client();
    const socket = new Socket();
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    let channel: ClientChannel | undefined;
    const cancel = () => socket.destroy();
    const append = (chunk: Buffer) => output.append(chunk);
    try {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', cancel, { once: true });
        conn.on('error', reject);
        conn.once('close', () => reject(Error('SSH connection closed before command completion')));
        conn.once('ready', () => {
          stage = 'koko:exec';
          conn.exec(script, (err, stream) => {
            if (err) return reject(err);
            channel = stream;
            stream.on('error', reject).on('data', append);
            stream.stderr.on('error', reject).on('data', append);
            stream.once('close', (code?: number | null, remoteSignal?: string) => {
              exitCode = code ?? null;
              exitSignal = remoteSignal && redact(remoteSignal, false, secret);
              if (exitCode !== 0 || exitSignal) {
                reject(Error(exitSignal ? 'signal ' + exitSignal : 'exit ' + (exitCode ?? 'status missing')));
              } else resolve();
            });
            stream.end(); // Non-interactive commands receive EOF on stdin.
          });
        });
        conn.connect({
          sock: socket.connect(port, host), username: 'JMS-' + token.id, password: secret, readyTimeout: 0,
          hostVerifier: hostKey ? (key: Buffer) => {
            const expected = hostKey.startsWith('SHA256:')
              ? 'SHA256:' + createHash('sha256').update(key).digest('base64') : key.toString('base64');
            return hostKey === expected || hostKey === expected.replace(/=+$/, '');
          } : undefined,
        });
      });
    } finally {
      signal.removeEventListener('abort', cancel);
      // ssh2 may emit a final handshake error while closing. Keep its listeners until the socket closes.
      let grace: NodeJS.Timeout | undefined;
      try {
        if (!signal.aborted && channel && !socket.destroyed) {
          conn.end();
          grace = setTimeout(() => socket.destroy(), 2000).unref();
        } else {
          socket.destroy();
        }
        await closed;
      } finally {
        clearTimeout(grace);
        if (!socket.destroyed) socket.destroy();
        conn.removeAllListeners();
        channel?.removeAllListeners();
        channel?.stderr.removeAllListeners();
      }
    }
  } catch (cause) {
    const detail = signal.aborted ? signal.reason : cause;
    error = stage + ': ' + redact(detail instanceof Error ? detail.message : String(detail), false, secret).slice(0, 1000);
  }
  return { attempted: stage === 'koko:exec', exitCode, exitSignal, error, output: redact(output.text, output.truncated, secret), truncated: output.truncated };
}
