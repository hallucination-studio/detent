// Match complete, known codes only. Uppercase strings can themselves be credentials.
const reasons = new Set([
  'APPROVAL_KIND_MISMATCH', 'APPROVAL_REQUIRED', 'APPROVAL_STATE_CHANGED', 'APPROVER_EVIDENCE_REQUIRED',
  'BASELINE_DRIFTED', 'BOT_SELF_APPROVAL_DENIED', 'DISCUSSION_CONTEXT_MISMATCH', 'DSH_TIMEOUT',
  'CONVERSATION_UNIT_FORBIDDEN', 'DSH_SPIN_ABORTED',
  'EXPIRED_TURN_TOKEN', 'EXPLORATION_DENIED', 'FROZEN_BATCH_REQUIRED', 'FROZEN_CHANGE_MISMATCH',
  'INCOMPLETE_MODEL_ROUTE', 'INDEPENDENT_APPROVER_REQUIRED', 'INSUFFICIENT_APPROVER_ROLE',
  'INVALID_AGENT_INSTRUCTIONS', 'INVALID_BATCH', 'INVALID_CANDIDATE_JSON', 'INVALID_GRANT_REFERENCE',
  'INVALID_TURN_TOKEN', 'LAB_DEPENDENCIES_REQUIRED', 'LINUX_CONTAINER_REQUIRED', 'MACOS_SANDBOX_REQUIRED',
  'PIPELINE_RESOLVER_REQUIRED', 'PROJECT_MISMATCH', 'PROPOSAL_EXPIRED', 'PROPOSAL_SUPERSEDED',
  'READ_ONLY_TURN', 'RECEIPT_REQUIRED', 'ROOTLESS_DOCKER_REQUIRED', 'SCOPE_MISMATCH',
  'SESSION_LEASE_HELD', 'SESSION_LEASE_LOST', 'SESSION_PATH_DENIED', 'SESSION_SNAPSHOT_CONFLICT',
  'SESSION_SNAPSHOT_CORRUPT', 'SESSION_SNAPSHOT_TOO_LARGE', 'SETTLED_RECEIPT_REQUIRED',
  'SPEAKER_ACCESS_DENIED', 'SPECIFY_ONE_CANDIDATE', 'STANDING_DENIED', 'TRUST_DOMAIN_ISOLATION_VIOLATION',
  'APPROVAL_EXPIRED', 'BUDGET_EXCEEDED', 'CLEARINGHOUSE_UNAVAILABLE', 'VERIFICATION_REQUIRED',
  'AUDIENCE_CEILING_EXCEEDED', 'INFO_FLOW_DENIED', 'AUTHORITY_REVIEW', 'PENDING_RECONCILE', 'PROTECTION_HELD',
  'TURN_BINDING_MISMATCH', 'TURN_BUSY', 'TURN_CLOSED', 'TURN_MODE_MISMATCH', 'UNKNOWN_PROPOSAL',
  'UNSAFE_LIQUID_ARTIFACT', 'VERIFIED_CHANGE_REQUIRED', 'WORKSPACE_FILE_DENIED', 'WORKSPACE_PATH_DENIED',
  'STORAGE_AMBIGUOUS_COMMIT', 'STORAGE_DEADLOCK', 'STORAGE_LOCK_WAIT_TIMEOUT', 'STORAGE_UNAVAILABLE',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EACCES', 'ENOSPC',
]);

export function safeReasonCode(error: unknown): string {
  try { return classify(error); }
  catch { return 'INTERNAL_ERROR'; } // Thrown objects may have throwing getters.
}

function classify(error: unknown): string {
  if (!(error instanceof Error)) return 'INTERNAL_ERROR';
  if (error.name === 'DshIncompleteError') return 'DSH_INCOMPLETE';
  if (error.name === 'RequestTimeoutError') return 'DSH_TIMEOUT';
  if (error.name === 'ZodError') return 'INVALID_INPUT';
  const { message, code } = error as NodeJS.ErrnoException;
  if (typeof code === 'string' && reasons.has(code)) return code;
  if (typeof message === 'string' && (reasons.has(message) || /^GITLAB_HTTP_[45][0-9]{2}$/.test(message)))
    return message;
  return 'INTERNAL_ERROR';
}

export function emitTiming<T extends { event: string }>(metric: T, onTiming?: (metric: T) => void) {
  try {
    if (onTiming) onTiming(metric);
    else if (process.env.DETENT_TELEMETRY === '1') console.error(JSON.stringify(metric));
  } catch {
    // A broken observer must never change the outcome of a turn or replay an effect.
    console.error(JSON.stringify({ event: 'telemetry_error', timestamp: new Date().toISOString(), reasonCode: 'OBSERVER_FAILED' }));
  }
}
