import { ExecutionError, type ExecutionIsolation, type IsolationLevel } from './types.js';

export interface IsolationPolicyInput {
  /** Requested isolation level (defaults to strict-ephemeral). */
  requestedLevel?: IsolationLevel;
  /** Whether the operator explicitly opted into dedicated-domain-pool. */
  explicitDedicatedOptIn?: boolean;
  /** Whether control and compute would share a single regular container/UID. */
  coLocatedControlAndCompute?: boolean;
  /** Verified isolation facts reported by the chosen driver. */
  candidate: ExecutionIsolation;
}

/**
 * Central invariant gate enforcing the 3-tier isolation policy:
 *  - Refuses co-located control + compute unconditionally (CO_LOCATION_FORBIDDEN).
 *  - Defaults to `strict-ephemeral` and NEVER silently downgrades to retiring/dedicated/dev-only.
 *  - Requires explicit opt-in for `dedicated-domain-pool`.
 */
export function assertIsolationSatisfied(input: IsolationPolicyInput): IsolationLevel {
  if (input.coLocatedControlAndCompute) {
    throw new ExecutionError(
      'CO_LOCATION_FORBIDDEN',
      'Single container co-locating control and compute is permanently forbidden',
    );
  }
  const level = input.requestedLevel ?? 'strict-ephemeral';
  const c = input.candidate;
  if (!c.workspacePrivate || !c.networkRestricted) {
    throw new ExecutionError(
      'ISOLATION_REQUIREMENT_UNMET',
      'Driver must guarantee private workspace and restricted network',
    );
  }
  if (level === 'strict-ephemeral') {
    if (c.exclusive !== 'ephemeral' || !c.destructionGuaranteed) {
      throw new ExecutionError(
        'ISOLATION_DOWNGRADE_FORBIDDEN',
        `strict-ephemeral refused driver with exclusive=${c.exclusive}, destructionGuaranteed=${c.destructionGuaranteed}`,
      );
    }
    return level;
  }
  if (level === 'strict-retiring-pool') {
    if (c.exclusive !== 'ephemeral' && c.exclusive !== 'retired') {
      throw new ExecutionError(
        'ISOLATION_DOWNGRADE_FORBIDDEN',
        `strict-retiring-pool refused driver with exclusive=${c.exclusive}`,
      );
    }
    return level;
  }
  if (level === 'dedicated-domain-pool') {
    if (!input.explicitDedicatedOptIn) {
      throw new ExecutionError(
        'DEDICATED_OPT_IN_REQUIRED',
        'dedicated-domain-pool requires explicit opt-in',
      );
    }
    if (c.exclusive === 'dev-only') {
      throw new ExecutionError(
        'ISOLATION_DOWNGRADE_FORBIDDEN',
        'dev-only isolation cannot satisfy dedicated-domain-pool',
      );
    }
    return level;
  }
  throw new ExecutionError('UNSUPPORTED_ISOLATION_LEVEL', `Unknown isolation level: ${String(level)}`);
}
