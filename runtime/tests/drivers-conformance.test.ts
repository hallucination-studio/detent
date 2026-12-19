import { randomBytes } from 'node:crypto';
import { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  HostAllocatorDriver,
  K8sPodDriver,
  ReversePoolDriver,
  assertIsolationSatisfied,
  buildK8sPodManifest,
  buildVmSshArgs,
  vmSshIsolation,
  type DedicatedPrincipalScope,
  type ExecutionTransport,
} from '../src/execution/index.js';

function dummyTransport(): ExecutionTransport {
  const stream = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
  return { stream, closed: Promise.resolve(), close: async () => { stream.destroy(); } };
}

const IMAGE_DIGEST = 'ghcr.io/example/app@sha256:' + 'a'.repeat(64);
const HELPER_DIGEST = 'ghcr.io/example/helper@sha256:' + 'b'.repeat(64);

describe('Isolation policy gate (assertIsolationSatisfied)', () => {
  it('forbids control+compute co-location and never silently downgrades isolation level', () => {
    expect(() => assertIsolationSatisfied({
      coLocatedControlAndCompute: true,
      candidate: { boundary: 'container', exclusive: 'ephemeral', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: true },
    })).toThrowError(expect.objectContaining({ code: 'CO_LOCATION_FORBIDDEN' }));

    expect(() => assertIsolationSatisfied({
      requestedLevel: 'strict-ephemeral',
      candidate: { boundary: 'seatbelt', exclusive: 'dev-only', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: true },
    })).toThrowError(expect.objectContaining({ code: 'ISOLATION_DOWNGRADE_FORBIDDEN' }));

    expect(() => assertIsolationSatisfied({
      requestedLevel: 'strict-ephemeral',
      candidate: { boundary: 'container', exclusive: 'retired', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: false },
    })).toThrowError(expect.objectContaining({ code: 'ISOLATION_DOWNGRADE_FORBIDDEN' }));

    expect(() => assertIsolationSatisfied({
      requestedLevel: 'dedicated-domain-pool',
      explicitDedicatedOptIn: false,
      candidate: { boundary: 'container', exclusive: 'domain', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: false },
    })).toThrowError(expect.objectContaining({ code: 'DEDICATED_OPT_IN_REQUIRED' }));

    expect(assertIsolationSatisfied({
      requestedLevel: 'dedicated-domain-pool',
      explicitDedicatedOptIn: true,
      candidate: { boundary: 'container', exclusive: 'domain', workspacePrivate: true, networkRestricted: true, destructionGuaranteed: false },
    })).toBe('dedicated-domain-pool');

    expect(assertIsolationSatisfied({ candidate: vmSshIsolation() })).toBe('strict-ephemeral');
  });
});

