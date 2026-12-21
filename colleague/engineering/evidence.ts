import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';
import { z } from 'zod';

const note = z.object({
  goal: z.string(),
  facts: z.array(z.object({ seq: z.number(), time: z.number(), source: z.string(), sample: z.string() })),
  hypotheses: z.array(z.string()),
  acceptance: z.array(z.string()),
});
type Note = z.infer<typeof note>;
export function fold(state: Note, event: SessionEvent): Note {
  const { type, seq, time } = event;
  if (type === 'user/message' && event.data.source.kind === 'user') {
    const goal = event.data.content.map(b => b.type === 'text' ? b.text : '').join('').slice(0, 600);
    return { goal, facts: [], hypotheses: [], acceptance: ['按原问题复核，区分实测与未知'] };
  }
  if (type !== 'tool/call' && type !== 'tool/result' && !type.startsWith('subagent/')) return state;
  const source = type === 'tool/call' ? event.data.name : type;
  const sample = type === 'tool/result' ? event.data.message.content.map(b => b.type === 'text' ? b.text : '').join('').slice(0, 240)
    : type === 'tool/call' ? event.data.arguments.slice(0, 120) : '分支事件';
  const facts = [...state.facts, { seq: Number(seq), time, source, sample }].slice(-8);
  return { ...state, facts, acceptance: ['write', 'edit'].includes(source)
    ? ['原失败样本原样重跑', '对照样本不退化', '保留可重跑实验'] : state.acceptance };
}

export const inject = ['sessionProjections'];
export async function apply(ctx: Context) {
  await ctx.sessionProjections.register<'colleague-evidence', Note>({ key: 'colleague-evidence', stateVersion: 1,
    stateSchema: note as unknown as ProjectionDefinition<string, Note>['stateSchema'], init: () => ({ goal: '', facts: [], hypotheses: [], acceptance: [] }), apply: fold });
}
