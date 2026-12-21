import { z } from 'zod';
import { adapterAction } from '../adapters/schema.ts';
import { classification, observation, type Limits } from './types.ts';
import { branch, gitPlan } from './git.ts';
import { dbPlan, rowSet, rowSnapshot } from './db.ts';
import { destination, httpPlan } from './http.ts';
import { condition, deployPlan, rollout } from './deploy.ts';
import type { Baseline, Plan, Target } from './target.ts';

const name = z.string().regex(/^[\w.-]{1,80}$/);
const resourceScope = z.string().regex(/^[\w.:-]{1,256}$/);
const operation = z.string().regex(/^[\w.-]{1,256}$/);
const artifact = z.string().regex(/^[a-f0-9]{64}$/);
export const policy = z.strictObject({
  target: operation, operation, resourceScope, level: classification, domain: name,
  project: z.string().min(1), approvers: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}:[a-zA-Z0-9._-]{1,128}$/)).nonempty(),
  minApprovers: z.int().positive().max(10).optional(), delegatedAutoApprove: z.boolean().optional(),
  resourceKeys: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
  callerProjects: z.array(z.string().min(1)).optional(),
  cumulativeBudget: z.boolean().optional(),
  ttlSeconds: z.int().positive().max(3600), budgetKey: operation, unknowns: z.string().min(1).max(256),
  action: z.discriminatedUnion('kind', [
    adapterAction, branch.extend({ kind: z.literal('git') }),
    rowSet.extend({ kind: z.literal('db') }), destination.extend({ kind: z.literal('http') }),
    z.strictObject({ kind: z.literal('deploy'), artifact, anchor: artifact, condition: condition.optional() }),
  ]),
});
export type Policy = z.infer<typeof policy>;
export type Registration = { policy: Policy; endpoint: Target; origin: string };

export function plan({ action }: Policy, input: unknown, live: Baseline): Plan {
  switch (action.kind) {
    case 'adapter': throw Error('ASYNC_PLAN_REQUIRED');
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
