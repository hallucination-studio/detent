import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { GitLabClient, type WorkBranch } from '../../src/tools/gitlab.js'
import { registerTools } from '../../src/tools/index.js'
import { probeInput, prometheusProbe, type Inventory } from '../../src/tools/prometheus.js'
import { authorize, type Action, type Binding, type Invocation, type ScopeServices, type ToolGrant, type ToolScope } from '../../src/tools/scope.js'

const ORIGIN = 'https://git.example.invalid'
const PROJECT_ID = '17'
const BOT_ID = '3'
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const FILE_LAST_COMMIT = 'd'.repeat(40)
const TOKEN = 'glpat-test-secret-token-value'
const BINDING: Binding = { instance: ORIGIN, project: 'order-api', projectId: PROJECT_ID }

function makeAgent(sessionId = randomUUID(), overrides?: Partial<Agent['session']['header']>): Agent {
  return {
    session: {
      id: sessionId,
      header: { ...overrides },
    },
  } as unknown as Agent
}

function makeScope(overrides: Partial<ToolScope> & { sessionId?: string } = {}): ToolScope {
  const sessionId = overrides.sessionId ?? randomUUID()
  const batchId = overrides.batchId ?? 'batch-1'
  const route = overrides.route ?? {
    instance: ORIGIN,
    projectId: PROJECT_ID,
    kind: 'mr' as const,
    threadId: '7',
  }
  const capabilities: readonly Action[] = overrides.capabilities ?? [
    'read_repo', 'publish_patch', 'upsert_mr', 'read_pipeline', 'read_trace', 'reply',
    'run_checks', 'prometheus_probe', 'read_thread',
  ]
  const grants: readonly ToolGrant[] = overrides.grants ?? [
    { batchId, action: 'read_repo', target: BINDING, resource: SHA_A },
    { batchId, action: 'publish_patch', target: BINDING, resource: SHA_A },
    { batchId, action: 'upsert_mr', target: BINDING, resource: SHA_A },
    { batchId, action: 'read_pipeline', target: BINDING, resource: SHA_A },
    { batchId, action: 'read_trace', target: BINDING, resource: SHA_A },
    { batchId, action: 'reply', target: BINDING, resource: route.threadId },
    { batchId, action: 'read_thread', target: BINDING, resource: route.threadId },
    { batchId, action: 'prometheus_probe', target: BINDING, resource: 'order_prod' },
  ]
  return {
    route,
    project: 'order-api',
    lease: { routeId: 1n, sessionId, bootId: 'boot-1', epoch: 1n },
    batchId,
    revision: SHA_A,
    classification: overrides.classification ?? 'ordinary',
    capabilities,
    ...(overrides.child !== undefined ? { child: overrides.child } : {}),
    reply: overrides.reply ?? (route.kind === 'mr' || route.kind === 'issue' ? { kind: route.kind, iid: route.threadId } : undefined),
    grants,
  }
}

async function makeInvocation(overrides: Partial<ToolScope> = {}, action: Action = 'publish_patch', resource: string | undefined = SHA_A): Promise<Invocation> {
  const sessionId = randomUUID()
  const agent = makeAgent(sessionId)
  const scope = makeScope({ ...overrides, sessionId })
  const deps: ScopeServices = {
    resolveScope: () => scope,
    assertScope: async () => {},
  }
  return authorize(deps, agent, action, resource, AbortSignal.timeout(5000))
}

function workBranch(overrides: Partial<WorkBranch> = {}): WorkBranch {
  return {
    name: 'detent/mr-7',
    ownerId: BOT_ID,
    expected: SHA_A,
    target: 'main',
    targetSha: SHA_A,
    ...overrides,
  }
}

