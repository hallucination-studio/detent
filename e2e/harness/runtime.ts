import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import mysql from 'mysql2/promise'
import { createGitLabClient, ACTORS, type Actor, type GitLab } from './gitlab.js'
import { redactedErrorMessage, redactText, waitFor } from './observe.js'
import { parseStackConfig, reuseExistingStack, stackCredentials, stackStatePath, type Stack } from './stack.js'
import { loadConfig, modelOptionsSchema } from '../../src/config.js'

export interface Harness {
  stack: Stack
  gitlab: GitLab
  runId: string
  signal: AbortSignal
  start(input: { env: NodeJS.ProcessEnv; hooks:Record<string,number> }): Promise<void>
  inspect(input: { instance: string; projectId: number; scope: string }): Promise<unknown>
  stop(): Promise<void>
}

export interface RuntimeSecrets {
  gitlabTokens: Partial<Record<Actor, string>>
  adminToken?: string
  mysqlPassword?: string
  modelApiKey?: string
  modelApiKeyEnv?: string
}

export interface CreateHarnessOptions {
  stack: Stack
  runId: string
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  secrets?: RuntimeSecrets
  gitlab?: GitLab
  serviceEntry?: string
}

const MAX_LOG_LINES = 200
const SAFE_RUN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

export function validateRunId(runId: string): string {
  if (!SAFE_RUN_ID_RE.test(runId)) {
    throw new Error('Invalid runId: must match [a-z0-9][a-z0-9_-]{0,47}')
  }
  return runId
}

function modelKeyName(env: NodeJS.ProcessEnv): string {
  const result = modelOptionsSchema.safeParse({ apiKeyEnv: env.DETENT_MODEL_API_KEY_ENV })
  if (!result.success) throw new Error('Invalid DETENT_MODEL_API_KEY_ENV')
  return result.data.apiKeyEnv
}

