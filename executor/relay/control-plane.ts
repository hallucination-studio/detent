import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeUtf8 as text, encodeUtf8, fromMysqlUtcDatetime as iso, isDuplicateKey, safeNumber,
  toMysqlUtcDatetime as dbTime, type MysqlClient, type MysqlExecutor as Tx } from '../../storage/src/index.ts';
import { canonical, changeLimit, REPLACEABLE_SEAL_ID_PATTERN, RETIRE_ID_PATTERN, SEAL_ID_PATTERN,
  type SealBackend, type SealLockLease } from '../seal.ts';

type Row = Record<string, unknown>;
interface ControlScope { readonly permissionDomain: string; readonly channel: string }
export interface ClaimedWebhook {
  readonly createdAt: string; readonly eventKey: string; readonly source: string; readonly payload: unknown; readonly attempts: number;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const safeError = (code: string) => code.replace(/[^\w.-]/g, '_').slice(0, 128);
const later = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();
function key(value: string, bytes = 128) {
  if (!value.trim()) throw Error('INVALID_CONTROL_KEY');
  return encodeUtf8(value, bytes);
}
function checkLease(ms: number) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw Error('INVALID_LEASE');
}
const clock = async (tx: Tx) => iso((await tx.query('SELECT UTC_TIMESTAMP(3) AS ts'))[0].ts);
async function insert(tx: Tx, sql: string, params: unknown[]) {
  try {
    await tx.execute(sql, params);
    return true;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    return false;
  }
}
async function checked(tx: Tx, error: string, sql: string, params: unknown[]) {
  if (!(await tx.execute(sql, params)).affectedRows) throw Error(error);
}
class ControlStore {
  constructor(protected readonly client: MysqlClient) {}
  protected write<T>(nowIso: string | undefined, work: (tx: Tx, time: string, now: string) => Promise<T>) {
    return this.client.transaction(async tx => {
      const now = nowIso === undefined ? await clock(tx) : iso(dbTime(nowIso));
      return work(tx, dbTime(now), now);
    }, { retries: 5 });
  }
}
const available = "state='PENDING' AND (lease_until IS NULL OR lease_until<=?)";
const scopeKey = 'permission_domain=? AND channel=? AND ';
export class MysqlWebhookInbox extends ControlStore {
  private readonly scope;
  constructor(client: MysqlClient, scope: ControlScope) {
    super(client);
    this.scope = [key(scope.permissionDomain, 1024), scope.channel];
  }
  submit(eventKey: string, payload: unknown, nowIso?: string, source = 'gitlab'): Promise<{ status: 'accepted' | 'duplicate' | 'conflict' }> {

    const serialized = canonical(payload), hash = sha(serialized);
    return this.write(nowIso, async (tx, time) => {
      const ids = [...this.scope, key(eventKey, 64)];
      if (await insert(tx, `INSERT INTO webhook_inbox
        (permission_domain,channel,event_key,source,payload_hash,payload_json,state,attempts,next_attempt_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'PENDING',0,?,?,?)`, [...ids, source, key(hash, 64), encodeUtf8(serialized, 4 * 1024 * 1024), time, time, time]))
        return { status: 'accepted' as const };
      const [row] = await tx.query(`SELECT source, payload_hash FROM webhook_inbox WHERE ${scopeKey}event_key=?`, ids);
      return { status: row && text(row.payload_hash) === hash && String(row.source) === source ? 'duplicate' as const : 'conflict' as const };
    });
  }
  claimNext(owner: string, leaseMs: number, nowIso?: string, source?: string): Promise<ClaimedWebhook | undefined> {
    checkLease(leaseMs);
    return this.write(nowIso, async (tx, time, now) => {
      const [row] = await tx.query(`SELECT * FROM webhook_inbox WHERE ${scopeKey}${available}
        AND next_attempt_at<=? AND source=? ORDER BY created_at,event_key LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [...this.scope, time, time, source ?? 'gitlab']);
      if (!row) return;
      await tx.execute(`UPDATE webhook_inbox SET lease_owner=?,lease_until=?,attempts=attempts+1,updated_at=?
        WHERE ${scopeKey}event_key=?`, [key(owner), dbTime(later(now, leaseMs)), time, ...this.scope, row.event_key]);
      return { eventKey: text(row.event_key), createdAt: iso(row.created_at), source: String(row.source),
        payload: JSON.parse(text(row.payload_json)), attempts: safeNumber(row.attempts) + 1 };
    });
  }
  finish(eventKey: string, owner: string, failed = false) {
    return this.write(undefined, (tx, time) => checked(tx, 'STALE_INBOX_LEASE',
      `UPDATE webhook_inbox SET state=?,lease_until=NULL,updated_at=? WHERE ${scopeKey}event_key=?
       AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [failed ? 'FAILED' : 'DELIVERED', time, ...this.scope, key(eventKey,64), key(owner), time]));
  }
}

const sealInsert = `INSERT INTO control_seals (seal_id,mac,body_blob,version,created_at,updated_at)
  VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`;
const sealUpdate = 'UPDATE control_seals SET mac=?, body_blob=?, version=version+1, updated_at=UTC_TIMESTAMP(3) WHERE seal_id=?';
const sealRead = 'SELECT mac, body_blob FROM control_seals WHERE seal_id=?';
function sealKey(id: string, pattern = SEAL_ID_PATTERN) {
  if (!pattern.test(id)) throw Error('BAD_REFERENCE');
  return key(id);
}
export class MysqlSealStore implements SealBackend {
  constructor(private readonly client: MysqlClient) {}
  async #put(id: string, body: string, mac: string, replace: boolean) {
    const sealId = sealKey(id, replace ? REPLACEABLE_SEAL_ID_PATTERN : SEAL_ID_PATTERN);
    if (Buffer.byteLength(body) > changeLimit) throw Error('TOO_LARGE');
    const update = ' ON DUPLICATE KEY UPDATE mac=VALUES(mac), body_blob=VALUES(body_blob), version=version+1, updated_at=UTC_TIMESTAMP(3)';
    await this.client.execute(sealInsert + (replace ? update : ''), [sealId, key(mac, 64), encodeUtf8(body, changeLimit)]);
  }
  putOnce(id: string, body: string, mac: string) { return this.#put(id, body, mac, false); }
  putReplace(id: string, body: string, mac: string) { return this.#put(id, body, mac, true); }
  async get(id: string) {
    const [row] = await this.client.query(sealRead, [sealKey(id)]);
    if (row) return { body: text(row.body_blob), mac: text(row.mac) };
  }
  async has(id: string) {
    return !!(await this.client.query('SELECT 1 AS found FROM control_seals WHERE seal_id=?', [sealKey(id)]))[0];
  }
  async retire(id: string) {
    await this.client.execute('DELETE FROM control_seals WHERE seal_id=?', [sealKey(id, RETIRE_ID_PATTERN)]);
  }
  async list(prefix = '') {
    if (prefix.startsWith('lock:')) return [];
    const rows = await this.client.query(`SELECT seal_id FROM control_seals WHERE ${prefix ? 'seal_id LIKE ? AND ' : ''}
      seal_id NOT LIKE 'lock:%' ORDER BY seal_id`, prefix ? [key(prefix.replace(/[%_\\]/g, '\\$&') + '%', 129)] : []);
    return rows.map(row => text(row.seal_id));
  }
  putFence(scope: string, epoch: number, body: string, mac: string) {
    const id = sealKey(scope + '.fence');
    return this.client.transaction(async tx => {
      const [row] = await tx.query(sealRead + ' FOR UPDATE', [id]);
      const previous = row ? Number(JSON.parse(text(row.body_blob))) : 0;
      if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(epoch) || epoch <= previous) throw Error('STALE_FENCE');
      const values = [key(mac, 64), encodeUtf8(body, 128)];
      if (row) await tx.execute(sealUpdate, [...values, id]);
      else await tx.execute(sealInsert, [id, ...values]);
    }, { retries: 5 });
  }
  async withLock<T>(lockKey: string, run: (lease?: SealLockLease) => Promise<T>): Promise<T> {
    const lockId = key('lock:' + sha(lockKey));
    const token = key(randomBytes(32).toString('hex'), 64);
    const leaseMs = 30_000;
    const deadline = Date.parse(await clock(this.client)) + leaseMs;
    const payload = (ms: number) => encodeUtf8(JSON.stringify({ expiresAtMs: ms + leaseMs }), 256);
    // Start the local budget before sampling database time, so round trips consume the lease.
    const localDeadline = () => performance.now() + Math.max(0, leaseMs - 1000);
    let expiresLocalMs = 0;
    for (;;) {
      const acquired = await this.client.transaction(async tx => {
        const [row] = await tx.query(sealRead + ' FOR UPDATE', [lockId]);
        expiresLocalMs = localDeadline();
        const now = Date.parse(await clock(tx));
        if (!row) return insert(tx, sealInsert, [lockId, token, payload(now)]);
        const { expiresAtMs } = JSON.parse(text(row.body_blob));
        if (typeof expiresAtMs === 'number' && expiresAtMs <= now) {
          return (await tx.execute(sealUpdate + ' AND mac=?', [token, payload(now), lockId, row.mac])).affectedRows > 0;
        }
        if (now >= deadline) throw Error('SCOPE_BUSY');
        return false;
      }, { retries: 5 });
      if (acquired) break;
      await delay(25);
    }

    const controller = new AbortController();
    const { signal } = controller;
    const lose = () => controller.abort(Error('SCOPE_LEASE_LOST'));
    const assertHeld = () => {
      if (performance.now() >= expiresLocalMs) lose();
      signal.throwIfAborted();
    };
    const watchExpiry = () => setTimeout(lose, Math.max(0, Math.ceil(expiresLocalMs - performance.now()))).unref();
    let expiry = watchExpiry();
    let renewing: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (signal.aborted || renewing) return;
      renewing = this.client.transaction(async tx => {
        assertHeld();
        const nextExpiry = localDeadline();
        const now = Date.parse(await clock(tx));
        assertHeld();
        const res = await tx.execute(`UPDATE control_seals
          SET body_blob=?, version=version+1, updated_at=UTC_TIMESTAMP(3)
          WHERE seal_id=? AND mac=? AND updated_at > UTC_TIMESTAMP(3) - INTERVAL 30 SECOND`,
        [payload(now), lockId, token]);
        if (!res.affectedRows) lose();
        return nextExpiry;
      }, { retries: 5 }).then(nextExpiry => {
        // A delayed commit cannot revive a lease that already expired locally.
        assertHeld();
        expiresLocalMs = nextExpiry;
        clearTimeout(expiry);
        expiry = watchExpiry();
      }).catch(lose).finally(() => { renewing = undefined; });
    }, 10_000).unref();
    try {
      assertHeld();
      return await run({ signal, assertHeld });
    } finally {
      clearInterval(heartbeat);
      await renewing;
      clearTimeout(expiry);
      if (!signal.aborted) await this.client.execute('DELETE FROM control_seals WHERE seal_id=? AND mac=?', [lockId, token])
        .catch(() => console.warn('SCOPE_LEASE_RELEASE_FAILED'));
      else console.warn('SCOPE_LEASE_LOST');
    }
  }
}
