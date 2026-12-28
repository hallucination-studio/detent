export interface ParsedDecisionBatch {
  readonly kind: 'approve' | 'reject' | 'inspect';
  readonly proposalIds: readonly string[];
  readonly reason?: string;
}

export function parseDecisionBatch(noteBody: string): ParsedDecisionBatch | undefined {
  const line = noteBody.replace(/[ \t\r\n]+$/, '');
  const match = /^(同意|拒绝|查证) (D-[A-F0-9]{8}(?: D-[A-F0-9]{8})*)(?:[：:] ?([^\r\n]+))?$/.exec(line);
  if (!match) return;
  const proposalIds = [...new Set(match[2].split(' '))];
  if (proposalIds.length > 16) return;
  const kind = match[1] === '同意' ? 'approve' : match[1] === '拒绝' ? 'reject' : 'inspect';
  const reason = match[3]?.trim() || undefined;
  if (reason && kind !== 'reject') return;
  return { kind, proposalIds, ...(reason && { reason }) };
}

export const MALFORMED_DECISION_HINT = '未识别为有效审批指令：请单独成行回复「同意 D-XXXXXXXX」、「拒绝 D-XXXXXXXX：原因」或「查证 D-XXXXXXXX」（短码需大写且无前导空格）。';

export function isMalformedDecisionAttempt(raw: string): boolean {
  if (parseDecisionBatch(raw) || /^(?:>|```|~~~| {4}|\t)/.test(raw)) return false;
  const trimmed = raw.trim();
  return /^(?:同意|拒绝|查证)(?:[\s:：]|(?=[dD]-))/u.test(trimmed) &&
    /(?:^|[\s:：]|(?:同意|拒绝|查证))[dD]-\S*/u.test(trimmed);
}

// Keep indentation significant even for single-code callers.
function decision(noteBody: string, kind: '同意' | '拒绝' | '查证') {
  const line = noteBody.replace(/[ \t\r\n]+$/, '');
  const match = /^(同意|拒绝|查证) (D-[A-F0-9]{8})$/.exec(line);
  return match?.[1] === kind ? match[2] : undefined;
}

export function parseShortCodeReply(noteBody: string) {
  return decision(noteBody, '同意');
}

export function rejectReply(noteBody: string) {
  return decision(noteBody, '拒绝');
}

export function lookupReply(noteBody: string) {
  return decision(noteBody, '查证');
}