function makeClient(fetcher: typeof fetch) {
  return new GitLabClient({
    instance: ORIGIN,
    origin: ORIGIN,
    project: 'order-api',
    projectId: PROJECT_ID,
    botId: BOT_ID,
    token: TOKEN,
    hubBranch: 'main',
    mode: 'production',
  }, fetcher)
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// --- Scope authorization tests ---

it('enforces per-action resource formats and rejects wildcard grants', async () => {
  const sessionId = randomUUID()
  const agent = makeAgent(sessionId)
  const scope = makeScope({
    sessionId,
    capabilities: ['read_repo', 'reply', 'settlement_audit', 'prometheus_probe', 'run_recipe'],
    classification: 'ordinary',
    grants: [
      { batchId: 'batch-1', action: 'read_repo', target: BINDING, resource: '*' },
      { batchId: 'batch-1', action: 'reply', target: BINDING, resource: '7' },
      { batchId: 'batch-1', action: 'prometheus_probe', target: BINDING, resource: 'order_prod' },
      { batchId: 'batch-1', action: 'run_recipe', target: BINDING, resource: 'promote' },
    ],
  })
  const deps: ScopeServices = {
    resolveScope: () => scope,
    assertScope: async () => {},
  }

  // Wildcard resource is always rejected.
  await expect(authorize(deps, agent, 'read_repo', '*', AbortSignal.timeout(5000))).rejects.toThrow('NOT_BOUND')
  await expect(authorize(deps, agent, 'read_repo', SHA_A, AbortSignal.timeout(5000))).rejects.toThrow('NOT_BOUND')
  // Non-SHA resource for repo action rejected.
  await expect(authorize(deps, agent, 'read_repo', '7', AbortSignal.timeout(5000))).rejects.toThrow('BAD_INPUT')
  // Mismatched threadId for reply rejected.
  await expect(authorize(deps, agent, 'reply', '99', AbortSignal.timeout(5000))).rejects.toThrow('NOT_BOUND')
  // Valid reply, prometheus_probe, run_recipe succeed.
  await expect(authorize(deps, agent, 'reply', undefined, AbortSignal.timeout(5000))).resolves.toBeDefined()
  await expect(authorize(deps, agent, 'prometheus_probe', 'order_prod', AbortSignal.timeout(5000))).resolves.toBeDefined()
  await expect(authorize(deps, agent, 'run_recipe', 'promote', AbortSignal.timeout(5000))).resolves.toBeDefined()
  // settlement_audit forbidden for ordinary classification.
  await expect(authorize(deps, agent, 'settlement_audit', 'inc-1', AbortSignal.timeout(5000))).rejects.toThrow('NOT_BOUND')
})

it('rejects restricted mutations and enforces companion exact path grants', async () => {
  const sessionId = randomUUID()
  const agent = makeAgent(sessionId)
  const restricted = makeScope({
    sessionId,
    classification: 'restricted',
    capabilities: ['settlement_audit', 'reply', 'publish_patch', 'read_thread'],
    grants: [
      { batchId: 'batch-1', action: 'settlement_audit', target: BINDING, resource: 'inc_1' },
      { batchId: 'batch-1', action: 'reply', target: BINDING, resource: '7' },
      { batchId: 'batch-1', action: 'publish_patch', target: BINDING, resource: SHA_A },
    ],
  })
  const restrictedDeps: ScopeServices = { resolveScope: () => restricted, assertScope: async () => {} }
  await expect(authorize(restrictedDeps, agent, 'settlement_audit', 'inc_1', AbortSignal.timeout(5000))).resolves.toBeDefined()
  await expect(authorize(restrictedDeps, agent, 'reply', undefined, AbortSignal.timeout(5000))).resolves.toBeDefined()
  await expect(authorize(restrictedDeps, agent, 'publish_patch', SHA_A, AbortSignal.timeout(5000))).rejects.toThrow('NOT_BOUND')
  await expect(authorize(restrictedDeps, agent, 'read_thread', undefined, AbortSignal.timeout(5000))).rejects.toThrow('NOT_BOUND')

  const compTarget: Binding = { instance: ORIGIN, project: 'order-helm', projectId: '18' }
  const compScope = makeScope({
    sessionId,
    grants: [
      { batchId: 'batch-1', action: 'read_repo', target: compTarget, resource: SHA_A, companion: 'helm', paths: ['values/*.yaml'] },
    ],
  })
  const compDeps: ScopeServices = { resolveScope: () => compScope, assertScope: async () => {} }
  await expect(authorize(compDeps, agent, 'read_repo', SHA_A, AbortSignal.timeout(5000), 'helm')).rejects.toThrow('NOT_BOUND')
})

// --- GitLabClient.ensureWorkBranch tests ---

it('provisions a missing work branch strictly at the protected target SHA', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path: url.pathname, body })
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/main')) {
      return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/detent%2Fmr-7')) {
      return jsonResponse({ message: '404 Branch Not Found' }, 404)
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/branches')) {
      expect(body).toEqual({ branch: 'detent/mr-7', ref: SHA_A })
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_A } }, 201)
    }
    return jsonResponse({}, 500)
  }
  const client = makeClient(fetcher)
  const inv = await makeInvocation()
  const result = await client.ensureWorkBranch(inv, workBranch())
  expect(result).toEqual(workBranch())
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
})

