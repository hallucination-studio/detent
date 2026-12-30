import { z } from 'zod'
import { nameSchema, providerIdSchema, refSchema, threadIdSchema } from './contracts/domain.js'
import { check, SafeError } from './contracts/errors.js'

export type Mode = 'dev' | 'production'

const unique = (items: string[]) => new Set(items).size === items.length
const names = z.array(nameSchema).max(128).refine(unique).default([])
const strictInstance = z.url({protocol:/^https$/}).refine(s => new URL(s).origin === s)
const devInstance = z.url({protocol:/^https?$/}).refine(s => new URL(s).origin === s)

function makeEnrollmentSchema(instance: typeof strictInstance) {
  return z.strictObject({
    installationId: nameSchema, instance,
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
}

function makeEnrollmentsSchema(schema: ReturnType<typeof makeEnrollmentSchema>) {
  return z.array(schema).min(1).refine(bs =>
    unique(bs.map(b => b.installationId)) && unique(bs.map(b => b.project)) &&
    unique(bs.map(b => b.instance + '/' + b.projectId)) &&
    bs.every(b => bs.every(other => b.instance !== other.instance || (b.botId === other.botId &&
      (b.hubProjectId !== other.hubProjectId || b.protectedRef === other.protectedRef)))))
}

export const enrollmentSchema = makeEnrollmentSchema(strictInstance)
export type Enrollment = z.output<typeof enrollmentSchema>
export const enrollmentsSchema = makeEnrollmentsSchema(enrollmentSchema)

const devEnrollmentsSchema = makeEnrollmentsSchema(makeEnrollmentSchema(devInstance))

export function enrollmentsSchemaForMode(mode: Mode = 'production') {
  return mode === 'dev' ? devEnrollmentsSchema : enrollmentsSchema
}

const secretSchema = z.string().regex(/^[!-~]{16,256}$/)
export const hookSecretsSchema = z.array(secretSchema).min(1).max(2).refine(unique)
const file = z.string().regex(/^\/[^\0]+$/)
const port = z.coerce.number().int().min(1).max(65535)
const apiKeyEnvSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,95}_API_KEY$/)
  .refine(key => !/gitlab|mysql|prometheus|password|secret|token|hook/i.test(key)).default('DEEPSEEK_API_KEY')
const customModelSchema = z.string().regex(/^[a-zA-Z0-9._:/-]{1,128}$/)
function makeOpenAiBaseUrlSchema(mode: Mode) {
  const protocol = mode === 'dev' ? /^https?:$/ : /^https:$/
  return z.string().min(1).refine(raw => {
    try {
      const url = new URL(raw)
      return protocol.test(url.protocol) && !url.username && !url.password && Boolean(url.host)
    } catch {
      return false
    }
  })
}
export const modelOptionsSchema = z.strictObject({
  provider: z.literal('deepseek-official').default('deepseek-official'),
  model: z.enum(['deepseek-v4-pro','deepseek-flash']).default('deepseek-v4-pro'),
  baseURL: z.literal('https://api.deepseek.com/anthropic').default('https://api.deepseek.com/anthropic'),
  apiKeyEnv: apiKeyEnvSchema,
})
function makeModelOptionsSchema(mode: Mode) {
  return z.preprocess(
    input => {
      if (input && typeof input === 'object' && !Array.isArray(input) &&
          (!('provider' in input) || input.provider === undefined)) {
        return { ...input, provider: 'deepseek-official' }
      }
      return input
    },
    z.discriminatedUnion('provider', [
      modelOptionsSchema,
      z.strictObject({
        provider: z.literal('openai-compatible'),
        model: customModelSchema,
        baseURL: makeOpenAiBaseUrlSchema(mode),
        apiKeyEnv: apiKeyEnvSchema,
      }),
    ]),
  )
}
const prodModelOptionsSchema = makeModelOptionsSchema('production')
const devModelOptionsSchema = makeModelOptionsSchema('dev')
export function modelOptionsSchemaForMode(mode: Mode = 'production') {
  return mode === 'dev' ? devModelOptionsSchema : prodModelOptionsSchema
}
export interface ModelConfig {
  provider?: string
  model?: string
  baseURL?: string
  apiKeyEnv?: string
}
const envSchema = z.object({
  DETENT_ENROLLMENTS: z.string().min(1), DETENT_HOOK_SECRETS_FILE: file,
  DETENT_GITLAB_TOKEN_FILE: file, DETENT_PORT: port.default(8080),
  DETENT_MYSQL_HOST: z.string().regex(/^[a-zA-Z0-9._:-]{1,253}$/).default('127.0.0.1'),
  DETENT_MYSQL_PORT: port.default(3306),
  DETENT_MYSQL_USER: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/).default('detent'),
  DETENT_MYSQL_DATABASE: z.string().regex(/^[a-zA-Z0-9_]{1,64}$/).default('detent'),
  DETENT_MYSQL_PASSWORD_FILE: file.optional(), DETENT_MYSQL_CA_FILE: file.optional(),
  DETENT_MODEL_PROVIDER: z.enum(['deepseek-official','openai-compatible']).optional(),
  DETENT_MODEL: z.string().min(1).optional(),
  DETENT_MODEL_NAME: z.string().min(1).optional(),
  DETENT_MODEL_BASE_URL: z.string().min(1).optional(),
  DEEPSEEK_BASE_URL: z.string().min(1).optional(),
  DETENT_MODEL_API_KEY_ENV: z.string().min(1).optional(),
  DETENT_TLS_PROXY: z.enum(['0','1']).default('0'),
  DETENT_MODE: z.enum(['dev','production']).default('production'),
})

