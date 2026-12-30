import { z } from 'zod'

export type SafeJSON = null | boolean | string | number | SafeJSON[] | { [key: string]: SafeJSON }

function finiteJson(value: unknown, depth = 0, budget = { left: 100000 }): value is SafeJSON {
  if (--budget.left < 0 || depth > 48) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  const array = Array.isArray(value)
  if (!array && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return false
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) return false
  return keys.every(key => {
    if (array && key === 'length') return true
    if (typeof key !== 'string' || key === '__proto__' || (array && !/^(0|[1-9]\d*)$/.test(key))) return false
    const d = Object.getOwnPropertyDescriptor(value, key)
    return d?.enumerable && 'value' in d && finiteJson(d.value, depth + 1, budget)
  })
}

export const safeJsonSchema = z.custom<SafeJSON>(v => finiteJson(v))
export const providerIdSchema = z.string().regex(/^[1-9]\d{0,19}$/)
export const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/)
export const threadIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/)
export const refSchema = z.string().max(255).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]*$/)
  .refine(s => !s.includes('..') && !s.endsWith('.') &&
    s.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')))
export const shaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const provenanceSchema = z.enum(['webhook','ci','monitor','direct-human','dev-cli','recovery'])
export const eventKindSchema = z.enum(['issue','merge_request','note','push','pipeline','monitor','im','dev'])
export const threadKeySchema = z.strictObject({
  instance: z.string().min(1).max(255), projectId: providerIdSchema,
  kind: z.enum(['issue','mr','discussion','im','ops']), threadId: threadIdSchema,
}).refine(t => !['issue','mr'].includes(t.kind) || providerIdSchema.safeParse(t.threadId).success)

export const envelopeSchema = z.strictObject({
  key: z.string().min(1).max(256), installationId: nameSchema,
  instance: z.string().min(1).max(255), projectId: providerIdSchema, project: nameSchema,
  event: eventKindSchema, origin: provenanceSchema,
  providerObject: z.strictObject({kind: nameSchema, id: threadIdSchema}),
  actorId: providerIdSchema.optional(), receivedAt: z.iso.datetime({offset:true}),
  evidence: safeJsonSchema, ref: refSchema.optional(), status: nameSchema.optional(),
  action: nameSchema.optional(), thread: threadKeySchema.optional(),
}).refine(e => !e.thread || (e.thread.projectId === e.projectId && e.thread.instance === e.instance))
  .refine(e => e.origin !== 'direct-human' || (!!e.actorId && ['issue','note','im'].includes(e.event)))
  .refine(e => !['issue','merge_request','note','pipeline'].includes(e.event) ||
    providerIdSchema.safeParse(e.providerObject.id).success)

export type ProjectKey = string
export type Provenance = z.infer<typeof provenanceSchema>
export type EventKind = z.infer<typeof eventKindSchema>
export type ThreadKey = z.infer<typeof threadKeySchema>
export type Envelope = z.infer<typeof envelopeSchema>
export type Lease = { routeId: bigint; sessionId: string; bootId: string; epoch: bigint }
export type WakeDecision = {kind:'ignore'; reason:string} | {kind:'route'; route:ThreadKey; revision:string}
export type WakeBatch = {
  id:string; lease:Lease; route:ThreadKey; project:ProjectKey; revision:string
  origin:Provenance; eventIds:bigint[]; message?:SafeJSON
}
export type Outcome = 'done'|'blocked'|'retryable'|'needs_review'
export type ReplyBinding = {route: ThreadKey; discussionId?:string}
export type VerifiedGrant = {actorId:string; batchId:string; action:string; target:string; route:ThreadKey}
export type ToolScope = {
  route:ThreadKey; project:ProjectKey; lease:Lease; batchId:string; revision:string
  classification:string; capabilities:readonly string[]; reply?:ReplyBinding; grant?:VerifiedGrant
}