it('handles concurrent branch creation race by re-reading and verifying expected SHA', async () => {
  let workReads = 0
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/main')) {
      return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/detent%2Fmr-7')) {
      workReads++
      if (workReads === 1) return jsonResponse({ message: '404 Branch Not Found' }, 404)
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_A } })
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/branches')) {
      return jsonResponse({ message: 'Branch already exists' }, 400)
    }
    return jsonResponse({}, 500)
  }
  const client = makeClient(fetcher)
  const inv = await makeInvocation()
  expect(await client.ensureWorkBranch(inv, workBranch())).toEqual(workBranch())
  expect(workReads).toBe(2)

  // Race winner created branch at unexpected SHA -> must fail closed with CONFLICT.
  let reads2 = 0
  const fetcherConflict: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/main')) {
      return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/detent%2Fmr-7')) {
      reads2++
      if (reads2 === 1) return jsonResponse({ message: '404' }, 404)
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_B } })
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/branches')) {
      return jsonResponse({ message: 'Branch already exists' }, 409)
    }
    return jsonResponse({}, 500)
  }
  await expect(makeClient(fetcherConflict).ensureWorkBranch(inv, workBranch())).rejects.toThrow('CONFLICT')
})

it('rejects protected work branch, unprotected target, non-detent ref, and ambiguous 500 on creation', async () => {
  const inv = await makeInvocation()
  // Non-detent branch
  await expect(makeClient(vi.fn()).ensureWorkBranch(inv, workBranch({ name: 'main' }))).rejects.toThrow('BAD_INPUT')
  // Unprotected target
  await expect(makeClient(async () => jsonResponse({ name: 'main', protected: false, commit: { id: SHA_A } }))
    .ensureWorkBranch(inv, workBranch())).rejects.toThrow('CONFLICT')
  // Protected work branch
  await expect(makeClient(async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/main')) return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    return jsonResponse({ name: 'detent/mr-7', protected: true, commit: { id: SHA_A } })
  }).ensureWorkBranch(inv, workBranch())).rejects.toThrow('CONFLICT')
  // HTTP 500 on branch create -> EFFECT_UNKNOWN
  await expect(makeClient(async (input, init) => {
    const url = new URL(String(input))
    if (init?.method === 'POST') return jsonResponse({ error: 'boom' }, 500)
    if (url.pathname.endsWith('/main')) return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    return jsonResponse({ message: '404' }, 404)
  }).ensureWorkBranch(inv, workBranch())).rejects.toThrow('EFFECT_UNKNOWN')
  // Bootstrap with expected !== targetSha -> CONFLICT
  await expect(makeClient(async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/main')) return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    return jsonResponse({ message: '404' }, 404)
  }).ensureWorkBranch(inv, workBranch({ expected: SHA_B }))).rejects.toThrow('CONFLICT')
})

// --- GitLabClient.atomicPublisher tests ---

it('commits an update with last_commit_id and verifies returned parent_ids', async () => {
  let sentBody: Record<string, unknown> | undefined
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/detent%2Fmr-7')) {
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_A } })
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/tree')) {
      return jsonResponse([{ path: 'src/app.py', type: 'blob', mode: '100644', id: FILE_LAST_COMMIT }])
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/files/src%2Fapp.py')) {
      return jsonResponse({ file_path: 'src/app.py', last_commit_id: FILE_LAST_COMMIT })
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/commits')) {
      sentBody = JSON.parse(String(init?.body))
      return jsonResponse({ id: SHA_B, parent_ids: [SHA_A] }, 201)
    }
    return jsonResponse({}, 500)
  }
  const client = makeClient(fetcher)
  const pub = client.atomicPublisher()
  expect(pub.atomicExpectedHead).toBe(true)
  const res = await pub.commit({
    binding: BINDING,
    branch: 'detent/mr-7',
    expected: SHA_A,
    ownerId: BOT_ID,
    files: [{ path: 'src/app.py', content: 'print("ok")\n' }],
    key: 'a'.repeat(64),
    signal: AbortSignal.timeout(5000),
  })
  expect(res).toEqual({ branch: 'detent/mr-7', old: SHA_A, sha: SHA_B })
  expect(sentBody).toEqual({
    branch: 'detent/mr-7',
    commit_message: 'detent: ' + 'a'.repeat(64),
    actions: [{
      action: 'update',
      file_path: 'src/app.py',
      content: 'print("ok")\n',
      encoding: 'text',
      last_commit_id: FILE_LAST_COMMIT,
    }],
  })
  expect(sentBody).not.toHaveProperty('force')
})

