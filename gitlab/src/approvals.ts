const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

// Count both kinds together. Only top-level lines can carry a decision.
function decision(noteBody: string, kind: '同意' | '拒绝' | '查证') {
  let found: RegExpExecArray | undefined;
  let fence = '', span = '', comment = false;
  const tags: string[] = [];
  for (const rawLine of noteBody.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      if (/^ {0,3}(`+|~+)[ \t]*$/.exec(rawLine)?.[1].startsWith(fence)) fence = '';
      continue;
    }
    if (!comment && !tags.length && !span) {
      if (/^(?: {4}|\t)|^[ \t]*(?:>|(?:[-*+]|\d+[.)])[ \t])/.test(rawLine)) continue;
      fence = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine)?.[1] ?? '';
      if (fence) continue;
    }
    if (comment || tags.length || span || rawLine.includes('`') || rawLine.includes('<!--') ||
        /^\s*<\/?[a-zA-Z][^>]*>|<(?:code|pre|span)\b/i.test(rawLine)) {
      for (const [token, closing, name] of rawLine.matchAll(/`+|<!--|-->|<(\/?)([a-zA-Z][\w:-]*)[^<>]*>/g)) {
        if (comment) { if (token === '-->') comment = false; }
        else if (span) { if (token === span) span = ''; }
        else if (!tags.length && token[0] === '`') span = token;
        else if (token === '<!--') comment = true;
        else if (name) {
          const tag = name.toLowerCase();
          if (closing) { if (tags.at(-1) === tag) tags.pop(); }
          else if (!voidTags.has(tag) && !token.endsWith('/>')) tags.push(tag);
        }
      }
      continue;
    }
    const match = /^(同意|拒绝|查证) (D-[A-F0-9]{8})[ \t]*$/.exec(rawLine);
    if (!match) continue;
    if (found) return;
    found = match;
  }
  return found?.[1] === kind ? found[2] : undefined;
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
