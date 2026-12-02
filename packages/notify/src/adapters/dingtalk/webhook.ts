import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { NotifyCardIR } from '../../card-ir.js';
import type { NotifyChannelConfig } from '../../config.js';
import type { DeliveryTarget } from '../types.js';
import { renderMarkdown } from './cards.js';
import { httpsWebhook, postWebhook } from './client.js';

const settings = z.object({ webhook_url: z.string().min(1), secret: z.string().min(1).optional() });

export class DingTalkWebhookAdapter {
  readonly interactive = false;
  private readonly config: z.infer<typeof settings>;

  constructor(config: NotifyChannelConfig) {
    this.config = settings.parse(config);
    httpsWebhook(this.config.webhook_url);
  }

  async send(target: DeliveryTarget, card: NotifyCardIR, deliveryId: string) {
    if (target.kind !== 'group') throw Error('群 Webhook 仅支持群聊投递');
    const { webhook_url, secret } = this.config;
    const url = httpsWebhook(webhook_url);
    if (secret) {
      const timestamp = String(Date.now());
      const sign = createHmac('sha256', secret).update(timestamp + '\n' + secret).digest('base64');
      url.searchParams.set('timestamp', timestamp);
      url.searchParams.set('sign', sign);
    }
    await postWebhook(url, { msgtype: 'markdown', markdown: { title: card.title, text: renderMarkdown(card) } },
      secret ? [webhook_url, secret] : [webhook_url]);
    return { externalMessageId: deliveryId };
  }
}
