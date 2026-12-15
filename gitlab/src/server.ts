import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createRoleMysqlClient, decodeUtf8, encodeJsonBlob, encodeUtf8, fromMysqlUtcDatetime, isDuplicateKey,
  safeNumber, unsignedBigInt, type MysqlClient, type MysqlExecutor } from '../../storage/src/index.js';
import { classificationSchema, digest, handleKillSwitchRequest, parseShrinkActionsConfig,
  ShrinkOnlyKillSwitch, type Classification, type EffectBatch } from '../../effects/src/index.js';
import { defaultTurnExp, DshRunner, safeReasonCode, SessionManager, signTurnToken, type ActiveSession, type ProgressMilestone,
  type RuntimeEndpoint, type RuntimeMode, type TurnBinding } from '../../runtime/src/index.js';
import { ApprovalRegistry, parseShortCodeReply, type ApprovalProposal } from './approvals.js';
import { GitLabClient } from './client.js';
import { PipelineDispatcher } from './dispatcher.js';
import { OverviewProjector, type DeliveryUnitView, type IssueContext } from './projector.js';

const id = z.int().positive();
const str = z.string().trim().min(1).max(256);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const coverageSchema = z.strictObject({
  changeDigest: hash, authorizedTargetsDigest: hash, expected: id, confirmedHere: count, verifiedPrior: count,
  pending: count, remainder: count, uncovered: count, complete: z.boolean(),
  evidenceDigest: hash, checkpointDigest: hash, signature: hash,
}).refine(c => c.confirmedHere + c.verifiedPrior + c.pending + c.remainder + c.uncovered === c.expected &&
  c.complete === (c.pending === 0 && c.remainder === 0 && c.uncovered === 0 &&
    c.confirmedHere + c.verifiedPrior === c.expected), 'INCONSISTENT_COVERAGE');
const receiptSchema = z.strictObject({
  coverage: coverageSchema.optional(),
  resourceScope: str, expected: count, confirmed: count, pending: count, settled: z.boolean(),
  signedReceipts: z.strictObject({ count, confirmed: count, digest: hash }),
  exceptions: z.array(z.strictObject({
    seq: id, resourceScope: str, grantId: str, attemptId: str, effectId: str, targetRef: z.string().regex(/^R-[a-f0-9]{20}$/),
    kind: z.enum(['SKIPPED', 'UNCERTAIN', 'RECONCILED_CONFIRMED', 'RECONCILED_NO_EFFECT', 'PARTIAL', 'FAILED']),
    reasonCode: str, detail: z.string(), signature: hash,
  })),
  checkpointDigest: hash, checkpointSignature: hash, sequence: id, signature: hash,
}).refine(r => r.settled === (r.pending === 0) && r.confirmed === r.signedReceipts.confirmed &&
  r.exceptions.every(e => e.resourceScope === r.resourceScope) &&
  (!r.coverage || (r.coverage.checkpointDigest === r.checkpointDigest &&
    r.coverage.confirmedHere <= r.confirmed && r.coverage.confirmedHere <= r.signedReceipts.count &&
    (!r.settled || r.coverage.pending === 0))), 'INCONSISTENT_RECEIPT');

const callbackSchema = z.strictObject({
  eventId: str, projectId: id, issueIid: id, unitId: str, classification: classificationSchema,
  receipt: receiptSchema,
});
interface Context extends IssueContext { unitId: string }
interface Comment extends Context {
  baseUnitId?: string;
  boundAudience?: Classification;
  eventId: string;
  type: 'issue' | 'comment' | 'approval';
  body: string;
  speakerId: number;
  username: string;
  discussionId?: string;
  shortCode?: string;
}
type ReceiptEvent = z.infer<typeof callbackSchema> & { type: 'receipt' };
type PipelineEvent = Context & {
  eventId: string; type: 'pipeline' | 'deployment'; baselineDigest: string; resourceScope?: string;
  unit: DeliveryUnitView;
};
type Signal = { type: 'signal'; eventId: string; projectId: number; source: PipelineIdentity };
type Event = Comment | ReceiptEvent | PipelineEvent | Signal;
const eventTypes = z.enum(['issue', 'comment', 'approval', 'signal', 'receipt', 'pipeline', 'deployment']);
type ErrorContext = {
  phase: 'delivery' | 'renew' | 'scan' | 'drain' | 'request' | 'progress' | 'shutdown';
  eventType?: Event['type'];
  queueWaitMs?: number | null;
  elapsedMs?: number;
};
type Report = (error: unknown, context?: ErrorContext) => void;

function logError(error: unknown, context: ErrorContext = { phase: 'request' }) {
  console.error(JSON.stringify({ event: 'control_plane_error', timestamp: new Date().toISOString(),
    ...context, reasonCode: safeReasonCode(error) }));
}

