import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ExecutionError, type ExecutionIsolation } from '../types.js';

export type ReverseInstanceState = 'PROVISIONED' | 'IDLE' | 'BOUND' | 'RETIRED';

export interface DedicatedPrincipalScope {
  readonly permissionDomain: string;
  readonly audience: 'public' | 'internal' | 'confidential' | 'restricted';
  readonly speakerId: string;
  readonly projectIds: readonly string[];
  readonly imageDigest: string;
}

export interface ReversePoolInstanceRecord {
  readonly instanceId: string;
  /** Per-instance pre-registered credential (NEVER a shared DETENT_WORKER_SECRET). */
  readonly identitySecret: string;
  readonly mode: 'retiring' | 'dedicated';
  readonly dedicatedScope?: DedicatedPrincipalScope;
  state: ReverseInstanceState;
  activeLeaseId?: string;
  activeNonce?: string;
  authChallengeVerified: boolean;
}

function canonicalScopeKey(scope: DedicatedPrincipalScope): string {
  return JSON.stringify([
    scope.permissionDomain,
    scope.audience,
    scope.speakerId,
    [...scope.projectIds].sort(),
    scope.imageDigest,
  ]);
}

function computeChallengeMac(identitySecret: string, instanceId: string, nonce: string): string {
  return createHmac('sha256', identitySecret).update(`${instanceId}\0${nonce}`).digest('hex');
}

/**
 * Zero-orchestration-API reverse pool implementing the irreversible state machine:
 *   PROVISIONED -> (per-instance mutual auth) IDLE -> (atomic claim + nonce) BOUND -> RETIRED
 *
 * - Rejects shared secrets and arbitrary self-registered bootIds.
 * - `strict-retiring-pool`: every instance serves at most 1 lease, then permanently RETIRED.
 * - `dedicated-domain-pool`: explicit opt-in only, bound to ONE complete principal
 *   (permissionDomain + audience + speakerId + projectIds + imageDigest). Never shared
 *   between Alice and Bob; scope/image drift immediately retires the instance.
 */
export class ReversePoolDriver {
  private readonly instances = new Map<string, ReversePoolInstanceRecord>();
  private readonly usedSecrets = new Set<string>();
  private readonly pendingChallenges = new Map<string, string>();

  provision(input: {
    instanceId: string;
    identitySecret: string;
    mode: 'retiring' | 'dedicated';
    dedicatedScope?: DedicatedPrincipalScope;
  }): ReversePoolInstanceRecord {
    if (!input.instanceId || !/^[a-zA-Z0-9_.-]{3,64}$/.test(input.instanceId)) {
      throw new ExecutionError('INVALID_INSTANCE_ID', 'Invalid reverse pool instanceId');
    }
    if (!input.identitySecret || input.identitySecret.length < 32) {
      throw new ExecutionError('WEAK_INSTANCE_IDENTITY', 'Per-instance identity secret must be at least 32 chars');
    }
    if (this.instances.has(input.instanceId)) {
      throw new ExecutionError('DUPLICATE_INSTANCE_ID', `Instance ${input.instanceId} is already registered`);
    }
    if (this.usedSecrets.has(input.identitySecret)) {
      throw new ExecutionError('SHARED_SECRET_FORBIDDEN', 'Shared secret across instances is forbidden');
    }
    if (input.mode === 'dedicated') {
      if (!input.dedicatedScope || !input.dedicatedScope.speakerId || !input.dedicatedScope.permissionDomain || !input.dedicatedScope.imageDigest) {
        throw new ExecutionError('DEDICATED_SCOPE_REQUIRED', 'dedicated mode requires a complete single-principal scope');
      }
    }
    this.usedSecrets.add(input.identitySecret);
    const record: ReversePoolInstanceRecord = {
      instanceId: input.instanceId,
      identitySecret: input.identitySecret,
      mode: input.mode,
      ...(input.dedicatedScope ? {
        dedicatedScope: {
          ...input.dedicatedScope,
          projectIds: [...input.dedicatedScope.projectIds],
        },
      } : {}),
      state: 'PROVISIONED',
      authChallengeVerified: false,
    };
    this.instances.set(input.instanceId, record);
    return record;
  }

  issueAuthChallenge(instanceId: string): string {
    const rec = this.requireInstance(instanceId);
    if (rec.state !== 'PROVISIONED') {
      throw new ExecutionError('INVALID_STATE_TRANSITION', `Cannot authenticate instance in state ${rec.state}`);
    }
    const nonce = randomBytes(24).toString('hex');
    this.pendingChallenges.set(instanceId, nonce);
    return nonce;
  }

