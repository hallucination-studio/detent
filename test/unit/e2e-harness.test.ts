import { mkdir, mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseCliArgs, runE2eCli } from '../../e2e/cli.js'
import { createGitLabClient, validateGitLabApiPath } from '../../e2e/harness/gitlab.js'
import { redactText, redactValue, waitFor } from '../../e2e/harness/observe.js'
import { createHarness, prepareStartEnv } from '../../e2e/harness/runtime.js'
import { DEFAULT_STACK_PORTS, parseStackConfig, reuseExistingStack } from '../../e2e/harness/stack.js'
import {
  ORDER_API_INSTANCE,
  ORDER_API_JOB,
  parseOptionalNodeSnapshot,
  parseOrderApiGauge,
  parseOrderApiInfo,
  parseOrderHealthz,
} from '../../e2e/cases/case1-order-api.js'
import {
  assertStrictQuotaGrants,
  resolveQuotaIdentities,
} from '../../e2e/cases/case2-quota-ledger.js'

describe('observe: redaction and waitFor', () => {
  it('redacts tokens, headers, URL credentials, sensitive keys, and explicit secrets', () => {
    const raw =
      'Authorization: Bearer abc123 token=secret_val https://user:pass@host/api glpat-1234567890abcdef custom_secret_xyz'
    const redacted = redactText(raw, ['custom_secret_xyz'])
    expect(redacted).not.toContain('abc123')
    expect(redacted).not.toContain('secret_val')
    expect(redacted).not.toContain('user:pass')
    expect(redacted).not.toContain('glpat-1234567890abcdef')
    expect(redacted).not.toContain('custom_secret_xyz')

    const obj = redactValue({
      token: 'should-hide',
      nested: { password: 'pw', ok: 'visible', hook_secret: 'hs' },
      msg: 'glrt-abcdef1234567890',
    })
    expect(obj).toEqual({
      token: '[REDACTED]',
      nested: { password: '[REDACTED]', ok: 'visible', hook_secret: '[REDACTED]' },
      msg: '[REDACTED_TOKEN]',
    })
  })

  it('waitFor retries only on undefined and returns false, 0, null immediately', async () => {
    for (const value of [false, 0, null, '']) {
      const sample = vi.fn().mockResolvedValue(value)
      await expect(
        waitFor(sample, { description: 'falsy value', timeoutMs: 200, intervalMs: 5 }),
      ).resolves.toBe(value)
      expect(sample).toHaveBeenCalledTimes(1)
    }

    let calls = 0
    const result = await waitFor(
      async () => {
        calls += 1
        return calls >= 3 ? 'ready' : undefined
      },
      { description: 'eventual value', timeoutMs: 500, intervalMs: 5 },
    )
    expect(result).toBe('ready')
    expect(calls).toBe(3)
  })

  it('waitFor throws redacted error on timeout, abort, and sample failure', async () => {
    await expect(
      waitFor(async () => undefined, {
        description: 'timeout with glpat-1234567890abcdef',
        timeoutMs: 30,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/timed out.*\[REDACTED_TOKEN\]/)

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    await expect(
      waitFor(async () => undefined, {
        description: 'aborted probe',
        timeoutMs: 1000,
        intervalMs: 100,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/)

    await expect(
      waitFor(
        async () => {
          throw new Error('boom token=supersecret123')
        },
        { description: 'throwing probe', timeoutMs: 200, intervalMs: 5 },
      ),
    ).rejects.toThrow(/token=\[REDACTED\]/)
  })
})

describe('stack: parseStackConfig and reuseExistingStack', () => {
  it('applies contract port conventions and exposes no secret fields', () => {
    const stack = parseStackConfig({
      E2E_REMOTE_HOST: '10.0.0.10',
      E2E_GITLAB_BOT_TOKEN: 'glpat-should-not-appear',
      E2E_MYSQL_PASSWORD: 'db-secret-should-not-appear',
    })
    expect(stack.gitlabOrigin).toBe(`http://10.0.0.10:${DEFAULT_STACK_PORTS.gitlab}`)
    expect(stack.mysqlHost).toBe('10.0.0.10')
    expect(stack.mysqlPort).toBe(13306)
    expect(stack.prometheusOrigin).toBe('http://10.0.0.10:18095')
    expect(stack.k3sAppOrigin).toBe('http://10.0.0.10:18091')
    expect(stack.node1AppOrigin).toBe('http://10.0.0.10:18092')
    expect(stack.ports).toEqual(DEFAULT_STACK_PORTS)
    const serialized = JSON.stringify(stack)
    expect(serialized).not.toContain('glpat-should-not-appear')
    expect(serialized).not.toContain('db-secret-should-not-appear')
  })

  it('rejects missing host, bad origins, and bad ports', () => {
    expect(() => parseStackConfig({})).toThrow(/Missing E2E_REMOTE_HOST/)
    expect(() =>
      parseStackConfig({ GITLAB_BASE_URL: 'http://user:pass@10.0.0.10:18080' }),
    ).toThrow()
    expect(() =>
      parseStackConfig({ E2E_REMOTE_HOST: '10.0.0.10', E2E_GITLAB_PORT: '99999' }),
    ).toThrow()
  })

  it('ignores secret keys when loading cached stack state JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'detent-stack-test-'))
    try {
      const stateFile = join(dir, 'state.json')
      await writeFile(
        stateFile,
        JSON.stringify({
          remoteHost: '10.0.0.20',
          ports: { gitlab: 18081 },
          adminToken: 'must-be-ignored',
          password: 'must-be-ignored',
        }),
      )
      const probeFn = vi.fn(async () => {})
      const stack = await reuseExistingStack({ env: {}, stateFile, probeFn })
      expect(stack.gitlabOrigin).toBe('http://10.0.0.20:18081')
      expect(probeFn).toHaveBeenCalledWith(stack)
      expect(JSON.stringify(stack)).not.toContain('must-be-ignored')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('gitlab: safe requests and fixture uploads', () => {
  it('validates /api/v4-relative paths and rejects traversal or full URLs', () => {
    expect(validateGitLabApiPath('/projects/1/merge_requests')).toBe('/projects/1/merge_requests')
    expect(() => validateGitLabApiPath('projects/1')).toThrow()
    expect(() => validateGitLabApiPath('//evil.example/api')).toThrow()
    expect(() => validateGitLabApiPath('/projects/../../admin')).toThrow()
    expect(() => validateGitLabApiPath('/projects?next=https://evil.example')).toThrow()
  })

  it('allows explicit 4xx handling, does not retry mutations, and redacts credentials on error', async () => {
    const botSecret = 'bot-token-super-secret-value'
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ message: '403 Forbidden' }, { status: 403 }))
      .mockRejectedValueOnce(new Error(`network error with ${botSecret}`))

    const gl = createGitLabClient({
      origin: 'http://127.0.0.1:18080',
      tokens: { bot: botSecret },
      fetch: fetcher,
    })

    const denied = await gl.request('bot', 'POST', '/projects/1/protected_branches', {
      body: { name: 'main' },
    })
    expect(denied.status).toBe(403)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('error')

    await expect(gl.request('bot', 'POST', '/projects/1/issues', { body: {} })).rejects.toThrow(
      /\[REDACTED\]/,
    )
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('uploads fixture tree including dotfiles and returns commit SHA', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'detent-fixture-test-'))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await mkdir(join(dir, '.git'), { recursive: true })
      await writeFile(join(dir, '.gitlab-ci.yml'), 'stages: [test]\n')
      await writeFile(join(dir, 'src', 'app.py'), 'print("ok")\n')
      await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')

      const sha = 'a'.repeat(40)
      const calls: Array<{ url: string; method: string; body?: unknown }> = []
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ url, method, body })
        if (method === 'GET') {
          return Response.json([{ type: 'blob', path: 'src/app.py' }], { status: 200 })
        }
        return Response.json({ id: sha }, { status: 201 })
      })

      const gl = createGitLabClient({
        origin: 'http://127.0.0.1:18080',
        tokens: { root_owner: 'owner-secret-token-1234' },
        fetch: fetcher,
      })

      await expect(
        gl.uploadFixture('root_owner', 42, 'main', dir, 'seed fixture'),
      ).resolves.toBe(sha)

      const commitCall = calls.find(c => c.method === 'POST')
      expect(commitCall).toBeDefined()
      const actions = (commitCall?.body as { actions: Array<{ action: string; file_path: string; encoding: string }> }).actions
      expect(actions.map(a => a.file_path)).toEqual(['.gitlab-ci.yml', 'src/app.py'])
      expect(actions.find(a => a.file_path === '.gitlab-ci.yml')?.action).toBe('create')
      expect(actions.find(a => a.file_path === 'src/app.py')?.action).toBe('update')
      expect(actions.every(a => a.encoding === 'base64')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('runtime and cli', () => {
  it('writes 0o600 runtime secret files, omits raw GITLAB_BOT_TOKEN env, and stops idempotently', async () => {
    const stack = parseStackConfig({ E2E_REMOTE_HOST: '10.0.0.10' })
    const prepared = await prepareStartEnv({
      runId: 'test-run-1',
      stack,
      baseEnv: { GITLAB_BOT_TOKEN: 'must-be-stripped', GITLAB_TOKEN: 'must-be-stripped' },
      inputEnv: {
        DETENT_ENROLLMENTS: JSON.stringify([{ installationId: 'inst-1' }]),
      },
      secrets: {
        gitlabTokens: { bot: 'bot-token-value-1234' },
        mysqlPassword: 'mysql-password-value',
        modelApiKey: 'model-key-value',
      },
    })
    try {
      expect(prepared.env.GITLAB_BOT_TOKEN).toBeUndefined()
      expect(prepared.env.GITLAB_TOKEN).toBeUndefined()
      expect(prepared.env.DEEPSEEK_API_KEY).toBe('model-key-value')
      expect((await stat(prepared.hooksFile)).mode & 0o777).toBe(0o600)
      expect((await stat(prepared.gitlabTokenFile)).mode & 0o777).toBe(0o600)
      const tokenJson = JSON.parse(await readFile(prepared.gitlabTokenFile, 'utf8'))
      expect(tokenJson).toEqual({ 'inst-1': 'bot-token-value-1234' })
      expect(prepared.mysqlPasswordFile).toBeDefined()
    } finally {
      await rm(prepared.tempDir, { recursive: true, force: true })
    }

    const h = await createHarness({
      stack,
      runId: 'test-run-stop',
      signal: new AbortController().signal,
      secrets: { gitlabTokens: { bot: 'bot-token-value-1234' } },
    })
    await expect(h.stop()).resolves.toBeUndefined()
    await expect(h.stop()).resolves.toBeUndefined()
  })

  it('parses CLI args and runs a fresh harness per case with stop in finally', async () => {
    expect(parseCliArgs(['--case', 'order_api', '--run-id', 'run-abc']).selection).toBe('order-api')
    expect(parseCliArgs(['quota-ledger']).selection).toBe('quota-ledger')
    expect(parseCliArgs([]).selection).toBe('all')
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown flag/)
    expect(() => parseCliArgs(['--case', 'nope'])).toThrow(/Unknown E2E case/)

    const stack = parseStackConfig({ E2E_REMOTE_HOST: '10.0.0.10' })
    const stops: string[] = []
    const result = await runE2eCli(['--case', 'all', '--run-id', 'ci-1'], {}, {
      reuseStack: async () => stack,
      makeHarness: async ({ runId, signal }) => ({
        stack,
        runId,
        signal,
        gitlab: createGitLabClient({ origin: stack.gitlabOrigin, tokens: {} }),
        start: async () => {},
        inspect: async () => ({}),
        stop: async () => {
          stops.push(runId)
        },
      }),
      loadCase: async name => async () => {
        if (name === 'quota-ledger') throw new Error('boom token=secretvalue')
      },
    })

    expect(result.passed).toEqual(['order-api'])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]?.caseName).toBe('quota-ledger')
    expect(result.failed[0]?.error).toContain('[REDACTED]')
    expect(stops).toEqual(['ci-1-order', 'ci-1-quota'])
  })
})

describe('case1-order-api: live observation helpers', () => {
  const after = 1_700_000_000_000
  const now = after + 10_000
  const freshSec = String((after + 5_000) / 1000)
  const makeVector = (metric: Record<string, string>, value: string) => ({
    status: 'success',
    data: { resultType: 'vector', result: [{ metric, value: [now / 1000, value] }] },
  })

  it('parses valid order_api_info sample and rejects wrong labels, version, or stale/invalid timestamps', () => {
    const valid = makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.0' }, freshSec)
    expect(parseOrderApiInfo(valid, { version: 'v1.1.0' }, { after, now })).toEqual({
      job: ORDER_API_JOB,
      instance: ORDER_API_INSTANCE,
      version: 'v1.1.0',
      sampledAtMs: after + 5_000,
    })

    // Wrong job / instance
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: 'order_api', instance: ORDER_API_INSTANCE, version: 'v1.1.0' }, freshSec),
        { version: 'v1.1.0' },
        { after, now },
      ),
    ).toThrow(/job label/)
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: ORDER_API_JOB, instance: 'other:9999', version: 'v1.1.0' }, freshSec),
        { version: 'v1.1.0' },
        { after, now },
      ),
    ).toThrow(/instance label/)

    // Wrong or missing version
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.1' }, freshSec),
        { version: 'v1.1.0' },
        { after, now },
      ),
    ).toThrow(/version/)
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE }, freshSec),
        {},
        { after, now },
      ),
    ).toThrow(/version/)

    // Stale (before after), too old (>30s), future (>now), and NaN timestamps
    expect(() => parseOrderApiInfo(valid, {}, { after: after + 6_000, now })).toThrow(/stale/)
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.0' }, String((now - 31_000) / 1000)),
        {},
        { after: now - 60_000, now },
      ),
    ).toThrow(/stale/)
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.0' }, String((now + 1_000) / 1000)),
        {},
        { after, now },
      ),
    ).toThrow(/stale/)
    expect(() =>
      parseOrderApiInfo(
        makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.0' }, 'NaN'),
        {},
        { after, now },
      ),
    ).toThrow(/invalid order_api_info timestamp/)

    // Empty or ambiguous multi-series vector
    expect(() => parseOrderApiInfo({ status: 'success', data: { resultType: 'vector', result: [] } })).toThrow(/invalid evidence/)
    expect(() =>
      parseOrderApiInfo({
        status: 'success',
        data: {
          resultType: 'vector',
          result: [
            { metric: { job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.0' }, value: [now / 1000, freshSec] },
            { metric: { job: ORDER_API_JOB, instance: ORDER_API_INSTANCE, version: 'v1.1.1' }, value: [now / 1000, freshSec] },
          ],
        },
      }),
    ).toThrow(/invalid evidence/)
  })

  it('validates /healthz payload, order_api gauge samples, and optional node snapshots', () => {
    expect(parseOrderHealthz({ version: 'v1.1.0', request_timeout_seconds: 5, pid: 123 }, { version: 'v1.1.0', timeoutSeconds: 5 }))
      .toEqual({ version: 'v1.1.0', request_timeout_seconds: 5, pid: 123 })
    expect(() => parseOrderHealthz({ version: 'v1.1.1', request_timeout_seconds: 5, pid: 123 }, { version: 'v1.1.0' }))
      .toThrow(/version/)
    expect(() => parseOrderHealthz({ version: 'v1.1.0', request_timeout_seconds: 5 })).toThrow(/invalid evidence/)

    expect(parseOrderApiGauge(
      makeVector({ job: ORDER_API_JOB, instance: ORDER_API_INSTANCE }, '1'),
      { label: 'order_api_healthy' },
    )).toEqual({ value: 1 })
    expect(() => parseOrderApiGauge(
      makeVector({ job: 'wrong', instance: ORDER_API_INSTANCE }, '1'),
      { label: 'order_api_healthy' },
    )).toThrow(/job label/)

    const skipped = parseOptionalNodeSnapshot(undefined, after, now)
    expect(skipped.status).toBe('skipped')
    if (skipped.status === 'skipped') {
      expect(skipped.diagnostic).toContain('E2E_NODE_SNAPSHOT')
    }
    expect(() => parseOptionalNodeSnapshot('{bad json', after, now)).toThrow(/not valid JSON/)
    const validSnap = JSON.stringify({
      observedAt: after + 2_000,
      provenance: 'ssh-readonly',
      order_prod: { host: 'target-node-01', workers: 2 },
      payments_prod: { host: 'target-node-02', configSha256: 'a'.repeat(64), build: 'b1' },
      node1KeyDeniedOnNode2: true,
    })
    expect(parseOptionalNodeSnapshot(validSnap, after, now).status).toBe('verified')
    expect(() => parseOptionalNodeSnapshot(validSnap, after + 5_000, now)).toThrow(/stale/)
  })
})

