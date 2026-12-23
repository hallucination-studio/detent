export interface ParsedDecisionBatch {
  readonly kind: 'approve' | 'reject' | 'inspect';
  readonly proposalIds: readonly string[];
  readonly reason?: string;
}

export function parseDecisionBatch(noteBody: string): ParsedDecisionBatch | undefined {
  const match = /^(同意|拒绝|查证) (D-[A-F0-9]{8}(?: D-[A-F0-9]{8})*)(?:[：:] ?([^\r\n]+))?$/.exec(noteBody);
  if (!match) return;
  const proposalIds = [...new Set(match[2].split(' '))];
  if (proposalIds.length > 16) return;
  const kind = match[1] === '同意' ? 'approve' : match[1] === '拒绝' ? 'reject' : 'inspect';
  const reason = match[3]?.trim() || undefined;
  if (reason && kind !== 'reject') return;
  return { kind, proposalIds, ...(reason && { reason }) };
}

// Test the entire original body, before trimming or interpreting Markdown.
function decision(noteBody: string, kind: '同意' | '拒绝' | '查证') {
  const match = /^(同意|拒绝|查证) (D-[A-F0-9]{8})$/.exec(noteBody);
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
