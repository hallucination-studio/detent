import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { assertSafeJsonValue } from '../adapters/json-safety.ts';
import type { Limits } from '../connectors/types.ts';
import { sqlDialect, type ResolvedConnection } from './envelope.ts';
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
  allowedSchemas?: readonly string[];
}) => Promise<{ rows: readonly unknown[]; truncated?: boolean }>;

const forbiddenTokens = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE',
  'CALL', 'EXECUTE', 'INTO', 'LOCK', 'UNLOCK', 'GRANT', 'REVOKE', 'LOAD_FILE', 'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS']);

// Account grants and the read-only transaction are the authority. Reject ambiguous
// syntax, executable comments, file I/O and locking statements before dispatch.
function validateQuery(sql: string, database: string, schemas?: readonly string[]) {
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0')) throw Error('INVALID_SQL');
  const tokens: string[] = [];
  const token = /\s+|\w+|./gy;
  for (let i = 0; i < sql.length;) {
    token.lastIndex = i;
    const part = token.exec(sql)?.[0];
    if (!part) throw Error('INVALID_SQL');
    i += part.length;
    if (!part.trim()) continue;
    if (part === ';') {
      if (sql.slice(i).trim()) throw Error('MULTIPLE_STATEMENTS');
      break;
    }
    if (part === '#' || part === '/' && sql[i] === '*' || part === '-' && sql[i] === '-')
      throw Error('INVALID_SQL');
    if (part !== "'" && part !== '"' && part !== '`') {
      tokens.push(part);
      continue;
    }
    let content = '';
    for (;;) {
      if (i === sql.length) throw Error('INVALID_SQL');
      const ch = sql[i++];
      if (ch === '\\') throw Error('INVALID_SQL');
      if (ch === part) {
        if (sql[i] !== part) break;
        i++;
      }
      content += ch;
    }
    // Double quotes may delimit identifiers under ANSI quoting rules.
    tokens.push(part === "'" ? '?' : part + content + part);
  }
  const [first] = tokens;
  if (!first || !/^(?:SELECT|SHOW|DESCRIBE|EXPLAIN|WITH)$/i.test(first) ||
      tokens.some(t => forbiddenTokens.has(t.toUpperCase())) ||
      /\bFOR\s+(?:SHARE|UPDATE)\b/i.test(tokens.join(' '))) throw Error('SQL_READ_ONLY');
  if (/^WITH$/i.test(first)) {
    // A SELECT inside the CTE alone does not make the outer statement a read.
    let depth = 0, select = false;
    for (const part of tokens) {
      if (part === '(') depth++;
      if (part === ')') depth--;
      if (depth === 0 && /^SELECT$/i.test(part)) select = true;
    }
    if (!select) throw Error('SQL_READ_ONLY');
  }
  if (!schemas) return;
  const check = (name: string) => {
    if (!schemas.includes(name)) throw Error('SCHEMA_DENIED');
  };
  check(database);
  const identifier = (s: string) => /^["`]/.test(s) ? s.slice(1, -1) : s;
  for (let i = 1; i < tokens.length; i++) {
    const name = identifier(tokens[i]);
    if (tokens[i + 1] === '.' && !/^\d+$/.test(name) && tokens[i - 1] !== '.') {
      // With a schema allowlist, fail closed on ambiguous qualified names.
      check(name);
      i += 2;
    } else if (/^SHOW$/i.test(first) && /^(FROM|IN)$/i.test(tokens[i - 1]) &&
        (!/^(?:COLUMNS|FIELDS|INDEX|INDEXES|KEYS)$/i.test(tokens[1]) || i > 3)) check(name);
  }
}

const mysqlRead: SqlRunner = async ({ host, port, database, user, password, ca, requireTls, timeoutMs, maxRows, sql, params }) => {
  const client = await createConnection({ host, port, database, user, password, multipleStatements: false,
    connectTimeout: timeoutMs, ssl: ca ? { ca, rejectUnauthorized: true } : requireTls ? { rejectUnauthorized: true } : undefined,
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

const drivers = new Map<string, SqlRunner>([['mysql', mysqlRead]]);

export function registerSqlReadDriver(dialect: string, runner: SqlRunner): void {
  if (!sqlDialect.safeParse(dialect).success || typeof runner !== 'function') throw Error('INVALID_SQL_DRIVER');
  drivers.set(dialect, runner);
}

export function getSqlReadDriver(dialect: string): SqlRunner | undefined {
  if (!sqlDialect.safeParse(dialect).success) throw Error('INVALID_SQL_DRIVER');
  return drivers.get(dialect);
}

export async function executeSqlRead(connection: ResolvedConnection, req: SqlQueryRequest,
  options: { limits?: Partial<Limits>; extraSecrets?: readonly string[] } = {}): Promise<SqlQueryResult> {
  const { envelope, readAuth, ca } = connection;
  if (envelope.carrier !== 'sql') throw Error('WRONG_CARRIER');
  const { host, port, database, allowedSchemas } = envelope;
  validateQuery(req.sql, database, allowedSchemas);
  const params = req.params ?? [];
  if (!Array.isArray(params) || params.some(p => p !== null && typeof p !== 'boolean' && typeof p !== 'string' &&
      (typeof p !== 'number' || !Number.isFinite(p)))) throw Error('INVALID_SQL_PARAMS');
  const run = connection.sqlRunner ?? getSqlReadDriver(envelope.dialect);
  if (!run) throw Error('SQL_RUNNER_REQUIRED');
  if (!readAuth?.username || !readAuth.password || envelope.sslCaEnv && !ca) throw Error('MISSING_READ_IDENTITY');
  const timeoutMs = Math.min(envelope.defaultTimeoutMs, options.limits?.timeoutMs ?? Infinity);
  const maxRows = Math.min(envelope.maxRows, options.limits?.maxRows ?? Infinity);
  const maxBytes = Math.min(envelope.maxBytes, options.limits?.maxBytes ?? Infinity);
  if (![timeoutMs, maxRows, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('INVALID_LIMIT');
  const secrets = [...connection.allSecrets, readAuth.password, ...options.extraSecrets ?? []];
  try {
    const result = await run({ sql: req.sql, params, host, port, database, user: readAuth.username, password: readAuth.password,
      ca, requireTls: envelope.requireTls, readOnly: true, timeoutMs, maxRows, maxBytes, allowedSchemas });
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
  } catch { throw Error('SQL_READ_FAILED'); }
}
