import { z } from 'zod'
import { nameSchema, providerIdSchema, shaSchema, threadIdSchema, type Envelope, type ThreadKey } from '../contracts/domain.js'
import type { Enrollment } from '../config.js'
import { check } from '../contracts/errors.js'

const glob = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.*?/-]+$/)
  .refine(s => !s.includes('..') && !s.includes('//') && (s.match(/[?*]/g)?.length ?? 0) <= 8)
export const policySchema = z.strictObject({
  version:z.literal(1),
  rules:z.array(z.strictObject({
    id:nameSchema,
    match:z.strictObject({event:z.enum(['push','pipeline','monitor']),ref:glob.optional(),
      status:nameSchema.optional(),action:nameSchema.optional()}),
    route:z.discriminatedUnion('kind',[
      z.strictObject({kind:z.literal('mr'),correlation:z.literal('unique-source-pipeline'),fallback:threadIdSchema.optional()}),
      z.strictObject({kind:z.literal('ops'),correlation:threadIdSchema}),
    ]),
    wake:z.boolean(),
  })).max(128),
}).refine(p => new Set(p.rules.map(r=>r.id)).size === p.rules.length)
export type Policy = z.infer<typeof policySchema>

export function validatePolicy(value:unknown,b:Enrollment):Policy {
  const policy = policySchema.parse(value)
  for (const {match,route} of policy.rules) {
    if (route.kind === 'mr') {
      check(match.event === 'pipeline' && (!route.fallback || b.opsThreads.includes(route.fallback)),'HUB_INVALID')
    } else check(b.opsThreads.includes(route.correlation),'HUB_INVALID')
  }
  return policy
}

// Whole-ref glob. A star spans slashes. No regex backtracking or expansion.
export function refMatches(pattern:string,ref:string) {
  if (!glob.safeParse(pattern).success || ref.length > 255) return false
  const states = new Uint8Array(ref.length + 1)
  states[0] = 1
  for (const char of pattern) {
    if (char === '*') {
      for (let i=1;i<=ref.length;i++) states[i] ||= states[i-1]!
    } else {
      for (let i=ref.length;i>0;i--) states[i] = char === '?' || char === ref[i-1] ? states[i-1]! : 0
      states[0] = 0
    }
  }
  return !!states[ref.length]
}

export interface PipelineMatch {
  projectId:string; pipelineId:string; sha:string; ref:string; iid:string
  current:boolean; status:string
}
/** Complete canonical results, including current MR source head and pipeline status. */
export type Correlate = (binding:Enrollment, pipelineId:string) => Promise<readonly PipelineMatch[]>

export async function resolveRule(policy:Policy,e:Envelope,b:Enrollment,correlate?:Correlate):Promise<ThreadKey|null> {
  const rule = policy.rules.find(({match:m})=>m.event === e.event &&
    (!m.action || e.action === m.action) && (!m.status || e.status === m.status) &&
    (!m.ref || (!!e.ref && refMatches(m.ref,e.ref))))
  if (!rule?.wake) return null
  const {instance,projectId} = b
  const ops = (threadId:string):ThreadKey => ({instance,projectId,kind:'ops',threadId})
  const route = rule.route
  if (route.kind === 'ops') return ops(route.correlation)
  const evidence = e.evidence
  if (!correlate || !e.ref || !e.status || !evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
    !shaSchema.safeParse(evidence.sha).success) return null
  const matches = await correlate(b,e.providerObject.id)
  if (!matches.every(m => m.projectId === projectId && m.pipelineId === e.providerObject.id &&
    m.current === true && m.sha === evidence.sha && m.ref === e.ref && m.status === e.status &&
    providerIdSchema.safeParse(m.iid).success)) return null
  if (matches.length === 1) return {instance,projectId,kind:'mr',threadId:matches[0]!.iid}
  return route.fallback ? ops(route.fallback) : null
}
