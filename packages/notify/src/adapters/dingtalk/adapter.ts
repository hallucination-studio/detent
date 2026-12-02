import { z } from 'zod';
import type { NotifyCardIR } from '../../card-ir.js';
import type { NotifyChannelConfig } from '../../config.js';
import type { DeliveryReceipt, DeliveryTarget, NotifyAdapterFactory } from '../types.js';
import { cardParamMap } from './cards.js';
import { DingTalkClient } from './client.js';
import { DingTalkStream } from './stream.js';

const required = z.string().min(1);
const settings = z.object({ client_id: required, client_secret: required, card_template_id: required });

export class DingTalkAdapter {
  readonly interactive = true;
  private readonly client: DingTalkClient;
  private readonly templateId: string;
  private readonly stream: DingTalkStream;

  constructor(config: NotifyChannelConfig, inbox: Parameters<NotifyAdapterFactory>[1],
    socketFactory?: ConstructorParameters<typeof DingTalkStream>[2]) {
    const { client_id, client_secret, card_template_id } = settings.parse(config);
    this.templateId = card_template_id;
    this.client = new DingTalkClient(client_id, client_secret);
    this.stream = new DingTalkStream(this.client, inbox, socketFactory);
  }

  async start() { this.stream.start(); }
  stop() { return this.stream.stop(); }

  async send(target: DeliveryTarget, card: NotifyCardIR, deliveryId: string) {
    const externalMessageId = await this.client.createAndDeliverCard(this.templateId, target, deliveryId, cardParamMap(card));
    return { externalMessageId };
  }

  update(_target: DeliveryTarget, receipt: DeliveryReceipt, card: NotifyCardIR) {
    return this.client.updateCard(receipt.externalMessageId, cardParamMap(card));
  }
}
