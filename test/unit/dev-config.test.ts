import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { enrollmentSchema, enrollmentsSchema, enrollmentsSchemaForMode, loadConfig } from '../../src/config.js'
import type { SafeJSON } from '../../src/contracts/domain.js'
import type { HubCasEntry } from '../../src/db/hub.js'
import type { Store } from '../../src/db/index.js'
import { createGitLabProtectedRefLoader, HubCatalog } from '../../src/hub/catalog.js'
import { createGitLabAdapter } from '../../src/ingress/gitlab.js'
import { startService } from '../../src/main.js'
import { GitLabClient, httpsOrigin, originForMode } from '../../src/tools/gitlab.js'
import { prometheusProbe, type Inventory } from '../../src/tools/prometheus.js'
import type { Invocation } from '../../src/tools/scope.js'

const httpsBinding = {
  installationId: 'lab',
  instance: 'https://git.example.invalid',
  project: 'demo',
  projectId: '17',
  botId: '3',
  hubProjectId: '1',
  protectedRef: 'main',
  humans: ['9'],
  retryHeader: 'idempotency-key' as const,
}

const httpBinding = {
  ...httpsBinding,
  instance: 'http://127.0.0.1:18080',
}
const parsedHttpBinding = enrollmentsSchemaForMode('dev').parse([httpBinding])[0]!

const baseEnv = {
  DETENT_HOOK_SECRETS_FILE: '/mount/hooks',
  DETENT_GITLAB_TOKEN_FILE: '/mount/gitlab',
  DETENT_TLS_PROXY: '1',
}

function hubRepository() {
  const heads = new Map<string, { generation: bigint; revision: string | null; blocked: boolean }>()
  const descriptors = new Map<string, SafeJSON>()
  const head = (project: string) => heads.get(project) ?? { generation: 0n, revision: null, blocked: false }
  const casBatch = vi.fn(async (entries: readonly HubCasEntry[]) => {
    if (entries.some(e => head(e.project).generation !== e.expected)) return false
    for (const { project, candidate, expected } of entries) {
      if (candidate) descriptors.set(`${project}:${candidate.revision}`, candidate.descriptor)
      heads.set(project, { generation: expected + 1n, revision: candidate?.revision ?? head(project).revision, blocked: !candidate })
    }
    return true
  })
  return {
    casBatch,
    cas: (project: string, expected: bigint, candidate: HubCasEntry['candidate']) => casBatch([{ project, expected, candidate }]),
    active: vi.fn(async (project: string) => head(project)),
    get: async (project: string, revision: string) => descriptors.get(`${project}:${revision}`),
  }
}

it('keeps default and explicit production HTTPS-only and model-locked', () => {
  const defaultCfg = loadConfig({ ...baseEnv, DETENT_ENROLLMENTS: JSON.stringify([httpsBinding]) })
  expect(defaultCfg.mode).toBe('production')
  expect(defaultCfg.modelConfig).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    baseURL: 'https://api.deepseek.com/anthropic',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  })
  expect(() => loadConfig({ ...baseEnv, DETENT_ENROLLMENTS: JSON.stringify([httpBinding]) })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODE: 'production', DETENT_ENROLLMENTS: JSON.stringify([httpBinding]) })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODE: 'staging', DETENT_ENROLLMENTS: JSON.stringify([httpsBinding]) })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODEL_BASE_URL: 'http://127.0.0.1:9999', DETENT_ENROLLMENTS: JSON.stringify([httpsBinding]) })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODEL_PROVIDER: 'custom', DETENT_ENROLLMENTS: JSON.stringify([httpsBinding]) })).toThrow('CONFIG_INVALID')
})