export async function loadRuntimeSecrets(env: NodeJS.ProcessEnv, stack?: Stack): Promise<RuntimeSecrets> {
  if (!stack && stackStatePath(env)) stack = await reuseExistingStack({ env, probe: false })
  const cached = stack && stackCredentials(stack)
  const tokens: Partial<Record<Actor, string>> = { ...cached?.gitlabTokens }
  let adminToken = env.E2E_GITLAB_ADMIN_TOKEN?.trim() || cached?.adminToken
  let mysqlPassword = env.E2E_MYSQL_PASSWORD?.trim() || env.E2E_MYSQL_ADMIN_PASSWORD?.trim() || undefined
  const modelApiKeyEnv = modelKeyName(env)
  let modelApiKey = env[modelApiKeyEnv]?.trim() || undefined

  const secretsFile = env.E2E_SECRETS_FILE?.trim()
  if (secretsFile) {
    let raw: string
    try {
      raw = await readFile(secretsFile, 'utf8')
    } catch (error) {
      throw new Error(`Unable to read E2E_SECRETS_FILE: ${redactedErrorMessage(error)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('E2E_SECRETS_FILE contains invalid JSON')
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      if ('binding' in obj) {
        const source = parseStackConfig(env, obj)
        const values = stackCredentials(source)
        if (!stack || source.gitlabOrigin === stack.gitlabOrigin) {
          Object.assign(tokens, values?.gitlabTokens)
          adminToken ||= values?.adminToken
        }
        if (!stack || (source.mysqlHost === stack.mysqlHost && source.mysqlPort === stack.mysqlPort &&
            source.mysqlUser === stack.mysqlUser)) mysqlPassword ||= values?.mysqlPassword
      }
      const nestedTokens =
        (obj.gitlabTokens && typeof obj.gitlabTokens === 'object' && !Array.isArray(obj.gitlabTokens)
          ? (obj.gitlabTokens as Record<string, unknown>)
          : obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)
            ? (obj.tokens as Record<string, unknown>)
            : undefined) ?? obj
      for (const actor of ACTORS) {
        const value = nestedTokens[actor]
        if (typeof value === 'string' && value.length > 0) tokens[actor] = value
      }
      if (!mysqlPassword && typeof obj.mysqlPassword === 'string' && obj.mysqlPassword.length > 0) {
        mysqlPassword = obj.mysqlPassword
      }
      if (!modelApiKey && typeof obj.modelApiKey === 'string' && obj.modelApiKey.length > 0) {
        modelApiKey = obj.modelApiKey
      }
    }
  }

  const envMap: Record<Actor, readonly string[]> = {
    bot: ['E2E_GITLAB_BOT_TOKEN'],
    root_owner: ['E2E_GITLAB_ROOT_OWNER_TOKEN'],
    dev_user: ['E2E_GITLAB_DEV_USER_TOKEN'],
    prod_owner: ['E2E_GITLAB_PROD_OWNER_TOKEN'],
    outsider_user: ['E2E_GITLAB_OUTSIDER_USER_TOKEN'],
  }
  for (const actor of ACTORS) {
    for (const key of envMap[actor]) {
      const value = env[key]?.trim()
      if (value) {
        tokens[actor] = value
        break
      }
    }
  }

  if (!tokens.root_owner && adminToken) tokens.root_owner = adminToken
  mysqlPassword ||= cached?.mysqlPassword
  return {
    gitlabTokens: tokens,
    ...(adminToken ? { adminToken } : {}),
    ...(mysqlPassword ? { mysqlPassword } : {}),
    ...(modelApiKey ? { modelApiKey, modelApiKeyEnv } : {}),
  }
}

function collectSecretValues(secrets: RuntimeSecrets): string[] {
  const values: string[] = []
  for (const token of Object.values(secrets.gitlabTokens)) {
    if (token) values.push(token)
  }
  if (secrets.adminToken) values.push(secrets.adminToken)
  if (secrets.mysqlPassword) values.push(secrets.mysqlPassword)
  if (secrets.modelApiKey) values.push(secrets.modelApiKey)
  return values
}

export interface PreparedRuntimeFiles {
  tempDir: string
  gitlabTokenFile: string
  mysqlPasswordFile?: string
  env: NodeJS.ProcessEnv
}

export async function prepareStartEnv(options: {
  runId: string
  stack: Stack
  baseEnv: NodeJS.ProcessEnv
  inputEnv: NodeJS.ProcessEnv
  secrets: RuntimeSecrets
  tempDir?: string
}): Promise<PreparedRuntimeFiles> {
  const safeRunId = validateRunId(options.runId)
  const botToken = options.secrets.gitlabTokens.bot
  if (!botToken) {
    throw new Error('Missing bot GitLab token in runtime secrets')
  }

  const merged = { ...options.baseEnv, ...options.inputEnv }
  const apiKeyEnv = modelKeyName(merged)
  const tempDir = options.tempDir ?? (await mkdtemp(join(tmpdir(), `detent-e2e-${safeRunId}-`)))
  const gitlabTokenFile = join(tempDir, 'gitlab-tokens.json')
  const tokens = {bot:botToken,admin:options.secrets.adminToken}
  await writeFile(gitlabTokenFile, JSON.stringify(tokens), { mode: 0o600 })

  let mysqlPasswordFile: string | undefined
  if (options.secrets.mysqlPassword && !options.inputEnv.DETENT_MYSQL_PASSWORD_FILE) {
    mysqlPasswordFile = join(tempDir, 'mysql-password')
    await writeFile(mysqlPasswordFile, `${options.secrets.mysqlPassword}\n`, { mode: 0o600 })
  }

  const env: NodeJS.ProcessEnv = {
    ...merged,
    DETENT_MODEL_API_KEY_ENV: apiKeyEnv,
    ...(merged.DETENT_MODEL_BASE_URL || !merged.DEEPSEEK_BASE_URL ? {} : { DETENT_MODEL_BASE_URL: merged.DEEPSEEK_BASE_URL }),
    ...(merged.DETENT_MODEL || !merged.DETENT_MODEL_NAME ? {} : { DETENT_MODEL: merged.DETENT_MODEL_NAME }),
    DETENT_GITLAB_ORIGIN: options.stack.gitlabOrigin,
    DETENT_HUB_REF: options.inputEnv.DETENT_HUB_REF || 'main',
    DETENT_MODE: merged.DETENT_MODE || 'dev',
    DETENT_PORT: options.inputEnv.DETENT_PORT || String(options.stack.ports.localWebhook),
    DETENT_MYSQL_HOST: options.inputEnv.DETENT_MYSQL_HOST || options.stack.mysqlHost,
    DETENT_MYSQL_PORT: options.inputEnv.DETENT_MYSQL_PORT || String(options.stack.mysqlPort),
    DETENT_MYSQL_DATABASE: options.inputEnv.DETENT_MYSQL_DATABASE || options.stack.mysqlDatabase,
    DETENT_MYSQL_USER: options.inputEnv.DETENT_MYSQL_USER || options.stack.mysqlUser,
    DETENT_WEBHOOK_SECRET: merged.DETENT_WEBHOOK_SECRET,
    DETENT_TOKENS: gitlabTokenFile,
    ...(mysqlPasswordFile ? { DETENT_MYSQL_PASSWORD_FILE: mysqlPasswordFile } : {}),
  }
  // Never pass direct GitLab token env vars into the Detent service process.
  delete env.GITLAB_BOT_TOKEN
  delete env.GITLAB_TOKEN
  for (const key of Object.keys(env)) {
    if (key !== apiKeyEnv && (key.startsWith('E2E_') || key.endsWith('_API_KEY'))) delete env[key]
  }
  if (options.secrets.modelApiKey && !env[apiKeyEnv]?.trim() &&
      (!options.secrets.modelApiKeyEnv || apiKeyEnv === options.secrets.modelApiKeyEnv)) {
    env[apiKeyEnv] = options.secrets.modelApiKey
  }

  return { tempDir, gitlabTokenFile, mysqlPasswordFile, env }
}

async function waitForPort(host: string, port: number, signal: AbortSignal, timeoutMs = 30_000): Promise<void> {
  await waitFor(
    async () => {
      const ok = await new Promise<boolean>(resolvePromise => {
        const socket = createConnection({ host, port })
        const timer = setTimeout(() => {
          socket.destroy()
          resolvePromise(false)
        }, 500)
        socket.once('connect', () => {
          clearTimeout(timer)
          socket.destroy()
          resolvePromise(true)
        })
        socket.once('error', () => {
          clearTimeout(timer)
          socket.destroy()
          resolvePromise(false)
        })
      })
      return ok ? true : undefined
    },
    { description: `Detent service port ${host}:${port}`, timeoutMs, signal, intervalMs: 250 },
  )
}

function appendBounded(buffer: string[], chunk: Buffer | string, secrets: readonly string[]): void {
  const text = redactText(chunk.toString(), secrets)
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    buffer.push(line)
    if (buffer.length > MAX_LOG_LINES) {
      buffer.shift()
    }
  }
}

export async function createHarness(options: CreateHarnessOptions): Promise<Harness> {
  const runId = validateRunId(options.runId)
  const baseEnv = options.env ?? process.env
  const secrets = options.secrets ?? (await loadRuntimeSecrets(baseEnv, options.stack))
  const secretValues = collectSecretValues(secrets)

  const gitlab =
    options.gitlab ??
    createGitLabClient({
      origin: options.stack.gitlabOrigin,
      tokens: secrets.gitlabTokens,
    })

  const serviceEntry = options.serviceEntry ?? resolve(process.cwd(), 'dist/src/main.js')
  // The existing stack owns the bridge; this harness registers only project hooks.
  const hookOrigin = new URL(baseEnv.E2E_GITLAB_WEBHOOK_ORIGIN ?? (options.stack.mode === 'remote-ssh'
    ? `http://${options.stack.remoteHost}:${options.stack.ports.remoteWebhook}`
    : options.stack.webhookOrigin))
  if (!['http:', 'https:'].includes(hookOrigin.protocol) || hookOrigin.href !== hookOrigin.origin + '/') {
    throw new Error('Invalid GitLab-visible webhook origin')
  }

  let tempDir: string | undefined
  let child: ChildProcess | undefined
  let dbPool: mysql.Pool | undefined
  let activeMysqlConfig: {
    host: string
    port: number
    database: string
    user: string
  } | undefined
  const recentLogs: string[] = []
  let stopping = false

  async function ensurePool(): Promise<mysql.Pool> {
    if (dbPool) return dbPool
    const cfg = activeMysqlConfig ?? {
      host: options.stack.mysqlHost,
      port: options.stack.mysqlPort,
      database: options.stack.mysqlDatabase,
      user: options.stack.mysqlUser,
    }
    dbPool = mysql.createPool({
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.user,
      password: secrets.mysqlPassword,
      connectionLimit: 2,
      connectTimeout: 5000,
      timezone: 'Z',
      dateStrings: true,
      bigNumberStrings: true,
      supportBigNumbers: true,
    })
    return dbPool
  }

  const start: Harness['start'] = async ({ env: inputEnv, hooks }) => {
    if (child) {
      throw new Error('Harness service is already started for this runtime')
    }
    if (!existsSync(serviceEntry)) {
      throw new Error(`Compiled service entry not found: ${serviceEntry}. Run npm run build first.`)
    }
    const prepared = await prepareStartEnv({
      runId,
      stack: options.stack,
      baseEnv,
      inputEnv: {...inputEnv,DETENT_WEBHOOK_URL:new URL('/hooks/gitlab',hookOrigin).href},
      secrets,
    })
    tempDir = prepared.tempDir
    activeMysqlConfig = {
      host: prepared.env.DETENT_MYSQL_HOST || options.stack.mysqlHost,
      port: Number(prepared.env.DETENT_MYSQL_PORT || options.stack.mysqlPort),
      database: prepared.env.DETENT_MYSQL_DATABASE || options.stack.mysqlDatabase,
      user: prepared.env.DETENT_MYSQL_USER || options.stack.mysqlUser,
    }
    let config: ReturnType<typeof loadConfig>
    try {
      config = loadConfig(prepared.env)
      secretValues.push(config.webhookSecret)
      if (!config.modelConfig.apiKeyEnv || !prepared.env[config.modelConfig.apiKeyEnv]?.trim()) {
        throw new Error('Missing required real model credential')
      }
      if (config.instance !== options.stack.gitlabOrigin || String(hooks.hub)!==config.hubProjectId) {
        throw new Error('Hub is outside the reusable GitLab stack')
      }
    } catch (error) {
      await stop()
      throw error
    }
    const listenPort = config.port

    secretValues.push(prepared.env[config.modelConfig.apiKeyEnv]!.trim())

    let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | undefined
    const proc = spawn(process.execPath, [serviceEntry], {
      env: prepared.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child = proc

    // Redact complete lines even when a credential spans multiple pipe chunks.
    for (const input of [proc.stdout, proc.stderr]) {
      createInterface({ input }).on('line', line => {
        appendBounded(recentLogs, line, secretValues)
        if (line.startsWith('{"event":"')) {
          process.stderr.write(`[detent] ${redactText(line, secretValues)}\n`)
        }
      })
    }
    proc.once('exit', (code, sig) => {
      earlyExit = { code, signal: sig }
    })

    const startupAbort = new AbortController()
    const onParentAbort = () => startupAbort.abort()
    options.signal.addEventListener('abort', onParentAbort, { once: true })
    if (options.signal.aborted) onParentAbort()
    try {
      await waitFor(
        async () => {
          if (earlyExit) {
            throw new Error(
              `Detent service exited prematurely (code=${earlyExit.code}, signal=${earlyExit.signal}): ${recentLogs.slice(-10).join(' | ')}`,
            )
          }
          try {
            await waitForPort('127.0.0.1', listenPort, startupAbort.signal, 750)
            return true
          } catch {
            return undefined
          }
        },
        {
          description: `Detent service startup on port ${listenPort}`,
          timeoutMs: 30_000,
          signal: startupAbort.signal,
          intervalMs: 250,
        },
      )
      for (const projectId of Object.values(hooks)) {
        if (projectId===hooks.hub && config.tokens.admin) continue
        const url = config.webhookUrl!
        const hook = await gitlab.request<{id: number; url: string}>('root_owner', 'POST',
          `/projects/${projectId}/hooks`, { signal: startupAbort.signal, body: {
            url, token: config.webhookSecret, enable_ssl_verification: true,
            push_events: true, pipeline_events: true, merge_requests_events: true,
            issues_events: true, note_events: true,
          } })
        if (hook.status !== 201 || hook.data?.url !== url || !Number.isSafeInteger(hook.data.id)) {
          throw new Error(`GitLab project hook registration failed (${hook.status})`)
        }
      }
    } catch (error) {
      await stop()
      throw error
    } finally {
      options.signal.removeEventListener('abort', onParentAbort)
    }
  }

  const inspect: Harness['inspect'] = async ({ instance, projectId, scope }) => {
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error(`Invalid projectId for inspect: ${projectId}`)
    }
    const pool = await ensurePool()
    const normalizedScope = scope.trim().toLowerCase()

    const sessions = normalizedScope === 'sessions' || normalizedScope === 'routes'
    const [rows] = await pool.execute(sessions ?
      `SELECT payload->>'$.sessionId' AS session_id, payload->>'$.meta.thread.kind' AS kind,
              payload->>'$.meta.thread.threadId' AS thread
         FROM dsh_kv WHERE unit_name='im_sessions' AND bucket='sessions'
          AND payload->>'$.meta.thread.instance'=? AND payload->>'$.meta.thread.projectId'=?
         ORDER BY CAST(payload->>'$.lastActiveAt' AS UNSIGNED) DESC LIMIT 50` :
      `SELECT payload->>'$.message.referrer.event' AS kind, payload->>'$.message.referrer.origin' AS origin,
              payload->>'$.message.referrer.providerObject.id' AS providerId,
              payload->>'$.message.referrer.status' AS status,
              COALESCE(payload->>'$.outcome.kind',payload->>'$.dispatch') AS state,
              payload->>'$.outcome.by' AS delivery
         FROM dsh_kv WHERE unit_name='im_messages' AND bucket='messages'
          AND payload->>'$.message.via'='platform'
          AND payload->>'$.message.referrer.instance'=? AND payload->>'$.message.referrer.projectId'=?
         ORDER BY CAST(payload->>'$.storedAt' AS UNSIGNED) DESC LIMIT 50`, [instance,String(projectId)])
    return {scope:sessions?'sessions':'events',instance,projectId,rows}
  }

  const stop: Harness['stop'] = async () => {
    if (stopping) return
    stopping = true
    try {
      if (child && child.exitCode === null && child.signalCode === null && child.pid !== undefined && !child.killed) {
        const proc = child
        child = undefined
        const exited = new Promise<void>(resolvePromise => {
          proc.once('exit', () => resolvePromise())
        })
        proc.kill('SIGTERM')
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        }, 5000)
        killTimer.unref()
        try {
          await exited
        } finally {
          clearTimeout(killTimer)
        }
      } else {
        child = undefined
      }
      if (dbPool) {
        const pool = dbPool
        dbPool = undefined
        await pool.end().catch(() => {})
      }
      if (tempDir) {
        const dir = tempDir
        tempDir = undefined
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    } finally {
      stopping = false
    }
  }

  return {
    stack: options.stack,
    gitlab,
    runId,
    signal: options.signal,
    start,
    inspect,
    stop,
  }
}
