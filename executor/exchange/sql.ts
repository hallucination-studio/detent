import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { assertSafeJsonValue } from '../seal.ts';
import type { Limits } from '../connectors/types.ts';
import type { Service } from '../keyring/index.ts';
import { scrub } from './http.ts';

type Parameter = string | number | boolean | null;
export interface SqlQueryRequest {
  sql: string;
  params?: readonly Parameter[];
}
export interface SqlQueryResult {
  rows: unknown[];
  truncated: boolean;
}
export type SqlRunner = (request: SqlQueryRequest & {
  host: string; port: number; database: string; user: string; password: string; ca?: string; requireTls?: boolean;
  readOnly: true; timeoutMs: number; maxRows: number; maxBytes: number;
}) => Promise<{ rows: readonly unknown[]; truncated?: boolean }>;

// Preserve quoted spans verbatim and ensure a single nonempty statement without NULs.
const quotedOrComment = /'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|\x60[^\x60]*\x60|\/\*[\s\S]*?(?:\*\/|$)|--[^\r\n]*|#[^\r\n]*|['"\x60;]/g;

export function validateQuery(sql: string) {
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0')) throw Error('INVALID_SQL');
  let ended = false;
  const clean = sql.replace(quotedOrComment, part => {
    if (part.startsWith('/*')) {
      if (!part.endsWith('*/') || part.length < 4) throw Error('INVALID_SQL');
      return ' ';
    }
    if (part.startsWith('--') || part.startsWith('#')) return ' ';
    if (part === ';') {
      if (ended) throw Error('MULTIPLE_STATEMENTS');
      ended = true;
      return part;
    }
    if (part.length === 1) throw Error('INVALID_SQL');
    return part;
  }).trim();
  if (!clean || clean === ';') throw Error('INVALID_SQL');
  if (ended && !clean.endsWith(';')) throw Error('MULTIPLE_STATEMENTS');
}

export function resolveSqlSsl(opts: {
  host: string; port: number; ca?: string; requireTls?: boolean;
}): { minVersion: 'TLSv1.2'; ca?: string; rejectUnauthorized: boolean; verifyIdentity: boolean } | undefined {
  if (opts.ca) return { minVersion: 'TLSv1.2', ca: opts.ca, rejectUnauthorized: true, verifyIdentity: true };
  if (opts.requireTls === true) return { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true };
  return undefined;
}

const sqlValidationErrors = new Set(['SCHEMA_DENIED', 'MULTIPLE_STATEMENTS', 'SQL_READ_ONLY', 'INVALID_SQL',
  'INVALID_SQL_PARAMS', 'SQL_RUNNER_REQUIRED', 'MISSING_READ_IDENTITY', 'INVALID_LIMIT']);