type PendingEvent = { seq: string; record_key: Buffer; payload: Buffer };
interface Claim {
  leaseOwner: Buffer;
  leaseEpoch: number;
  batch: Event[];
  eventIds: Buffer[];
}

async function clearLease(tx: MysqlExecutor, queue: Buffer) {
  await tx.execute(`UPDATE inbox SET lease_owner=NULL, lease_until=NULL, claimed_through=NULL
    WHERE row_kind=0 AND record_key=?`, [queue]);
}

export class ControlPlaneInbox {
  readonly #client: MysqlClient;
  readonly #ownsClient: boolean;
  readonly #leaseSeconds: number;
  readonly #renewIntervalMs: number;
  readonly #active = new Map<string, Promise<void>>();
  // Another Pod can claim a delivery. Bound local samples and leave unobserved waits unknown.
  readonly #enqueued = new Map<string, number>();

  constructor(client: MysqlClient, options: { ownsClient?: boolean; leaseSeconds?: number; renewIntervalMs?: number } = {}) {
    this.#client = client;
    this.#ownsClient = options.ownsClient ?? false;
    this.#leaseSeconds = id.parse(options.leaseSeconds ?? 60);
    this.#renewIntervalMs = id.parse(options.renewIntervalMs ?? Math.max(1000, Math.floor(this.#leaseSeconds * 1000 / 3)));
  }

  async close() { if (this.#ownsClient) await this.#client.close(); }

  async enqueue(event: Event): Promise<boolean> {
    const queue = encodeUtf8(JSON.stringify(event.type === 'signal' ? [event.projectId, event.source.type, event.source.id]
      : [event.projectId, event.issueIid, event.unitId]), 1664);
    const key = encodeUtf8(event.eventId, 1664);
    const payload = encodeJsonBlob(event, 65536);
    const payloadDigest = createHash('sha256').update(payload).digest();
    const inserted = await this.#client.transaction(async tx => {
      // An unconditional queue upsert would consume an auto-increment value between adjacent comments.
      const lock = () => tx.query('SELECT seq FROM inbox WHERE row_kind=0 AND record_key=? FOR UPDATE', [queue]);
      if (!(await lock()).length) {
        try {
          await tx.execute('INSERT INTO inbox (row_kind, record_key, queue_key) VALUES (0, ?, ?)', [queue, queue]);
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
          await lock();
        }
      }
      try {
        await tx.execute('INSERT INTO inbox (row_kind, record_key, queue_key, payload, payload_digest) VALUES (1, ?, ?, ?, ?)',
          [key, queue, payload, payloadDigest]);
        return true;
      } catch (error) {
        if (isDuplicateKey(error)) return false;
        throw error;
      }
    }, { retries: 5 });
    if (inserted) {
      if (this.#enqueued.size >= 4096) this.#enqueued.delete(this.#enqueued.keys().next().value!);
      this.#enqueued.set(event.eventId, performance.now());
    }
    return inserted;
  }

  async #claim(queue: Buffer): Promise<Claim | null> {
    return this.#client.transaction(async tx => {
      const [row] = await tx.query(`SELECT seq, lease_owner, lease_epoch, lease_until, claimed_through, UTC_TIMESTAMP(3) AS db_now
        FROM inbox WHERE row_kind=0 AND record_key=? FOR UPDATE SKIP LOCKED`, [queue]);
      if (!row || (row.lease_owner !== null && fromMysqlUtcDatetime(row.lease_until) > fromMysqlUtcDatetime(row.db_now)))
        return null;

      // A takeover must replay the original prefix even if more coalescible comments have since arrived.
      const pending = 'SELECT seq, record_key, payload FROM inbox WHERE queue_key=? AND pending=1';
      const order = ' ORDER BY seq LIMIT 32 FOR UPDATE';
      let rows = row.claimed_through === null ? [] : await tx.query<PendingEvent>(pending + ' AND seq <= CAST(? AS UNSIGNED)' + order,
        [queue, row.claimed_through]);
      if (!rows.length) rows = await tx.query<PendingEvent>(pending + order, [queue]);
      if (!rows.length) {
        await clearLease(tx, queue);
        return null;
      }

      const batch: Event[] = [];
      const eventIds: Buffer[] = [];
      const first = unsignedBigInt(rows[0].seq);
      for (const item of rows) {
        const event = JSON.parse(decodeUtf8(item.payload)) as Event;
        const prior = batch[0];
        if (prior && (unsignedBigInt(item.seq) !== first + BigInt(batch.length) ||
            prior.type !== 'comment' || event.type !== 'comment' ||
            prior.speakerId !== event.speakerId || prior.discussionId !== event.discussionId)) break;
        batch.push(event);
        eventIds.push(item.record_key);
        if (event.type !== 'comment') break;
      }
      const leaseOwner = randomBytes(16);
      const leaseEpoch = safeNumber(unsignedBigInt(row.lease_epoch) + 1n);
      await tx.execute(`UPDATE inbox SET lease_owner=?, lease_epoch=?, lease_until=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)),
        claimed_through=? WHERE row_kind=0 AND record_key=?`,
      [leaseOwner, leaseEpoch, this.#leaseSeconds, rows[batch.length - 1].seq, queue]);
      return { leaseOwner, leaseEpoch, batch, eventIds };
    }, { retries: 5 });
  }

