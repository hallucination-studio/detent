import { z } from 'zod';
import { classification, observation, type Limits } from './types.ts';
import { assetPlan, template } from './jumpserver.ts';
import { branch, gitPlan } from './git.ts';
import { dbPlan, rowSet, rowSnapshot } from './db.ts';
import { destination, httpPlan } from './http.ts';
import { condition, deployPlan, rollout } from './deploy.ts';
import type { Baseline, Plan, Target } from './target.ts';

const name = z.string().regex(/^[\w.-]{1,80}$/);
const artifact = z.string().regex(/^[a-f0-9]{64}$/);
export const policy = z.strictObject({
  target: name, operation: name, resourceScope: name, level: classification, domain: name,
  project: z.string().min(1), approvers: z.array(z.string().regex(/^(?:gitlab|uid):\d+$/)).nonempty(),
  ttlSeconds: z.int().positive().max(3600), budgetKey: name, unknowns: z.string().min(1).max(256),
  action: z.discriminatedUnion('kind', [
    template.extend({ kind: z.literal('jumpserver') }), branch.extend({ kind: z.literal('git') }),
    rowSet.extend({ kind: z.literal('db') }), destination.extend({ kind: z.literal('http') }),
    z.strictObject({ kind: z.literal('deploy'), artifact, anchor: artifact, condition: condition.optional() }),
  ]),
});
export type Policy = z.infer<typeof policy>;
export type Registration = { policy: Policy; endpoint: Target; origin: string };

export function plan({ action }: Policy, input: unknown, live: Baseline): Plan {
  switch (action.kind) {
    case 'jumpserver': return assetPlan(action, input);
    case 'http': return httpPlan(action, input);
    case 'git': return gitPlan(action, input, live);
    case 'db': return dbPlan(action, input, live);
    case 'deploy': return deployPlan(action, input, live);
  }
}

export async function inspect(reg: Registration, kind: 'db' | 'deploy', limits: Limits) {
  const { action, target } = reg.policy;
  if (kind !== action.kind) throw Error('WRONG_SOURCE');
  const live = await reg.endpoint.read();
  if (action.kind === 'db') return rowSnapshot(target, live.state, action.keys, limits);
  const { current, anchor } = rollout.parse(live.state);
  return observation('deploy', target, 'ok', '当前流量与锚点', { data: { current, anchor, version: live.version } });
}
