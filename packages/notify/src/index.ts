import { NotifyHub, type NotifyOptions } from './hub.js';

import { DingTalkAdapter } from './adapters/dingtalk/adapter.js';
import { DingTalkWebhookAdapter } from './adapters/dingtalk/webhook.js';

export function createNotifyExtension(options: NotifyOptions = {}) {
  return new NotifyHub({ ...options, adapters: {
    dingtalk: (config, inbox) => new DingTalkAdapter(config, inbox),
    'dingtalk-webhook': config => new DingTalkWebhookAdapter(config),
    ...options.adapters,
  } });
}

export { NotifyHub, type NotifyOptions } from './hub.js';
export { NotifyRouter } from './router.js';
export { parseNotifyConfig, type NotifyCategory, type NotifyConfig, type NotifyChannelConfig } from './config.js';
export { resolveNotifyCard, toNotifyCard, type NotifyCardIR } from './card-ir.js';
export { MySqlNotifyDeliveryStore, type NotifyDeliveryStore, type SavedDelivery, type DeliveryRef } from './store.js';
export type { DeliveryTarget, DeliveryReceipt, ExternalActorIds, InboundAction, ActionAck, NotifyChannelAdapter, NotifyAdapterFactory } from './adapters/types.js';
