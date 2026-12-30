import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { redactSecretsOnly } from './redact.ts';

export interface ProseOptions { allowLocalRefs?: boolean }
export type OutboundPart = Readonly<{
  kind: 'prose' | 'cell' | 'trusted-layout' | 'audit-digest' | 'audit-signature' | 'protocol';
  value: string;
  provenance?: 'trusted-control' | 'verified-field' | 'model-prose';
}>;
export type VerificationKey = string | {
  activeKey: string;
  activeKeyId?: string;
  verifyKeys?: Readonly<Record<string, string>>;
};

const issued = new WeakSet<object>();
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const keyIdSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/);
const statusSchema = z.enum(['working', 'done', 'blocked', 'waiting_approval', 'deploying']);
const replySchema = z.strictObject({
  v: z.literal(2), conversationRef: hex, turnRef: hex, phase: z.enum(['running', 'sealed']),
  status: statusSchema, time: z.iso.datetime(), keyId: keyIdSchema.optional(),
});

function part(kind: OutboundPart['kind'], value: string, provenance?: OutboundPart['provenance']): OutboundPart {
  const result = Object.freeze({ kind, value, ...(provenance ? { provenance } : {}) });
  issued.add(result);
  return result;
}

function verificationKey(ring: VerificationKey, keyId?: string): string | undefined {
  const key = typeof ring === 'string' ? ring
    : keyId === undefined ? ring.activeKey
    : ring.verifyKeys && Object.hasOwn(ring.verifyKeys, keyId) ? ring.verifyKeys[keyId]
    : keyId === ring.activeKeyId ? ring.activeKey : undefined;
  return typeof key === 'string' && key.length >= 32 ? key : undefined;
}

function escapeQuickActions(text: string): string {
  let fence: { char: '`' | '~'; len: number } | undefined;
  return text.split('\n').map(line => {
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = undefined;
      return line;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      fence = { char: open[1][0] as '`' | '~', len: open[1].length };
      return line;
    }
    return line.replace(/^([ \t]*)\//, '$1&#47;');
  }).join('\n');
}

function markdown(raw: string, secrets: readonly string[] = [], maxBytes = 65536): string {
  const normalized = escapeQuickActions(redactSecretsOnly(raw.replace(/\r\n?/g, '\n'), secrets));
  if (Buffer.byteLength(normalized) <= maxBytes) return normalized;
  const suffix = '\n…（内容已裁剪）';
  return Buffer.from(normalized).subarray(0, maxBytes - Buffer.byteLength(suffix) - 1).toString().replace(/$/, '') + suffix;
}

const replyMac = (key: string, raw: string) => createHmac('sha256', key).update('detent:reply:v2\n' + raw).digest('hex');

export function signedReply(body: string | readonly OutboundPart[], fields: z.input<typeof replySchema>, key: string,
  secrets: string[] = [], _roots: string[] = [], _options?: ProseOptions): OutboundPart[] {
  const hidden = [key, ...secrets].filter(Boolean);
  const parts = typeof body === 'string' ? [part('prose', markdown(body, hidden))] : body;
  const raw = assemble(parts, hidden);
  if (key.length < 32 || parts.some(p => p.kind === 'protocol') ||
      typeof body === 'string' && hidden.some(s => body.includes(s))) throw Error('UNSAFE_REPLY');
  const meta = replySchema.parse(fields);
  if (meta.keyId && hidden.some(s => meta.keyId!.includes(s))) throw Error('UNSAFE_REPLY');
  const mac = replyMac(key, raw + '\n' + JSON.stringify(meta));
  return [...parts, part('protocol', '\n\n<!-- detent:reply ' + JSON.stringify({ ...meta, mac }) + ' -->')];
}