  async #finish(queue: Buffer, claim: Claim, failure: string | null) {
    await this.#client.transaction(async tx => {
      const [row] = await tx.query<{ lease_owner: Buffer | null; lease_epoch: string }>(
        'SELECT lease_owner, lease_epoch FROM inbox WHERE row_kind=0 AND record_key=? FOR UPDATE', [queue]);
      if (!row?.lease_owner || !claim.leaseOwner.equals(row.lease_owner) ||
          safeNumber(row.lease_epoch) !== claim.leaseEpoch) return;
      for (const key of claim.eventIds) {
        await tx.execute(`UPDATE inbox SET failure=?, payload=CASE WHEN ? IS NULL THEN NULL ELSE payload END
          WHERE row_kind=1 AND record_key=?`, [failure, failure, key]);
      }
      await clearLease(tx, queue);
    }, { retries: 5 });
  }

  async #deliver(queue: Buffer, handle: (event: Event) => Promise<void>, onError: Report) {
    for (;;) {
      const claim = await this.#claim(queue);
      if (!claim) return;
      const { leaseOwner, leaseEpoch, batch } = claim;
      const start = performance.now();
      const event = batch[0];
      const enqueued = this.#enqueued.get(event.eventId);
      const queueWaitMs = enqueued === undefined ? null : start - enqueued;
      for (const item of batch) this.#enqueued.delete(item.eventId);
      const eventType = eventTypes.safeParse(event.type).data;
      let renewal: Promise<void> | undefined;
      const timer = setInterval(() => {
        renewal ??= this.#client.execute(`UPDATE inbox SET lease_until=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3))
          WHERE row_kind=0 AND record_key=? AND lease_owner=? AND lease_epoch=? AND lease_until > UTC_TIMESTAMP(3)`,
        [this.#leaseSeconds, queue, leaseOwner, leaseEpoch])
          .then(({ affectedRows }) => { if (!affectedRows) clearInterval(timer); })
          .catch(error => onError(error, { phase: 'renew', eventType, elapsedMs: performance.now() - start }))
          .catch(error => logError(error, { phase: 'renew' }))
          .finally(() => { renewal = undefined; });
      }, this.#renewIntervalMs).unref();
      let failure: string | null = null;
      try {
        if (event.type === 'comment') event.body = batch.map(e => (e as Comment).body).join('\n\n');
        await handle(event);
      } catch (error) {
        failure = 'DELIVERY_FAILED';
        onError(error, { phase: 'delivery', eventType, queueWaitMs, elapsedMs: performance.now() - start });
      } finally {
        clearInterval(timer);
        await renewal;
      }
      await this.#finish(queue, claim, failure);
    }
  }

  async hasClaimablePending(): Promise<boolean> {
    const queues = await this.#client.query<{ queue_key: Buffer }>(
      `SELECT DISTINCT p.queue_key FROM inbox p
       JOIN inbox q ON q.row_kind=0 AND q.record_key=p.queue_key
       WHERE p.pending=1 AND (q.lease_owner IS NULL OR q.lease_until <= UTC_TIMESTAMP(3))`,
    );
    return queues.some(({ queue_key }) => !this.#active.has(decodeUtf8(queue_key)));
  }

  async drain(handle: (event: Event) => Promise<void>, onError: Report): Promise<void> {
    const queues = await this.#client.query<{ queue_key: Buffer }>('SELECT DISTINCT queue_key FROM inbox WHERE pending=1');
    await Promise.all(queues.map(({ queue_key: queue }) => {
      const key = decodeUtf8(queue);
      const running = this.#active.get(key);
      if (running) return running;
      const worker = this.#deliver(queue, handle, onError).finally(() => this.#active.delete(key));
      this.#active.set(key, worker);
      return worker;
    }));
  }
}

export function createMysqlIssueLock(client: MysqlClient, timeoutSeconds = 15) {
  return <T>(ctx: IssueContext, work: () => Promise<T>): Promise<T> =>
    client.withAdvisoryLock('gitlab-overview:' + ctx.projectId + ':' + ctx.issueIid, work, { timeoutSeconds });
}

interface PipelineIdentity {
  projectId: number; type: 'pipeline' | 'deployment'; id: number;
}
type PipelineProjection = Omit<PipelineEvent, 'projectId' | 'type' | 'eventId' | 'unitId'>;
export type TurnOutcome = string | {
  summary: string;
  status?: 'done' | 'waiting_approval' | 'deploying';
};
const turnResult = z.strictObject({
  summary: z.string(), status: z.enum(['done', 'waiting_approval', 'deploying']).default('done'),
});

export interface PreparedTurn {
  endpoint: RuntimeEndpoint;
  readonlyPaths?: string[];
  env?: NodeJS.ProcessEnv;
  close?: () => Promise<void>;
  finalize?: (result: { finalText: string }) => TurnOutcome | Promise<TurnOutcome>;
}

export interface ControlPlaneProviderContext {
  projectId: number;
  botUserId: number;
  client: GitLabClient;
  controlClient: MysqlClient;
  dispatcher: PipelineDispatcher;
  sessions: SessionManager;
  runner: DshRunner;
  turnSecret: string;
  env: NodeJS.ProcessEnv;
  getApprovals: () => ApprovalRegistry;
  getProjector: () => OverviewProjector;
}
export type ControlPlaneProviderModule =
  | ControlPlaneProviders
  | ((context: ControlPlaneProviderContext) => ControlPlaneProviders | Promise<ControlPlaneProviders>);

export interface ControlPlaneProviders {
  serializeIssue?: <T>(ctx: IssueContext, work: () => Promise<T>) => Promise<T>;
  resolveBatch?: (proposal: ApprovalProposal) => EffectBatch | Promise<EffectBatch>;
  onApprovalRecorded?: (result: { approved: boolean; remainingApprovals: number; proposal: ApprovalProposal;
    voters: number[] }) => Promise<void>;
  approvalEvidence?: (proposal: ApprovalProposal, actorId: number, capabilities: Awaited<ReturnType<GitLabClient['probeCapabilities']>>) =>
    Promise<{ roles: string[]; independent: boolean; isBot: boolean; baselineDigest: string }>;
  resolvePipeline?: (event: PipelineIdentity) => Promise<PipelineProjection | undefined>;
  selectMode?: (comment: Comment) => RuntimeMode | Promise<RuntimeMode>;
  prepareTurn?: (input: { mode: RuntimeMode; binding: TurnBinding; token: string; body: string;
    session: ActiveSession }) => Promise<PreparedTurn>;
  close?: () => Promise<void>;
}
export interface ControlPlaneOptions extends ControlPlaneProviders {
  projectId: number;
  botUserId: number;
  webhookToken: string;
  callbackSecret: string;
  killSwitchSecret?: string;
  turnSecret: string;
  inbox: ControlPlaneInbox;
  recoveryIntervalMs?: number;
  client: Pick<GitLabClient, 'checkSpeakerAccess' | 'resolveIssueAudience' | 'probeCapabilities'>;
  approvals: ApprovalRegistry;
  projector: OverviewProjector;
  killSwitch?: ShrinkOnlyKillSwitch;
  onTurn: (turn: { mode: RuntimeMode; binding: TurnBinding; token: string; body: string;
    onProgress: (event: ProgressMilestone) => void }) => Promise<TurnOutcome>;
  onError?: (error: unknown) => void;
}

const sha = (s: string) => createHash('sha256').update(s).digest();
const equal = (a: string | null, b: string) => !!a && !!b && timingSafeEqual(sha(a), sha(b));
const now = () => new Date().toISOString();
const response = (status: number) => Response.json({ ok: status < 400 }, { status });
const limit = 4 * 1024 * 1024;

export function createControlPlaneServer(options: ControlPlaneOptions) {
  const { client, approvals, projector, inbox, projectId, botUserId } = options;
  id.parse(projectId);
  id.parse(botUserId);
  if ((options.killSwitch !== undefined) !== (options.killSwitchSecret !== undefined))
    throw Error('KILL_SWITCH_CONFIG_INCOMPLETE');
  const secrets = [options.webhookToken, options.callbackSecret, options.turnSecret,
    ...(options.killSwitchSecret !== undefined ? [options.killSwitchSecret] : [])];
  if (secrets.some(s => !s?.trim()) || new Set(secrets).size !== secrets.length) throw Error('DISTINCT_SECRETS_REQUIRED');
  const recoveryIntervalMs = z.int().positive().max(2_147_483_647).parse(options.recoveryIntervalMs ?? 15_000);
  const { onError } = options;
  const report: Report = onError ? error => onError(error) : logError;
  const capabilities = client.probeCapabilities(projectId).catch(() => ({
    protectedEnvironments: false, multiApproverRules: false, codeowners: false,
    pinnableNotes: false, resolvableDiscussions: false,
  }));

  async function processEvent(event: Event) {
    if (event.projectId !== projectId) throw Error('PROJECT_MISMATCH');
    if (event.type === 'signal') {
      // Perform remote lookup after acknowledgement. Only the source ID is accepted from the webhook.
      if (!options.resolvePipeline) throw Error('PIPELINE_RESOLVER_REQUIRED');
      const projection = await options.resolvePipeline(event.source);
      if (projection) {
        const { unit, resourceScope } = projection;
        await inbox.enqueue({ projectId, eventId: 'projection-' + event.eventId, type: event.source.type,
          issueIid: id.parse(projection.issueIid), unitId: str.parse(unit.unitId),
          baselineDigest: hash.parse(projection.baselineDigest), resourceScope, unit });
      }
      return;
    }
    const { issueIid } = event;
    const ctx = { projectId, issueIid };
    if (event.type === 'receipt') {
      const { receipt, unitId } = event;
      const c = receipt.coverage;
      const complete = receipt.settled && (c ? c.complete : receipt.confirmed === receipt.expected);
      const summary = c && c.verifiedPrior > 0
        ? `已完成 ${c.confirmedHere + c.verifiedPrior}/${c.expected}（本次确认 ${c.confirmedHere}，历史确认复核 ${c.verifiedPrior}，待对账 ${receipt.pending}）`
        : `已确认 ${receipt.confirmed}/${receipt.expected} · 待对账 ${receipt.pending}`;
      const unit: DeliveryUnitView = {
        unitId, unitKind: 'delivery', source: 'receipt', title: unitId, classification: event.classification, updatedAt: now(),
        status: complete ? 'done' : 'blocked', impactSummary: summary +
          (c && !c.complete ? ` · 残余/未覆盖 ${c.remainder}/${c.uncovered}` : '') +
          ' · 检查点 ' + receipt.checkpointDigest.slice(0, 16),
      };
      if (!await projector.updateUnit(ctx, unit, receipt)) return;
      if (complete) await projector.resolveUnitThread(ctx, unitId);
      else await projector.openUnitThreadIfNeeded(ctx, unit, 'exception', unit.impactSummary);
      return;
    }
    if (event.type === 'pipeline' || event.type === 'deployment') {
      await approvals.invalidateByDrift(event.unitId, event.baselineDigest, ctx);
      if (event.resourceScope) await approvals.invalidateByDrift(event.resourceScope, event.baselineDigest, ctx);
      await projector.updateUnit(ctx, { ...event.unit, unitKind: event.unit.unitKind ?? 'delivery',
        source: event.unit.source ?? (event.unit.status === 'waiting_approval' ? 'verification' : 'execution') });
      return;
    }
    if (!('speakerId' in event)) throw Error('UNKNOWN_EVENT');
    if (!await client.checkSpeakerAccess(projectId, event.speakerId)) throw Error('SPEAKER_ACCESS_DENIED');
    const audienceLevel = await client.resolveIssueAudience(projectId, issueIid);
    if (event.type === 'approval') {
      for (let attempt = 1; ; attempt++) {
        const { proposal, revision, voters } = await approvals.getProposalState(event.shortCode!);
        const evidence = await options.approvalEvidence?.(proposal, event.speakerId, await capabilities);
        if (evidence?.isBot !== false || evidence.independent !== true) throw Error('APPROVER_EVIDENCE_REQUIRED');
        for (const prior of voters) {
          if (prior === event.speakerId) continue;
          if (!await client.checkSpeakerAccess(projectId, prior)) throw Error('SPEAKER_ACCESS_DENIED');
          const live = await options.approvalEvidence?.(proposal, prior, await capabilities);
          if (live?.independent !== true || live.isBot !== false || live.baselineDigest !== evidence.baselineDigest ||
              !proposal.requiredRoles.every(role => live.roles.includes(role))) throw Error('APPROVER_EVIDENCE_REQUIRED');
        }
        let decision;
        try {
          decision = await approvals.recordApproval({
            ...ctx, unitId: event.unitId, discussionId: event.discussionId, shortCode: proposal.shortCode, kind: proposal.kind,
            actorId: event.speakerId, actorUsername: event.username, botUserId, actorRoles: evidence.roles,
            currentBaselineDigest: evidence.baselineDigest, nowIso: now(), independent: evidence.independent, isBot: evidence.isBot,
            expectedRevision: revision, expectedVoters: voters,
          });
        } catch (error) {
          if (attempt < 3 && error instanceof Error && error.message === 'APPROVAL_STATE_CHANGED') continue;
          throw error;
        }
        await options.onApprovalRecorded?.({ ...decision, voters: await approvals.voters(proposal.shortCode) });
        return;
      }
    }

    const mode = z.enum(['hot-chat', 'lab']).parse(await options.selectMode?.(event) ?? 'hot-chat');
    // Wave 2 binds a unit to exactly one trust domain for its lifetime, including after a restart.
    const unitId = event.boundAudience === audienceLevel ? event.unitId : (event.baseUnitId ?? event.unitId) + '-' + audienceLevel;
    const binding: TurnBinding = {
      ...ctx, unitId, audienceLevel, speakerId: event.speakerId, speakerUsername: event.username,
      trustDomain: 'gitlab-' + digest([projectId, audienceLevel, event.speakerId, unitId]).slice(0, 32),
      eventKind: event.type, triggerEventId: event.eventId, exp: defaultTurnExp(mode),
    };
    const unit: DeliveryUnitView = { unitId, unitKind: 'conversation', source: 'turn', title: mode === 'lab' ? '工程实验' : '对话',
      classification: audienceLevel, status: 'working', impactSummary: '已受理', updatedAt: now() };
    try {
      await projector.updateUnit(ctx, unit);
      const outcome = await options.onTurn({
        mode, binding, token: signTurnToken(binding, options.turnSecret), body: event.body,
        onProgress: milestone => { void projector.onProgress(ctx, unitId, milestone, 'conversation')
          .catch(error => report(error, { phase: 'progress' })); },
      });
      const result = typeof outcome === 'string' ? { summary: outcome, status: 'done' as const } : turnResult.parse(outcome);
      const updated = await projector.updateUnit(ctx, { ...unit, status: result.status, impactSummary: result.summary, updatedAt: now() });
      if (updated && result.status === 'done') await projector.resolveUnitThread(ctx, unitId, 'conversation');
    } catch (error) {
      const failed = { ...unit, status: 'blocked' as const, impactSummary: '处理未完成，请检查运行记录。', updatedAt: now() };
      if (await projector.updateUnit(ctx, failed))
        await projector.openUnitThreadIfNeeded(ctx, failed, 'exception', failed.impactSummary);
      throw error;
    }
  }

  let scheduled: NodeJS.Immediate | undefined;
  const background = new Set<Promise<void>>();
  async function deliver() {
    await inbox.drain(processEvent, report);
    // Deliver any newly bound pipeline events under the same unit lock as receipts and approvals.
    await inbox.drain(processEvent, report);
  }
  async function drain() {
    clearImmediate(scheduled);
    scheduled = undefined;
    await Promise.all([...background, deliver()]);
  }
  function wake() {
    scheduled ??= setImmediate(() => {
      scheduled = undefined;
      const worker = deliver().catch(error => report(error, { phase: 'drain' })).finally(() => background.delete(worker));
      background.add(worker);
    });
  }
  wake(); // Recover deliveries committed before a process restart.
  let stopped = false;
  let recovering: Promise<void> | undefined;
  const recoveryTimer = setInterval(() => {
    if (stopped) return;
    recovering ??= inbox.hasClaimablePending()
      .then(found => { if (found && !stopped) wake(); })
      .catch(error => report(error, { phase: 'scan' }))
      .finally(() => { recovering = undefined; });
  }, recoveryIntervalMs).unref();
  async function stopRecovery() {
    stopped = true;
    clearInterval(recoveryTimer);
    await recovering;
  }

  async function accept(event: Event) {
    if (event.projectId !== projectId) return response(403);
    if (await inbox.enqueue(event)) wake();
    return response(202);
  }

  async function webhook(payload: unknown, eventId: string) {
    const hook = z.object({
      object_kind: z.string(), project: z.object({ id }), user: z.object({ id, username: str.optional() }).optional(),
      issue: z.object({ iid: id }).optional(), deployment_id: id.optional(),
      object_attributes: z.object({
        id: id.optional(), iid: id.optional(), action: z.string().optional(), system: z.boolean().optional(),
        noteable_type: z.string().optional(), note: z.string().nullish(), description: z.string().nullish(),
        discussion_id: str.nullish(), type: z.string().nullish(),
      }).optional(),
    }).parse(payload);
    if (hook.project.id !== projectId) return response(403);
    const type = hook.object_kind;
    const attrs = hook.object_attributes;
    if (type === 'pipeline' || type === 'deployment') {
      const source = { projectId, type, id: id.parse(type === 'deployment' ? hook.deployment_id : attrs?.id) } as const;
      return accept({ projectId, eventId, type: 'signal', source });
    }
    if (!hook.user || hook.user.id === botUserId || !attrs || attrs.system) return response(202);
    if (type === 'note' ? attrs.noteable_type !== 'Issue' || (attrs.action && attrs.action !== 'create')
      : type !== 'issue' || attrs.action !== 'open') return response(202);
    const issueIid = id.parse(type === 'note' ? hook.issue?.iid : attrs.iid);
    const body = (type === 'note' ? attrs.note : attrs.description)?.trim();
    if (!body) return response(202);
    const shortCode = type === 'note' ? parseShortCodeReply(body) : undefined;
    const proposal = shortCode ? await approvals.getProposal(shortCode) : undefined;
    if (proposal && (proposal.projectId !== projectId || proposal.issueIid !== issueIid)) return response(403);
    const discussionId = attrs.type === 'DiscussionNote' || proposal?.discussionId ? attrs.discussion_id ?? undefined : undefined;
    const speakerId = hook.user.id;
    const comment = { projectId, issueIid, speakerId, username: str.parse(hook.user.username), eventId, body, discussionId };
    if (proposal) return accept({ ...comment, unitId: proposal.unitId, type: 'approval', shortCode });
    const boundAudience = await client.resolveIssueAudience(projectId, issueIid);
    const baseUnitId = 'chat-' + digest([speakerId, discussionId]).slice(0, 16);
    return accept({ ...comment, baseUnitId, boundAudience, unitId: baseUnitId + '-' + boundAudience,
      type: type === 'issue' ? 'issue' : 'comment' });
  }

  async function handle(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === '/healthz' && request.method === 'GET') return response(200);
    if (request.method !== 'POST' || !['/webhooks/gitlab', '/callbacks/kill-switch', '/callbacks/reconcile'].includes(path))
      return response(404);
    if (path === '/callbacks/kill-switch') {
      if (!options.killSwitch || !options.killSwitchSecret) return response(404);
      return handleKillSwitchRequest(request, {
        secret: options.killSwitchSecret, killSwitch: options.killSwitch, onError: report,
      });
    }
    const webhookRequest = path === '/webhooks/gitlab';
    const headers = request.headers;
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length > limit) return response(413);
    if (webhookRequest) {
      if (!equal(headers.get('x-gitlab-token'), options.webhookToken)) return response(401);
    } else {
      const signature = createHmac('sha256', options.callbackSecret).update(raw).digest('hex');
      if (!equal(headers.get('x-detent-signature')?.replace(/^sha256=/, '') ?? null, signature)) return response(401);
    }
    try {
      const payload: unknown = JSON.parse(raw.toString('utf8'));
      if (webhookRequest) {
        const uuid = headers.get('idempotency-key') ?? headers.get('x-gitlab-event-uuid') ?? sha(raw.toString()).toString('hex');
        return await webhook(payload, 'gitlab-' + str.max(240).parse(uuid));
      }
      const callback = callbackSchema.parse(payload);
      return await accept({ ...callback, type: 'receipt', eventId: 'receipt-' + callback.eventId });
    } catch (error) {
      if (error instanceof Error && error.message === 'STORAGE_PAYLOAD_TOO_LARGE') return response(413);
      if (error instanceof SyntaxError || error instanceof z.ZodError) return response(400);
      if (error instanceof Error && ['UNKNOWN_PROPOSAL', 'PROPOSAL_SUPERSEDED',
        'BASELINE_DRIFTED'].includes(error.message)) return response(403);
      report(error);
      return response(503);
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const reply = await handle(new Request('http://localhost' + req.url, {
        method: req.method, headers: req.headers as HeadersInit,
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      }));
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(await reply.text());
    } catch (error) {
      report(error);
      res.writeHead(500).end();
    }
  });
  server.on('close', () => { void stopRecovery(); });
  return Object.assign(server, { handle, drain, stopRecovery });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const required = (key: string) => {
    if (!env[key]) throw Error('Missing ' + key);
    return env[key]!;
  };
  const projectId = id.parse(Number(required('DETENT_PROJECT_ID')));
  const botUserId = id.parse(Number(required('GITLAB_BOT_ID')));
  const client = new GitLabClient({
    baseUrl: required('GITLAB_URL'), protectedDefaultBranch: env.DETENT_PROTECTED_BRANCH ?? 'main', botUserId,
    collabToken: required('GITLAB_TOKEN'), readToken: required('GITLAB_READ_TOKEN'),
    pipelineToken: required('DETENT_PIPELINE_TOKEN'),
    projectClassifications: JSON.parse(env.DETENT_PROJECT_CLASSIFICATIONS ?? '{}'),
  });
  const dispatcher = new PipelineDispatcher(client);
  const loaded: ControlPlaneProviderModule = env.DETENT_CONTROL_PROVIDER ?
    (await import(pathToFileURL(resolve(env.DETENT_CONTROL_PROVIDER)).href)).default : {};
  const secrets = {
    webhookToken: required('GITLAB_WEBHOOK_TOKEN'), callbackSecret: required('DETENT_CALLBACK_SECRET'),
    turnSecret: required('BOT_TURN_KEY'),
  };
  const killSwitchSecret = env.DETENT_KILL_SWITCH_SECRET || undefined;
  const key = env.DETENT_SESSION_ENCRYPTION_KEY;
  if (key !== undefined && !/^[a-fA-F0-9]{64}$/.test(key)) throw Error('INVALID_SESSION_ENCRYPTION_KEY');
  const controlClient = createRoleMysqlClient('control', env);
  const onTiming = (metric: object) => console.error(JSON.stringify(metric));
  const sessions = new SessionManager(controlClient, { encryptionKey: key ? Buffer.from(key, 'hex') : undefined, onTiming });
  const runner = new DshRunner(sessions);
  const inbox = new ControlPlaneInbox(controlClient);
  // Factories can obtain both instances during initialization. Resolve their hooks at call time.
  let providers: ControlPlaneProviders = typeof loaded === 'function' ? {} : loaded;
  const approvals = new ApprovalRegistry(controlClient, typeof loaded === 'function' ? proposal => {
    if (!providers.resolveBatch) throw Error('FROZEN_BATCH_REQUIRED');
    return providers.resolveBatch(proposal);
  } : providers.resolveBatch);
  const serializeIssue = createMysqlIssueLock(controlClient);
  const projector = new OverviewProjector(client, { refreshBeforeWrite: true,
    serializeIssue: (ctx, work) => (providers.serializeIssue ?? serializeIssue)(ctx, work),
    extraSecrets: [...Object.values(secrets), ...(killSwitchSecret ? [killSwitchSecret] : []), env.DEEPSEEK_API_KEY ?? ''] });
  if (typeof loaded === 'function') {
    providers = await loaded({ projectId, botUserId, client, controlClient, dispatcher, sessions, runner,
      turnSecret: secrets.turnSecret, env, getApprovals: () => approvals, getProjector: () => projector });
  }
  const killSwitch = killSwitchSecret ? new ShrinkOnlyKillSwitch(createRoleMysqlClient('kill_switch', env),
    parseShrinkActionsConfig(env.DETENT_SHRINK_ACTIONS), { ownsClient: true }) : undefined;
  const runTurn: ControlPlaneOptions['onTurn'] = ({ binding, mode, token, body, onProgress }) =>
    sessions.runExclusive(binding, mode, async session => {
      const prepared: PreparedTurn = providers.prepareTurn
        ? await providers.prepareTurn({ mode, binding, token, body, session })
        : { endpoint: { binding, mode, workspace: session.workspace, token, url: required('BOT_MCP_URL'), readonlyPaths: [] } };
      try {
        const input = { prompt: body, endpoint: prepared.endpoint, readonlyPaths: prepared.readonlyPaths,
          env: prepared.env, session, onProgress, onTiming };
        const result = await (mode === 'lab' ? runner.runIsolatedLab(input) : runner.runHotChat(input));
        return prepared.finalize ? await prepared.finalize(result) : result.finalText;
      } finally {
        await prepared.close?.();
      }
    });
  const server = createControlPlaneServer({
    ...providers, ...secrets, botUserId, projectId, client,
    inbox, approvals, projector, killSwitch, killSwitchSecret,
    selectMode: providers.selectMode ?? (() => z.enum(['lab', 'hot-chat']).parse(env.DETENT_MODE ?? 'hot-chat')),
    async onTurn(input) {
      const start = performance.now();
      const { mode } = input;
      try {
        const result = await runTurn(input);
        const status = typeof result === 'string' ? 'done' : turnResult.parse(result).status;
        onTiming({ event: 'turn_complete', timestamp: now(), mode, status, elapsedMs: performance.now() - start });
        return result;
      } catch (error) {
        onTiming({ event: 'turn_failed', timestamp: now(), mode, status: 'blocked',
          elapsedMs: performance.now() - start, reasonCode: safeReasonCode(error) });
        throw error;
      }
    },
  });
  const host = env.HOST ?? '0.0.0.0';
  server.listen(id.max(65535).parse(Number(env.PORT ?? 3000)), host);
  async function shutdown() {
    const stopping = server.stopRecovery();
    await new Promise<void>(resolve => server.close(() => resolve()));
    try {
      await stopping;
      await server.drain();
    } finally {
      try {
        await providers.close?.();
      } finally {
        await Promise.all([inbox.close(), approvals.close(), ...(killSwitch ? [killSwitch.close()] : []),
          sessions.close(), controlClient.close()]);
      }
    }
  }
  let closing: Promise<void> | undefined;
  function stop() {
    closing ??= shutdown().catch(error => {
      logError(error, { phase: 'shutdown' });
      process.exitCode = 1;
    });
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
