import { z } from 'zod'
import { nameSchema, providerIdSchema, refSchema, threadIdSchema } from './contracts/domain.js'
import { check, SafeError } from './contracts/errors.js'

const unique = (items: string[]) => new Set(items).size === items.length
const names = z.array(nameSchema).max(128).refine(unique).default([])
export const enrollmentSchema = z.strictObject({
  installationId: nameSchema, instance: z.url({protocol:/^https$/}).refine(s => new URL(s).origin === s),
  project: nameSchema, projectId: providerIdSchema, botId: providerIdSchema,
  hookId: threadIdSchema.optional(),
  retryHeader: z.enum(['idempotency-key','x-gitlab-event-uuid']).optional(),
  humans: z.array(providerIdSchema).refine(unique).default([]),
  hubProjectId: providerIdSchema, protectedRef: refSchema,
  targets: names, capabilities: names, sharedSkills: names, recipes: names,
  opsThreads: z.array(threadIdSchema).refine(unique).default([]),
  discussions: z.array(threadIdSchema).refine(unique).default([]),
  companions: z.array(z.strictObject({
    projectId: providerIdSchema, operations: z.array(z.enum(['read','propose_mr'])).min(1),
    paths: z.array(refSchema).min(1),
  })).default([]),
}).refine(b => !b.humans.includes(b.botId) && unique([b.projectId,...b.companions.map(c => c.projectId)]))

export type Enrollment = z.output<typeof enrollmentSchema>
export const enrollmentsSchema = z.array(enrollmentSchema).min(1).refine(bs =>
  unique(bs.map(b => b.installationId)) && unique(bs.map(b => b.project)) &&
  unique(bs.map(b => b.instance + '/' + b.projectId)) &&
  bs.every(b => bs.every(other => b.instance !== other.instance || (b.botId === other.botId &&
    (b.hubProjectId !== other.hubProjectId || b.protectedRef === other.protectedRef)))))

const secretSchema = z.string().regex(/^[!-~]{16,256}$/)
export const hookSecretsSchema = z.array(secretSchema).min(1).max(2).refine(unique)
const file = z.string().regex(/^\/[^\0]+$/)
const envSchema = z.object({
  DETENT_ENROLLMENTS: z.string().min(1), DETENT_HOOK_SECRETS_FILE: file,
  DETENT_GITLAB_TOKEN_FILE: file, DETENT_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DETENT_MODE: z.enum(['dev','production']).default('production'),
})

/** Deployment data holds references only. The host passes mounted secrets to their respective adapters. */
export function loadConfig(env: NodeJS.ProcessEnv) {
  try {
    const vars = envSchema.parse(env)
    check(env.GITLAB_BOT_TOKEN === undefined && env.GITLAB_TOKEN === undefined, 'CONFIG_INVALID')
    check(vars.DETENT_GITLAB_TOKEN_FILE !== vars.DETENT_HOOK_SECRETS_FILE, 'CONFIG_INVALID')
    return {
      enrollments: enrollmentsSchema.parse(JSON.parse(vars.DETENT_ENROLLMENTS)),
      hookSecretsFile: vars.DETENT_HOOK_SECRETS_FILE, gitlabTokenFile: vars.DETENT_GITLAB_TOKEN_FILE,
      port: vars.DETENT_PORT, mode: vars.DETENT_MODE,
    }
  } catch { throw new SafeError('CONFIG_INVALID') }
}
export type Config = ReturnType<typeof loadConfig>
