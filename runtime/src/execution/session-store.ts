import { createHash, randomBytes } from 'node:crypto';
import { ExecutionError } from './types.js';

/**
 * Full 8-dimensional Session/Workspace/lease partition key.
 * Distinct from the 6-dimensional personal memory Principal — Session and Workspace
 * MUST isolate on every dimension including topic and threadScope.
 */
export interface SessionPartitionKey {
  channel: string;
  permissionDomain: string;
  projectId: string | number;
  topic: string;
  threadScope: string;
  speakerId: string;
  audience: 'public' | 'internal' | 'confidential' | 'restricted';
  internal: boolean;
}

export function computeSessionKey(p: SessionPartitionKey): string {
  const canonical = JSON.stringify([
    p.channel,
    p.permissionDomain,
    String(p.projectId),
    p.topic,
    p.threadScope,
    p.speakerId,
    p.audience,
    p.internal,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export function computeThreadSessionKey(p: Omit<SessionPartitionKey, 'speakerId'>): string {
  const canonical = JSON.stringify([p.channel, p.permissionDomain, String(p.projectId),
    p.topic, p.threadScope, p.audience, p.internal]);
  return createHash('sha256').update(canonical).digest('hex');
}

export interface StoredSessionRecord {
  readonly sessionKey: string;
  readonly writerEpoch: number;
  readonly updatedAt: number;
  readonly digest: string;
  readonly payload: Buffer;
}

export interface SessionWriterLeaseBackend {
  acquire(sessionKey: string, writerOwner: string, leaseMs: number, nowIso?: string): Promise<{ sessionWriterEpoch: number }>;
  renew?(sessionKey: string, writerOwner: string, epoch: number, leaseMs: number, nowIso?: string): Promise<unknown>;
  verify?(sessionKey: string, writerOwner: string, epoch: number, nowIso?: string): Promise<boolean>;
  release(sessionKey: string, writerOwner: string, epoch: number, nowIso?: string): Promise<void>;
}

/**
 * Zone 1 session persistence contract with monotonic `session_writer_epoch` fencing.
 * Guarantees that a lease revoked or superseded by a new physical instance can never
 * overwrite newer session history, and different 8-dim partitions never cross-read.
 * Optionally delegates monotonic writer leases to a durable backend (e.g. MySQL `SessionWriterLeaseStore`).
 */
export class SessionStore {
  private readonly records = new Map<string, StoredSessionRecord>();
  private readonly epochs = new Map<string, number>();

  constructor(private readonly leaseBackend?: SessionWriterLeaseBackend) {}

  acquireWriterEpoch(key: SessionPartitionKey): number {
    const sessionKey = computeSessionKey(key);
    const next = (this.epochs.get(sessionKey) ?? 0) + 1;
    this.epochs.set(sessionKey, next);
    return next;
  }

  async acquireLease(sessionKey: string, writerOwner: string, leaseMs: number): Promise<{ sessionWriterEpoch: number }> {
    if (this.leaseBackend) {
      const lease = await this.leaseBackend.acquire(sessionKey, writerOwner, leaseMs);
      this.epochs.set(sessionKey, Math.max(this.epochs.get(sessionKey) ?? 0, lease.sessionWriterEpoch));
      return lease;
    }
    const next = (this.epochs.get(sessionKey) ?? 0) + 1;
    this.epochs.set(sessionKey, next);
    return { sessionWriterEpoch: next };
  }

  async renewLease(sessionKey: string, writerOwner: string, epoch: number, leaseMs: number): Promise<boolean> {
    if (!this.leaseBackend?.renew) return this.verifyLease(sessionKey, writerOwner, epoch);
    try {
      await this.leaseBackend.renew(sessionKey, writerOwner, epoch, leaseMs);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === 'STALE_SESSION_LEASE') return false;
      throw error;
    }
  }

  async verifyLease(sessionKey: string, writerOwner: string, epoch: number): Promise<boolean> {
    if (this.leaseBackend?.verify) {
      return this.leaseBackend.verify(sessionKey, writerOwner, epoch);
    }
    return epoch > 0 && (this.epochs.get(sessionKey) ?? 0) === epoch;
  }

  /**
   * Verify an externally acquired writer lease and adopt its epoch monotonically
   * so fenced `save()` calls succeed without re-acquiring a second lease.
   */
  async adoptVerifiedLease(sessionKey: string, writerOwner: string, epoch: number): Promise<boolean> {
    if (!Number.isSafeInteger(epoch) || epoch <= 0) return false;
    const valid = await this.verifyLease(sessionKey, writerOwner, epoch);
    if (!valid) return false;
    this.epochs.set(sessionKey, Math.max(this.epochs.get(sessionKey) ?? 0, epoch));
    return true;
  }

  async releaseLease(sessionKey: string, writerOwner: string, epoch: number): Promise<void> {
    if (this.leaseBackend) {
      await this.leaseBackend.release(sessionKey, writerOwner, epoch);
    }
  }

  save(key: SessionPartitionKey, writerEpoch: number, payload: Buffer): StoredSessionRecord {
    return this.saveForKey(computeSessionKey(key), writerEpoch, payload);
  }

  saveThread(key: Omit<SessionPartitionKey, 'speakerId'>, writerEpoch: number, payload: Buffer): StoredSessionRecord {
    return this.saveForKey(computeThreadSessionKey(key), writerEpoch, payload);
  }

  private saveForKey(sessionKey: string, writerEpoch: number, payload: Buffer): StoredSessionRecord {
    const current = this.epochs.get(sessionKey) ?? 0;
    if (writerEpoch !== current || writerEpoch <= 0) {
      throw new ExecutionError(
        'STALE_GENERATION',
        `Session write rejected: writerEpoch ${writerEpoch} != active epoch ${current}`,
      );
    }
    const copy = Buffer.from(payload);
    const record: StoredSessionRecord = {
      sessionKey,
      writerEpoch,
      updatedAt: Date.now(),
      digest: createHash('sha256').update(copy).digest('hex'),
      payload: copy,
    };
    this.records.set(sessionKey, record);
    return { ...record, payload: Buffer.from(record.payload) };
  }

  load(key: SessionPartitionKey): StoredSessionRecord | undefined {
    const record = this.records.get(computeSessionKey(key));
    if (!record) return undefined;
    return { ...record, payload: Buffer.from(record.payload) };
  }

  revoke(key: SessionPartitionKey): number {
    const sessionKey = computeSessionKey(key);
    const next = (this.epochs.get(sessionKey) ?? 0) + 1;
    this.epochs.set(sessionKey, next);
    return next;
  }
}

export type LeaseCapabilityOp = 'model-proxy' | 'gateway' | 'session-store';

export interface LeaseCapabilityClaims {
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly sessionId: string;
  readonly sessionKey: string;
  readonly principal: SessionPartitionKey;
  readonly allowedOperations: readonly LeaseCapabilityOp[];
  readonly expiresAt: number;
}

/**
 * Splits the two internal Zone 1 <-> Zone 2 credential classes:
 *  1) One-time lease binding tokens (consumed atomically on first redeem)
 *  2) Lease-scoped capability tokens (multi-call within one active lease, revoked on lease end)
 */
export class LeaseTokenAuthority {
  private readonly bindTokens = new Map<string, { leaseId: string; leaseGeneration: number; expiresAt: number; redeemed: boolean }>();
  private readonly capTokens = new Map<string, LeaseCapabilityClaims>();
  private readonly revokedLeases = new Set<string>();

  private keyOf(leaseId: string, leaseGeneration: number): string {
    return `${leaseId}:${leaseGeneration}`;
  }

  issueBindToken(leaseId: string, leaseGeneration: number, ttlMs: number): string {
    const token = randomBytes(32).toString('base64url');
    this.bindTokens.set(token, { leaseId, leaseGeneration, expiresAt: Date.now() + ttlMs, redeemed: false });
    return token;
  }

  redeemBindToken(token: string, now = Date.now()): { leaseId: string; leaseGeneration: number } {
    const entry = this.bindTokens.get(token);
    if (!entry) throw new ExecutionError('INVALID_BIND_TOKEN', 'Unknown lease binding token');
    if (entry.redeemed) throw new ExecutionError('ALREADY_REDEEMED', 'Lease binding token already consumed');
    if (now > entry.expiresAt) throw new ExecutionError('BIND_TOKEN_EXPIRED', 'Lease binding token expired');
    if (this.revokedLeases.has(this.keyOf(entry.leaseId, entry.leaseGeneration))) {
      throw new ExecutionError('LEASE_REVOKED', 'Lease has been revoked');
    }
    entry.redeemed = true;
    return { leaseId: entry.leaseId, leaseGeneration: entry.leaseGeneration };
  }

  issueCapabilityToken(claims: LeaseCapabilityClaims): string {
    if (this.revokedLeases.has(this.keyOf(claims.leaseId, claims.leaseGeneration))) {
      throw new ExecutionError('LEASE_REVOKED', 'Cannot issue capability for revoked lease');
    }
    const token = randomBytes(32).toString('base64url');
    this.capTokens.set(token, {
      ...claims,
      allowedOperations: [...claims.allowedOperations],
    });
    return token;
  }

  verifyCapabilityToken(token: string, requiredOp: LeaseCapabilityOp, now = Date.now()): LeaseCapabilityClaims {
    const claims = this.capTokens.get(token);
    if (!claims) throw new ExecutionError('INVALID_CAPABILITY_TOKEN', 'Unknown capability token');
    if (now > claims.expiresAt) throw new ExecutionError('CAPABILITY_EXPIRED', 'Capability token expired');
    if (this.revokedLeases.has(this.keyOf(claims.leaseId, claims.leaseGeneration))) {
      throw new ExecutionError('LEASE_REVOKED', 'Lease has been revoked');
    }
    if (!claims.allowedOperations.includes(requiredOp)) {
      throw new ExecutionError('CAPABILITY_DENIED', `Capability token does not allow ${requiredOp}`);
    }
    return claims;
  }

  revokeLease(leaseId: string, leaseGeneration: number): void {
    const key = this.keyOf(leaseId, leaseGeneration);
    this.revokedLeases.add(key);
    for (const [tok, entry] of this.bindTokens) {
      if (this.keyOf(entry.leaseId, entry.leaseGeneration) === key) this.bindTokens.delete(tok);
    }
    for (const [tok, claims] of this.capTokens) {
      if (this.keyOf(claims.leaseId, claims.leaseGeneration) === key) this.capTokens.delete(tok);
    }
  }
}
