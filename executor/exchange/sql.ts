import { createConnection, type RowDataPacket } from 'mysql2/promise';
import pkg from 'node-sql-parser';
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
  allowedSchemas?: readonly string[];
}) => Promise<{ rows: readonly unknown[]; truncated?: boolean }>;

const { Parser } = pkg;
const sqlParser = new Parser();
const unsafeFunctions = new Set(['GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'IS_FREE_LOCK', 'IS_USED_LOCK',
  'LOAD_FILE', 'SLEEP', 'BENCHMARK', 'MASTER_POS_WAIT', 'SOURCE_POS_WAIT']);

function mapDialect(dialect: string) {
  if (dialect === 'postgres' || dialect === 'postgresql') return 'Postgresql';
  return dialect === 'sqlite' ? 'Sqlite' : 'MySQL';
}

// The AST discards comments. Preserve quoted spans verbatim (including adjacent doubled quotes)
// and distinguish executable comments before passing the statement to the parser.
const quotedOrComment = /'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|\x60[^\x60]*\x60|\/\*[\s\S]*?(?:\*\/|$)|--[^\r\n]*|#[^\r\n]*|['"\x60;]/g;
function inspectionSql(sql: string, mysql: boolean) {
  let ended = false;
  const clean = sql.replace(quotedOrComment, part => {
    if (part.startsWith('/*')) {
      if (/^\/\*(?:M?!|\+)/i.test(part)) throw Error('SQL_READ_ONLY');
      if (!part.endsWith('*/') || part.length < 4) throw Error('INVALID_SQL');
      return ' ';
    }
    if (part.startsWith('--')) {
      // MySQL treats "--x" as arithmetic while the parser would discard the rest of the line.
      if (mysql && /^--\S/.test(part)) throw Error('INVALID_SQL');
      return ' ';
    }
    if (part.startsWith('#')) return mysql ? ' ' : part;
    if (part === ';') {
      if (ended) throw Error('MULTIPLE_STATEMENTS');
      ended = true;
      return part;
    }
    if (part.length === 1) throw Error('INVALID_SQL');
    return part;
  }).trim();
  if (ended && !clean.endsWith(';')) throw Error('MULTIPLE_STATEMENTS');
  return clean;
}

// Only accept complete inspection statements for the MySQL forms missing from the grammar.
const identifier = '(\x60[^\x60]+\x60|"[^"]+"|[A-Za-z0-9_$]+)';
const describe = new RegExp('^\\s*(?:DESC|DESCRIBE)\\s+(?:' + identifier + '\\s*\\.\\s*)?' + identifier + '\\s*;?$', 'i');
const show = new RegExp('^\\s*SHOW\\s+(?:(?:FULL\\s+)?(?:TABLES|TABLE\\s+STATUS)|' +
  '(?:INDEX|INDEXES|KEYS|COLUMNS|FIELDS)\\s+FROM\\s+' + identifier + ')(?:\\s+(?:FROM|IN)\\s+' + identifier + ')?\\s*;?$', 'i');

// The parser's type definitions omit EXPLAIN, locking clauses and dialect-specific node shapes.
interface SqlNode {
  type?: string;
  expr?: SqlNode;
  db?: string;
  name?: { name?: { value: string }[] };
  with?: { name: { value: string } }[];
  locking_read?: string;
  for_update?: boolean;
  into?: { keyword?: string; position?: string | null };
}

