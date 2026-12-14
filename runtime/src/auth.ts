import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { classificationSchema } from '../../effects/src/index.js';

export const TURN_TTL_SECONDS = { 'hot-chat': 120, lab: 1800 } as const;

export function defaultTurnExp(mode: 'hot-chat' | 'lab', nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000) + TURN_TTL_SECONDS[mode];
}

const id = z.string().trim().min(1).max(256);
export const TurnBinding = z.strictObject({
  projectId: z.int().positive(), issueIid: z.int().positive(), unitId: id, trustDomain: id,
  speakerId: z.int().positive(), speakerUsername: id, audienceLevel: classificationSchema,
  triggerEventId: id, eventKind: id,
  exp: z.int().positive().max(9_999_999_999), // Unix seconds
});
export type TurnBinding = z.infer<typeof TurnBinding>;
export type TurnSecret = string | Uint8Array;

function mac(payload: string, secret: TurnSecret) {
  if (!secret.length) throw Error('MISSING_TURN_SECRET');
  return createHmac('sha256', secret).update('detent-turn-v1.' + payload).digest('base64url');
}

export function signTurnToken(binding: TurnBinding, secret: TurnSecret) {
  const payload = Buffer.from(JSON.stringify(TurnBinding.parse(binding))).toString('base64url');
  return payload + '.' + mac(payload, secret);
}

export function verifyTurnToken(token: string, secret: TurnSecret, nowMs = Date.now()): TurnBinding {
  const parts = token.length <= 8192 && /^([\w-]+)\.([\w-]{43})$/.exec(token);
  if (!parts || !timingSafeEqual(Buffer.from(parts[2]), Buffer.from(mac(parts[1], secret))))
    throw Error('INVALID_TURN_TOKEN');
  let binding: TurnBinding;
  try {
    binding = TurnBinding.parse(JSON.parse(Buffer.from(parts[1], 'base64url').toString()));
  } catch { throw Error('INVALID_TURN_TOKEN'); }
  if (!Number.isFinite(nowMs) || binding.exp * 1000 <= nowMs) throw Error('EXPIRED_TURN_TOKEN');
  return binding;
}
