import { z } from 'zod';
import { decodeYaml, readProtected } from '../constitution/verify-sop-dag.js';

export const SKILL_PATH_PATTERN = /^skills\/(?:[\w-]+\/)*[\w-]+\.md$/;
export const MAX_SKILL_BYTES = 32768;

// Shared by the protected review job and the Bot. A skill baseline must survive both
// plain-text and JSON output redaction unchanged.
export function redact(input: string): string {
  return input
    .replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,
      '[redacted]',
    )
    .replace(/\b(?:glpat-|glrt-|gldt-|glcbt-|ghp_|github_pat_|sk-)[\w.-]+/gi, '[redacted]')
    .replace(/\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![\w-])(["']?[\w-]*(?:token|password|passwd|secret|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;<>]+)/gi,
      '$1[redacted]',
    )
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(
      /(?<![\w/:])\/(?:Users|home|private|tmp|srv|workspace|builds|var\/folders)\/[^\s<>"'`]+/g,
      '[host-path]',
    )
    .replace(/\b[A-Z]:\\[^\s<>"'`]+/gi, '[host-path]');
}

export function sensitiveSkillContent(raw: string) {
  return redact(raw) !== raw || redact(JSON.stringify(raw)) !== JSON.stringify(raw);
}

export function verifySkill(content: string): void {
  const parts = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(content);
  if (!parts || Buffer.byteLength(content) > MAX_SKILL_BYTES) throw Error('invalid skill document');
  z.strictObject({
    name: z.string().regex(/^[a-z0-9-]+$/),
    description: z.string().trim().min(1).max(500),
  }).parse(decodeYaml(parts[1]!));
  const declarative = new Set(['yaml', 'yml', 'json', 'mermaid', 'text']);
  let fence: { delimiter: string; quoteDepth: number; indent: number } | undefined;
  for (const line of parts[2].split(/\r?\n/)) {
    const quotes = /^(?:[ \t]*>[ \t]?)*/.exec(line)![0];
    const quoteDepth = quotes.split('>').length - 1;
    const body = line.slice(quotes.length);
    if (fence) {
      if (quoteDepth < fence.quoteDepth || (body.trim() && body.search(/\S/) < fence.indent))
        throw Error('anti-script or secret check failed');
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(body);
      if (quoteDepth === fence.quoteDepth && close?.[1].startsWith(fence.delimiter)) fence = undefined;
      continue;
    }
    const marker = /^([ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/.exec(body);
    if (!marker) continue;
    const [, prefix, delimiter, info] = marker;
    if (!declarative.has(info.trim().toLowerCase())) throw Error('anti-script or secret check failed');
    fence = { delimiter, quoteDepth, indent: prefix.trim() ? prefix.length : 0 };
  }
  if (fence) throw Error('anti-script or secret check failed');
  const forbidden = [
    /^\s*(?:第[一二三四五六七八九十\d]+步|步骤\s*\d+|step\s+\d+\b)/im,
    /(?:先调用|然后调用|再调用|\bcall\s+[a-z_]\w*\s*\()/i,
    /^\s*\d+[.)、]\s*(?:(?:run|call|invoke|execute|trigger|deploy)\b|调用|执行|运行|触发)/im,
    /\b(?:curl|wget|sudo|npm\s+exec|kubectl|ssh)\s+/i,
    /\b(?:glpat-|glrt-|gldt-|sk-)[\w-]+/i,
    /-----BEGIN [^-]*PRIVATE KEY-----/i,
    /\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/,
  ];
  if (forbidden.some((pattern) => pattern.test(content))) throw Error('anti-script or secret check failed');
}

const skillContracts = z.record(z.string(), z.array(z.object({
  scenario: z.string(), criteria: z.array(z.string()),
})));

export function loadSkillContracts(root: string) {
  return skillContracts.parse(JSON.parse(readProtected(root, 'policy/fixtures/skill-contracts.json')));
}

export function checkSkillContracts(
  targetPath: string, nextContent: string, beforeContent: string | null, contracts: z.infer<typeof skillContracts>,
) {
  const cases = contracts[targetPath] ?? [];
  const failures: { scenario: string; criterion: string; status: 'regressed' | 'missing'; message: string }[] = [];
  let total = 0;
  for (const { scenario, criteria } of cases) {
    for (const criterion of criteria) {
      total++;
      const pattern = new RegExp(criterion, 'iu');
      if (pattern.test(nextContent)) continue;
      const status = pattern.test(beforeContent ?? '') ? 'regressed' : 'missing';
      failures.push({ scenario, criterion, status, message: scenario + ': knowledge contract ' + status });
    }
  }
  return {
    ok: !failures.length,
    contract_coverage: cases.length ? 'covered' as const : 'new_unfrozen' as const,
    passed: total - failures.length, total, failures,
  };
}

export function verifySkillCorpus(root: string): void {
  const corpus = z.array(z.object({ content: z.string(), accept: z.boolean() }))
    .parse(JSON.parse(readProtected(root, 'policy/fixtures/skills.json')));
  for (const test of corpus) {
    let accepted = true;
    try {
      verifySkill(test.content);
    } catch {
      accepted = false;
    }
    if (accepted !== test.accept) throw Error('skill regression');
  }
}

// Hirschberg's LCS keeps memory linear even for documents made up of very short lines.
function lengths(left: string[], right: string[]) {
  const row = new Uint32Array(right.length + 1);
  for (const line of left) {
    let diagonal = 0;
    for (let j = 0; j < right.length; j++) {
      const previous = row[j + 1];
      row[j + 1] = line === right[j] ? diagonal + 1 : Math.max(previous, row[j]);
      diagonal = previous;
    }
  }
  return row;
}

function commonLines(left: string[], right: string[]): string[] {
  if (!left.length || !right.length) return [];
  if (left.length === 1) return right.includes(left[0]) ? left : [];
  const mid = left.length >> 1;
  const first = left.slice(0, mid), second = left.slice(mid);
  const forward = lengths(first, right);
  const backward = lengths(second.toReversed(), right.toReversed());
  let split = 0, best = 0;
  for (let i = 0; i <= right.length; i++) {
    const score = forward[i] + backward[right.length - i];
    if (score > best) {
      best = score;
      split = i;
    }
  }
  return best ? [...commonLines(first, right.slice(0, split)), ...commonLines(second, right.slice(split))] : [];
}

export function summarizeSkillDiff(beforeContent: string | null, afterContent: string) {
  const before = beforeContent === null ? [] : beforeContent.split(/\r?\n/);
  const after = afterContent.split(/\r?\n/);
  const frontmatterEnd = before[0] === '---' ? before.indexOf('---', 1) : -1;
  const removed_clauses: string[] = [];
  const lines: { old: number; next: number; text: string }[] = [];
  let old = 0, next = 0, added = 0, removed = 0;
  let prefix = 0, suffix = 0;
  const shorter = Math.min(before.length, after.length);
  while (prefix < shorter && before[prefix] === after[prefix]) prefix++;
  while (suffix < shorter - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
  const common = [
    ...before.slice(0, prefix),
    ...commonLines(before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)),
    ...before.slice(before.length - suffix),
  ];
  for (const match of [...common, undefined]) {
    while (before[old] !== match) {
      const line = before[old];
      if (old > frontmatterEnd && line.trim() && !/^\s*(?:`{3,}|~{3,})/.test(line))
        removed_clauses.push(line);
      lines.push({ old, next, text: '-' + line });
      removed++;
      old++;
    }
    while (after[next] !== match) {
      lines.push({ old, next, text: '+' + after[next] });
      added++;
      next++;
    }
    if (match !== undefined) {
      lines.push({ old, next, text: ' ' + match });
      old++;
      next++;
    }
  }

  const hunks: { start: number; end: number }[] = [];
  for (const [i, line] of lines.entries()) {
    if (line.text.startsWith(' ')) continue;
    const start = Math.max(0, i - 2), end = Math.min(lines.length, i + 3);
    const last = hunks.at(-1);
    if (last && last.end >= start) last.end = end;
    else hunks.push({ start, end });
  }
  const range = (offset: number, count: number) => (offset + Number(count > 0)) + ',' + count;
  let unified_diff = '--- before\n+++ after';
  render: for (const { start, end } of hunks) {
    const from = lines[start], to = lines[end] ?? { old, next };
    unified_diff += '\n@@ -' + range(from.old, to.old - from.old) + ' +' + range(from.next, to.next - from.next) + ' @@';
    for (let i = start; i < end; i++) {
      if (unified_diff.length + lines[i].text.length > 12_000) {
        unified_diff += '\n… Diff 已截断，完整内容见 MR。';
        break render;
      }
      unified_diff += '\n' + lines[i].text;
    }
  }
  return { is_new_file: beforeContent === null, added, removed, removed_clauses, unified_diff };
}

export function evaluateSkillProposal(root: string, targetPath: string, content: string, beforeContent: string | null) {
  if (!SKILL_PATH_PATTERN.test(targetPath))
    return { ok: false as const, reason: 'invalid_skill_path', message: 'invalid_skill_path' };
  let documentError: string | undefined;
  try {
    verifySkill(content);
    if (sensitiveSkillContent(content)) throw Error('anti-script or secret check failed');
  } catch (error) {
    documentError = error instanceof Error ? error.message : 'invalid skill document';
  }
  const contracts = checkSkillContracts(targetPath, content, beforeContent, loadSkillContracts(root));
  const contract_coverage = contracts.contract_coverage;
  if (documentError !== undefined) {
    return {
      ok: false as const, reason: documentError === 'invalid skill document' ? 'invalid_skill_document' : 'anti_script_or_secret',
      message: documentError, contract_coverage, contracts,
      // The protected gate only needs the rejection reason for an oversized blob.
      get diff() { return summarizeSkillDiff(beforeContent, content); },
    };
  }
  const details = { contract_coverage, contracts, diff: summarizeSkillDiff(beforeContent, content) };
  if (!contracts.ok)
    return { ok: false as const, reason: 'contract_regression', message: contracts.failures[0].message, ...details };
  return { ok: true as const, ...details };
}

export function renderSkillReview(path: string, result: Extract<ReturnType<typeof evaluateSkillProposal>, { ok: true }>) {
  const { contracts, diff } = result;
  const escape = (text: string) => redact(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replace(/^(\s*)\//gm, '$1&#47;');
  return [
    (diff.is_new_file ? '新增' : '更新') + ' `' + path + '` · +' + diff.added + ' / −' + diff.removed,
    result.contract_coverage === 'covered'
      ? '冻结契约回归通过 ' + contracts.passed + '/' + contracts.total + '（covered）'
      : '**无既有冻结契约（new_unfrozen），请人工 Maintainer 重点审核新增约束**',
    diff.removed_clauses.length && '**删改的既有条款：**\n<pre>' + escape(diff.removed_clauses.join('\n')) + '</pre>',
    '<details><summary>知识契约 Diff</summary>\n\n<pre>' + escape(diff.unified_diff) + '</pre>\n\n</details>',
  ].filter(Boolean).join('\n\n');
}
