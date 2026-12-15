import { describe, expect, it } from 'vitest';
import { item } from '../../effects/tests/fixtures.js';
import { renderReceiptCard } from '../src/index.js';
import { setup } from './setup.js';

describe('seven end-to-end fault injections', () => {
  it('3 · late preference changes shrink the allowlist to 278 without substitution or later replay', async () => {
    const f = await setup();
    const grantId = await f.approve();
    f.drift.set('effect-0', { status: 'PREFERENCE_CHANGED' });
    const substitution = structuredClone(f.batch);
    substitution.items[0] = item(300);
    await expect(f.execute(grantId, substitution)).rejects.toThrow('FROZEN_CHANGE_MISMATCH');
    const result = await f.execute(grantId);
    expect(result).toMatchObject({ expected: 279, confirmed: 278, pending: 0, settled: true,
      exceptions: [{ kind: 'SKIPPED', reasonCode: 'PREFERENCE_CHANGED', targetRef: expect.stringMatching(/^R-/) }] });
    f.drift.clear();
    await f.execute(grantId);
    expect(f.calls).toEqual(f.batch.items.slice(1).map(i => i.effectId));
    const card = renderReceiptCard(result);
    expect(card).toContain('PREFERENCE_CHANGED');
    expect(card).not.toContain('private-target-0');
    expect(card).toContain(result.checkpointDigest);
  }, 300_000);
});
