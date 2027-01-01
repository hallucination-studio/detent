import { z } from 'zod'

export const providerIdSchema = z.string().regex(/^[1-9]\d{0,19}$/)
export const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/)
export const threadIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/)
export const filePath=z.string().max(240).regex(/^[A-Za-z0-9._/-]+$/).refine(p=>p.split('/').every(s=>s&&!/^\.{1,2}$/.test(s)&&!s.endsWith('.')&&!/^(?:\.git|\.cache|\.ssh|\.aws|\.kube|\.netrc|\.npmrc|\.env(?:\..*)?|credentials.*|id_(?:rsa|ed25519)|.*\.(?:pem|p12|key))$/i.test(s)))
export const refSchema = z.string().max(255).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]*$/)
  .refine(s => !s.includes('..') && !s.endsWith('.') &&
    s.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')))
export const shaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const replyTargetSchema = z.strictObject({
  projectId:providerIdSchema, kind:z.enum(['issue','mr','commit']), iid:threadIdSchema,
  discussionId:threadIdSchema.optional(),
})
export type ReplyTarget = z.infer<typeof replyTargetSchema>
export const reportSchema = z.strictObject({projectId:providerIdSchema,issue:providerIdSchema,observation:nameSchema})
export const envelopeSchema = z.object({
  key:z.string(), instance:z.string(), projectId:providerIdSchema, project:z.string().max(1024),
  event:z.enum(['issue','merge_request','note','push','pipeline']),
  origin:z.enum(['webhook','ci','dev-cli']), receivedAt:z.iso.datetime(),
  providerObject:z.object({id:threadIdSchema}), actorId:providerIdSchema.optional(),
  ref:refSchema.optional(), status:nameSchema.optional(), action:nameSchema.optional(),
  evidence:z.object({sha:shaSchema.optional(),before:shaSchema.optional(),target:refSchema.optional(),
    tag:z.boolean().optional(),source:nameSchema.optional(),text:z.string().optional()}),
  report:reportSchema.optional(),
  reply:replyTargetSchema.optional(), instruction:z.string().optional(),
})
export type Envelope = z.infer<typeof envelopeSchema>