it('accepts exact HTTP/HTTPS origins only in dev mode and rejects malformed origins', () => {
  const devHttp = loadConfig({ ...baseEnv, DETENT_MODE: 'dev', DETENT_ENROLLMENTS: JSON.stringify([httpBinding]) })
  expect(devHttp.mode).toBe('dev')
  expect(devHttp.enrollments[0]?.instance).toBe('http://127.0.0.1:18080')
  expect(devHttp.modelConfig.baseURL).toBe('https://api.deepseek.com/anthropic')

  const devHttps = loadConfig({ ...baseEnv, DETENT_MODE: 'dev', DETENT_ENROLLMENTS: JSON.stringify([httpsBinding]) })
  expect(devHttps.enrollments[0]?.instance).toBe('https://git.example.invalid')

  for (const bad of [
    'http://127.0.0.1:18080/',
    'http://127.0.0.1:18080/api',
    'http://127.0.0.1:18080?x=1',
    'http://user:pass@127.0.0.1:18080',
    'ftp://127.0.0.1:18080',
    'file:///etc/passwd',
  ]) {
    expect(() => loadConfig({
      ...baseEnv,
      DETENT_MODE: 'dev',
      DETENT_ENROLLMENTS: JSON.stringify([{ ...httpBinding, instance: bad }]),
    })).toThrow('CONFIG_INVALID')
  }
})

it('keeps shared enrollmentSchema, enrollmentsSchema, and httpsOrigin strict', () => {
  expect(enrollmentSchema.safeParse(httpBinding).success).toBe(false)
  expect(enrollmentsSchema.safeParse([httpBinding]).success).toBe(false)
  expect(enrollmentsSchemaForMode().safeParse([httpBinding]).success).toBe(false)
  expect(enrollmentsSchemaForMode('production').safeParse([httpBinding]).success).toBe(false)
  expect(enrollmentsSchemaForMode('dev').safeParse([httpBinding]).success).toBe(true)

  expect(httpsOrigin('https://git.example.invalid')).toBe('https://git.example.invalid')
  expect(() => httpsOrigin('http://127.0.0.1:18080')).toThrow('BAD_INPUT')
  expect(() => originForMode('http://127.0.0.1:18080')).toThrow('BAD_INPUT')
  expect(() => originForMode('http://127.0.0.1:18080', 'production')).toThrow('BAD_INPUT')
  expect(originForMode('http://127.0.0.1:18080', 'dev')).toBe('http://127.0.0.1:18080')
  expect(originForMode('https://git.example.invalid', 'dev')).toBe('https://git.example.invalid')
  expect(() => originForMode('http://127.0.0.1:18080/path', 'dev')).toThrow('BAD_INPUT')
})

it('enforces mode on GitLabClient and preserves origin and redirect hardening', async () => {
  const token = randomUUID()
  const baseConfig = { instance: httpBinding.instance, origin: httpBinding.instance, project: 'demo', projectId: '17', botId: '3', token }
  expect(() => new GitLabClient(baseConfig)).toThrow('BAD_INPUT')
  expect(() => new GitLabClient({ ...baseConfig, mode: 'production' })).toThrow('BAD_INPUT')
  expect(() => new GitLabClient({ ...baseConfig, origin: 'https://git.example.invalid', mode: 'dev' })).toThrow('NOT_BOUND')

  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(new URL(String(url)).origin).toBe(httpBinding.instance)
    expect(init?.redirect).toBe('error')
    expect(init?.credentials).toBe('omit')
    if (String(url).includes('/repository/tree')) return Response.json([])
    return Response.json({ name: 'main', protected: true, commit: { id: 'a'.repeat(40) } })
  })
  const client = new GitLabClient({ ...baseConfig, hubBranch: 'main', mode: 'dev' }, fetcher)
  expect(await client.protectedHub()).toEqual({ revision: 'a'.repeat(40), files: [] })
  expect(fetcher).toHaveBeenCalled()
})

it('enforces mode on createGitLabAdapter while preserving secret and project binding', async () => {
  const secret = randomUUID()
  expect(() => createGitLabAdapter({ enrollments: [parsedHttpBinding], secrets: () => [secret] })).toThrow('CONFIG_INVALID')
  expect(() => createGitLabAdapter({ enrollments: [parsedHttpBinding], secrets: () => [secret], mode: 'production' })).toThrow('CONFIG_INVALID')

  const adapter = createGitLabAdapter({ enrollments: [parsedHttpBinding], secrets: () => [secret], mode: 'dev' })
  const req = (project: number, token: string = secret) => ({
    installationId: 'lab',
    headers: { 'x-gitlab-token': token, 'x-gitlab-event': 'Issue Hook', 'idempotency-key': 'one' },
    body: Buffer.from(JSON.stringify({
      object_kind: 'issue',
      project: { id: project },
      user: { id: 9 },
      object_attributes: { id: 12, iid: 4, action: 'open', description: 'context' },
    })),
  })
  await expect(adapter.authenticateAndNormalize(req(17, 'wrong'))).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  await expect(adapter.authenticateAndNormalize(req(99))).rejects.toMatchObject({ code: 'NOT_BOUND' })
  const envelope = await adapter.authenticateAndNormalize(req(17))
  expect(envelope.instance).toBe(httpBinding.instance)
  expect(envelope.origin).toBe('webhook')
})

