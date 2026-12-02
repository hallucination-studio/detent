import type { InteractionResolution } from '@detent/core';
import type { DeliveryRef, NotifyCardIR, NotifyDeliveryStore, SavedDelivery } from '@detent/notify';

export class MemoryStore implements NotifyDeliveryStore {
  readonly cards = new Map<string, { delivery: SavedDelivery; active: boolean }>();
  readonly decisions = new Map<string, InteractionResolution>();
  async init() {}
  async save(delivery: SavedDelivery, active: boolean) { this.cards.set(delivery.id + delivery.externalMessageId, { delivery, active }); }
  async deliveredIds(ref: DeliveryRef) {
    return new Set([...this.cards.values()].map(c => c.delivery)
      .filter(d => d.refKind === ref.refKind && d.refKey === ref.refKey).map(d => d.id));
  }
  async active(ref: DeliveryRef) {
    return [...this.cards.values()].filter(c => c.active && c.delivery.refKind === ref.refKind && c.delivery.refKey === ref.refKey).map(c => c.delivery);
  }
  async updated(delivery: SavedDelivery, card: NotifyCardIR) {
    const entry = this.cards.get(delivery.id + delivery.externalMessageId)!;
    entry.active = false;
    entry.delivery = { ...entry.delivery, card };
  }
  async resolve(ref: DeliveryRef, resolution: InteractionResolution) {
    const key = JSON.stringify(ref);
    if (!this.decisions.has(key)) this.decisions.set(key, resolution);
  }
  async resolution(ref: DeliveryRef) { return this.decisions.get(JSON.stringify(ref)); }
}
