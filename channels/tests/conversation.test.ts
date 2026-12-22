import { expect, it } from 'vitest';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { answer, partition, type Partition } from '../colleague.ts';
it('takes only a terminal root answer and separates every identity dimension', () => {
  const assistant = (value: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: value }] } } });
  const result = { events: [assistant('transition'), assistant('last')], finishReason: 'completed', finalResponse: 'first' } as unknown as RunResult;
  expect(answer(result)).toBe('first');
  expect(answer({ ...result, finalResponse: '' })).toBe('last');
  expect(() => answer({ ...result, finishReason: 'aborted' })).toThrow();
  const p: Partition = { channel: 'cli', permissionDomain: 'ops', projectId: 1, topic: 'mr/2',
    threadScope: 'one', speakerId: '7', audience: 'restricted', internal: true };
  expect(new Set([partition(p), ...Object.keys(p).map(k => partition({ ...p, [k]: 'other' }))]).size).toBe(9);
});
