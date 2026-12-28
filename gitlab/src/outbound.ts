import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { defaultHandlers, toMarkdown } from 'mdast-util-to-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { z } from 'zod';
import { redactOutbound } from './redact.ts';

type Root = ReturnType<typeof fromMarkdown>;
type RootContent = Root['children'][number];
type Parent = Extract<Root | RootContent, { children: unknown[] }>;
type Nodes = Root | RootContent;

export interface ProseOptions { allowLocalRefs?: boolean }

function plain(raw: string, options?: ProseOptions) {
  const refs = options?.allowLocalRefs ? /(?<=[0-9A-Za-z_./&-])([#!])(?=\d)/g : /(?<!&)([#!])(?=\d)/g;
  return raw.replace(/<\/?[a-z][^<>\n]*>/gi, '').replace(/</g, '＜').replace(/@/g, '＠')
    .replace(/(?:https?|ftp|file|javascript|data|vbscript):[^\s)<>]*/gi, '[链接已移除]')
    .replace(refs, char => char === '#' ? '＃' : '！')
    .replace(/!\s*(?=\[)/g, '！').replace(/\]\s*(?=[(:])/g, '］')
    .replace(/(?:^|\s)www\./gi, ' www．');
}

function link(candidate: string, roots: readonly string[]) {
  if (/^#(?:note_|discussion_)[\w-]+$/.test(candidate)) return candidate;
  try {
    const url = new URL(candidate);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        /[\\@<>[\]()\s%?#\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/.test(candidate)) return;
    for (const root of roots) {
      const base = URL.parse(root);
      if (!base || base.username || base.password || base.search || base.hash) continue;
      const prefix = base.href.replace(/\/?$/, '/');
      if (!url.href.startsWith(prefix)) continue;
      const path = url.href.slice(prefix.length - 1);
      if (redactOutbound(path, [], true) === path) return url.href;
    }
  } catch { return; }
}

function proseLine(value: string) {
  return value.replace(/^([ \t>\\]*(?:(?:[-*+]|\d+[.)])\s+)?)(\/)/gm, '$1&#47;')
    .replace(/!\s*(?=\[)/g, '！').replace(/\]\s*:(?=\s*\S)/g, '］：');
}

const languages = new Set('js ts javascript typescript sh bash sql json yaml python go diff rust text'.split(' '));
const gfmOutput = gfmToMarkdown({ tablePipeAlign: false, tableCellPadding: false });
const writeTable = gfmOutput.extensions?.find(ext => ext.handlers?.table)?.handlers?.table;

// GFM splits cells before parsing spans. Protect pipes identified by CommonMark,
// including in the header, without interpreting backticks in fenced code.
function prepareTables(source: string, pipe: string) {
  if (!source.includes('|')) return source;
  const pieces: string[] = [];
  let cursor = 0;
  const separated = new Set<Nodes>();
  function visit(node: Nodes, item?: Nodes) {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === 'inlineCode' && node.value.includes('|') &&
          !node.value.includes('\n') && !source.slice(start, end).includes('\n')) {
        pieces.push(source.slice(cursor, start), source.slice(start, end).replace(/(?<!\\)\|/g, pipe));
        cursor = end;
      }
      // A flush-left table immediately after a list is otherwise a lazy continuation.
      if (item && !separated.has(item) && node.type === 'text') {
        const offset = source.slice(start, end).indexOf('\n|');
        if (offset >= 0) {
          separated.add(item);
          pieces.push(source.slice(cursor, start + offset), '\n');
          cursor = start + offset;
        }
      }
    }
    if ('children' in node) for (const child of node.children) visit(child, node.type === 'listItem' ? node : item);
  }
  visit(fromMarkdown(source));
  return pieces.join('') + source.slice(cursor);
}

function renderMarkdown(source: string, links: ReadonlyMap<string, string>, options?: ProseOptions) {
  const pipe = source.includes('\uE000') ? randomUUID() : '\uE000';
  const normalized = prepareTables(source, pipe);
  const lines = normalized.split('\n');
  const tree = fromMarkdown(normalized, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  function clean(node: RootContent, depth: number, quotes: number): RootContent[] {
    if (node.type === 'blockquote') quotes++;
    if (depth > 48 || quotes > 8) throw Error('DEPTH');
    if (node.type === 'table' && (node.children.length > 200 || node.children.some(row => row.children.length > 16))) {
      if (!node.position) throw Error('MISSING_TABLE_RANGE');
      const raw = normalized.slice(node.position.start.offset, node.position.end.offset).replaceAll(pipe, '|');
      return [{ type: 'code', lang: 'text', value: proseLine(plain(raw, options)) }];
    }
    if ('children' in node) cleanChildren(node, depth + 1, quotes);
    switch (node.type) {
      case 'heading':
        if (node.depth < 3) node.depth = 3;
        break;
      case 'link': {
        const target = links.get(node.url) ?? link(node.url, []);
        if (!target) return node.children;
        node.url = target;
        node.title = null;
        break;
      }
      case 'linkReference': return node.children;
      case 'image': case 'imageReference':
        return [{ type: 'text', value: proseLine(plain(redactOutbound(node.alt ?? '', [], true), options)) }];
      case 'definition': case 'footnoteDefinition': case 'footnoteReference': case 'html': return [];
      case 'code': {
        const lang = node.lang?.toLowerCase() ?? '';
        if (['mermaid', 'plantuml', 'glql'].includes(lang)) node.value = proseLine(plain(node.value, options));
        node.lang = languages.has(lang) ? lang : 'text';
        node.meta = null;
        break;
      }
      case 'inlineCode':
        node.value = node.value.replaceAll(pipe, '|');
        break;
      case 'text':
        node.value = proseLine(plain(redactOutbound(node.value, [], true), options));
        break;
    }
    return [node];
  }
  function cleanChildren(parent: Parent, depth: number, quotes: number) {
    parent.children = parent.children.flatMap(child => clean(child, depth, quotes));
  }
  cleanChildren(tree, 0, 0);
  return toMarkdown(tree, {
    extensions: [gfmOutput], bullet: '-', emphasis: '*', strong: '*', fence: '`',
    join: [(left, right) => {
      if ((left.type === 'blockquote' || left.type === 'list') && (right.type === 'list' || right.type === 'table') &&
          left.position && right.position && (right.type === 'table' || left.position.end.line + 1 === right.position.start.line)) return 0;
    }],
    handlers: {
      text(node, parent, state, info) {
        let text = defaultHandlers.text(node, parent, state, info)
          .replace(/\\\[(redacted|private|workspace|链接已移除)\]/g, '[$1]')
          .replaceAll('\\&#47;', '&#47;');
        if (node.position) {
          const { start, end } = node.position;
          // Restore literal identifiers only when the parser didn't decode author escapes or entities.
          if (text.includes('\\_') && normalized.slice(start.offset, end.offset) === node.value)
            text = text.replace(/(?<=[\w\s]|^)\\_|\\_(?=[\w\s]|$)/g, '_');
          // CommonMark discards indentation on lazy paragraph continuations.
          if (parent?.type === 'paragraph' && text.includes('\n&#47;')) {
            text = text.split('\n').map((line, i) => {
              if (!i || !line.startsWith('&#47;')) return line;
              const indent = /^ {1,3}(?=\/|&#47;)/.exec(lines[start.line - 1 + i])?.[0];
              return (indent ?? '') + line;
            }).join('\n');
          }
        }
        return info.after.startsWith('[') ? text.replace(/\\?!$/, '！') : text;
      },
      table(node, parent, state, info) {
        if (!writeTable) throw Error('MISSING_GFM_TABLE_HANDLER');
        const lines = writeTable(node, parent, state, info).split('\n');
        lines[1] = lines[1].replace(/-+/g, '---');
        return lines.join('\n');
      },
    },
  }).trimEnd().replaceAll('<!--', '＜!--').replaceAll('-->', '--＞');
}

function inertText(value: string, limit: number, options?: ProseOptions) {
  const suffix = '\n…（内容已裁剪）';
  const text = proseLine(plain(value, options)).replace(/([\\`*_{}[\]()#+.!|~>])/g, '\\$1')
    .replaceAll('&\\#47;', '&#47;');
  const bytes = Buffer.from(text);
  const end = limit - Buffer.byteLength(suffix) - 1;
  const boundary = bytes.length > end ? bytes.lastIndexOf('\n\n', end) : -1;
  return bytes.subarray(0, boundary > 0 ? boundary : end).toString().replace(/�$/, '') + suffix;
}

function markdown(raw: string, roots: readonly string[], options?: ProseOptions, maxBytes = 65536) {
  const oversized = Buffer.byteLength(raw) > maxBytes;
  const input = oversized ? Buffer.from(raw).subarray(0, maxBytes).toString() : raw;
  // Only parsed link destinations can recover a trusted private host after global redaction.
  const links = new Map<string, string>();
  const clean = input.replaceAll('\0', '\ufffd').replace(/\r\n?/g, '\n');
  const prefix = randomUUID();
  const masked = clean.replace(/\]\((https?:\/\/[^()\n]{1,1016})\)/gi, (whole, candidate) => {
    const target = link(candidate, roots);
    if (!target) return whole;
    const slot = prefix + '-' + links.size;
    links.set(slot, target);
    return '](' + slot + ')';
  });
  const normalized = redactOutbound(masked.replace(/[\u0001-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replaceAll('<!--', '＜!--').replaceAll('-->', '--＞'), [], true);
  let safe: string;
  try {
    if (oversized || Buffer.byteLength(normalized) > maxBytes) throw Error('SIZE');
    safe = renderMarkdown(normalized, links, options);
    if (Buffer.byteLength(safe) >= maxBytes) throw Error('SIZE');
  } catch {
    safe = inertText(normalized, maxBytes, options);
  }
  return safe.replace(new RegExp(prefix + '-\\d+', 'g'), '[链接已移除]');
}

const issued = new WeakSet<object>();
export type OutboundPart = Readonly<{
  kind: 'prose' | 'cell' | 'trusted-layout' | 'audit-digest' | 'audit-signature' | 'protocol';
  value: string;
  provenance?: 'trusted-control' | 'verified-field' | 'model-prose';
}>;
function part(kind: OutboundPart['kind'], value: string, provenance?: OutboundPart['provenance']): OutboundPart {
  const result = Object.freeze({ kind, value, ...(provenance ? { provenance } : {}) });
  issued.add(result);
  return result;
}
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const keyIdSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/);
export type VerificationKey = string | {
  activeKey: string;
  activeKeyId?: string;
  verifyKeys?: Readonly<Record<string, string>>;
};

function verificationKey(ring: VerificationKey, keyId?: string) {
  let key: string | undefined;
  if (typeof ring === 'string') key = ring;
  else if (keyId === undefined) key = ring.activeKey;
  else if (ring.verifyKeys && Object.hasOwn(ring.verifyKeys, keyId)) key = ring.verifyKeys[keyId];
  else if (keyId === ring.activeKeyId) key = ring.activeKey;
  return typeof key === 'string' && key.length >= 32 ? key : undefined;
}

const reply = z.strictObject({
  v: z.literal(2), conversationRef: hex, turnRef: hex, phase: z.enum(['running', 'sealed']),
  status: z.enum(['working', 'done', 'blocked', 'waiting_approval', 'deploying']), time: z.iso.datetime(),
  keyId: keyIdSchema.optional(),
});
const mac = (key: string, raw: string) => createHmac('sha256', key).update('detent:reply:v2\n' + raw).digest('hex');

export function signedReply(body: string | readonly OutboundPart[], fields: z.input<typeof reply>, key: string,
  secrets: string[] = [], roots: string[] = [], options?: ProseOptions) {
  const parts = typeof body === 'string' ? [part('prose', markdown(body, roots, options))] : body;
  const raw = assemble(parts, [key, ...secrets]);
  if (key.length < 32 || parts.some(p => p.kind === 'protocol') ||
      typeof body === 'string' && [key, ...secrets].some(s => s && body.includes(s))) throw Error('UNSAFE_REPLY');
  const meta = reply.parse(fields);
  if (meta.keyId && [key, ...secrets].some(s => s && meta.keyId!.includes(s))) throw Error('UNSAFE_REPLY');
  const signature = mac(key, raw + '\n' + JSON.stringify(meta));
  return [...parts, part('protocol', '\n\n<!-- detent:reply ' + JSON.stringify({ ...meta, mac: signature }) + ' -->')];
}

export function verifyReply(body: string, keyOrRing: VerificationKey) {
  const offset = body.lastIndexOf('\n\n<!-- detent:reply ');
  if (offset < 0 || !body.endsWith(' -->')) return;
  try {
    const raw = body.slice(offset + '\n\n<!-- detent:reply '.length, -4);
    const { mac: signature, ...meta } = reply.extend({ mac: hex }).parse(JSON.parse(raw));
    const key = verificationKey(keyOrRing, meta.keyId);
    if (!key || JSON.stringify({ ...meta, mac: signature }) !== raw) return;
    const expected = mac(key, body.slice(0, offset) + '\n' + JSON.stringify(meta));
    if (timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return meta;
  } catch { return; }
}

export const OVERVIEW_MARKER = '<!-- detent:overview:v2 -->';
const overviewLimit = 128 * 1024;
const summary = z.string().max(1024).refine(s => s.isWellFormed() && !/[\x00-\x1f\x7f]/.test(s) &&
  redactOutbound(s, [], true) === s);
const delivery = z.strictObject({
  unitId: z.string().regex(/^(?!chat-)[\w.-]{1,128}$/), unitKind: z.literal('delivery'),
  source: z.enum(['receipt', 'approval', 'execution']), status: reply.shape.status,
  audience: z.enum(['public', 'internal', 'confidential', 'restricted']),
  threadRef: hex, digest: hex, updatedAt: z.iso.datetime(),
  title: summary.optional(), impactSummary: summary.optional(),
  notifications: z.array(z.enum(['accepted', 'decision', 'exception', 'completed'])).max(4)
    .refine(items => new Set(items).size === items.length).optional(),
});
const sequence = z.int().nonnegative();
const overviewUnit = delivery.extend({ sequence });
const unitComment = z.strictObject({ v: z.literal(2), unit: delivery, sequence });
const manifestComment = z.strictObject({ v: z.literal(2), keyId: keyIdSchema, mac: hex });
export type OverviewUnit = z.infer<typeof overviewUnit>;
export type OverviewManifest = z.infer<typeof manifestComment>;

function encodeOverviewCommentJson(value: unknown) {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('--', '\\u002d\\u002d');
}

function overviewMac(key: string, keyId: string, payload: string) {
  return createHmac('sha256', key).update('detent:overview:v2\n' + keyId + '\n' + payload).digest('hex');
}

function comment(kind: 'unit' | 'manifest', value: unknown) {
  return '<!-- detent:' + kind + ' ' + encodeOverviewCommentJson(value) + ' -->';
}

export function renderOverviewSnapshot(visibleBody: string | readonly OutboundPart[], units: readonly OverviewUnit[],
  { key, keyId, secrets = [] }: { key: string; keyId: string; secrets?: readonly string[] }) {
  if (typeof key !== 'string' || key.length < 32 || !keyIdSchema.safeParse(keyId).success || !units.length)
    throw Error('INVALID_OVERVIEW');
  const hidden = [key, ...secrets].filter(Boolean);
  const unsafe = (value: string) => hidden.some(secret => value.includes(secret));
  if (unsafe(keyId) || typeof visibleBody === 'string' &&
      (unsafe(visibleBody) || !visibleBody.isWellFormed() || Buffer.byteLength(visibleBody) > overviewLimit))
    throw Error('UNSAFE_OVERVIEW');
  const body = typeof visibleBody === 'string' ? markdown(visibleBody, [], undefined, overviewLimit) : assemble(visibleBody, hidden);
  if (unsafe(body) || body.includes('<!--') || !body.isWellFormed()) throw Error('UNSAFE_OVERVIEW');
  const ids = new Set<string>();
  const lines = [OVERVIEW_MARKER, body];
  for (const item of units) {
    const { sequence, ...unit } = overviewUnit.parse(item);
    if (ids.has(unit.unitId) || Object.values(unit).some(v => typeof v === 'string' && unsafe(v)))
      throw Error('INVALID_OVERVIEW_UNIT');
    ids.add(unit.unitId);
    lines.push(comment('unit', { v: 2, unit, sequence }));
  }
  const payload = lines.join('\n');
  const manifest = { v: 2, keyId, mac: overviewMac(key, keyId, payload) };
  const snapshot = payload + '\n' + comment('manifest', manifest);
  if (Buffer.byteLength(snapshot) > overviewLimit || unsafe(snapshot)) throw Error('UNSAFE_OVERVIEW');
  return snapshot;
}

function parseComment<T>(line: string, kind: 'unit' | 'manifest', schema: z.ZodType<T>): T {
  const prefix = '<!-- detent:' + kind + ' ';
  if (!line.startsWith(prefix) || !line.endsWith(' -->')) throw Error('INVALID_COMMENT');
  const value = schema.parse(JSON.parse(line.slice(prefix.length, -4)));
  if (comment(kind, value) !== line) throw Error('NON_CANONICAL_COMMENT');
  return value;
}

export function verifyOverviewSnapshot(body: string, keyOrRing: VerificationKey):
  { units: OverviewUnit[]; manifest: OverviewManifest } | undefined {
  try {
    if (Buffer.byteLength(body) > overviewLimit || !body.isWellFormed() || !body.startsWith(OVERVIEW_MARKER + '\n')) return;
    const end = body.lastIndexOf('\n');
    const manifest = parseComment(body.slice(end + 1), 'manifest', manifestComment);
    const payload = body.slice(0, end);
    const key = verificationKey(keyOrRing, manifest.keyId);
    if (!key || !timingSafeEqual(Buffer.from(manifest.mac), Buffer.from(overviewMac(key, manifest.keyId, payload)))) return;
    const start = payload.indexOf('<!--', OVERVIEW_MARKER.length);
    if (start < OVERVIEW_MARKER.length + 2 || payload[start - 1] !== '\n') return;
    const units: OverviewUnit[] = [];
    const ids = new Set<string>();
    for (const line of payload.slice(start).split('\n')) {
      const { unit, sequence } = parseComment(line, 'unit', unitComment);
      if (ids.has(unit.unitId)) return;
      ids.add(unit.unitId);
      units.push({ ...unit, sequence });
    }
    return { units, manifest };
  } catch { return; }
}

export const outbound = {
  details(summary: string, inner: readonly OutboundPart[]): OutboundPart[] {
    const parts = [...inner];
    if (!parts.length || parts.some(item => !issued.has(item) || item.kind === 'protocol')) throw Error('UNTRUSTED_PART');
    const safeSummary = proseLine(plain(redactOutbound(summary))).replace(/[\r\n`]/g, ' ').trim().slice(0, 120) || '详情';
    return [part('trusted-layout', '\n\n<details>\n<summary>' + safeSummary + '</summary>\n\n'), ...parts,
      part('trusted-layout', '\n\n</details>')];
  },
  evidence(value: string, key: string) {
    const digest = createHmac('sha256', key).update('detent:card:v2\n' + value).digest('hex');
    const signature = createHmac('sha256', key).update(digest).digest('hex');
    return [part('trusted-layout', '\n\n<details>\n<summary>核对摘要与签名</summary>\n\n```text\n'),
      ...outbound.audit(digest, signature, key), part('trusted-layout', '\n```\n\n</details>')];
  },
  prose: (raw: string, roots: readonly string[] = [], options?: ProseOptions) => part('prose', markdown(raw, roots, options), 'model-prose'),
  verifiedField: (raw: string, allowTechnicalIdentifiers = true) => {
    const cleaned = raw.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim();
    const safe = allowTechnicalIdentifiers && /^[a-zA-Z0-9._:/@-]{1,128}$/.test(cleaned)
      ? proseLine(cleaned.replaceAll('@', '＠'))
      : proseLine(plain(cleaned)).slice(0, 128);
    return part('cell', safe, 'verified-field');
  },
  cell: (raw: string) => part('cell', proseLine(plain(markdown(raw, []).replace(/[\r\n|`]/g, ' '))).slice(0, 128), 'model-prose'),
  layout: (value: string) => part('trusted-layout', z.enum(['\n', '\n\n', ' | ', '\n---\n']).parse(value), 'trusted-control'),
  audit(digest: string, signature: string, key: string) {
    const expected = createHmac('sha256', key).update(hex.parse(digest)).digest('hex');
    if (key.length < 32 || !timingSafeEqual(Buffer.from(hex.parse(signature)), Buffer.from(expected))) throw Error('INVALID_SIGNATURE');
    return [part('audit-digest', digest), part('trusted-layout', '\n'), part('audit-signature', signature)];
  },
};

export function signPreassembled(text: string, key: string): string {
  if (key.length < 32) throw Error('INVALID_SIGNATURE');
  return createHmac('sha256', key).update('detent:outbox:v2\n' + text).digest('hex');
}

export function verifyPreassembled(text: string, mac: string, key: string, secrets: readonly string[] = []): OutboundPart[] {
  if (key.length < 32 || !/^[a-f0-9]{64}$/.test(mac)) throw Error('INVALID_SIGNATURE');
  const expected = signPreassembled(text, key);
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(expected, 'hex'))) throw Error('INVALID_SIGNATURE');
  if (secrets.some(secret => secret && text.includes(secret)) || Buffer.byteLength(text) > 131072) throw Error('UNSAFE_REPLY');
  return [part('trusted-layout', text, 'trusted-control')];
}

export function assemble(input: string | readonly OutboundPart[], secrets: readonly string[] = []) {
  if (typeof input === 'string') {
    if (secrets.some(secret => secret && input.includes(secret))) throw Error('UNSAFE_REPLY');
    const clean = markdown(input, []);
    if (secrets.some(secret => secret && clean.includes(secret))) throw Error('UNSAFE_REPLY');
    const endings = input.match(/\r?\n/g) ?? [];
    let index = 0;
    return clean.replace(/\n/g, () => endings[index++] ?? '\n');
  }
  const result = input.map(item => {
    if (!issued.has(item)) throw Error('UNTRUSTED_PART');
    return item.value;
  }).join('');
  if (secrets.some(secret => secret && result.includes(secret)) || Buffer.byteLength(result) > 131072) throw Error('UNSAFE_REPLY');
  return result;
}