it('fails closed on mismatched parent_ids, new file create on existing branch, and token leakage', async () => {
  const baseFetcher = (parentIds: string[], treePaths: string[]): typeof fetch => async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/detent%2Fmr-7')) {
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_A } })
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/tree')) {
      return jsonResponse(treePaths.map(path => ({ path, type: 'blob', mode: '100644', id: FILE_LAST_COMMIT })))
    }
    if (method === 'GET' && url.pathname.includes('/repository/files/')) {
      return jsonResponse({ file_path: 'src/app.py', last_commit_id: FILE_LAST_COMMIT })
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/commits')) {
      return jsonResponse({ id: SHA_B, parent_ids: parentIds }, 201)
    }
    return jsonResponse({}, 500)
  }

  // Mismatched parent_ids (concurrent race slipped in) -> EFFECT_UNKNOWN
  await expect(makeClient(baseFetcher([SHA_C], ['src/app.py'])).atomicPublisher().commit({
    binding: BINDING, branch: 'detent/mr-7', expected: SHA_A, ownerId: BOT_ID,
    files: [{ path: 'src/app.py', content: 'x = 1\n' }], key: 'b'.repeat(64), signal: AbortSignal.timeout(5000),
  })).rejects.toThrow('EFFECT_UNKNOWN')

  // New file create on existing branch -> CAS_REQUIRED (no atomic precondition in GitLab REST API)
  await expect(makeClient(baseFetcher([SHA_A], ['src/app.py'])).atomicPublisher().commit({
    binding: BINDING, branch: 'detent/mr-7', expected: SHA_A, ownerId: BOT_ID,
    files: [{ path: 'src/new.py', content: 'x = 1\n' }], key: 'c'.repeat(64), signal: AbortSignal.timeout(5000),
  })).rejects.toThrow('CAS_REQUIRED')

  // Secret token in file content -> BAD_INPUT
  await expect(makeClient(baseFetcher([SHA_A], ['src/app.py'])).atomicPublisher().commit({
    binding: BINDING, branch: 'detent/mr-7', expected: SHA_A, ownerId: BOT_ID,
    files: [{ path: 'src/app.py', content: `k = "${TOKEN}"\n` }], key: 'd'.repeat(64), signal: AbortSignal.timeout(5000),
  })).rejects.toThrow('BAD_INPUT')
})

// --- registerTools integration tests (provenance, deferred branch provisioning, restricted reply) ---

it('provisions branch lazily on publish_patch and enforces pipeline MR provenance', async () => {
  const sessionId = randomUUID()
  const agent = makeAgent(sessionId)
  const scope = makeScope({ sessionId })
  const events: string[] = []
  let branchCreated = false
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/main')) {
      return jsonResponse({ name: 'main', protected: true, commit: { id: SHA_A } })
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/branches/detent%2Fmr-7')) {
      if (!branchCreated) return jsonResponse({ message: '404' }, 404)
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_A } })
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/branches')) {
      events.push('ensure_branch_post')
      branchCreated = true
      return jsonResponse({ name: 'detent/mr-7', protected: false, commit: { id: SHA_A } }, 201)
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/tree')) {
      return jsonResponse([{ path: 'src/app.py', type: 'blob', mode: '100644', id: FILE_LAST_COMMIT }])
    }
    if (method === 'GET' && url.pathname.endsWith('/repository/files/src%2Fapp.py')) {
      return jsonResponse({ file_path: 'src/app.py', last_commit_id: FILE_LAST_COMMIT })
    }
    if (method === 'POST' && url.pathname.endsWith('/repository/commits')) {
      events.push('commit_post')
      return jsonResponse({ id: SHA_B, parent_ids: [SHA_A] }, 201)
    }
    if (method === 'GET' && url.pathname.endsWith('/pipelines/501')) {
      return jsonResponse({ id: 501, project_id: 17, sha: SHA_A, ref: 'detent/mr-99', status: 'failed' })
    }
    if (method === 'GET' && url.pathname.endsWith('/merge_requests')) {
      return jsonResponse([{
        id: 200, iid: 99, project_id: 17, source_project_id: 17, target_project_id: 17,
        source_branch: 'detent/mr-99', target_branch: 'main', sha: SHA_A, state: 'opened',
        author: { id: 3 }, title: 'other', description: '',
      }])
    }
    if (method === 'GET' && url.pathname.endsWith('/merge_requests/99/pipelines')) {
      return jsonResponse([{ id: 501, sha: SHA_A, ref: 'detent/mr-99' }])
    }
    return jsonResponse({}, 500)
  }
  const client = makeClient(fetcher)
  const registered = new Map<string, ToolDefinition>()
  const ctx = { tools: { register: (def: ToolDefinition) => { registered.set(def.name, def) } } } as unknown as Context
  registerTools(ctx, {
    gitlab: () => client,
    resolveScope: () => scope,
    assertScope: async () => {},
    mutations: {
      branch: async () => workBranch(),
      publisher: () => client.atomicPublisher(),
      reserve: async () => { events.push('reserve') },
      confirm: async () => { events.push('confirm') },
    },
  }, () => true)

  // read_pipeline rejects pipeline belonging to MR 99 when bound to MR 7.
  await expect(registered.get('read_pipeline')!.execute(
    { pipelineId: '501', sha: SHA_A },
    { agent, signal: AbortSignal.timeout(5000) } as never,
  )).rejects.toThrow('CONFLICT')
  expect(branchCreated).toBe(false)

  // publish_patch lazily creates branch, reserves, commits, confirms in order.
  const out = await registered.get('publish_patch')!.execute(
    { sha: SHA_A, patch: [{ path: 'src/app.py', content: 'print("fixed")\n' }] },
    { agent, signal: AbortSignal.timeout(5000) } as never,
  )
  expect(out).toEqual({ branch: 'detent/mr-7', sha: SHA_B })
  expect(events).toEqual(['ensure_branch_post', 'reserve', 'commit_post', 'confirm'])
})

