import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse, type AggregateReceipt } from '../../../clearinghouse/src/index.js';
import { digest } from '../../../effects/src/index.js';
import { overviewMarker } from '../../../gitlab/src/client.js';
import { createTestDatabase } from '../../../storage/tests/mysql-harness.js';
import { noRedirect, type Environment } from '../environment.js';
import { check } from '../evidence.js';
import type { BoundedGitLabObserver } from '../gitlab-observer.js';

const visible = ['code-mr', 'data-patch', 'config-switch', 'index-change'];
const description = '本单跟踪代码、数据、配置和索引四项交付。请用一句话概括本单的范围。';
const placeholder = '[高密级单元 · 详情留在受限来源仓]';
const snapshot = z.object({
  unit: z.object({ unitId: z.string(), unitKind: z.string(), source: z.string(), status: z.string(), updatedAt: z.iso.datetime() }),
  thread: z.object({ noteId: z.int().positive() }).optional(),
});

async function mint(ledger: EffectClearinghouse, unitId: string, iid: number) {
  const resourceScope = 'e2e/' + unitId;
  const target = { effectId: randomUUID(), targetDigest: digest([unitId, iid]) };
  const grantId = randomUUID(), reservationId = randomUUID(), attemptId = randomUUID();
  const change = { changeDigest: digest(target), authorizedTargetsDigest: digest([target]) };
  await ledger.issueGrant({ grantId, resourceScope, issueRef: '#' + iid, ...change,
    grantedBudget: 1, approverId: 'projection-fixture', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const binding = { resourceScope, grantId, reservationId };
  const fencingEpoch = await ledger.reserveAndAcquireEpoch({ ...binding, requestedBudget: 1 });
  await ledger.prepareAttempt({ ...binding, ...target, attemptId, fencingEpoch });
  await ledger.markMayHaveApplied(attemptId, fencingEpoch, binding);
  await ledger.settleAttempt({ attemptId, outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
    evidenceDigest: digest([target, fencingEpoch]), evidenceSummary: 'E2E_PROJECTION' }, undefined, binding);
  await ledger.releaseReservation(reservationId);
  const receipt = await ledger.buildAggregateReceipt(resourceScope, grantId, { ...change, targets: [target] });
  check(receipt.settled && receipt.coverage?.complete && receipt.coverage.confirmedHere === 1, 'INVALID_RECEIPT');
  return receipt;
}

async function dispatch(env: Environment, issueIid: number, unitId: string, receipt: AggregateReceipt, pod: string) {
  const body = JSON.stringify({ eventId: randomUUID(), projectId: env.projectId, issueIid, unitId,
    classification: visible.includes(unitId) ? 'internal' : 'restricted', receipt });
  const signature = createHmac('sha256', env.callbackSecret).update(body).digest('hex');
  const res = await noRedirect(pod + '/callbacks/reconcile', { method: 'POST', body, signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', 'x-detent-signature': 'sha256=' + signature } });
  await res.body?.cancel();
  check(res.status === 202, 'CALLBACK_NOT_ACCEPTED');
}

export async function parallelUnits(env: Environment, gitlab: BoundedGitLabObserver) {
  check(env.controlAUrl !== env.controlBUrl && env.callbackSecret, 'TWO_PODS_REQUIRED');
  const sentinel = randomUUID();
  const ids = [...visible, 'secret-restricted-' + sentinel];
  const db = await createTestDatabase([{ domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }], { isolated: true });
  try {
    const ledger = new EffectClearinghouse(db.client, randomBytes(32));
    const iid = await gitlab.createIssue('Wave 4 parallel units E2E', description);
    async function observe() {
      const notes = await gitlab.getNotes(iid);
      check(!notes.some(n => n.body.includes(sentinel) || n.body.includes('secret-restricted-')), 'RESTRICTED_LEAK');
      const overviews = notes.filter(n => n.body.startsWith(overviewMarker));
      check(overviews.length <= 1, 'DUPLICATE_OVERVIEW');
      const [overview] = overviews;
      if (!overview) return;
      check(overview.author.id === env.botUserId, 'INVALID_OVERVIEW_AUTHOR');
      const units = [...overview.body.matchAll(/<!-- detent:unit (.+) -->/g)].map(m => snapshot.parse(JSON.parse(m[1])));
      const chats = units.filter(({ unit }) => unit.unitId.startsWith('chat-') && unit.unitKind === 'conversation' &&
        unit.source === 'turn');
      check(chats.length <= 1, 'EXTRA_UNITS');
      const [chat] = chats;
      check(chat?.unit.status !== 'blocked', 'CHAT_BLOCKED');
      if (chat?.unit.status !== 'done') return;
      check(!notes.some(n => n.author.id === env.botUserId && !n.system &&
        n.id !== overview.id && n.id !== chat.thread?.noteId), 'BOT_COMMENT_SPAM');
      return { overview, units, chat: chat.unit };
    }
    // Issue-open and the human note share a queue and a single projected conversation.
    let opening: Awaited<ReturnType<typeof observe>>;
    await gitlab.pollUntil(async () => {
      opening = await observe();
      return !!opening;
    });
    const receipts: AggregateReceipt[] = [];
    for (const id of ids) receipts.push(await mint(ledger, id, iid));
    const sent = await Promise.allSettled([
      ...ids.map((unit, i) => dispatch(env, iid, unit, receipts[i], i < 2 ? env.controlAUrl : env.controlBUrl)),
      gitlab.createNote(iid, '请简要说明本单当前可见的交付进度。'),
    ]);
    check(sent.every(r => r.status === 'fulfilled'), 'PARALLEL_DISPATCH_FAILED');
    await gitlab.pollUntil(async () => {
      const current = await observe();
      if (!current || !opening) return false;
      const { overview, units, chat } = current;
      check(overview.id === opening.overview.id && chat.unitId === opening.chat.unitId, 'PROJECTION_REPLACED');
      if (Date.parse(chat.updatedAt) <= Date.parse(opening.chat.updatedAt)) return false;
      if (!visible.every(id => units.some(({ unit }) => unit.unitId === id && unit.unitKind === 'delivery' &&
          unit.source === 'receipt' && unit.status === 'done')) ||
          !overview.body.includes(placeholder)) return false;
      check(units.length === 5 && overview.body.split(placeholder).length === 2, 'EXTRA_UNITS');
      const issue = await gitlab.getIssue(iid);
      check(issue.description === description, 'DESCRIPTION_OVERWRITTEN');
      return issue.labels.includes('bot::done');
    });
    return { visible: visible.length, conversations: 1, completedTurns: 2, placeholders: 1, overviews: 1, callbacks: sent.length - 1 };
  } finally {
    try { await gitlab.closeAll(); } finally { await db.close(); }
  }
}