/** Deployment data holds references only. The host passes mounted secrets to their respective adapters. */
export function loadConfig(env: NodeJS.ProcessEnv) {
  try {
    const vars = envSchema.parse(env)
    check(env.GITLAB_BOT_TOKEN === undefined && env.GITLAB_TOKEN === undefined, 'CONFIG_INVALID')
    const paths = [vars.DETENT_GITLAB_TOKEN_FILE, vars.DETENT_HOOK_SECRETS_FILE,
      vars.DETENT_MYSQL_PASSWORD_FILE, vars.DETENT_MYSQL_CA_FILE]
    check(unique(paths.filter(p => p !== undefined)), 'CONFIG_INVALID')
    const provider = vars.DETENT_MODEL_PROVIDER ?? 'deepseek-official'
    const model = vars.DETENT_MODEL ?? vars.DETENT_MODEL_NAME
    const baseURL = vars.DETENT_MODEL_BASE_URL ?? (provider === 'openai-compatible' ? vars.DEEPSEEK_BASE_URL : undefined)
    const rawModelConfig: ModelConfig = { provider }
    if (model !== undefined) rawModelConfig.model = model
    if (baseURL !== undefined) rawModelConfig.baseURL = baseURL
    if (vars.DETENT_MODEL_API_KEY_ENV !== undefined) rawModelConfig.apiKeyEnv = vars.DETENT_MODEL_API_KEY_ENV
    const modelConfig: ModelConfig = modelOptionsSchemaForMode(vars.DETENT_MODE).parse(rawModelConfig)
    return {
      enrollments: enrollmentsSchemaForMode(vars.DETENT_MODE).parse(JSON.parse(vars.DETENT_ENROLLMENTS)),
      hookSecretsFile: vars.DETENT_HOOK_SECRETS_FILE, gitlabTokenFile: vars.DETENT_GITLAB_TOKEN_FILE,
      port: vars.DETENT_PORT, mode: vars.DETENT_MODE, modelConfig,
      tlsProxy: vars.DETENT_TLS_PROXY === '1',
      mysql: {
        host:vars.DETENT_MYSQL_HOST, port:vars.DETENT_MYSQL_PORT,
        database:vars.DETENT_MYSQL_DATABASE, user:vars.DETENT_MYSQL_USER,
        passwordFile:vars.DETENT_MYSQL_PASSWORD_FILE, caFile:vars.DETENT_MYSQL_CA_FILE,
      },
    }
  } catch { throw new SafeError('CONFIG_INVALID') }
}
export type Config = ReturnType<typeof loadConfig>
