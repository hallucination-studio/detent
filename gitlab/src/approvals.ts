export interface ParsedApprovalReply {
  readonly kind: 'approve' | 'reject';
  readonly reason?: string;
}

const APPROVE_KEYWORDS = new Set(['同意', '批准', '通过', 'ok', 'yes', 'approve', 'lgtm']);
const INTENT_RE = /^(同意|批准|通过|ok|yes|approve|lgtm|拒绝|不同意|否决|reject|no)(?:(?:[ \t]+|[:：][ \t]*)(.*))?$/i;

export function parseApprovalReply(noteBody: string): ParsedApprovalReply | undefined {
  let fence: { char: '`' | '~'; len: number } | undefined;
  let inQuote = false;
  const lines: string[] = [];

  for (const rawLine of noteBody.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(rawLine);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = undefined;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      fence = { char: open[1][0] as '`' | '~', len: open[1].length };
      inQuote = false;
      continue;
    }
    if (/^(?: {4}|\t)/.test(rawLine)) {
      inQuote = false;
      continue;
    }
    if (/^ {0,3}>/.test(rawLine)) {
      inQuote = true;
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) {
      inQuote = false;
      continue;
    }
    if (inQuote) continue;
    lines.push(trimmed);
  }

  if (lines.length !== 1) return undefined;
  const match = INTENT_RE.exec(lines[0]);
  if (!match) return undefined;
  const kind = APPROVE_KEYWORDS.has(match[1].toLowerCase()) ? 'approve' : 'reject';
  const reason = match[2]?.trim() || undefined;
  return reason ? { kind, reason } : { kind };
}