export function classifySqlError(error: unknown): string {
  if (error instanceof Error && sqlValidationErrors.has(error.message)) return error.message;
  const driver = error as { code?: unknown; errno?: unknown } | null;
  const code = typeof driver?.code === 'string' ? driver.code : '';
  const errno = typeof driver?.errno === 'number' ? driver.errno : undefined;
  if (['HANDSHAKE_SSL_ERROR', 'HANDSHAKE_NO_SSL_SUPPORT', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER']
    .includes(code)) return 'SQL_TLS_ERROR';
  if (['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_NOT_SUPPORTED_AUTH_MODE',
    'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', 'AUTH_SWITCH_PLUGIN_ERROR'].includes(code) ||
    errno === 1044 || errno === 1045 || errno === 1251) return 'SQL_AUTH_FAILED';
  if (['ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR'].includes(code) ||
    errno === 1142 || errno === 1143) return 'SCHEMA_DENIED';
  if (['ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'ER_OPTION_PREVENTS_STATEMENT'].includes(code) ||
    errno === 1290 || errno === 1792) return 'SQL_READ_ONLY';
  if (['ER_QUERY_TIMEOUT', 'ER_MAX_EXECUTION_TIME_EXCEEDED', 'PROTOCOL_SEQUENCE_TIMEOUT'].includes(code) ||
    errno === 3024) return 'SQL_TIMEOUT';
  if (['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE',
    'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'ER_CON_COUNT_ERROR'].includes(code) ||
    errno === 1040) return 'SQL_CONNECT_FAILED';
  if (['ER_PARSE_ERROR', 'ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE', 'ER_BAD_TABLE_ERROR', 'ER_NON_UNIQ_ERROR',
    'ER_WRONG_FIELD_WITH_GROUP', 'ER_OPERAND_COLUMNS', 'ER_DATA_OUT_OF_RANGE', 'ER_TRUNCATED_WRONG_VALUE'].includes(code) ||
    (errno !== undefined && [1052, 1054, 1055, 1064, 1146, 1241].includes(errno))) return 'SQL_QUERY_ERROR';
  return 'SQL_READ_FAILED';
}

const mysqlRead: SqlRunner = async ({ host, port, database, user, password, ca, requireTls,
  timeoutMs, maxRows, sql, params }) => {
  const client = await createConnection({ host, port, database, user, password, multipleStatements: false,
    connectTimeout: timeoutMs, ssl: resolveSqlSsl({ host, port, ca, requireTls }),
    supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
  const command = (sql: string) => client.query({ sql, timeout: timeoutMs });
  try {
    await command('SET SESSION TRANSACTION READ ONLY');
    await command('SET SESSION sql_select_limit = ' + (maxRows + 1) + ', max_execution_time = ' + timeoutMs);
    await command('START TRANSACTION READ ONLY');
    const [rows] = await client.execute<RowDataPacket[]>({ sql, timeout: timeoutMs }, [...params ?? []]);
    return { rows };
  } finally {
    try { await command('ROLLBACK'); } finally { await client.end(); }
  }
};

export async function executeSqlRead(service: Service<'sql'>, req: SqlQueryRequest,
  options: { limits?: Partial<Limits>; extraSecrets?: readonly string[] } = {}): Promise<SqlQueryResult> {
  const { host, port, database, username, password, ca } = service;
  validateQuery(req.sql);
  const params = req.params ?? [];
  if (!Array.isArray(params) || params.some(p => p !== null && typeof p !== 'boolean' && typeof p !== 'string' &&
      (typeof p !== 'number' || !Number.isFinite(p)))) throw Error('INVALID_SQL_PARAMS');
  const run = service.sqlRunner ?? (service.dialect === 'mysql' ? mysqlRead : undefined);
  if (!run) throw Error('SQL_RUNNER_REQUIRED');
  if (!username || !password || service.sslCaEnv && !ca) throw Error('MISSING_READ_IDENTITY');
  const timeoutMs = Math.min(service.defaultTimeoutMs, options.limits?.timeoutMs ?? Infinity);
  const maxRows = Math.min(service.maxRows, options.limits?.maxRows ?? Infinity);
  const maxBytes = Math.min(service.maxBytes, options.limits?.maxBytes ?? Infinity);
  if (![timeoutMs, maxRows, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('INVALID_LIMIT');
  const secrets = [...service.allSecrets, ...options.extraSecrets ?? []];
  try {
    const result = await run({ sql: req.sql, params, host, port, database, user: username, password,
      ca, requireTls: service.requireTls, readOnly: true, timeoutMs, maxRows, maxBytes });
    if (!Array.isArray(result.rows)) throw Error('INVALID_RESULT');
    const rows: unknown[] = [];
    let bytes = 2;
    for (const row of result.rows) {
      if (rows.length >= maxRows) break;
      const clean = scrub(row, secrets);
      assertSafeJsonValue(clean);
      bytes += Buffer.byteLength(JSON.stringify(clean)) + Number(rows.length > 0);
      if (bytes > maxBytes) break;
      rows.push(clean);
    }
    return { rows, truncated: !!result.truncated || rows.length !== result.rows.length };
  } catch (error) {
    throw Error(classifySqlError(error));
  }
}
