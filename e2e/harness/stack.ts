import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ACTORS, type Actor } from './gitlab.js'
import { createConnection } from 'node:net'
import { z } from 'zod'
import { redactedErrorMessage, redactText } from './observe.js'

export const DEFAULT_STACK_PORTS = Object.freeze({
  gitlab: 18080,
  mysql: 13306,
  k3sApp: 18091,
  prometheus: 18095,
  node1Ssh: 12201,
  node1App: 18092,
  node2Ssh: 12202,
  localWebhook: 28080,
  remoteWebhook: 28080,
  sshReverse: 28081,
})

export interface StackPorts {
  readonly gitlab: number
  readonly mysql: number
  readonly k3sApp: number
  readonly prometheus: number
  readonly node1Ssh: number
  readonly node1App: number
  readonly node2Ssh: number
  readonly localWebhook: number
  readonly remoteWebhook: number
  readonly sshReverse: number
}

export interface StackSshConfig {
  readonly target?: string
  readonly port: number
  readonly identityFile?: string
}

/**
 * Non-secret endpoint and port metadata for a reusable E2E stack.
 * Credentials and tokens are never stored on this object.
 */
export interface Stack {
  readonly userIds?: Readonly<Partial<Record<Actor, number>>>
  readonly runnerId?: number
  readonly mode: 'remote-ssh' | 'local'
  readonly remoteHost: string
  readonly gitlabOrigin: string
  readonly mysqlHost: string
  readonly mysqlPort: number
  readonly mysqlDatabase: string
  readonly mysqlUser: string
  readonly prometheusOrigin: string
  readonly k3sAppOrigin: string
  readonly node1AppOrigin: string
  readonly ports: StackPorts
  readonly ssh: StackSshConfig
  readonly remoteDir: string
  readonly webhookOrigin: string
}

const portSchema = z.coerce.number().int().min(1).max(65535)
const hostSchema = z.string().regex(/^[a-zA-Z0-9._:-]{1,253}$/)
const dbNameSchema = z.string().regex(/^[a-zA-Z0-9_]{1,64}$/)
const dbUserSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/)

const originSchema = z
  .string()
  .min(1)
  .transform((raw, ctx) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid origin URL' })
      return z.NEVER
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Origin must use http or https' })
      return z.NEVER
    }
    if (url.username || url.password) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Origin must not contain credentials' })
      return z.NEVER
    }
    if (url.pathname !== '/' || url.search || url.hash) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Origin must not include path, query, or fragment' })
      return z.NEVER
    }
    return url.origin
  })

