import { z } from 'zod';
import type { Baseline, Plan } from './target.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const condition = z.strictObject({
  source: z.string().regex(/^[\w.-]{1,80}$/), threshold: z.number(),
  windows: z.int().min(1).max(30), windowMs: z.int().min(1000).max(600000),
  samples: z.int().min(1).max(1000),
});
export type Condition = z.infer<typeof condition>;
const sample = z.strictObject({ source: z.string(), start: z.int(), end: z.int(),
  samples: z.int(), complete: z.literal(true), value: z.number() });

// Only the latest fully closed, aligned windows after the human decision count.
export function crossed(rule: Condition, series: unknown, since: number, now: number) {
  const result = z.array(sample).length(rule.windows).safeParse(series);
  const end = now - now % rule.windowMs;
  return result.success && result.data.every((s, i) => s.source === rule.source && s.samples === rule.samples &&
    s.start >= since && s.start === end - (rule.windows - i) * rule.windowMs &&
    s.end === s.start + rule.windowMs && s.value > rule.threshold);
}

const pointer = z.strictObject({ artifact: sha, weight: z.int().min(0).max(100) });
export const rollout = z.strictObject({ current: pointer, anchor: pointer, verified: z.array(sha).min(1).max(100) });

export function deployPlan(policy: { artifact: string; anchor: string; condition?: Condition }, input: unknown, live: Baseline): Plan {
  const { current, anchor, verified } = rollout.parse(live.state);
  const rule = policy.condition;
  const next = rule ? anchor : pointer.extend({ artifact: sha.default(policy.artifact) }).parse(input);
  if (rule) z.strictObject({}).parse(input);
  if (anchor.artifact !== policy.anchor || !verified.includes(anchor.artifact) ||
      !verified.includes(next.artifact) || (rule ? current.artifact : next.artifact) !== policy.artifact ||
      current.artifact === next.artifact && current.weight === next.weight) throw Error('ARTIFACT_MISMATCH');
  const delta = current.artifact === next.artifact ? Math.abs(next.weight - current.weight) : 100;
  return { payload: { current, next, anchor }, units: 1, condition: rule,
    impact: (rule ? '退回已核实的锚点' : '切换制品流量') + '，从 ' + current.artifact.slice(0, 12) + ' 的 ' +
      current.weight + '% 调至 ' + next.artifact.slice(0, 12) + ' 的 ' + next.weight + '%。最多影响 ' +
      delta + ' 个百分点的请求。已核实退路为 ' + anchor.artifact.slice(0, 12) + '，权重 ' + anchor.weight + '%。' };
}
