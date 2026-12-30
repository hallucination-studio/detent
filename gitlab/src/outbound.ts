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

const assembledLimit = 128 * 1024;
const issued = new WeakSet<object>();
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const keyIdSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/);
const statusSchema = z.enum(['working', 'done', 'blocked', 'waiting_approval', 'deploying']);
const replySchema = z.strictObject({
  v: z.literal(2), conversationRef: hex, turnRef: hex, phase: z.enum(['running', 'sealed']),
  proposalId: z.string().regex(/^[a-f0-9]{32}$/).optional(), sourceNoteId: z.int().positive().optional(),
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

export function escapeQuickActions(text: string): string {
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

export function markdown(raw: string, secrets: readonly string[] = []): string {
  const maxBytes = 65536;
  const normalized = escapeQuickActions(redactSecretsOnly(raw.replace(/\r\n?/g, '\n'), secrets));
  if (Buffer.byteLength(normalized) <= maxBytes) return normalized;
  const suffix = '\n…（内容已裁剪）';
  const bytes = Buffer.from(normalized);
  let end = maxBytes - Buffer.byteLength(suffix);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + suffix;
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

function signPreassembled(text: string, key: string): string {
  if (key.length < 32) throw Error('INVALID_SIGNATURE');
  return createHmac('sha256', key).update('detent:outbox:v2\n' + text).digest('hex');
}

function verifyPreassembled(text: string, mac: string, key: string, secrets: readonly string[] = []): OutboundPart[] {
  if (key.length < 32 || !/^[a-f0-9]{64}$/.test(mac)) throw Error('INVALID_SIGNATURE');
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(signPreassembled(text, key), 'hex'))) throw Error('INVALID_SIGNATURE');
  if (secrets.some(s => s && text.includes(s)) || Buffer.byteLength(text) > assembledLimit) throw Error('UNSAFE_REPLY');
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
  if (secrets.some(s => s && result.includes(s)) || Buffer.byteLength(result) > assembledLimit) throw Error('UNSAFE_REPLY');
  return result;
}
