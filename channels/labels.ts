/**
 * Generic timezone formatting and configurable `bot::*` label helpers.
 * Zero hard-coded business project names or SOP statuses.
 */
export function formatTimestampInZone(isoOrMs: string | number, timeZone = 'Asia/Shanghai'): string {
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(date.getTime())) throw Error('INVALID_TIMESTAMP');
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  return `${fmt.format(date)} (${timeZone})`;
}

export type BotLabelPrefix = `${string}::`;

export function makeBotLabel(state: string, prefix: BotLabelPrefix = 'bot::'): string {
  const clean = state.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!clean) throw Error('INVALID_LABEL_STATE');
  return `${prefix}${clean}`;
}

export function extractBotLabels(labels: readonly string[], prefix: BotLabelPrefix = 'bot::'): string[] {
  return labels.filter(label => label.startsWith(prefix)).map(label => label.slice(prefix.length));
}

export function mergeBotLabel(
  existingLabels: readonly string[],
  nextState: string,
  prefix: BotLabelPrefix = 'bot::',
): string[] {
  const kept = existingLabels.filter(label => !label.startsWith(prefix));
  return [...kept, makeBotLabel(nextState, prefix)];
}
