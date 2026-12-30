import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ACTORS } from '../../e2e/harness/gitlab.js'
import { loadRuntimeSecrets, prepareStartEnv } from '../../e2e/harness/runtime.js'
import { parseStackConfig, reuseExistingStack } from '../../e2e/harness/stack.js'

function fixture() {
  const ports = {
    SSH: 2022, GITLAB: 19080, MYSQL: 14306, PROMETHEUS: 19095, K3S_APP: 19091,
    NODE1_SSH: 13201, NODE2_SSH: 13202, NODE1_APP: 19092,
    LOCAL_WEBHOOK: 29080, REMOTE_WEBHOOK: 29081, SSH_REVERSE: 29082,
  }
  return {
    binding: JSON.stringify([true, 'ops@host', '/srv/test', 'host', ports, 'https://host:19080',
      { host: 'db', port: 14306, user: 'dbuser' }, false]),
    id: randomUUID(), admin: randomUUID(), mysql: randomUUID(), runner: 17, targetKey: randomUUID(),
    users: Object.fromEntries(ACTORS.map((username, index) =>
      [username, { id: index + 1, username, token: randomUUID() }])),
  }
}

describe('live stack cache', () => {
  it('decodes the original binding and keeps credentials off the public stack', () => {
    const state = fixture()
    const stack = parseStackConfig({}, state)
    expect(stack).toMatchObject({
      mode: 'remote-ssh', remoteHost: 'host', remoteDir: '/srv/test',
      ssh: { target: 'ops@host', port: 2022 }, gitlabOrigin: 'https://host:19080',
      mysqlHost: 'db', mysqlPort: 14306, mysqlUser: 'dbuser',
      prometheusOrigin: 'http://host:19095', k3sAppOrigin: 'http://host:19091',
      node1AppOrigin: 'http://host:19092', webhookOrigin: 'http://127.0.0.1:29080',
      ports: { gitlab: 19080, mysql: 14306, prometheus: 19095, k3sApp: 19091,
        node1Ssh: 13201, node2Ssh: 13202, node1App: 19092,
        localWebhook: 29080, remoteWebhook: 29081, sshReverse: 29082 },
      userIds: { bot: 1, root_owner: 2, dev_user: 3, prod_owner: 4, outsider_user: 5 }, runnerId: 17,
    })
    for (const value of [state.admin, state.mysql, state.targetKey, ...Object.values(state.users).map(u => u.token)]) {
      expect(JSON.stringify(stack)).not.toContain(value)
    }
  })

  it('loads actor-specific credentials from disk, respecting explicit overrides and endpoint boundaries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'detent-cache-'))
    try {
      const stateFile = join(dir, 'stack.json')
      const state = fixture()
      await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 })
      const stack = await reuseExistingStack({ stateFile, env: {}, probe: false })
      expect(stack).toEqual(parseStackConfig({}, state))
      const secrets = await loadRuntimeSecrets({ E2E_STACK_STATE_FILE: stateFile })
      expect(secrets.adminToken).toBe(state.admin)
      expect(secrets.mysqlPassword).toBe(state.mysql)
      for (const actor of ACTORS) expect(secrets.gitlabTokens[actor]).toBe(state.users[actor].token)
      const override = randomUUID()
      expect((await loadRuntimeSecrets({ E2E_GITLAB_BOT_TOKEN: override }, stack)).gitlabTokens.bot).toBe(override)
      const changed = parseStackConfig({ GITLAB_BASE_URL: 'https://other', MYSQL_HOST: 'other' }, state)
      const isolated = await loadRuntimeSecrets({}, changed)
      expect(isolated.gitlabTokens).toEqual({})
      expect(isolated.mysqlPassword).toBeUndefined()
      expect(isolated.adminToken).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects malformed bindings without reflecting their contents', () => {
    expect(() => parseStackConfig({}, { ...fixture(), binding: randomUUID() }))
      .toThrow(/^Invalid cached stack binding or actor metadata$/)
  })

  it('forwards model settings and only the selected API key to the daemon', async () => {
    const stack = parseStackConfig({}, fixture())
    const baseEnv = {
      DETENT_MODE: 'production', DETENT_MODEL_PROVIDER: 'openai-compatible', DETENT_MODEL_NAME: 'sample-model',
      DEEPSEEK_BASE_URL: 'http://localhost:9999/v1', DETENT_MODEL_API_KEY_ENV: 'CUSTOM_API_KEY',
      CUSTOM_API_KEY: randomUUID(), DEEPSEEK_API_KEY: randomUUID(), E2E_GITLAB_ADMIN_TOKEN: randomUUID(),
    }
    const secrets = await loadRuntimeSecrets(baseEnv, stack)
    expect(secrets.modelApiKey).toBe(baseEnv.CUSTOM_API_KEY)
    const prepared = await prepareStartEnv({
      stack, runId: 'custom', baseEnv, secrets,
      inputEnv: { DETENT_ENROLLMENTS: JSON.stringify([{ installationId: 'test' }]),
        DETENT_MODEL: 'chosen', DETENT_MODEL_BASE_URL: 'https://example.test/v1' },
    })
    try {
      expect(prepared.env).toMatchObject({
        DETENT_MODE: 'production', DETENT_MODEL_PROVIDER: 'openai-compatible', DETENT_MODEL_NAME: 'sample-model',
        DEEPSEEK_BASE_URL: baseEnv.DEEPSEEK_BASE_URL, DETENT_MODEL_API_KEY_ENV: 'CUSTOM_API_KEY',
        CUSTOM_API_KEY: baseEnv.CUSTOM_API_KEY, DETENT_MODEL: 'chosen', DETENT_MODEL_BASE_URL: 'https://example.test/v1',
      })
      expect(prepared.env.DEEPSEEK_API_KEY).toBeUndefined()
      expect(prepared.env.E2E_GITLAB_ADMIN_TOKEN).toBeUndefined()
    } finally {
      await rm(prepared.tempDir, { recursive: true, force: true })
    }
    await expect(loadRuntimeSecrets({ DETENT_MODEL_API_KEY_ENV: 'MYSQL_API_KEY' }, stack)).rejects.toThrow()
  })
})