describe('case2-quota-ledger: identity resolution and strict grants', () => {
  it('prefers explicit E2E_QUOTA_* overrides, rejects partial/duplicate configs, and provisions missing roles', () => {
    const provisioned = resolveQuotaIdentities({}, { hasAdminCreds: true, generatePassword: () => 'pw-gen' })
    expect(provisioned.SEED).toEqual({ user: 'detent_quota_seed', password: 'pw-gen', provisioned: true })
    expect(provisioned.AUDIT).toEqual({ user: 'detent_quota_audit', password: 'pw-gen', provisioned: true })
    expect(provisioned.OBSERVER).toEqual({ user: 'detent_quota_observer', password: 'pw-gen', provisioned: true })

    const mixed = resolveQuotaIdentities(
      { E2E_QUOTA_AUDIT_USER: 'custom_audit', E2E_QUOTA_AUDIT_PASSWORD: 'custom-password' },
      { hasAdminCreds: true, generatePassword: () => 'pw-gen' },
    )
    expect(mixed.AUDIT).toEqual({ user: 'custom_audit', password: 'custom-password', provisioned: false })
    expect(mixed.SEED.provisioned).toBe(true)

    expect(() => resolveQuotaIdentities({ E2E_QUOTA_AUDIT_USER: 'only_user' }, { hasAdminCreds: true }))
      .toThrow(/partial/)
    expect(() => resolveQuotaIdentities({}, { hasAdminCreds: false }))
      .toThrow(/admin stack credentials/)
    expect(() =>
      resolveQuotaIdentities(
        {
          E2E_QUOTA_SEED_USER: 'same_user',
          E2E_QUOTA_SEED_PASSWORD: 'pw1',
          E2E_QUOTA_AUDIT_USER: 'same_user',
          E2E_QUOTA_AUDIT_PASSWORD: 'pw2',
        },
        { hasAdminCreds: true },
      ),
    ).toThrow(/dedicated quota identities/)
  })

  it('enforces strict least-privilege SHOW GRANTS for SEED, AUDIT, and OBSERVER', () => {
    expect(() =>
      assertStrictQuotaGrants('SEED', [
        'GRANT USAGE ON *.* TO `seed`@`%`',
        'GRANT INSERT ON `quota_billing`.`settlements` TO `seed`@`%`',
      ], 'detent'),
    ).not.toThrow()
    expect(() =>
      assertStrictQuotaGrants('SEED', [
        'GRANT USAGE ON *.* TO `seed`@`%`',
        'GRANT INSERT, SELECT ON `quota_billing`.`settlements` TO `seed`@`%`',
      ], 'detent'),
    ).toThrow(/seed privileges/)

    expect(() =>
      assertStrictQuotaGrants('AUDIT', [
        'GRANT USAGE ON *.* TO `audit`@`%`',
        'GRANT SELECT ON `quota_billing`.`settlement_audit_aggregate` TO `audit`@`%`',
      ], 'detent'),
    ).not.toThrow()
    expect(() =>
      assertStrictQuotaGrants('AUDIT', [
        'GRANT USAGE ON *.* TO `audit`@`%`',
        'GRANT SELECT ON `quota_billing`.`settlements` TO `audit`@`%`',
      ], 'detent'),
    ).toThrow(/audit privileges/)
    expect(() =>
      assertStrictQuotaGrants('AUDIT', [
        'GRANT USAGE ON *.* TO `audit`@`%`',
        'GRANT SELECT ON `quota_billing`.`settlement_audit_aggregate` TO `audit`@`%` WITH GRANT OPTION',
      ], 'detent'),
    ).toThrow(/excessive/)

    expect(() =>
      assertStrictQuotaGrants('OBSERVER', [
        'GRANT USAGE ON *.* TO `obs`@`%`',
        'GRANT SELECT ON `detent`.`thread_route` TO `obs`@`%`',
        'GRANT SELECT ON `detent`.`dsh_session` TO `obs`@`%`',
        'GRANT SELECT ON `detent`.`dsh_event` TO `obs`@`%`',
      ], 'detent'),
    ).not.toThrow()
    expect(() =>
      assertStrictQuotaGrants('OBSERVER', [
        'GRANT USAGE ON *.* TO `obs`@`%`',
        'GRANT SELECT ON `detent`.* TO `obs`@`%`',
      ], 'detent'),
    ).toThrow(/observer privileges/)
    expect(() =>
      assertStrictQuotaGrants('OBSERVER', [
        'GRANT USAGE ON *.* TO `obs`@`%`',
        'GRANT SELECT ON `detent`.`thread_route` TO `obs`@`%`',
      ], 'detent'),
    ).toThrow(/observer privileges/)
  })
})