export function verifyReply(body: string, keyOrRing: VerificationKey) {
  const offset = body.lastIndexOf('\n\n<!-- detent:reply ');
  if (offset < 0 || !body.endsWith(' -->')) return;
  try {
    const raw = body.slice(offset + '\n\n<!-- detent:reply '.length, -4);
    const { mac, ...meta } = replySchema.extend({ mac: hex }).parse(JSON.parse(raw));
    const key = verificationKey(keyOrRing, meta.keyId);
    if (!key || JSON.stringify({ ...meta, mac }) !== raw) return;
    const expected = replyMac(key, body.slice(0, offset) + '\n' + JSON.stringify(meta));
    if (timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return meta;
  } catch { return; }
}

export const OVERVIEW_MARKER = '<!-- detent:overview:v2 -->';
const overviewLimit = 128 * 1024;
const summarySchema = z.string().max(1024).refine(s => s.isWellFormed() && !/[\x00-\x1f\x7f]/.test(s) && redactSecretsOnly(s) === s);
const deliverySchema = z.strictObject({
  unitId: z.string().regex(/^(?!chat-)[\w.-]{1,128}$/), unitKind: z.literal('delivery'),
  source: z.enum(['receipt', 'approval', 'execution']), status: statusSchema,
  audience: z.enum(['public', 'internal', 'confidential', 'restricted']),
  threadRef: hex, digest: hex, updatedAt: z.iso.datetime(),
  title: summarySchema.optional(), impactSummary: summarySchema.optional(),
  notifications: z.array(z.enum(['accepted', 'decision', 'exception', 'completed'])).max(4)
    .refine(items => new Set(items).size === items.length).optional(),
});
const overviewUnit = deliverySchema.extend({ sequence: z.int().nonnegative() });
const unitComment = z.strictObject({ v: z.literal(2), unit: deliverySchema, sequence: z.int().nonnegative() });
const manifestComment = z.strictObject({ v: z.literal(2), keyId: keyIdSchema, mac: hex });
export type OverviewUnit = z.infer<typeof overviewUnit>;
export type OverviewManifest = z.infer<typeof manifestComment>;

const encodeCommentJson = (v: unknown) => JSON.stringify(v).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('--', '\\u002d\\u002d');
const overviewMac = (key: string, keyId: string, payload: string) =>
  createHmac('sha256', key).update('detent:overview:v2\n' + keyId + '\n' + payload).digest('hex');
const comment = (kind: 'unit' | 'manifest', value: unknown) => '<!-- detent:' + kind + ' ' + encodeCommentJson(value) + ' -->';

export function renderOverviewSnapshot(visibleBody: string | readonly OutboundPart[], units: readonly OverviewUnit[],
  { key, keyId, secrets = [] }: { key: string; keyId: string; secrets?: readonly string[] }): string {
  if (typeof key !== 'string' || key.length < 32 || !keyIdSchema.safeParse(keyId).success || !units.length) throw Error('INVALID_OVERVIEW');
  const hidden = [key, ...secrets].filter(Boolean);
  const unsafe = (v: string) => hidden.some(s => v.includes(s));
  if (unsafe(keyId) || typeof visibleBody === 'string' && (unsafe(visibleBody) || !visibleBody.isWellFormed() || Buffer.byteLength(visibleBody) > overviewLimit))
    throw Error('UNSAFE_OVERVIEW');
  const body = typeof visibleBody === 'string' ? markdown(visibleBody, hidden, overviewLimit) : assemble(visibleBody, hidden);
  if (unsafe(body) || body.includes('<!--') || !body.isWellFormed()) throw Error('UNSAFE_OVERVIEW');
  const ids = new Set<string>(), lines = [OVERVIEW_MARKER, body];
  for (const item of units) {
    const { sequence, ...unit } = overviewUnit.parse(item);
    if (ids.has(unit.unitId) || Object.values(unit).some(v => typeof v === 'string' && unsafe(v))) throw Error('INVALID_OVERVIEW_UNIT');
    ids.add(unit.unitId);
    lines.push(comment('unit', { v: 2, unit, sequence }));
  }
  const payload = lines.join('\n');
  const snapshot = payload + '\n' + comment('manifest', { v: 2, keyId, mac: overviewMac(key, keyId, payload) });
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
    const payload = body.slice(0, end), key = verificationKey(keyOrRing, manifest.keyId);
    if (!key || !timingSafeEqual(Buffer.from(manifest.mac), Buffer.from(overviewMac(key, manifest.keyId, payload)))) return;
    const start = payload.indexOf('<!--', OVERVIEW_MARKER.length);
    if (start < OVERVIEW_MARKER.length + 2 || payload[start - 1] !== '\n') return;
    const units: OverviewUnit[] = [], ids = new Set<string>();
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
    const safeSummary = redactSecretsOnly(summary).replace(/<\/?[a-z][^<>\n]*>/gi, '').replace(/[\r\n`<>]/g, ' ').trim().slice(0, 120) || '详情';
    return [part('trusted-layout', '\n\n<details>\n<summary>' + safeSummary + '</summary>\n\n'), ...parts,
      part('trusted-layout', '\n\n</details>')];
  },
  evidence(value: string, key: string): OutboundPart[] {
    const digest = createHmac('sha256', key).update('detent:card:v2\n' + value).digest('hex');
    const signature = createHmac('sha256', key).update(digest).digest('hex');
    return [part('trusted-layout', '\n\n<details>\n<summary>核对摘要与签名</summary>\n\n```text\n'),
      ...outbound.audit(digest, signature, key), part('trusted-layout', '\n```\n\n</details>')];
  },
  prose: (raw: string, _roots: readonly string[] = [], _options?: ProseOptions) => part('prose', markdown(raw), 'model-prose'),
  verifiedField: (raw: string) => part('cell', redactSecretsOnly(raw).replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 128), 'verified-field'),
  cell: (raw: string) => part('cell', markdown(raw).replace(/[\r\n|`]/g, ' ').slice(0, 128), 'model-prose'),
  layout: (value: string) => part('trusted-layout', z.enum(['\n', '\n\n', ' | ', '\n---\n']).parse(value), 'trusted-control'),
  audit(digest: string, signature: string, key: string): OutboundPart[] {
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
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(signPreassembled(text, key), 'hex'))) throw Error('INVALID_SIGNATURE');
  if (secrets.some(s => s && text.includes(s)) || Buffer.byteLength(text) > overviewLimit) throw Error('UNSAFE_REPLY');
  return [part('trusted-layout', text, 'trusted-control')];
}

export function assemble(input: string | readonly OutboundPart[], secrets: readonly string[] = []): string {
  if (typeof input === 'string') {
    if (secrets.some(s => s && input.includes(s))) throw Error('UNSAFE_REPLY');
    const clean = markdown(input, secrets);
    if (secrets.some(s => s && clean.includes(s))) throw Error('UNSAFE_REPLY');
    const endings = input.match(/\r?\n/g) ?? [];
    let index = 0;
    return clean.replace(/\n/g, () => endings[index++] ?? '\n');
  }
  const result = input.map(item => {
    if (!issued.has(item)) throw Error('UNTRUSTED_PART');
    return item.value;
  }).join('');
  if (secrets.some(s => s && result.includes(s)) || Buffer.byteLength(result) > overviewLimit) throw Error('UNSAFE_REPLY');
  return result;
}
