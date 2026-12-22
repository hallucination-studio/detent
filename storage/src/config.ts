import { lstatSync, readFileSync } from 'node:fs';

export type StorageRole = 'control' | 'clearinghouse' | 'kill_switch' | 'egress';
type StorageProfile = 'development' | 'production';
interface MysqlSslConfig {
  minVersion: 'TLSv1.2';
  rejectUnauthorized: boolean;
  ca?: string;
}

export interface MysqlRoleConfig {
  role: StorageRole;
  profile: StorageProfile;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  connectionLimit: number;
  queueLimit?: number;
  connectTimeoutMs: number;
  lockWaitTimeoutSeconds: number;
  ssl: MysqlSslConfig;
}

const prefixes = {
  control: 'DETENT_CONTROL_MYSQL_',
  clearinghouse: 'DETENT_CLEARINGHOUSE_MYSQL_',
  kill_switch: 'DETENT_KILL_SWITCH_MYSQL_',
  egress: 'DETENT_EGRESS_MYSQL_',
};

function readCa(path: string): string {
  try {
    if (!lstatSync(path).isFile()) throw Error('REGULAR_FILE_REQUIRED');
    const pem = readFileSync(path, 'utf8');
    if (!pem.trim()) throw Error('EMPTY_CA');
    return pem;
  } catch {
    throw Error('INVALID_STORAGE_SSL_CA');
  }
}

export function resolveMysqlConfig(role: StorageRole, env: NodeJS.ProcessEnv = process.env): MysqlRoleConfig {
  const profile = env.DETENT_STORAGE_PROFILE ?? 'development';
  if (profile !== 'development' && profile !== 'production') throw Error('INVALID_STORAGE_PROFILE');
  if (!Object.hasOwn(prefixes, role)) throw Error('INVALID_STORAGE_ROLE');
  const get = (key: string) => env[prefixes[role] + key] ??
    (profile === 'development' ? env['MYSQL_' + key] : undefined);
  function required(key: string) {
    const value = get(key);
    if (!value?.trim()) throw Error('MISSING_STORAGE_CONFIG');
    return value;
  }
  function integer(key: string, fallback: number, min: number, max: number) {
    const raw = get(key);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < min || value > max) throw Error('INVALID_STORAGE_CONFIG');
    return value;
  }

  const host = required('HOST');
  const user = required('USER');
  const password = required('PASSWORD');
  const database = required('DATABASE');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(database)) throw Error('INVALID_STORAGE_CONFIG');
  const ca = get('SSL_CA');
  const reject = get('SSL_REJECT_UNAUTHORIZED');
  if (reject !== undefined && reject !== 'true' && reject !== 'false') throw Error('INVALID_STORAGE_CONFIG');
  if (profile === 'production' && reject === 'false') throw Error('INVALID_STORAGE_CONFIG');
  const rejectUnauthorized = reject === undefined ? profile === 'production' || !!ca : reject === 'true';
  if (profile === 'production' && rejectUnauthorized && !ca) throw Error('MISSING_STORAGE_CONFIG');

  return {
    role, profile, host, user, password, database,
    port: integer('PORT', 3306, 1, 65535),
    connectionLimit: integer('CONNECTION_LIMIT', 10, 1, 100),
    connectTimeoutMs: integer('CONNECT_TIMEOUT_MS', 3000, 100, 60000),
    lockWaitTimeoutSeconds: integer('LOCK_WAIT_TIMEOUT_SEC', 3, 1, 60),
    ssl: { minVersion: 'TLSv1.2', rejectUnauthorized, ...(ca ? { ca: readCa(ca) } : {}) },
  };
}