it('enforces mode on HubCatalog and createGitLabProtectedRefLoader', async () => {
  expect(() => new HubCatalog({ repository: hubRepository(), enrollments: [parsedHttpBinding] })).toThrow('CONFIG_INVALID')
  expect(() => new HubCatalog({ repository: hubRepository(), enrollments: [parsedHttpBinding], mode: 'production' })).toThrow('CONFIG_INVALID')
  const hub = new HubCatalog({ repository: hubRepository(), enrollments: [parsedHttpBinding], mode: 'dev' })
  expect(hub.enrollments[0]?.instance).toBe(httpBinding.instance)

  const target = { instance: httpBinding.instance, hubProjectId: '1', protectedRef: 'main', lastRevision: null }
  const strictLoader = createGitLabProtectedRefLoader({ token: () => 'tok' })
  await expect(strictLoader(target)).rejects.toMatchObject({ code: 'CONFIG_INVALID' })
  const prodLoader = createGitLabProtectedRefLoader({ token: () => 'tok', mode: 'production' })
  await expect(prodLoader(target)).rejects.toMatchObject({ code: 'CONFIG_INVALID' })

  const sha = 'a'.repeat(40)
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ protected: true, commit: { id: sha } }))
    .mockResolvedValueOnce(Response.json([]))
  const devLoader = createGitLabProtectedRefLoader({ token: () => 'tok', mode: 'dev', fetch: fetcher })
  expect(await devLoader(target)).toEqual({ revision: sha, files: [], fastForward: true })
  expect(fetcher.mock.calls.map(([url, init]) => [new URL(String(url)).origin, init?.redirect])).toEqual([
    [httpBinding.instance, 'error'],
    [httpBinding.instance, 'error'],
  ])
})

it('enforces mode on prometheusProbe for both prometheus and export endpoints', async () => {
  const nowMs = Date.parse('2026-01-01T00:01:00Z')
  const binding = { instance: httpBinding.instance, project: 'demo', projectId: '17' }
  const call = {
    target: binding,
    signal: AbortSignal.timeout(5000),
    guard: async () => {},
  } as unknown as Invocation
  const makeInventory = (mode?: 'dev' | 'production'): Inventory => ({
    binding,
    origin: 'http://127.0.0.1:18095',
    ...(mode ? { mode } : {}),
    targets: new Map([
      ['app', {
        instance: '127.0.0.1:18092',
        job: 'app',
        revision: 'v1',
        minReplicas: 1,
        maxAgeSeconds: 60,
        afterMs: 0,
        probeOrigin: 'http://127.0.0.1:18092',
      }],
    ]),
    transport: async (input, init) => {
      const url = new URL(String(input))
      expect(init?.redirect).toBe('error')
      expect(init?.credentials).toBe('omit')
      if (url.pathname === '/probes/export') {
        const size = Number(url.searchParams.get('fixture'))
        return Response.json({ revision: 'v1', rows: Array.from({ length: size }, (_, i) => i + 1) })
      }
      const q = url.searchParams.get('query') ?? ''
      const val = q.startsWith('timestamp(') ? String(nowMs / 1000) : '1'
      return Response.json({
        status: 'success',
        data: { resultType: 'vector', result: [{ metric: { job: 'app', instance: '127.0.0.1:18092', version: 'v1' }, value: [nowMs / 1000, val] }] },
      })
    },
  })

  expect((await prometheusProbe(call, makeInventory(), { target: 'app', query: 'up' }, () => nowMs)).status).toBe('unknown')
  expect((await prometheusProbe(call, makeInventory('production'), { target: 'app', query: 'up' }, () => nowMs)).status).toBe('unknown')
  expect((await prometheusProbe(call, makeInventory('dev'), { target: 'app', query: 'up' }, () => nowMs)).status).toBe('pass')

  expect((await prometheusProbe(call, makeInventory('production'), { target: 'app', query: 'export' }, () => nowMs)).status).toBe('unknown')
  expect((await prometheusProbe(call, makeInventory('dev'), { target: 'app', query: 'export' }, () => nowMs)).status).toBe('pass')
})