const cachedStateSchema = z
  .object({
    mode: z.enum(['remote-ssh', 'local']).optional(),
    remoteHost: hostSchema.optional(),
    gitlabOrigin: originSchema.optional(),
    mysqlHost: hostSchema.optional(),
    mysqlPort: portSchema.optional(),
    mysqlDatabase: dbNameSchema.optional(),
    mysqlUser: dbUserSchema.optional(),
    prometheusOrigin: originSchema.optional(),
    k3sAppOrigin: originSchema.optional(),
    node1AppOrigin: originSchema.optional(),
    remoteDir: z.string().min(1).optional(),
    ports: z
      .object({
        gitlab: portSchema.optional(),
        mysql: portSchema.optional(),
        k3sApp: portSchema.optional(),
        prometheus: portSchema.optional(),
        node1Ssh: portSchema.optional(),
        node1App: portSchema.optional(),
        node2Ssh: portSchema.optional(),
        localWebhook: portSchema.optional(),
        remoteWebhook: portSchema.optional(),
        sshReverse: portSchema.optional(),
      })
      .optional(),
    ssh: z
      .object({
        target: z.string().min(1).optional(),
        port: portSchema.optional(),
        identityFile: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict()

export type CachedStackState = z.output<typeof cachedStateSchema>

// The original writer serialized [remote, target, directory, host, ports, gitlab, mysql, reuse].
const bindingSchema = z.tuple([
  z.boolean(), z.string(), z.string().min(1), hostSchema,
  z.object({
    SSH: portSchema.optional(), GITLAB: portSchema.optional(), MYSQL: portSchema.optional(),
    K3S_APP: portSchema.optional(), PROMETHEUS: portSchema.optional(),
    NODE1_SSH: portSchema.optional(), NODE1_APP: portSchema.optional(), NODE2_SSH: portSchema.optional(),
    LOCAL_WEBHOOK: portSchema.optional(), REMOTE_WEBHOOK: portSchema.optional(), SSH_REVERSE: portSchema.optional(),
  }),
  originSchema,
  z.object({ host: hostSchema, port: portSchema, user: dbUserSchema, database: dbNameSchema.optional() }),
  z.boolean(),
])

const liveSchema = z.object({
  binding: z.string(), admin: z.string().optional(), mysql: z.string().optional(),
  runner: z.number().int().positive().optional(),
  users: z.record(z.string(), z.object({
    id: z.number().int().positive(), token: z.string().optional(),
  })).optional(),
})

function parseLiveState(state: unknown) {
  try {
    const live = liveSchema.parse(state)
    const [remote, target, remoteDir, remoteHost, ports, gitlabOrigin, mysql, reuse] =
      bindingSchema.parse(JSON.parse(live.binding))
    const metadata: CachedStackState = {
      mode: remote ? 'remote-ssh' : 'local', remoteDir, remoteHost, gitlabOrigin,
      mysqlHost: mysql.host, mysqlPort: mysql.port, mysqlUser: mysql.user, mysqlDatabase: mysql.database,
      ssh: { target: target || undefined, port: ports.SSH },
      ports: {
        gitlab: ports.GITLAB, mysql: ports.MYSQL ?? mysql.port, k3sApp: ports.K3S_APP,
        prometheus: ports.PROMETHEUS, node1Ssh: ports.NODE1_SSH, node1App: ports.NODE1_APP,
        node2Ssh: ports.NODE2_SSH, localWebhook: ports.LOCAL_WEBHOOK,
        remoteWebhook: ports.REMOTE_WEBHOOK, sshReverse: ports.SSH_REVERSE,
      },
    }
    return { live, metadata, reuse }
  } catch {
    throw new Error('Invalid cached stack binding or actor metadata')
  }
}

interface StackCredentials {
  gitlabTokens: Partial<Record<Actor, string>>
  adminToken?: string
  mysqlPassword?: string
}

// Associate credentials with the validated endpoints without exposing them on Stack.
const credentials = new WeakMap<Stack, StackCredentials>()
export function stackCredentials(stack: Stack): StackCredentials | undefined {
  return credentials.get(stack)
}

export function parseStackConfig(
  env: NodeJS.ProcessEnv,
  state?: unknown,
): Stack {
  const cached = state && typeof state === 'object' && 'binding' in state ? parseLiveState(state) : undefined
  const parsedState = cached?.metadata ?? (state === undefined ? undefined : cachedStateSchema.parse(state))
  const mode = (env.E2E_MODE?.trim() || parsedState?.mode || 'remote-ssh') as 'remote-ssh' | 'local'
  if (mode !== 'remote-ssh' && mode !== 'local') {
    throw new Error(`Invalid E2E_MODE: ${redactText(String(mode))}`)
  }

  const gitlabOriginEnv = env.GITLAB_BASE_URL?.trim() || env.E2E_GITLAB_ORIGIN?.trim()
  const rawRemoteHost = env.E2E_REMOTE_HOST?.trim() || parsedState?.remoteHost
  let derivedHost = rawRemoteHost
  if (!derivedHost && gitlabOriginEnv) {
    try {
      derivedHost = new URL(gitlabOriginEnv).hostname
    } catch {
      throw new Error('Invalid GITLAB_BASE_URL')
    }
  }
  if (!derivedHost && mode === 'local') {
    derivedHost = '127.0.0.1'
  }
  if (!derivedHost) {
    throw new Error('Missing E2E_REMOTE_HOST or GITLAB_BASE_URL for reusable stack')
  }
  const remoteHost = hostSchema.parse(derivedHost)

  const ports: StackPorts = Object.freeze({
    gitlab: portSchema.parse(env.E2E_GITLAB_PORT ?? parsedState?.ports?.gitlab ?? DEFAULT_STACK_PORTS.gitlab),
    mysql: portSchema.parse(env.E2E_MYSQL_PORT ?? parsedState?.ports?.mysql ?? DEFAULT_STACK_PORTS.mysql),
    k3sApp: portSchema.parse(env.E2E_K3S_APP_PORT ?? parsedState?.ports?.k3sApp ?? DEFAULT_STACK_PORTS.k3sApp),
    prometheus: portSchema.parse(
      env.E2E_PROMETHEUS_PORT ?? parsedState?.ports?.prometheus ?? DEFAULT_STACK_PORTS.prometheus,
    ),
    node1Ssh: portSchema.parse(
      env.E2E_NODE1_SSH_PORT ?? parsedState?.ports?.node1Ssh ?? DEFAULT_STACK_PORTS.node1Ssh,
    ),
    node1App: portSchema.parse(
      env.E2E_NODE1_APP_PORT ?? parsedState?.ports?.node1App ?? DEFAULT_STACK_PORTS.node1App,
    ),
    node2Ssh: portSchema.parse(
      env.E2E_NODE2_SSH_PORT ?? parsedState?.ports?.node2Ssh ?? DEFAULT_STACK_PORTS.node2Ssh,
    ),
    localWebhook: portSchema.parse(
      env.E2E_LOCAL_WEBHOOK_PORT ?? parsedState?.ports?.localWebhook ?? DEFAULT_STACK_PORTS.localWebhook,
    ),
    remoteWebhook: portSchema.parse(
      env.E2E_REMOTE_WEBHOOK_PORT ?? parsedState?.ports?.remoteWebhook ?? DEFAULT_STACK_PORTS.remoteWebhook,
    ),
    sshReverse: portSchema.parse(
      env.E2E_SSH_REVERSE_PORT ?? parsedState?.ports?.sshReverse ?? DEFAULT_STACK_PORTS.sshReverse,
    ),
  })

  const gitlabOrigin = originSchema.parse(
    gitlabOriginEnv || parsedState?.gitlabOrigin || `http://${remoteHost}:${ports.gitlab}`,
  )
  const prometheusOrigin = originSchema.parse(
    env.E2E_PROMETHEUS_ORIGIN?.trim() || parsedState?.prometheusOrigin || `http://${remoteHost}:${ports.prometheus}`,
  )
  const k3sAppOrigin = originSchema.parse(
    env.E2E_K3S_APP_ORIGIN?.trim() || parsedState?.k3sAppOrigin || `http://${remoteHost}:${ports.k3sApp}`,
  )
  const node1AppOrigin = originSchema.parse(
    env.E2E_NODE1_APP_ORIGIN?.trim() || parsedState?.node1AppOrigin || `http://${remoteHost}:${ports.node1App}`,
  )
  const webhookOrigin = originSchema.parse(`http://127.0.0.1:${ports.localWebhook}`)

  const mysqlHost = hostSchema.parse(
    env.MYSQL_HOST?.trim() || env.DETENT_MYSQL_HOST?.trim() || parsedState?.mysqlHost || remoteHost,
  )
  const mysqlPort = portSchema.parse(
    env.MYSQL_PORT ?? env.DETENT_MYSQL_PORT ?? (cached && env.E2E_MYSQL_PORT) ?? parsedState?.mysqlPort ?? ports.mysql,
  )
  const mysqlDatabase = dbNameSchema.parse(
    env.DETENT_MYSQL_DATABASE?.trim() || parsedState?.mysqlDatabase || 'detent',
  )
  const mysqlUser = dbUserSchema.parse(
    env.DETENT_MYSQL_USER?.trim() || env.E2E_MYSQL_ADMIN_USER?.trim() || parsedState?.mysqlUser || 'detent',
  )

  const sshPort = portSchema.parse(env.E2E_SSH_PORT ?? parsedState?.ssh?.port ?? 22)
  const sshTarget = env.E2E_SSH_TARGET?.trim() || parsedState?.ssh?.target
  const identityFile = env.E2E_SSH_IDENTITY_FILE?.trim() || parsedState?.ssh?.identityFile
  const ssh: StackSshConfig = Object.freeze({
    ...(sshTarget ? { target: sshTarget } : {}),
    port: sshPort,
    ...(identityFile ? { identityFile } : {}),
  })

  const remoteDir = env.E2E_REMOTE_DIR?.trim() || parsedState?.remoteDir || '/tmp/detent-e2e'

  const userIds: Partial<Record<Actor, number>> = {}
  const gitlabTokens: Partial<Record<Actor, string>> = {}
  if (cached && gitlabOrigin === cached.metadata.gitlabOrigin) {
    for (const actor of ACTORS) {
      const user = cached.live.users?.[actor]
      if (user) userIds[actor] = user.id
      if (user?.token) gitlabTokens[actor] = user.token
    }
  }
  const stack: Stack = Object.freeze({
    ...(cached && gitlabOrigin === cached.metadata.gitlabOrigin
      ? { userIds: Object.freeze(userIds), runnerId: cached.live.runner } : {}),
    mode,
    remoteHost,
    gitlabOrigin,
    mysqlHost,
    mysqlPort,
    mysqlDatabase,
    mysqlUser,
    prometheusOrigin,
    k3sAppOrigin,
    node1AppOrigin,
    ports,
    ssh,
    remoteDir,
    webhookOrigin,
  })
  if (cached) {
    const { live, metadata, reuse } = cached
    credentials.set(stack, {
      gitlabTokens,
      adminToken: !reuse && gitlabOrigin === metadata.gitlabOrigin ? live.admin : undefined,
      mysqlPassword: !reuse && mysqlHost === metadata.mysqlHost && mysqlPort === metadata.mysqlPort &&
        mysqlUser === metadata.mysqlUser ? live.mysql : undefined,
    })
  }
  return stack
}

async function readCachedState(path: string): Promise<unknown> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`Unable to read stack state file: ${redactedErrorMessage(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Stack state file contains invalid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stack state file must be a JSON object')
  }
  if ('binding' in parsed) return parsed
  return cachedStateSchema.strip().parse(parsed)
}

export function stackStatePath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.E2E_STACK_STATE_FILE?.trim()) return env.E2E_STACK_STATE_FILE.trim()
  if (env.DETENT_E2E_STATE_DIR?.trim()) return join(env.DETENT_E2E_STATE_DIR.trim(), 'stack.json')
  const path = '.cache/e2e-state/stack.json'
  return existsSync(path) ? path : undefined
}

async function probeTcp(host: string, port: number, timeoutMs = 5000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`TCP probe timed out (${host}:${port})`))
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve()
    })
    socket.once('error', error => {
      clearTimeout(timer)
      socket.destroy()
      reject(new Error(`TCP probe failed (${host}:${port}): ${redactedErrorMessage(error)}`))
    })
  })
}

export interface ReuseStackOptions {
  env?: NodeJS.ProcessEnv
  stateFile?: string
  probe?: boolean
  probeFn?: (stack: Stack) => Promise<void>
}

export async function reuseExistingStack(options: ReuseStackOptions = {}): Promise<Stack> {
  const env = options.env ?? process.env
  const statePath = options.stateFile ?? stackStatePath(env)
  const state = statePath ? await readCachedState(statePath) : undefined
  const stack = parseStackConfig(env, state)

  const shouldProbe = options.probe ?? true
  if (shouldProbe) {
    if (options.probeFn) {
      await options.probeFn(stack)
    } else {
      const gitlabUrl = new URL(stack.gitlabOrigin)
      const gitlabPort = gitlabUrl.port ? Number(gitlabUrl.port) : gitlabUrl.protocol === 'https:' ? 443 : 80
      await probeTcp(gitlabUrl.hostname, gitlabPort)
      await probeTcp(stack.mysqlHost, stack.mysqlPort)
    }
  }

  return stack
}
