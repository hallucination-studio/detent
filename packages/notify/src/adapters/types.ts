import type { InteractionAction } from '@detent/core';
import type { NotifyCardIR } from '../card-ir.js';
import type { NotifyChannelConfig } from '../config.js';

export interface DeliveryTarget {
  channelInstance: string;
  channelType: string;
  kind: 'dm' | 'group';
  externalTarget: string;
  recipientUserId?: string;
}
export interface DeliveryReceipt {
  externalMessageId: string;
  /** Conversation address returned by the platform when sending to a user opens a DM. */
  externalTarget?: string;
}
export type ExternalActorIds = Readonly<Record<string, string>>;

export interface InboundAction extends Pick<InteractionAction, 'ticket' | 'action' | 'comment'> {
  externalActorIds: ExternalActorIds;
}
export interface ActionAck {
  ok: boolean;
  message: string;
}
type UpdateCard = (target: DeliveryTarget, receipt: DeliveryReceipt, card: NotifyCardIR) => Promise<void>;
export type NotifyChannelAdapter = {
  /** Use the stable delivery ID for platform idempotency when supported. */
  send(target: DeliveryTarget, card: NotifyCardIR, deliveryId: string): Promise<DeliveryReceipt>;
  start?(): Promise<void>;
  stop?(): Promise<void>;
} & ({ interactive: true; update: UpdateCard } | { interactive: false; update?: UpdateCard });
export type NotifyAdapterFactory = (config: NotifyChannelConfig, inbound: {
  onAction(action: InboundAction): Promise<ActionAck>;
  whoami(ids: ExternalActorIds): Promise<ActionAck>;
}) => NotifyChannelAdapter;
