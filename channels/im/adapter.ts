import type { Classification } from '../../executor/contracts.ts';

/**
 * Thin IM channel adapter contract.
 * Keeps Detent's MySQL control plane as the sole authority for sessions, waits, approvals, and outbox delivery
 * (never delegates session ownership or unguarded file sends to third-party IM frameworks).
 */
export interface InboundImMessage {
  readonly channel: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly text: string;
  readonly mentionedBot: boolean;
  readonly audience: Classification;
  readonly internal: boolean;
  readonly timestamp: string;
}

export interface OutboundImMessage {
  readonly dedupKey: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly body: string;
  readonly replyToMessageId?: string;
  readonly updateMessageId?: string;
}

export interface ImChannelAdapter {
  readonly channel: string;
  sendMessage(msg: OutboundImMessage): Promise<{ externalMessageId: string }>;
  verifySenderAccess(workspaceId: string, senderId: string, audience: Classification): Promise<boolean>;
  shouldTrigger(msg: InboundImMessage, opts: { requireMention: boolean }): boolean;
}

export function defaultShouldTrigger(msg: InboundImMessage, opts: { requireMention: boolean }): boolean {
  if (!msg.text.trim()) return false;
  return !opts.requireMention || msg.mentionedBot;
}