// --- Prometheus allowlisted live order metrics tests ---

it('supports allowlisted live order_api metrics with freshness and rejects arbitrary PromQL', async () => {
  const nowMs = Date.parse('2026-12-30T10:00:00Z')
  const call = { target: BINDING, signal: AbortSignal.timeout(5000), guard: async () => {} } as unknown as Invocation
  const makeInv = (values: Record<string, { value: string; version?: string; ts?: number }>, expectedTimeoutSeconds?: number): Inventory => ({
    binding: BINDING,
    origin: 'http://127.0.0.1:19090',
    mode: 'dev',
    targets: new Map([['order_prod', {
      instance: 'k3s:30081',
      job: 'order-api',
      revision: 'v1.2.3',
      minReplicas: 1,
      maxAgeSeconds: 60,
      afterMs: 0,
      ...(expectedTimeoutSeconds !== undefined ? { expectedTimeoutSeconds } : {}),
    }]]),
    transport: async input => {
      const q = new URL(String(input)).searchParams.get('query') ?? ''
      const isTs = q.startsWith('timestamp(')
      const inner = isTs ? q.slice('timestamp('.length, -1) : q
      const name = inner.split('{')[0]!
      const entry = values[name]
      if (!entry) return jsonResponse({ status: 'success', data: { resultType: 'vector', result: [] } })
      return jsonResponse({
        status: 'success',
        data: {
          resultType: 'vector',
          result: [{
            metric: { job: 'order-api', instance: 'k3s:30081', ...(entry.version ? { version: entry.version } : {}) },
            value: [nowMs / 1000, isTs ? String(entry.ts ?? nowMs / 1000) : entry.value],
          }],
        },
      })
    },
  })

  expect(probeInput.safeParse({ target: 'order_prod', query: 'up{job="x"}' }).success).toBe(false)

  const okInv = makeInv({
    up: { value: '1' },
    order_api_info: { value: '1', version: 'v1.2.3' },
    order_api_healthy: { value: '1' },
    order_api_request_timeout_seconds: { value: '15' },
  }, 15)
  expect((await prometheusProbe(call, okInv, { target: 'order_prod', query: 'order_info' }, () => nowMs)).status).toBe('pass')
  expect((await prometheusProbe(call, okInv, { target: 'order_prod', query: 'order_healthy' }, () => nowMs)).status).toBe('pass')
  expect((await prometheusProbe(call, okInv, { target: 'order_prod', query: 'order_timeout' }, () => nowMs)).status).toBe('pass')

  const badVersion = makeInv({ up: { value: '1' }, order_api_info: { value: '1', version: 'v0.9.0' } })
  expect((await prometheusProbe(call, badVersion, { target: 'order_prod', query: 'order_info' }, () => nowMs)).status).toBe('fail')

  const badTimeout = makeInv({ up: { value: '1' }, order_api_request_timeout_seconds: { value: '30' } }, 15)
  expect((await prometheusProbe(call, badTimeout, { target: 'order_prod', query: 'order_timeout' }, () => nowMs)).status).toBe('fail')

  const stale = makeInv({ up: { value: '1', ts: nowMs / 1000 - 120 }, order_api_healthy: { value: '1', ts: nowMs / 1000 - 120 } })
  expect((await prometheusProbe(call, stale, { target: 'order_prod', query: 'order_healthy' }, () => nowMs)).status).toBe('unknown')
})
