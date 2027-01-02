import { z } from 'zod'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { nameSchema, providerIdSchema, refSchema } from './contracts/domain.js'
import { check, SafeError } from './contracts/errors.js'

export type Mode = 'dev' | 'production'

const unique = (items: string[]) => new Set(items).size === items.length
const strictInstance = z.url({protocol:/^https$/}).refine(s => new URL(s).origin === s)
const devInstance = z.url({protocol:/^https?$/}).refine(s => new URL(s).origin === s)

const secret = z.string().regex(/^[!-~]{1,256}$/)
const tokens = z.record(nameSchema,secret).refine(map=>Object.keys(map).length>0)
const file = z.string().regex(/^\/[^\0]+$/)
const hostLiteral = z.string().refine(s => isIP(s) !== 0 && !/^(?:0\.0\.0\.0|(?::|[0:]+)(?:0\.0\.0\.0)?)$/i.test(s))
const port = z.coerce.number().int().min(1).max(65535)
const apiKeyEnvSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,95}_API_KEY$/)
  .refine(key => !/gitlab|mysql|password|secret|token|hook/i.test(key)).default('DEEPSEEK_API_KEY')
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
  DETENT_GITLAB_ORIGIN: devInstance, DETENT_HUB_PROJECT_ID:providerIdSchema, DETENT_HUB_REF:refSchema.default('main'),
  DETENT_TOKENS:z.string().min(1), DETENT_WEBHOOK_SECRET:secret,
  DETENT_WEBHOOK_URL:z.url({protocol:/^https?$/}).optional(),
  DETENT_HOST: hostLiteral.default('127.0.0.1'), DETENT_PORT: port.default(8080),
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

export function loadConfig(env: NodeJS.ProcessEnv) {
  try {
    const vars = envSchema.parse(env)
    const source = vars.DETENT_TOKENS.trim()
    const credentials = tokens.parse(JSON.parse(source.startsWith('/') ? readFileSync(source,'utf8') : source))
    const paths = [source,vars.DETENT_MYSQL_PASSWORD_FILE,vars.DETENT_MYSQL_CA_FILE]
    check(unique(paths.filter(p => p !== undefined)), 'CONFIG_INVALID')
    if (vars.DETENT_WEBHOOK_URL) {
      const url = new URL(vars.DETENT_WEBHOOK_URL)
      check(!url.username && !url.password && (vars.DETENT_MODE==='dev'||url.protocol==='https:'),'CONFIG_INVALID')
    }
    const provider = vars.DETENT_MODEL_PROVIDER ?? 'deepseek-official'
    const model = vars.DETENT_MODEL ?? vars.DETENT_MODEL_NAME
    const baseURL = vars.DETENT_MODEL_BASE_URL ?? (provider === 'openai-compatible' ? vars.DEEPSEEK_BASE_URL : undefined)
    const rawModelConfig: ModelConfig = { provider }
    if (model !== undefined) rawModelConfig.model = model
    if (baseURL !== undefined) rawModelConfig.baseURL = baseURL
    if (vars.DETENT_MODEL_API_KEY_ENV !== undefined) rawModelConfig.apiKeyEnv = vars.DETENT_MODEL_API_KEY_ENV
    const modelConfig: ModelConfig = modelOptionsSchemaForMode(vars.DETENT_MODE).parse(rawModelConfig)
    return {
      instance: (vars.DETENT_MODE==='dev'?devInstance:strictInstance).parse(vars.DETENT_GITLAB_ORIGIN),
      hubProjectId:vars.DETENT_HUB_PROJECT_ID, hubRef:vars.DETENT_HUB_REF,
      tokens:credentials, webhookSecret:vars.DETENT_WEBHOOK_SECRET, webhookUrl:vars.DETENT_WEBHOOK_URL,
      port: vars.DETENT_PORT, host: vars.DETENT_HOST, mode: vars.DETENT_MODE, modelConfig,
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
