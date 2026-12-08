// Node fetch wraps Undici and OS transport errors in a TypeError.
export function isSocketReset(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return [error, error.cause].some(cause => {
    if (!cause || typeof cause !== 'object') return false;
    if ('code' in cause && (cause.code === 'ECONNRESET' || cause.code === 'UND_ERR_SOCKET')) return true;
    return cause instanceof Error && /other side closed|socket hang up|\bECONNRESET\b/i.test(cause.message);
  });
}
