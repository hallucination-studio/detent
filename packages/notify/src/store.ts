import { createHash } from 'node:crypto';
import type { InteractionResolution, InteractionTicket } from '@detent/core';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { DeliveryTarget } from './adapters/types.js';
import type { NotifyCardIR } from './card-ir.js';

export interface DeliveryRef {
  refKind: InteractionTicket['kind'] | 'notification' | 'alert';
  refKey: string;
}
export interface SavedDelivery extends DeliveryRef, DeliveryTarget {
  id: string;
  externalMessageId: string;
  card: NotifyCardIR;
}
export interface NotifyDeliveryStore {
  init(): Promise<void>;
  save(delivery: SavedDelivery, active: boolean): Promise<void>;
  deliveredIds(ref: DeliveryRef): Promise<Set<string>>;
  active(ref: DeliveryRef): Promise<SavedDelivery[]>;
  updated(delivery: SavedDelivery, card: NotifyCardIR): Promise<void>;
  resolve(ref: DeliveryRef, resolution: InteractionResolution): Promise<void>;
  resolution(ref: DeliveryRef): Promise<InteractionResolution | undefined>;
}

function resolutionId(ref: DeliveryRef) {
  return createHash('sha256').update(JSON.stringify([ref.refKind, ref.refKey])).digest('hex');
}

export class MySqlNotifyDeliveryStore implements NotifyDeliveryStore {
  constructor(private readonly pool: Pool) {}

  async init() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS notify_deliveries (
      id CHAR(64) NOT NULL, ref_kind VARCHAR(24) NOT NULL, ref_key VARCHAR(512) NOT NULL,
      channel_instance VARCHAR(64), channel_type VARCHAR(64), recipient_user_id VARCHAR(64),
      external_target TEXT, external_message_id VARCHAR(255) NOT NULL, card_snapshot JSON NOT NULL,
      status ENUM('ACTIVE','UPDATED','SENT','RESOLVED') NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id, external_message_id), INDEX notify_ref_status (ref_kind, ref_key, status), INDEX notify_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
  }

  async save(d: SavedDelivery, active: boolean) {
    await this.pool.execute(`INSERT INTO notify_deliveries
      (id, ref_kind, ref_key, channel_instance, channel_type, recipient_user_id, external_target, external_message_id, card_snapshot, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id=id`, [d.id, d.refKind, d.refKey, d.channelInstance, d.channelType,
      d.recipientUserId ?? null, d.externalTarget, d.externalMessageId, JSON.stringify(d.card), active ? 'ACTIVE' : 'SENT']);
  }

  async deliveredIds(ref: DeliveryRef) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT id FROM notify_deliveries WHERE ref_kind=? AND ref_key=? AND status IN ('ACTIVE','SENT','UPDATED')", [ref.refKind, ref.refKey]);
    return new Set<string>(rows.map(row => row.id));
  }

  async active(ref: DeliveryRef): Promise<SavedDelivery[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT id, channel_instance AS channelInstance,
      channel_type AS channelType, recipient_user_id AS recipientUserId, external_target AS externalTarget,
      external_message_id AS externalMessageId, card_snapshot AS card FROM notify_deliveries
      WHERE ref_kind=? AND ref_key=? AND status='ACTIVE'`, [ref.refKind, ref.refKey]);
    return rows.map(r => ({ ...ref, id: r.id, channelInstance: r.channelInstance, channelType: r.channelType,
      kind: r.recipientUserId === null ? 'group' : 'dm', recipientUserId: r.recipientUserId ?? undefined,
      externalTarget: r.externalTarget, externalMessageId: r.externalMessageId,
      card: typeof r.card === 'string' ? JSON.parse(r.card) : r.card }));
  }

  async updated(delivery: SavedDelivery, card: NotifyCardIR) {
    await this.pool.execute("UPDATE notify_deliveries SET status='UPDATED', card_snapshot=? WHERE id=? AND external_message_id=? AND status='ACTIVE'",
      [JSON.stringify(card), delivery.id, delivery.externalMessageId]);
  }

  // A decision on another pod can arrive while an adapter is still sending.
  // Keep the first resolution even if there are no delivery receipts yet.
  async resolve(ref: DeliveryRef, resolution: InteractionResolution) {
    await this.pool.execute(`INSERT INTO notify_deliveries (id, ref_kind, ref_key, external_message_id, status, card_snapshot)
      VALUES (?, ?, ?, '', 'RESOLVED', ?) ON DUPLICATE KEY UPDATE id=id`,
    [resolutionId(ref), ref.refKind, ref.refKey, JSON.stringify(resolution)]);
  }

  async resolution(ref: DeliveryRef): Promise<InteractionResolution | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>("SELECT card_snapshot FROM notify_deliveries WHERE id=? AND external_message_id=''", [resolutionId(ref)]);
    const value = rows[0]?.card_snapshot;
    return typeof value === 'string' ? JSON.parse(value) : value;
  }
}