it('wires dev mode through startService for HTTP GitLab and clamps inventory mode in production', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-dev-mode-'))
  try {
    const hooks = join(root, 'hooks.json')
    const tokens = join(root, 'gitlab.json')
    const secret = randomUUID()
    const token = randomUUID()
    const sha = 'a'.repeat(40)
    const sessionId = randomUUID()
    await writeFile(hooks, JSON.stringify({ lab: [secret] }), { mode: 0o600 })
    await writeFile(tokens, JSON.stringify({ lab: token }), { mode: 0o600 })

    const runCase = async (mode: 'dev' | 'production', binding: typeof httpsBinding | typeof httpBinding) => {
      const cfg = loadConfig({
        DETENT_MODE: mode,
        DETENT_TLS_PROXY: '1',
        DETENT_HOOK_SECRETS_FILE: hooks,
        DETENT_GITLAB_TOKEN_FILE: tokens,
        DETENT_ENROLLMENTS: JSON.stringify([{ ...binding, capabilities: ['prometheus_probe'] }]),
      })
      cfg.port = 0
      const stop = new AbortController()
      const claimed = {
        id: randomUUID(),
        lease: { routeId: 1n, sessionId, bootId: 'boot', epoch: 1n },
        route: { instance: binding.instance, projectId: binding.projectId, kind: 'mr' as const, threadId: '7' },
        project: 'demo',
        revision: 'bootstrap',
        policyRevision: 'bootstrap',
        activeRevision: null,
        origin: 'dev-cli' as const,
        eventIds: [1n],
        attempts: 1,
        delivered: false,
        recovery: [],
        classification: 'private',
        replyBinding: null,
        envelopes: [{
          key: 'e',
          installationId: 'lab',
          instance: binding.instance,
          projectId: binding.projectId,
          project: 'demo',
          receivedAt: '2026-01-01T00:00:00Z',
          event: 'dev' as const,
          origin: 'dev-cli' as const,
          thread: { instance: binding.instance, projectId: binding.projectId, kind: 'mr' as const, threadId: '7' },
          providerObject: { kind: 'dev', id: sha },
          evidence: { sha },
        }],
      }
      const store = {
        migrate: async () => {},
        close: async () => {},
        pending: async () => [],
        defer: vi.fn(),
        routeEvent: vi.fn(),
        hub: { active: async () => ({ generation: 0n, revision: null, blocked: false }), cas: async () => true },
        claim: vi.fn<Store['claim']>().mockImplementationOnce(async bootId => ({ ...claimed, lease: { ...claimed.lease, bootId } })).mockResolvedValue(null),
        assertLease: vi.fn(async () => {}),
        renew: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
        history: { scoped: vi.fn() },
        saveMessage: vi.fn(async (_, m) => m),
        saveRecovery: vi.fn(async (_, m) => m),
        lookupWake: vi.fn(async () => 'missing' as const),
        markDelivered: vi.fn(async () => {}),
        beginMutation: vi.fn(async () => {}),
        confirmMutation: vi.fn(async () => {}),
        settle: vi.fn(async () => { stop.abort(); return 'retryable' as const }),
      } as unknown as Store
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input))
        expect(url.origin).toBe(binding.instance)
        expect(init?.redirect).toBe('error')
        return Response.json(url.pathname.includes('/branches/') ? { protected: true, commit: { id: sha } } : [])
      })
      let capturedInvMode: 'dev' | 'production' | undefined
      await startService(cfg, stop.signal, {
        connect: async () => store,
        fetch: fetcher,
        inventory: b => ({ binding: b, origin: 'http://127.0.0.1:18095', mode: 'dev', targets: new Map() }),
        openHost: async (_batch, hostDeps) => {
          capturedInvMode = hostDeps?.tools?.inventory?.({ instance: binding.instance, project: 'demo', projectId: '17' })?.mode
          return { admit() {}, followup() {}, flush: async () => {}, idle: async () => {}, log: async () => [], close: async () => {} }
        },
      })
      expect(fetcher).toHaveBeenCalled()
      return capturedInvMode
    }

    expect(await runCase('dev', httpBinding)).toBe('dev')
    expect(await runCase('production', httpsBinding)).toBe('production')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
