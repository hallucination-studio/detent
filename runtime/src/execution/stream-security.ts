import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';

/** Certificate-free PSK authentication and AEAD records; matches dsh-ssh helper options with no fallback. */
export const EXECUTION_STREAM_TLS_OPTIONS = {
  ciphers: 'PSK-AES256-GCM-SHA384',
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
} as const satisfies ConnectionOptions;

/**
 * Authenticate a virtual mux Duplex (or Unix socket) directly with TLS-PSK.
 * The caller receives a paused TLSSocket whose error/abort handlers are cleanly detached on close.
 */
export async function authenticateExecutionStream(
  socket: Duplex,
  capability: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TLSSocket> {
  if (!/^[0-9a-f]{64}$/i.test(capability)) {
    socket.destroy();
    throw new Error('EXECUTION_STREAM_INVALID_CAPABILITY');
  }
  if (signal?.aborted) {
    socket.destroy();
    signal.throwIfAborted();
  }
  // Node's tls.connect accepts any allowHalfOpen Duplex at runtime (in-memory or net.Socket).
  const stream = connect({
    ...EXECUTION_STREAM_TLS_OPTIONS,
    socket: socket as unknown as import('node:net').Socket,
    rejectUnauthorized: true,
    pskCallback: () => ({ psk: Buffer.from(capability, 'hex'), identity: 'dsh-stream' }),
    checkServerIdentity: () => undefined,
  });
  const abort = (): void => {
    const reason = signal?.reason;
    stream.destroy(reason instanceof Error ? reason : new Error(String(reason ?? 'aborted')));
  };
  signal?.addEventListener('abort', abort, { once: true });
  stream.once('close', () => {
    signal?.removeEventListener('abort', abort);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        stream.off('secureConnect', onSecure);
        stream.off('error', onError);
        stream.off('close', onClose);
        clearTimeout(timer);
      };
      const onSecure = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        stream.disableRenegotiation();
        stream.pause();
        resolve();
      };
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onClose = (): void => {
        onError(new Error('EXECUTION_STREAM_CLOSED_DURING_AUTH'));
      };
      const timer = setTimeout(() => {
        onError(new Error('EXECUTION_STREAM_AUTH_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      stream.once('secureConnect', onSecure);
      stream.once('error', onError);
      stream.once('close', onClose);
    });
    return stream;
  } catch (error) {
    stream.destroy();
    throw error;
  }
}
