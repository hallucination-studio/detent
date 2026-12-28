import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { resourceScope, setup } from './fixture.js';

it.concurrent.for(['receipts', 'item_exceptions', 'checkpoints'])('detects tampering in %s', async (table, ctx) => {
  const { db, ledger, other, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await ledger.exportSignedCheckpoint();
  const [row] = await db.client.query<{ body: Buffer }>(`SELECT body FROM ${table} WHERE seq=1`);
  const forged = { ...JSON.parse(row.body.toString()), signature: 'forged' };
  await db.client.execute(`UPDATE ${table} SET body=? WHERE seq=1`, [Buffer.from(JSON.stringify(forged))]);
  if (table === 'receipts') await expect(other.latestReceipt(forged.attemptId)).rejects.toThrow('AUDIT_TAMPERED');
  await expect(other.exportSignedCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});

it.concurrent.for(['receipts', 'item_exceptions', 'checkpoints'])('detects deletion from %s on aggregate reuse', async (table, ctx) => {
  const { db, ledger, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await db.client.execute(`DELETE FROM ${table}`);
  await expect(ledger.buildAggregateReceipt(resourceScope)).rejects.toThrow('AUDIT_TAMPERED');
});

it.concurrent('rejects a validly signed receipt replayed at a different position', async ctx => {
  const { db, ledger, send, settle } = await setup(ctx);
  const receipt = await settle((await send()).attemptId);
  await db.client.execute('INSERT INTO receipts(seq,attempt_id,key_id,body) SELECT 2,attempt_id,key_id,body FROM receipts');
  await expect(ledger.latestReceipt(receipt.attemptId)).rejects.toThrow('AUDIT_TAMPERED');
  await expect(ledger.listReceipts()).rejects.toThrow('AUDIT_TAMPERED');
});

it.concurrent('O(1) checkpoints stay <= 1024 bytes and repeated buildAggregateReceipt writes zero extra checkpoints when unchanged', async ctx => {
  const { db, ledger, other, send, settle } = await setup(ctx);
  const initial = await ledger.buildAggregateReceipt(resourceScope);
  for (let i = 0; i < 12; i++) await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  const changed = await ledger.buildAggregateReceipt(resourceScope);
  expect(changed.sequence).toBe(initial.sequence + 1);
  expect(changed.signedReceipts.count).toBe(12);
  expect(changed.exceptions).toHaveLength(12);
  for (const reader of [other, ledger, other]) expect(await reader.buildAggregateReceipt(resourceScope)).toEqual(changed);
  const rows = await db.client.query<{ body: Buffer }>('SELECT body FROM checkpoints');
  expect(rows).toHaveLength(2);
  for (const { body } of rows) expect(body.length).toBeLessThanOrEqual(1024);
  const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  async function chain(table: 'receipts' | 'item_exceptions') {
    const facts = await db.client.query<{ seq: string; body: Buffer }>(`SELECT seq,body FROM ${table} ORDER BY seq`);
    return facts.reduce((prev, row) => sha([prev, row.seq, sha(row.body)].join(':')), sha('detent-chain-v2'));
  }
  expect(await ledger.exportSignedCheckpoint()).toMatchObject({ sequence: 3, receiptCount: 12, exceptionCount: 12,
    previousCheckpointDigest: changed.checkpointDigest, receiptChainDigest: await chain('receipts'),
    exceptionChainDigest: await chain('item_exceptions') });
});

it.concurrent.for(['receipts', 'item_exceptions', 'checkpoints'])('verifies only the signed tail and detects damage in %s', async (table, ctx) => {
  const { ledger, db, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  expect(await ledger.readFactsSinceCheckpoint()).toMatchObject({ checkpointSequence: 0, receipts: [{ seq: 1 }],
    exceptions: [{ seq: 1 }], hasPendingReconcile: false });
  await ledger.exportSignedCheckpoint();
  const sent = await send();
  expect(await ledger.readFactsSinceCheckpoint(resourceScope)).toEqual({ checkpointSequence: 1, receipts: [],
    exceptions: [], hasPendingReconcile: true });
  await settle(sent.attemptId, 'PROVEN_NO_EFFECT', 0);
  expect(await ledger.readFactsSinceCheckpoint('unrelated')).toMatchObject({ receipts: [], exceptions: [] });
  await db.client.execute("UPDATE receipts SET body='damaged-prefix' WHERE seq=1");
  expect(await ledger.readFactsSinceCheckpoint()).toMatchObject({ checkpointSequence: 1, receipts: [{ seq: 2 }],
    exceptions: [{ seq: 2 }], hasPendingReconcile: false });
  await expect(ledger.exportSignedCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
  await db.client.execute(`UPDATE ${table} SET body='damaged' WHERE seq=?`, [table === 'checkpoints' ? 1 : 2]);
  await expect(ledger.readFactsSinceCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});

it.concurrent('checks prefix counts even when the largest sequence is intact', async ctx => {
  const { ledger, db, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await settle((await send()).attemptId);
  await db.client.execute('DELETE FROM receipts WHERE seq=1');
  await expect(ledger.readFactsSinceCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});