describe('HostAllocatorDriver', () => {
  it('allows only allowlisted images, rejects non-ephemeral levels, and revokes attach after destroy', async () => {
    const destroySpy = vi.fn(async () => undefined);
    const driver = new HostAllocatorDriver({
      allowedImages: [IMAGE_DIGEST],
      allocate: async spec => ({
        leaseId: spec.leaseId,
        instanceUid: 'cid-123',
        imageDigest: IMAGE_DIGEST,
        attach: async () => dummyTransport(),
      }),
      destroy: destroySpy,
    });
    const baseSpec = {
      leaseId: 'l-1',
      level: 'strict-ephemeral' as const,
      workspace: '/var/lib/detent/ws/1',
      image: IMAGE_DIGEST,
      helper: { kind: 'node-script' as const, node: '/opt/detent-helper/node', helperPath: '/opt/detent-helper/helper.js', helperHash: 'c'.repeat(64) },
    };

    await expect(driver.allocate({ ...baseSpec, image: 'evil/image:latest' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'IMAGE_NOT_ALLOWED' }));
    await expect(driver.allocate({ ...baseSpec, level: 'dedicated-domain-pool' as 'strict-ephemeral' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_ISOLATION_LEVEL' }));

    const lease = await driver.allocate(baseSpec);
    expect(lease.spec.network).toBe('none');
    expect(driver.getActiveCount()).toBe(1);
    await lease.attach();
    await lease.destroy();
    expect(driver.getActiveCount()).toBe(0);
    expect(destroySpy).toHaveBeenCalledWith({ leaseId: 'l-1', instanceUid: 'cid-123' });
    await expect(lease.attach()).rejects.toThrowError(expect.objectContaining({ code: 'LEASE_REVOKED' }));
  });
});

describe('K8sPodDriver (on-demand + warm-pool)', () => {
  it('requires digest-pinned images, enforces hardened Pod manifest, verifies UID before exec, and retires permanently', async () => {
    expect(() => buildK8sPodManifest({
      name: 'p1', namespace: 'detent', image: 'ubuntu:24.04', helperBundleImage: HELPER_DIGEST, leaseId: 'l1', mode: 'on-demand',
    })).toThrowError(expect.objectContaining({ code: 'IMAGE_DIGEST_REQUIRED' }));

    const manifest = buildK8sPodManifest({
      name: 'detent-p1', namespace: 'detent', image: IMAGE_DIGEST, helperBundleImage: HELPER_DIGEST, leaseId: 'l1', mode: 'on-demand',
    });
    expect(manifest.spec.restartPolicy).toBe('Never');
    expect(manifest.spec.automountServiceAccountToken).toBe(false);
    expect(manifest.spec.shareProcessNamespace).toBe(false);
    expect(manifest.spec.containers[0]?.securityContext.capabilities.drop).toEqual(['ALL']);
    expect(manifest.spec.containers[0]?.tty).toBe(false);

    let liveUid: string | undefined = 'uid-100';
    const deleted: Array<{ ns: string; name: string; uid: string }> = [];
    const driver = new K8sPodDriver({
      createPod: async m => ({ uid: 'uid-100', name: m.metadata.name, namespace: m.metadata.namespace }),
      getPodUid: async () => liveUid,
      deletePodWithUidPrecondition: async (ns, name, uid) => { deleted.push({ ns, name, uid }); liveUid = undefined; },
    });

    const lease = await driver.allocateOnDemand({
      name: 'detent-p1', namespace: 'detent', image: IMAGE_DIGEST, helperBundleImage: HELPER_DIGEST, leaseId: 'l1',
    });
    await lease.verifyUidBeforeExec();
    // Simulate Pod replacement changing UID underneath us.
    liveUid = 'uid-999';
    await expect(lease.verifyUidBeforeExec()).rejects.toThrowError(expect.objectContaining({ code: 'POD_UID_MISMATCH' }));
    expect(lease.state).toBe('RETIRED');
    expect(driver.isRetired('uid-100')).toBe(true);

    // Warm pool: UID can only be consumed once and is deleted with UID precondition on retire.
    liveUid = 'warm-uid-1';
    const warm = await driver.claimWarmPod({ leaseId: 'l-warm', namespace: 'detent', name: 'warm-1', expectedUid: 'warm-uid-1' });
    await expect(driver.claimWarmPod({ leaseId: 'l-warm-2', namespace: 'detent', name: 'warm-1', expectedUid: 'warm-uid-1' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'POD_UID_ALREADY_CONSUMED' }));
    await warm.retire();
    expect(deleted).toEqual([{ ns: 'detent', name: 'warm-1', uid: 'warm-uid-1' }]);
  });
});

describe('ReversePoolDriver (retiring + dedicated single-principal)', () => {
  it('enforces per-instance auth, rejects shared secrets, never reuses retiring instances, and isolates Alice vs Bob', () => {
    const pool = new ReversePoolDriver();
    const s1 = randomBytes(24).toString('hex');
    const s2 = randomBytes(24).toString('hex');
    const sAlice = randomBytes(24).toString('hex');

    pool.provision({ instanceId: 'ret-1', identitySecret: s1, mode: 'retiring' });
    expect(() => pool.provision({ instanceId: 'ret-2', identitySecret: s1, mode: 'retiring' }))
      .toThrowError(expect.objectContaining({ code: 'SHARED_SECRET_FORBIDDEN' }));
    pool.provision({ instanceId: 'ret-2', identitySecret: s2, mode: 'retiring' });

    // Bad MAC retires the instance immediately.
    pool.issueAuthChallenge('ret-2');
    expect(() => pool.completeAuth('ret-2', '00'.repeat(32))).toThrowError(expect.objectContaining({ code: 'AUTH_FAILED' }));
    expect(pool.getState('ret-2')).toBe('RETIRED');

    // Good MAC transitions PROVISIONED -> IDLE -> BOUND -> RETIRED (never back to IDLE).
    const nonce = pool.issueAuthChallenge('ret-1');
    pool.completeAuth('ret-1', ReversePoolDriver.signChallenge(s1, 'ret-1', nonce));
    expect(pool.getState('ret-1')).toBe('IDLE');
    const claimed = pool.claim({ leaseId: 'l-1', level: 'strict-retiring-pool' });
    expect(claimed.instanceId).toBe('ret-1');
    expect(pool.getState('ret-1')).toBe('BOUND');
    expect(pool.release('ret-1', 'l-1')).toBe('RETIRED');
    expect(() => pool.claim({ leaseId: 'l-2', level: 'strict-retiring-pool' }))
      .toThrowError(expect.objectContaining({ code: 'POOL_EXHAUSTED' }));

    // Dedicated single-principal pool: Alice cannot be reused by Bob, and scope drift retires instance.
    const alice: DedicatedPrincipalScope = {
      permissionDomain: 'prod',
      audience: 'internal',
      speakerId: 'alice',
      projectIds: ['order_api'],
      imageDigest: IMAGE_DIGEST,
    };
    const bob: DedicatedPrincipalScope = { ...alice, speakerId: 'bob' };

    pool.provision({ instanceId: 'ded-alice', identitySecret: sAlice, mode: 'dedicated', dedicatedScope: alice });
    const aNonce = pool.issueAuthChallenge('ded-alice');
    pool.completeAuth('ded-alice', ReversePoolDriver.signChallenge(sAlice, 'ded-alice', aNonce));

    expect(() => pool.claim({ leaseId: 'l-a', level: 'dedicated-domain-pool', principal: alice }))
      .toThrowError(expect.objectContaining({ code: 'DEDICATED_OPT_IN_REQUIRED' }));
    expect(() => pool.claim({ leaseId: 'l-b', level: 'dedicated-domain-pool', optInDedicated: true, principal: bob }))
      .toThrowError(expect.objectContaining({ code: 'NO_MATCHING_DEDICATED_INSTANCE' }));

    const a1 = pool.claim({ leaseId: 'l-a1', level: 'dedicated-domain-pool', optInDedicated: true, principal: alice });
    expect(a1.isolation.exclusive).toBe('domain');
    expect(pool.release('ded-alice', 'l-a1')).toBe('IDLE');

    const a2 = pool.claim({ leaseId: 'l-a2', level: 'dedicated-domain-pool', optInDedicated: true, principal: alice });
    expect(a2.instanceId).toBe('ded-alice');
    expect(pool.release('ded-alice', 'l-a2', { scopeDrifted: true })).toBe('RETIRED');
  });
});

describe('VM SSH helper argv', () => {
  it('enforces pinned host key fingerprint and strict OpenSSH flags', () => {
    const fp = 'SHA256:' + 'A'.repeat(43);
    const args = buildVmSshArgs({
      host: 'vm-1.local', user: 'detent', knownHostFingerprint: fp, identityFile: '/tmp/lease.key',
      helperPath: '/opt/detent-helper/helper-mux.mjs', helperHash: 'd'.repeat(64),
    });
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('ForwardAgent=no');
    expect(args).toContain('ClearAllForwardings=yes');
    expect(() => buildVmSshArgs({
      host: 'vm-1.local', user: 'detent', knownHostFingerprint: 'unverified', identityFile: '/tmp/k',
      helperPath: '/opt/h', helperHash: 'd'.repeat(64),
    })).toThrowError(expect.objectContaining({ code: 'UNVERIFIED_HOST_KEY' }));
  });
});
