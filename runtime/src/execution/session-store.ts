import { createHash, randomBytes } from 'node:crypto';
import { ExecutionError } from './types.js';

export interface SessionPartitionKey {
  channel: string; permissionDomain: string; projectId: string | number;
  topic: string; threadScope: string; speakerId: string;
  audience: 'public' | 'internal' | 'confidential' | 'restricted'; internal: boolean;
}

type ThreadKey = Omit<SessionPartitionKey, 'speakerId'>;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

// Only shared thread history omits the speaker. Preserve the persisted field order.
function partitionKey(p: ThreadKey, ...speaker: [] | [string]) {
  return digest(JSON.stringify([p.channel, p.permissionDomain, String(p.projectId),
    p.topic, p.threadScope, ...speaker, p.audience, p.internal]));
}
export function computeSessionKey(p: SessionPartitionKey) { return partitionKey(p, p.speakerId); }
export function computeThreadSessionKey(p: ThreadKey) { return partitionKey(p); }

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

function snapshot(record: StoredSessionRecord) {
  return { ...record, payload: Buffer.from(record.payload) };
}

export class SessionStore {
  private readonly records = new Map<string, StoredSessionRecord>();
  private readonly epochs = new Map<string, number>();
  constructor(private readonly leaseBackend?: SessionWriterLeaseBackend) {}

  private advance(key: string, remote?: number) {
    const current = this.epochs.get(key) ?? 0;
    const next = remote === undefined ? current + 1 : Math.max(current, remote);
    this.epochs.set(key, next);
    return next;
  }
  acquireWriterEpoch(key: SessionPartitionKey) { return this.advance(computeSessionKey(key)); }
  revoke(key: SessionPartitionKey) { return this.advance(computeSessionKey(key)); }

  async acquireLease(key: string, owner: string, leaseMs: number) {
    if (!this.leaseBackend) return { sessionWriterEpoch: this.advance(key) };
    const lease = await this.leaseBackend.acquire(key, owner, leaseMs);
    this.advance(key, lease.sessionWriterEpoch);
    return lease;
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
    return this.leaseBackend?.verify?.(sessionKey, writerOwner, epoch) ??
      (epoch > 0 && this.epochs.get(sessionKey) === epoch);
  }

  async adoptVerifiedLease(key: string, owner: string, epoch: number): Promise<boolean> {
    if (!Number.isSafeInteger(epoch) || epoch <= 0 || !await this.verifyLease(key, owner, epoch)) return false;
    this.advance(key, epoch);
    return true;
  }

  async releaseLease(key: string, owner: string, epoch: number) {
    await this.leaseBackend?.release(key, owner, epoch);
  }

  save(key: SessionPartitionKey, writerEpoch: number, payload: Buffer): StoredSessionRecord {
    return this.saveForKey(computeSessionKey(key), writerEpoch, payload);
  }
  saveThread(key: ThreadKey, writerEpoch: number, payload: Buffer): StoredSessionRecord {
    return this.saveForKey(computeThreadSessionKey(key), writerEpoch, payload);
  }
  private saveForKey(sessionKey: string, writerEpoch: number, payload: Buffer): StoredSessionRecord {
    const current = this.epochs.get(sessionKey) ?? 0;
    if (writerEpoch !== current || writerEpoch <= 0)
      throw new ExecutionError('STALE_GENERATION', `Session write rejected: writerEpoch ${writerEpoch} != active epoch ${current}`);
    const copy = Buffer.from(payload);
    const record = { sessionKey, writerEpoch, updatedAt: Date.now(), digest: digest(copy), payload: copy };
    this.records.set(sessionKey, record);
    return snapshot(record);
  }

  load(key: SessionPartitionKey): StoredSessionRecord | undefined {
    const record = this.records.get(computeSessionKey(key));
    return record && snapshot(record);
  }
}

export type LeaseCapabilityOp = 'model-proxy' | 'gateway' | 'session-store';

type Lease = { readonly leaseId: string; readonly leaseGeneration: number };
export interface LeaseCapabilityClaims extends Lease {
  readonly sessionId: string; readonly sessionKey: string; readonly principal: SessionPartitionKey;
  readonly allowedOperations: readonly LeaseCapabilityOp[]; readonly expiresAt: number;
}

const leaseKey = ({ leaseId, leaseGeneration }: Lease) => `${leaseId}:${leaseGeneration}`;
export class LeaseTokenAuthority {
  private readonly bindTokens = new Map<string, Lease & { expiresAt: number; redeemed: boolean }>();
  private readonly capTokens = new Map<string, LeaseCapabilityClaims>();
  private readonly revokedLeases = new Set<string>();

  private assertActive(lease: Lease, message = 'Lease has been revoked') {
    if (this.revokedLeases.has(leaseKey(lease))) throw new ExecutionError('LEASE_REVOKED', message);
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
    this.assertActive(entry);
    entry.redeemed = true;
    return { leaseId: entry.leaseId, leaseGeneration: entry.leaseGeneration };
  }

  issueCapabilityToken(claims: LeaseCapabilityClaims): string {
    this.assertActive(claims, 'Cannot issue capability for revoked lease');
    const token = randomBytes(32).toString('base64url');
    this.capTokens.set(token, { ...claims, allowedOperations: [...claims.allowedOperations] });
    return token;
  }

  verifyCapabilityToken(token: string, requiredOp: LeaseCapabilityOp, now = Date.now()): LeaseCapabilityClaims {
    const claims = this.capTokens.get(token);
    if (!claims) throw new ExecutionError('INVALID_CAPABILITY_TOKEN', 'Unknown capability token');
    if (now > claims.expiresAt) throw new ExecutionError('CAPABILITY_EXPIRED', 'Capability token expired');
    this.assertActive(claims);
    if (!claims.allowedOperations.includes(requiredOp)) {
      throw new ExecutionError('CAPABILITY_DENIED', `Capability token does not allow ${requiredOp}`);
    }
    return claims;
  }

  revokeLease(leaseId: string, leaseGeneration: number): void {
    const key = leaseKey({ leaseId, leaseGeneration });
    this.revokedLeases.add(key);
    for (const tokens of [this.bindTokens, this.capTokens]) {
      for (const [token, entry] of tokens) if (leaseKey(entry) === key) tokens.delete(token);
    }
  }
}