  completeAuth(instanceId: string, responseMac: string): void {
    const rec = this.requireInstance(instanceId);
    const nonce = this.pendingChallenges.get(instanceId);
    this.pendingChallenges.delete(instanceId);
    if (!nonce || rec.state !== 'PROVISIONED') {
      throw new ExecutionError('AUTH_CHALLENGE_INVALID', 'Missing or expired auth challenge');
    }
    const expected = Buffer.from(computeChallengeMac(rec.identitySecret, instanceId, nonce), 'hex');
    let actual: Buffer;
    try {
      actual = Buffer.from(responseMac, 'hex');
    } catch {
      throw new ExecutionError('AUTH_FAILED', 'Malformed challenge response MAC');
    }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      this.retire(instanceId);
      throw new ExecutionError('AUTH_FAILED', 'Instance failed per-instance challenge verification; retired');
    }
    rec.authChallengeVerified = true;
    rec.state = 'IDLE';
  }

  /**
   * Atomically claim one IDLE instance.
   * For `strict-retiring-pool`, picks an unconsumed retiring instance (max 1 lease ever).
   * For `dedicated-domain-pool`, requires explicit optIn=true and exact single-principal match.
   */
  claim(request: {
    leaseId: string;
    level: 'strict-retiring-pool' | 'dedicated-domain-pool';
    optInDedicated?: boolean;
    principal?: DedicatedPrincipalScope;
  }): { instanceId: string; nonce: string; isolation: ExecutionIsolation } {
    if (request.level === 'dedicated-domain-pool') {
      if (request.optInDedicated !== true) {
        throw new ExecutionError('DEDICATED_OPT_IN_REQUIRED', 'dedicated-domain-pool requires explicit opt-in');
      }
      if (!request.principal) {
        throw new ExecutionError('DEDICATED_SCOPE_REQUIRED', 'dedicated-domain-pool claim requires principal scope');
      }
      const wantedKey = canonicalScopeKey(request.principal);
      for (const rec of this.instances.values()) {
        if (rec.mode !== 'dedicated' || rec.state !== 'IDLE' || !rec.dedicatedScope) continue;
        if (canonicalScopeKey(rec.dedicatedScope) === wantedKey) {
          const nonce = randomBytes(16).toString('hex');
          rec.state = 'BOUND';
          rec.activeLeaseId = request.leaseId;
          rec.activeNonce = nonce;
          return {
            instanceId: rec.instanceId,
            nonce,
            isolation: {
              boundary: 'container',
              exclusive: 'domain',
              workspacePrivate: true,
              networkRestricted: true,
              destructionGuaranteed: false,
            },
          };
        }
      }
      throw new ExecutionError('NO_MATCHING_DEDICATED_INSTANCE', 'No IDLE dedicated instance matches the exact principal scope');
    }

    for (const rec of this.instances.values()) {
      if (rec.mode !== 'retiring' || rec.state !== 'IDLE') continue;
      const nonce = randomBytes(16).toString('hex');
      rec.state = 'BOUND';
      rec.activeLeaseId = request.leaseId;
      rec.activeNonce = nonce;
      return {
        instanceId: rec.instanceId,
        nonce,
        isolation: {
          boundary: 'container',
          exclusive: 'retired',
          workspacePrivate: true,
          networkRestricted: true,
          destructionGuaranteed: false,
        },
      };
    }
    throw new ExecutionError('POOL_EXHAUSTED', 'No IDLE strict-retiring-pool instances remain');
  }

  /**
   * Release a BOUND lease.
   * Retiring instances transition permanently to RETIRED (never re-enter IDLE).
   * Dedicated instances return to IDLE only if scopeDrifted !== true; otherwise permanently RETIRED.
   */
  release(instanceId: string, leaseId: string, options?: { scopeDrifted?: boolean; failed?: boolean }): ReverseInstanceState {
    const rec = this.requireInstance(instanceId);
    if (rec.state !== 'BOUND' || rec.activeLeaseId !== leaseId) {
      throw new ExecutionError('LEASE_MISMATCH', `Instance ${instanceId} is not bound to lease ${leaseId}`);
    }
    rec.activeLeaseId = undefined;
    rec.activeNonce = undefined;
    if (rec.mode === 'retiring' || options?.scopeDrifted || options?.failed) {
      rec.state = 'RETIRED';
      return 'RETIRED';
    }
    rec.state = 'IDLE';
    return 'IDLE';
  }

  retire(instanceId: string): void {
    const rec = this.requireInstance(instanceId);
    rec.state = 'RETIRED';
    rec.activeLeaseId = undefined;
    rec.activeNonce = undefined;
  }

  getState(instanceId: string): ReverseInstanceState {
    return this.requireInstance(instanceId).state;
  }

  static signChallenge(identitySecret: string, instanceId: string, nonce: string): string {
    return computeChallengeMac(identitySecret, instanceId, nonce);
  }

  private requireInstance(instanceId: string): ReversePoolInstanceRecord {
    const rec = this.instances.get(instanceId);
    if (!rec) throw new ExecutionError('UNKNOWN_INSTANCE', `Unknown reverse pool instance: ${instanceId}`);
    return rec;
  }
}