// Account grants and the read-only transaction remain the authority.
export function validateQuery(sql: string, database: string, schemas?: readonly string[], dialect = 'mysql') {
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0')) throw Error('INVALID_SQL');
  const options = { database: mapDialect(dialect) };
  sql = inspectionSql(sql, options.database === 'MySQL');
  if (!sql) throw Error('INVALID_SQL');
  function checkSchema(name: string) {
    if (schemas && !schemas.includes(name)) throw Error('SCHEMA_DENIED');
  }
  if (options.database === 'MySQL') {
    const desc = describe.exec(sql);
    const inspection = show.exec(sql);
    if (desc || inspection) {
      const schema = desc ? desc[1] : inspection?.[2];
      const table = desc ? desc[2] : inspection?.[1];
      if (schema) checkSchema(/^["\x60]/.test(schema) ? schema.slice(1, -1) : schema);
      // Normalize only the validation copy. The driver executes the original request.
      sql = table ? 'SHOW COLUMNS FROM ' + (schema ? schema + '.' : '') + table : 'SELECT 1';
    }
  }

  let ast;
  try { ast = sqlParser.astify(sql, options); }
  catch (error) {
    // These diagnostics only classify a failed parse. They never authorize a query.
    const offset = (error as { location?: { start?: { offset?: number } } })?.location?.start?.offset;
    if (offset !== undefined && /\bFOR\s+$/i.test(sql.slice(0, offset)) && /^(?:SHARE|UPDATE)\b/i.test(sql.slice(offset)))
      throw Error('SQL_READ_ONLY');
    if (/^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|CALL|EXECUTE|GRANT|REVOKE|LOCK|UNLOCK|SET|USE|LOAD)\b/i.test(sql) ||
        /^WITH\b[\s\S]*?\bAS\s*\(\s*(?:INSERT|UPDATE|DELETE|REPLACE|MERGE)\b/i.test(sql))
      throw Error('SQL_READ_ONLY');
    throw Error('INVALID_SQL');
  }
  const list = Array.isArray(ast) ? ast : [ast];
  if (!list.length) throw Error('INVALID_SQL');
  if (list.length > 1) throw Error('MULTIPLE_STATEMENTS');
  let stmt = list[0] as SqlNode;
  if (stmt?.type === 'explain') stmt = stmt.expr ?? stmt;
  if (!['select', 'show', 'desc', 'describe'].includes(String(stmt?.type).toLowerCase())) throw Error('SQL_READ_ONLY');

  const ctes = new Set<string>();
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const node = value as SqlNode;
    if (typeof node.type === 'string' && ['insert', 'update', 'delete', 'replace', 'create', 'alter', 'drop',
        'truncate', 'call', 'execute', 'grant', 'revoke', 'lock', 'unlock', 'set', 'use', 'load', 'merge']
      .includes(node.type.toLowerCase()))
      throw Error('SQL_READ_ONLY');
    const position = node.into?.position;
    if (node.type === 'select' && (node.locking_read || node.for_update || node.into?.keyword ||
        position !== null && position !== undefined))
      throw Error('SQL_READ_ONLY');
    if (node.type === 'function' && unsafeFunctions.has(String(node.name?.name?.[0]?.value ?? node.name).toUpperCase()))
      throw Error('SQL_READ_ONLY');
    if (schemas) {
      if (Array.isArray(node.with)) for (const cte of node.with) ctes.add(cte.name?.value ?? cte.name);
      if (node.type !== 'column_ref' && node.type !== 'expr_list' && typeof node.db === 'string' && node.db)
        checkSchema(node.db);
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(stmt);
  if (!schemas) return;
  checkSchema(database);
  for (const entry of sqlParser.tableList(sql, options)) {
    const [, db, table] = entry.split('::');
    if (db === 'null' && ctes.has(table)) continue;
    if (db && db !== 'null') checkSchema(db);
  }
}

const mysqlRead: SqlRunner = async ({ host, port, database, user, password, ca, requireTls, timeoutMs, maxRows, sql, params, allowedSchemas }) => {
  const client = await createConnection({ host, port, database, user, password, multipleStatements: false,
    connectTimeout: timeoutMs, ssl: ca ? { ca, rejectUnauthorized: true } : requireTls ? { rejectUnauthorized: true } : undefined,
    supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
  const command = (sql: string) => client.query({ sql, timeout: timeoutMs });
  try {
    await command('SET SESSION TRANSACTION READ ONLY');
    await command('SET SESSION sql_select_limit = ' + (maxRows + 1) + ', max_execution_time = ' + timeoutMs);
    await command('START TRANSACTION READ ONLY');
    const [rows, fields] = await client.execute<RowDataPacket[]>({ sql, timeout: timeoutMs }, [...params ?? []]);
    if (allowedSchemas?.length && Array.isArray(fields)) {
      for (const field of fields) {
        if (typeof field.db === 'string' && field.db && !allowedSchemas.includes(field.db) &&
            field.db.toLowerCase() !== 'information_schema') throw Error('SCHEMA_DENIED');
      }
    }
    return { rows };
  } finally {
    try { await command('ROLLBACK'); } finally { await client.end(); }
  }
};

export async function executeSqlRead(service: Service<'sql'>, req: SqlQueryRequest,
  options: { limits?: Partial<Limits>; extraSecrets?: readonly string[] } = {}): Promise<SqlQueryResult> {
  const { host, port, database, allowedSchemas, username, password, ca } = service;
  validateQuery(req.sql, database, allowedSchemas, service.dialect);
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
      ca, requireTls: service.requireTls, readOnly: true, timeoutMs, maxRows, maxBytes, allowedSchemas });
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
    if (error instanceof Error && ['SCHEMA_DENIED', 'MULTIPLE_STATEMENTS', 'SQL_READ_ONLY', 'INVALID_SQL'].includes(error.message))
      throw Error(error.message);
    throw Error('SQL_READ_FAILED');
  }
}
