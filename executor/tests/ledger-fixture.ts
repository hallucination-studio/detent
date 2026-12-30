import { expect } from 'vitest';
import type { Attempt, Grant, Receipt } from '../../clearinghouse/src/index.ts';
import type { GatewayOptions } from '../gateway/engine.ts';

// Fault injection only. MySQL transactions and concurrency are covered by the integration suite.
export function ledgerFixture() {
  const grants = new Map<string, Grant>();
  const attempts = new Map<string, Attempt>();
  const receipts = new Map<string, Receipt>();
  const events: string[] = [];
  let epoch = 0;
  const ledger: GatewayOptions['ledger'] = {
    assertAvailable() {},
    async issueGrant(g) { grants.set(g.grantId, g); },
    async getGrant(id) { return { ...grants.get(id)!, revoked: false }; },
    async getAttempt(id) { return attempts.get(id); },
    async activeAttempt(id) { return [...attempts.values()].find(a => a.effectId === id); },
    async reserveAndAcquireEpoch(binding, initial) {
      if (!initial || attempts.has(initial.attemptId)) throw Error('DUPLICATE_EFFECT');
      events.push('prepare');
      attempts.set(initial.attemptId, { ...binding, ...initial, fencingEpoch: ++epoch,
        state: 'PREPARED', totalCount: 1, appliedCount: 0 });
      return epoch;
    },
    async markMayHaveApplied(id, fence) {
      const a = attempts.get(id)!;
      expect(a.fencingEpoch).toBe(fence);
      expect(a.state).toBe('PREPARED');
      a.state = 'MAY_HAVE_APPLIED';
      events.push('mark');
    },
    async markAborted(id) { attempts.get(id)!.state = 'ABORTED'; events.push('abort'); },
    async settleAttempt(s) {
      const attempt = attempts.get(s.attemptId)!;
      const grant = grants.get(attempt.grantId)!;
      const receipt = { ...attempt, ...s, changeDigest: grant.changeDigest, authorizedTargetsDigest: grant.authorizedTargetsDigest,
        seq: receipts.size + 1, signature: 'signed' };
      receipts.set(s.attemptId, receipt);
      attempt.state = s.outcome;
      events.push('settle');
      return receipt;
    },
    async latestReceipt(id) { return receipts.get(id); },
  };
  return { ledger, attempts, events, grants };
}
