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
