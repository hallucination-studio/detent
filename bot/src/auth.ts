import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const eventKind = z.enum([
  'issue_comment',
  'approval_event',
  'pipeline_event',
  'rollback_alert',
  'verification_result',
  'rules_published',
]);
export const binding = z.strictObject({
  projectId: z.int().positive(),
  issueIid: z.int().positive(),
  speakerId: z.int().nonnegative(),
  speakerUsername: z.string().min(1),
  triggerEventId: z.string().min(1),
  eventKind,
});
export type Binding = z.infer<typeof binding>;
export type Turn = Binding & { exp: number };
export type Job = { actor: Binding; event: Record<string, unknown>; noteId?: number };

export function equalSecret(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
const header = encode({ alg: 'HS256', typ: 'JWT' });

export function signTurn(actor: Binding, key: string, now = Date.now(), ttl = 900): string {
  if (!key || ttl <= 0 || ttl > 900) throw new Error('invalid turn configuration');
  const payload = encode({ ...binding.parse(actor), exp: Math.floor(now / 1000) + ttl });
  const body = `${header}.${payload}`;
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export function verifyTurn(authorization: string | undefined, key: string, now = Date.now()): Turn {
  const match = authorization?.match(/^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  if (
    !key ||
    !match ||
    match[1] !== header ||
    !equalSecret(match[3], createHmac('sha256', key).update(`${match[1]}.${match[2]}`).digest('base64url'))
  )
    throw new Error('access_denied');
  const actor = binding
    .extend({ exp: z.int() })
    .parse(JSON.parse(Buffer.from(match[2], 'base64url').toString()));
  if (actor.exp <= Math.floor(now / 1000)) throw new Error('access_denied');
  return actor;
}

export function verifyCallback(body: Buffer, signature: string | undefined, key: string): boolean {
  return !!key && equalSecret(signature, createHmac('sha256', key).update(body).digest('hex'));
}
