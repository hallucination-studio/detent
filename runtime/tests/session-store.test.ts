import { describe, expect, it } from 'vitest';
import {
  LeaseTokenAuthority,
  SessionStore,
  computeSessionKey,
  type SessionPartitionKey,
} from '../src/execution/session-store.js';

const baseKey: SessionPartitionKey = {
  channel: 'gitlab',
  permissionDomain: 'prod',
  projectId: 101,
  topic: 'issue/42',
  threadScope: 'disc-a',
  speakerId: 'user-7',
  audience: 'internal',
  internal: true,
};

describe('SessionStore (8-dim partition + writer epoch fencing)', () => {
  it('isolates all 8 partition dimensions and prevents stale writers after takeover', () => {
    const store = new SessionStore();
    const variations: SessionPartitionKey[] = [
      { ...baseKey, channel: 'cli' },
      { ...baseKey, permissionDomain: 'staging' },
      { ...baseKey, projectId: 102 },
      { ...baseKey, topic: 'issue/43' },
      { ...baseKey, threadScope: 'disc-b' },
      { ...baseKey, speakerId: 'user-8' },
      { ...baseKey, audience: 'public' },
      { ...baseKey, internal: false },
    ];
    const keys = new Set([computeSessionKey(baseKey), ...variations.map(computeSessionKey)]);
    expect(keys.size).toBe(9);

    // Instance A acquires epoch 1 and saves state.
    const epochA = store.acquireWriterEpoch(baseKey);
    store.save(baseKey, epochA, Buffer.from('from-instance-A'));

    // Instance B restores from another physical instance and takes over epoch 2.
    expect(store.load(baseKey)?.payload.toString('utf8')).toBe('from-instance-A');
    const epochB = store.acquireWriterEpoch(baseKey);
    expect(epochB).toBeGreaterThan(epochA);

    // Stale instance A can no longer write.
    expect(() => store.save(baseKey, epochA, Buffer.from('stale'))).toThrowError(
      expect.objectContaining({ code: 'STALE_GENERATION' }),
    );
    store.save(baseKey, epochB, Buffer.from('from-instance-B'));
    expect(store.load(baseKey)?.payload.toString('utf8')).toBe('from-instance-B');

    // Other partitions see nothing.
    for (const other of variations) {
      expect(store.load(other)).toBeUndefined();
    }
  });
});

describe('LeaseTokenAuthority', () => {
  it('enforces one-time bind token redeem and revokes capability tokens when lease ends', () => {
    const auth = new LeaseTokenAuthority();
    const bind = auth.issueBindToken('lease-1', 1, 60_000);
    expect(auth.redeemBindToken(bind)).toEqual({ leaseId: 'lease-1', leaseGeneration: 1 });
    expect(() => auth.redeemBindToken(bind)).toThrowError(expect.objectContaining({ code: 'ALREADY_REDEEMED' }));

    const cap = auth.issueCapabilityToken({
      leaseId: 'lease-1',
      leaseGeneration: 1,
      sessionId: 'sess-1',
      sessionKey: computeSessionKey(baseKey),
      principal: baseKey,
      allowedOperations: ['model-proxy', 'observe'],
      expiresAt: Date.now() + 60_000,
    });
    expect(auth.verifyCapabilityToken(cap, 'model-proxy').leaseId).toBe('lease-1');
    expect(() => auth.verifyCapabilityToken(cap, 'session-store')).toThrowError(
      expect.objectContaining({ code: 'CAPABILITY_DENIED' }),
    );

    auth.revokeLease('lease-1', 1);
    expect(() => auth.verifyCapabilityToken(cap, 'model-proxy')).toThrowError(
      expect.objectContaining({ code: 'INVALID_CAPABILITY_TOKEN' }),
    );
    expect(() => auth.issueCapabilityToken({
      leaseId: 'lease-1',
      leaseGeneration: 1,
      sessionId: 'sess-1',
      sessionKey: computeSessionKey(baseKey),
      principal: baseKey,
      allowedOperations: ['observe'],
      expiresAt: Date.now() + 60_000,
    })).toThrowError(expect.objectContaining({ code: 'LEASE_REVOKED' }));
  });
});
