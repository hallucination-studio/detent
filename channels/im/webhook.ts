import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { isPermittedServiceOrigin, lookupReply, parseShortCodeReply, redactOutbound, rejectReply } from '../../gitlab/src/index.ts';
import type { HubRepository } from '../../executor/hub.ts';
import { classification, visible } from '../../executor/connectors/types.ts';
import { equal } from '../../executor/server.ts';
import { defaultShouldTrigger, type ImChannelAdapter, type InboundImMessage, type OutboundImMessage } from './adapter.ts';

const levels = ['public', 'internal', 'confidential', 'restricted'] as const;
const levelRank = (l: typeof levels[number]) => levels.indexOf(l);

export const inboundImSchema = z.strictObject({
  channel: z.string().min(1).max(32).default('im'),
  workspaceId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
  senderId: z.string().min(1).max(256),
  text: z.string().max(65536),
  mentionedBot: z.boolean().default(false),
  approvalSignature: z.string().regex(/^sha256=[a-f0-9]{64}$/).optional(),
  audiencePolicyId: z.string().min(1).max(80).optional(),
  audience: classification.default('internal'),
  internal: z.boolean().default(false),
  timestamp: z.string().min(1).max(64),
});

export function imShortCode(msg: z.infer<typeof inboundImSchema>) {
  const approve = parseShortCodeReply(msg.text), reject = rejectReply(msg.text);
  const changeId = approve ?? reject ?? lookupReply(msg.text);
  if (!changeId) return;
  // The ordinary message key alone must never confer human approval authority.
  if (!msg.approvalSignature) throw Error('UNVERIFIED_DECISION');
  return {
    interactionId: msg.messageId, changeId, approverId: msg.senderId,
    decision: approve ? 'approve' : reject ? 'reject' : 'inspect',
    timestamp: msg.timestamp, workspaceId: msg.workspaceId, signature: msg.approvalSignature,
  } as const;
}

export function imWorkspaceAllowed(hub: Pick<HubRepository, 'hubProjects' | 'hubAudiences'> | undefined,
  workspaceId: string, audience: InboundImMessage['audience'], hostPolicy?: string, messagePolicy?: string) {
  const projects = hub?.hubProjects.filter(p => p.id === workspaceId ||
    Object.values(p.repositories).some(repo => String(repo.projectId) === workspaceId)) ?? [];
  if ((hub?.hubProjects.length || hub?.hubAudiences.length) && projects.length !== 1) return false;
  const project = projects[0];
  for (const id of [hostPolicy, project?.metadata?.audiencePolicyId, messagePolicy]) {
    if (id === undefined) continue;
    const policy = hub?.hubAudiences.find(item => item.id === id);
    if (!policy || !visible(audience, policy.level) ||
        policy.maxClassification && !visible(audience, policy.maxClassification) ||
        policy.allowedProjects?.length && !policy.allowedProjects.includes(project.id)) return false;
  }
  return true;
}

export interface WebhookImAdapterOptions {
  readonly channel?: string;
  readonly outboundUrl: string;
  readonly signingSecret: string;
  readonly accessCheckUrl?: string;
  readonly allowedWorkspaces?: readonly string[];
  readonly allowedSenders?: readonly string[];
  readonly maxAudience?: typeof levels[number];
  readonly secrets?: readonly string[];
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

/**
 * Signed HTTP Webhook implementation of `ImChannelAdapter`.
 * Works with any chat platform gateway speaking JSON over HTTPS with HMAC-SHA256 signatures.
 */
export class WebhookImAdapter implements ImChannelAdapter {
  readonly channel: string;
  readonly #options: WebhookImAdapterOptions;
  readonly #send: typeof fetch;

  constructor(options: WebhookImAdapterOptions) {
    if (!isPermittedServiceOrigin(options.outboundUrl)) throw Error('INVALID_IM_OUTBOUND_URL');
    if (options.accessCheckUrl && !isPermittedServiceOrigin(options.accessCheckUrl)) {
      throw Error('INVALID_IM_ACCESS_CHECK_URL');
    }
    if (!options.signingSecret || options.signingSecret.length < 32) throw Error('INVALID_IM_SIGNING_SECRET');
    this.channel = options.channel?.trim() || 'im';
    this.#options = { ...options };
    this.#send = options.fetch ?? fetch;
  }

  signBody(rawBody: string | Buffer): string {
    return 'sha256=' + createHmac('sha256', this.#options.signingSecret).update(rawBody).digest('hex');
  }

  verifyInboundSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!signatureHeader) return false;
    return equal(this.signBody(rawBody), signatureHeader.trim());
  }

  async sendMessage(msg: OutboundImMessage): Promise<{ externalMessageId: string }> {
    const secrets = [this.#options.signingSecret, ...(this.#options.secrets ?? [])];
    const safeBody = redactOutbound(msg.body, secrets, true);
    const payload = JSON.stringify({
      channel: this.channel,
      dedupKey: msg.dedupKey,
      workspaceId: msg.workspaceId,
      threadId: msg.threadId,
      body: safeBody,
      ...(msg.replyToMessageId ? { replyToMessageId: msg.replyToMessageId } : {}),
      ...(msg.updateMessageId ? { updateMessageId: msg.updateMessageId } : {}),
    });
    const res = await this.#send(this.#options.outboundUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
      headers: {
        'content-type': 'application/json',
        'x-detent-dedup-key': msg.dedupKey,
        'x-detent-signature': this.signBody(payload),
      },
      body: payload,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Error('IM_SEND_FAILED_' + res.status);
    }
    const data = await res.json().catch(() => ({})) as { externalMessageId?: unknown; messageId?: unknown; id?: unknown };
    const externalMessageId = String(data.externalMessageId ?? data.messageId ?? data.id ?? msg.dedupKey);
    return { externalMessageId };
  }

  async verifySenderAccess(
    workspaceId: string,
    senderId: string,
    audience: typeof levels[number],
  ): Promise<boolean> {
    if (this.#options.maxAudience && levelRank(audience) > levelRank(this.#options.maxAudience)) return false;
    if (this.#options.allowedWorkspaces?.length && !this.#options.allowedWorkspaces.includes(workspaceId)) return false;
    if (this.#options.allowedSenders?.length && !this.#options.allowedSenders.includes(senderId)) return false;
    if (this.#options.accessCheckUrl) {
      return checkImDirectory(this.#options.accessCheckUrl, this.#options.signingSecret,
        { channel: this.channel, workspaceId, senderId, audience }, this.#send, this.#options.timeoutMs);
    }
    return true;
  }

  shouldTrigger(msg: InboundImMessage, opts: { requireMention: boolean }): boolean {
    return defaultShouldTrigger(msg, opts);
  }
}

export async function checkImDirectory(url: string, secret: string,
  subject: { channel: string; workspaceId: string; senderId: string; audience: string },
  send = fetch, timeoutMs = 5_000): Promise<boolean> {
  if (!isPermittedServiceOrigin(url) || secret.length < 32) return false;
  const payload = JSON.stringify(subject);
  try {
    const res = await send(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        'x-detent-signature': 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex'),
      },
      body: payload,
    });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const data = await res.json() as { allowed?: unknown };
    return data.allowed === true;
  } catch {
    return false;
  }
}
