import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  decodeUtf8, encodeJsonBlob, encodeUtf8, fromMysqlUtcDatetime, isDuplicateKey, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor,
} from '../../storage/src/index.ts';

type DeliveryLayer = 'engineering' | 'execution' | 'runtime' | 'business';
type DeliveryEventStatus = 'pass' | 'fail' | 'unknown' | 'gap';
export type DeliveryStage = 'investigating' | 'waiting_approval' | 'deploying' | 'pending_acceptance' | 'blocked' | 'done';

interface DeliveryRecord {
  caseId: string;
  permissionDomain: string;
  goalSummary: string;
  acceptanceCriteria: readonly string[];
  changeIds: readonly string[];
  stage: DeliveryStage;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryEventRecord {
  eventId: string;
  caseId: string;
  layer: DeliveryLayer;
  status: DeliveryEventStatus;
  source: string;
  summary: string;
  evidenceRef?: string;
  observedAt: string;
  createdAt: string;
}

export function latestDeliveryEvents(events: readonly DeliveryEventRecord[]) {
  const latest: Partial<Record<DeliveryLayer, DeliveryEventRecord>> = {};
  for (const event of events) {
    const prev = latest[event.layer];
    if (!prev || Date.parse(event.observedAt) > Date.parse(prev.observedAt) ||
        Date.parse(event.observedAt) === Date.parse(prev.observedAt) && Date.parse(event.createdAt) >= Date.parse(prev.createdAt)) {
      latest[event.layer] = event;
    }
  }
  return latest;
}

export function deriveDeliveryStage(events: readonly DeliveryEventRecord[], hasPendingChange = false): DeliveryStage {
  const { execution, runtime, business } = latestDeliveryEvents(events);
  if ([execution, runtime, business].some(e => e?.status === 'fail')) return 'blocked';
  if (business?.status === 'pass' && (!execution || Date.parse(business.observedAt) >= Date.parse(execution.observedAt))) return 'done';
  if (execution?.status === 'pass') return hasPendingChange ? 'deploying' : 'pending_acceptance';
  return hasPendingChange ? 'waiting_approval' : 'investigating';
}

type Row = Record<string, unknown>;
type Goal = Pick<DeliveryRecord, 'permissionDomain' | 'goalSummary'> & { acceptanceCriteria?: readonly string[] };
export const deliveryPlan = z.strictObject({
  goalSummary: z.string().max(1024).refine(s => s.isWellFormed() && Buffer.byteLength(s) <= 1024).optional(),
  acceptanceCriteria: z.array(z.string().max(256).refine(s => s.isWellFormed() && Buffer.byteLength(s) <= 256))
    .max(32).refine(items => Buffer.byteLength(JSON.stringify(items)) <= 8192),
});
type Evidence = Pick<DeliveryEventRecord, 'layer' | 'status' | 'source' | 'summary' | 'evidenceRef'> &
  { permissionDomain: string; observedAt?: string; eventId?: string };

function readDelivery(row: Row): DeliveryRecord {
  return {
    caseId: decodeUtf8(row.case_id), permissionDomain: decodeUtf8(row.permission_domain),
    goalSummary: decodeUtf8(row.goal_summary), acceptanceCriteria: JSON.parse(decodeUtf8(row.acceptance_criteria_json)),
    changeIds: JSON.parse(decodeUtf8(row.change_ids_json)), stage: decodeUtf8(row.stage) as DeliveryStage,
    createdAt: fromMysqlUtcDatetime(row.created_at), updatedAt: fromMysqlUtcDatetime(row.updated_at),
  };
}

async function eventsFor(tx: MysqlExecutor, id: Buffer): Promise<DeliveryEventRecord[]> {
  const rows = await tx.query(`SELECT * FROM case_delivery_events WHERE case_id=?
    ORDER BY observed_at, created_at, event_id`, [id]);
  return rows.map(row => ({
    eventId: decodeUtf8(row.event_id), caseId: decodeUtf8(row.case_id),
    layer: decodeUtf8(row.layer) as DeliveryLayer, status: decodeUtf8(row.status) as DeliveryEventStatus,
    source: decodeUtf8(row.source), summary: decodeUtf8(row.summary),
    ...(row.evidence_ref !== null && { evidenceRef: decodeUtf8(row.evidence_ref) }),
    observedAt: fromMysqlUtcDatetime(row.observed_at), createdAt: fromMysqlUtcDatetime(row.created_at),
  }));
}

// Serialize first creation and all projections on the case's immutable domain binding.
async function lockDelivery(tx: MysqlExecutor, id: Buffer, permissionDomain: string, goal?: Goal) {
  const [owner] = await tx.query('SELECT permission_domain FROM cases WHERE case_id=? FOR UPDATE', [id]);
  if (!owner) throw Error('CASE_NOT_FOUND');
  if (decodeUtf8(owner.permission_domain) !== permissionDomain) throw Error('CASE_BINDING_MISMATCH');
  const [existing] = await tx.query('SELECT * FROM case_deliveries WHERE case_id=? FOR UPDATE', [id]);
  if (existing) {
    const delivery = readDelivery(existing);
    if (delivery.permissionDomain !== permissionDomain) throw Error('CASE_BINDING_MISMATCH');
    return delivery;
  }
  await tx.execute(`INSERT INTO case_deliveries
    (case_id,permission_domain,goal_summary,acceptance_criteria_json,change_ids_json,created_at,updated_at)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, [
    id, encodeUtf8(permissionDomain, 256), encodeUtf8(goal?.goalSummary ?? '原会话中的交付请求', 1024),
    encodeJsonBlob(goal?.acceptanceCriteria ?? [], 8192), encodeJsonBlob([], 4096),
  ]);
  const [row] = await tx.query('SELECT * FROM case_deliveries WHERE case_id=?', [id]);
  return readDelivery(row);
}

export class DeliveryStore {
  constructor(private readonly client: MysqlClient) {}

  ensureDelivery(caseId: string, input: Goal) {
    return this.client.transaction(tx => lockDelivery(tx, encodeUtf8(caseId, 128), input.permissionDomain, input), { retries: 5 });
  }

  async updatePlan(caseId: string, permissionDomain: string,
    input: { goalSummary?: string; acceptanceCriteria: readonly string[] }): Promise<DeliveryRecord> {
    const id = encodeUtf8(caseId, 128);
    const { goalSummary, acceptanceCriteria } = deliveryPlan.parse(input);
    return this.client.transaction(async tx => {
      const current = await lockDelivery(tx, id, permissionDomain);
      await tx.execute(`UPDATE case_deliveries SET goal_summary=?, acceptance_criteria_json=?, updated_at=UTC_TIMESTAMP(3)
        WHERE case_id=?`, [encodeUtf8(goalSummary ?? current.goalSummary, 1024), encodeJsonBlob(acceptanceCriteria, 8192), id]);
      const [row] = await tx.query('SELECT * FROM case_deliveries WHERE case_id=?', [id]);
      return readDelivery(row);
    }, { retries: 5 });
  }

  getDelivery(caseId: string) {
    const id = encodeUtf8(caseId, 128);
    return this.client.transaction(async tx => {
      const [row] = await tx.query('SELECT * FROM case_deliveries WHERE case_id=? FOR SHARE', [id]);
      if (!row) return;
      return { delivery: readDelivery(row), events: await eventsFor(tx, id) };
    }, { retries: 5 });
  }

  linkChange(caseId: string, permissionDomain: string, changeId: string) {
    const id = encodeUtf8(caseId, 128);
    return this.client.transaction(async tx => {
      const delivery = await lockDelivery(tx, id, permissionDomain);
      if (delivery.changeIds.includes(changeId)) return;
      const ids = [...delivery.changeIds, changeId].slice(-64);
      const stage = deriveDeliveryStage(await eventsFor(tx, id), true);
      await tx.execute(`UPDATE case_deliveries SET change_ids_json=?, stage=?, updated_at=UTC_TIMESTAMP(3)
        WHERE case_id=?`, [encodeJsonBlob(ids, 4096), stage, id]);
    }, { retries: 5 });
  }

  recordEvidence(caseId: string, event: Evidence) {
    const id = encodeUtf8(caseId, 128);
    const eventId = encodeUtf8(event.eventId ?? randomUUID(), 128);
    return this.client.transaction(async tx => {
      const delivery = await lockDelivery(tx, id, event.permissionDomain);
      try {
        await tx.execute(`INSERT INTO case_delivery_events
          (event_id,case_id,layer,status,source,summary,evidence_ref,observed_at,created_at)
          VALUES (?,?,?,?,?,?,?,COALESCE(?,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3))`, [
          eventId, id, event.layer, event.status, event.source, encodeUtf8(event.summary, 1024),
          event.evidenceRef === undefined ? null : encodeUtf8(event.evidenceRef, 256),
          event.observedAt === undefined ? null : toMysqlUtcDatetime(event.observedAt),
        ]);
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const [row] = await tx.query('SELECT case_id FROM case_delivery_events WHERE event_id=?', [eventId]);
        if (!row || decodeUtf8(row.case_id) !== caseId) throw Error('DELIVERY_EVENT_BINDING_MISMATCH');
        return;
      }
      const events = await eventsFor(tx, id);
      const executions = events.filter(e => e.layer === 'execution');
      const pending = delivery.changeIds.some(change => !executions.some(e => !e.evidenceRef || e.evidenceRef === change));
      await tx.execute('UPDATE case_deliveries SET stage=?, updated_at=UTC_TIMESTAMP(3) WHERE case_id=?',
        [deriveDeliveryStage(events, pending), id]);
    }, { retries: 5 });
  }
}
