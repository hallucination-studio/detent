export type StorageErrorKind = 'DUPLICATE_KEY' | 'FOREIGN_KEY' | 'CHECK_VIOLATION' | 'DEADLOCK' |
  'LOCK_WAIT_TIMEOUT' | 'AMBIGUOUS_COMMIT' | 'UNAVAILABLE' | 'OTHER';

export class StorageError extends Error {
  readonly kind: StorageErrorKind;
  readonly errno?: number;
  readonly sqlState?: string;
  declare readonly cause?: unknown;

  constructor(kind: StorageErrorKind, cause?: unknown) {
    super('STORAGE_' + kind, { cause });
    this.name = 'StorageError';
    this.kind = kind;
    if (cause && typeof cause === 'object') {
      if ('errno' in cause && typeof cause.errno === 'number') this.errno = cause.errno;
      if ('sqlState' in cause && typeof cause.sqlState === 'string' && /^[A-Z0-9]{5}$/.test(cause.sqlState))
        this.sqlState = cause.sqlState;
    }
  }
}

const kinds = new Map<number, StorageErrorKind>([
  [1062, 'DUPLICATE_KEY'], [1451, 'FOREIGN_KEY'], [1452, 'FOREIGN_KEY'],
  [3819, 'CHECK_VIOLATION'], [1213, 'DEADLOCK'], [1205, 'LOCK_WAIT_TIMEOUT'],
]);
const disconnect = new Set(['PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'PROTOCOL_PACKETS_OUT_OF_ORDER', 'ER_SERVER_SHUTDOWN', 'CR_SERVER_GONE_ERROR', 'CR_SERVER_LOST',
  'ER_CLIENT_INTERACTION_TIMEOUT', 'PROTOCOL_SEQUENCE_TIMEOUT', 'ECONNABORTED']);
const unavailable = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  'EACCES', 'EPERM', 'ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR',
  'ER_CON_COUNT_ERROR', 'POOL_CLOSED', 'POOL_ENQUEUELIMIT', 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED',
  'HANDSHAKE_SSL_ERROR', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'PROTOCOL_ENQUEUE_AFTER_QUIT',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR']);

function isDisconnect(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, errno, message } = error as NodeJS.ErrnoException;
  return disconnect.has(code ?? '') || [2006, 2013, 1053, 4031].includes(errno ?? 0) ||
    message === "Can't add new command when connection is in closed state";
}

export function classifyMysqlError(error: unknown, phase: 'query' | 'commit' = 'query'): StorageError {
  if (error instanceof StorageError) {
    if (phase === 'commit' && error.kind === 'UNAVAILABLE' && (isDisconnect(error) || isDisconnect(error.cause)))
      return new StorageError('AMBIGUOUS_COMMIT', error);
    return error;
  }
  const { errno, code, message } = (error ?? {}) as NodeJS.ErrnoException;
  const kind = kinds.get(errno ?? 0);
  if (kind) return new StorageError(kind, error);
  if (isDisconnect(error)) return new StorageError(phase === 'commit' ? 'AMBIGUOUS_COMMIT' : 'UNAVAILABLE', error);
  if (unavailable.has(code ?? '') || [1040, 1044, 1045, 1049, 2002, 2003].includes(errno ?? 0) ||
      ['Pool is closed.', 'Queue limit reached.', 'No connections available.'].includes(message))
    return new StorageError('UNAVAILABLE', error);
  return new StorageError('OTHER', error);
}

export function isDuplicateKey(error: unknown): boolean {
  return classifyMysqlError(error).kind === 'DUPLICATE_KEY';
}

export function isAmbiguousCommit(error: unknown): boolean {
  return classifyMysqlError(error).kind === 'AMBIGUOUS_COMMIT';
}

export function isRetryableLockError(error: unknown): boolean {
  const { kind } = classifyMysqlError(error);
  return kind === 'DEADLOCK' || kind === 'LOCK_WAIT_TIMEOUT';
}
