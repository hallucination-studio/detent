import { randomUUID } from 'node:crypto'

const statuses = {
  BAD_EVENT: 400, UNAUTHORIZED: 401, NOT_BOUND: 403, TOO_LARGE: 413,
  CONFLICT: 409, HUB_INVALID: 503, UNAVAILABLE: 503, CONFIG_INVALID: 503,
  LEASE_LOST: 409, EFFECT_UNKNOWN: 503, EVIDENCE_STALE: 409,
} as const
export type ErrorCode = keyof typeof statuses

export class SafeError extends Error {
  readonly correlationId = randomUUID()
  readonly status: number
  constructor(readonly code: ErrorCode) {
    super(code)
    this.status = statuses[code]
  }
  toJSON() { return { code: this.code, correlationId: this.correlationId } }
}

export function check(condition: unknown, code: ErrorCode = 'BAD_EVENT'): asserts condition {
  if (!condition) throw new SafeError(code)
}

export function safeError(error: unknown): SafeError {
  return error instanceof SafeError ? error : new SafeError('UNAVAILABLE')
}
