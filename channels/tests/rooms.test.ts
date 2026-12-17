import { expect, it, vi } from 'vitest';
import * as executor from '../../executor/index.ts';
import { Colleague, type Partition } from '../colleague.ts';

it('skips a busy oldest room, evicts the next idle one and never allocates a seventeenth busy Lab', async () => {
  const rooms: number[] = [];
  const pending = Promise.withResolvers<void>();
  const open = vi.spyOn(executor, 'openLab').mockImplementation(async (_, identity) => ({
    expiresAt: Date.now() + 60000,
    async run(input: string) {
      if (input === 'hold') await pending.promise;
      return { finishReason: 'completed', finalResponse: 'answer' };
    },
    clean: (s: string) => s,
    async close() { rooms.push(Number(identity.speakerId)); },
  } as Awaited<ReturnType<typeof executor.openLab>>));
  const brain = new Colleague({ apiKey: 'unused' });
  const ask = (i: number, input = 'hello') => {
    const owner: Partition = { channel: 'cli', permissionDomain: 'd', projectId: 'p', speakerId: String(i),
      audience: 'internal', internal: false, topic: 'local', threadScope: 'terminal' };
    return brain.ask(owner, input, async () => true);
  };
  try {
    for (let i = 0; i < 16; i++) await ask(i);
    const first = ask(0, 'hold');
    await ask(16);
    expect(rooms).toEqual([1]);
    const rest = Array.from({ length: 15 }, (_, i) => ask(i + 2, 'hold'));
    await expect(ask(17)).rejects.toThrow('LAB_LIMIT');
    expect(open).toHaveBeenCalledTimes(17);
    pending.resolve();
    await Promise.all([first, ...rest]);
  } finally {
    pending.resolve();
    await brain.close();
  }
});
