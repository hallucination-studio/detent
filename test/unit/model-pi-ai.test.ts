import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { loadConfig, modelOptionsSchema, modelOptionsSchemaForMode } from '../../src/config.js'
import type { SafeJSON } from '../../src/contracts/domain.js'
import { createDshHost } from '../../src/dsh/compose.js'
import type { History } from '../../src/dsh/mysql-persistence.js'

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

const baseEnv = {
  DETENT_ENROLLMENTS: JSON.stringify([httpsBinding]),
  DETENT_HOOK_SECRETS_FILE: '/mount/hooks',
  DETENT_GITLAB_TOKEN_FILE: '/mount/gitlab',
  DETENT_TLS_PROXY: '1',
}

function memoryHistory(): History {
  let header: SafeJSON | undefined
  let owner: string | undefined
  const events: SafeJSON[] = []
  return {
    id: randomUUID(),
    async stat() { return header ? { header, count: events.length } : undefined },
    async acquire(token, meta) { owner = token; header ??= meta },
    async check(token) { if (token !== owner) throw Error('LOST') },
    async release(token) { await this.check(token); owner = undefined },
    async append(token, offset, rows) {
      await this.check(token)
      if (offset !== events.length) throw Error('OFFSET')
      events.push(...rows)
    },
    async read(offset, n) { return events.slice(offset, offset + n) },
  }
}

it('keeps production defaults strict and ignores ambient DEEPSEEK_BASE_URL for deepseek-official', () => {
  const cfg = loadConfig({
    ...baseEnv,
    DEEPSEEK_BASE_URL: 'https://ambient-proxy.example.invalid/v1',
  })
  expect(cfg.modelConfig).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    baseURL: 'https://api.deepseek.com/anthropic',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  })
  expect(modelOptionsSchema.safeParse({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'https://api.example.invalid/v1',
  }).success).toBe(false)
})

it('parses openai-compatible configs with mode-specific URL rules and strict apiKeyEnv', () => {
  const prodSchema = modelOptionsSchemaForMode('production')
  const devSchema = modelOptionsSchemaForMode('dev')

  expect(prodSchema.parse({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'https://proxy.example.invalid/v1',
  })).toEqual({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'https://proxy.example.invalid/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  })

  expect(prodSchema.safeParse({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'http://127.0.0.1:4000/v1',
  }).success).toBe(false)

  expect(devSchema.parse({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'http://127.0.0.1:4000/v1',
    apiKeyEnv: 'CUSTOM_PROXY_API_KEY',
  })).toEqual({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'http://127.0.0.1:4000/v1',
    apiKeyEnv: 'CUSTOM_PROXY_API_KEY',
  })

  for (const bad of [
    { provider: 'openai-compatible', model: 'deepseek-v4.1-flash', baseURL: 'https://user:pass@proxy.example.invalid/v1' },
    { provider: 'openai-compatible', model: 'deepseek-v4.1-flash', baseURL: 'ftp://proxy.example.invalid/v1' },
    { provider: 'openai-compatible', model: 'bad model id', baseURL: 'https://proxy.example.invalid/v1' },
    { provider: 'openai-compatible', model: 'deepseek-v4.1-flash', baseURL: 'https://proxy.example.invalid/v1', apiKeyEnv: 'GITLAB_API_KEY' },
    { provider: 'openai-compatible', model: 'deepseek-v4.1-flash', baseURL: 'https://proxy.example.invalid/v1', apiKeyEnv: 'MYSQL_PASSWORD' },
    { provider: 'openai-compatible', model: 'deepseek-v4.1-flash', baseURL: 'https://proxy.example.invalid/v1', apiKeyEnv: 'NOT_SUFFIXED' },
  ]) {
    expect(prodSchema.safeParse(bad).success).toBe(false)
    expect(devSchema.safeParse(bad).success).toBe(false)
  }
})

it('loads openai-compatible model settings from DEEPSEEK_BASE_URL and DETENT_MODEL_NAME', () => {
  const prod = loadConfig({
    ...baseEnv,
    DETENT_MODEL_PROVIDER: 'openai-compatible',
    DETENT_MODEL_NAME: 'deepseek-v4.1-flash',
    DEEPSEEK_BASE_URL: 'https://proxy.example.invalid/v1',
    DETENT_MODEL_API_KEY_ENV: 'DEEPSEEK_API_KEY',
  })
  expect(prod.modelConfig).toEqual({
    provider: 'openai-compatible',
    model: 'deepseek-v4.1-flash',
    baseURL: 'https://proxy.example.invalid/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  })

  expect(() => loadConfig({
    ...baseEnv,
    DETENT_MODE: 'production',
    DETENT_MODEL_PROVIDER: 'openai-compatible',
    DETENT_MODEL_NAME: 'deepseek-v4.1-flash',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:4000/v1',
  })).toThrow('CONFIG_INVALID')

  const dev = loadConfig({
    ...baseEnv,
    DETENT_MODE: 'dev',
    DETENT_MODEL_PROVIDER: 'openai-compatible',
    DETENT_MODEL_NAME: 'deepseek-v4.1-flash',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:4000/v1',
  })
  expect(dev.modelConfig.baseURL).toBe('http://127.0.0.1:4000/v1')
  expect(dev.modelConfig.model).toBe('deepseek-v4.1-flash')
})

it('composes createDshHost with openai-compatible via dsh-llm-pi-ai and enforces MODEL_DENIED', async () => {
  await expect(createDshHost({
    history: memoryHistory(),
    signal: AbortSignal.timeout(10000),
    skillRoots: [],
    allow: [],
    mode: 'production',
    modelConfig: {
      provider: 'openai-compatible',
      model: 'deepseek-v4.1-flash',
      baseURL: 'http://127.0.0.1:4000/v1',
    },
  })).rejects.toThrow('MODEL_DENIED')

  let currentModel: { provider: string; model: string } | undefined
  const host = await createDshHost({
    history: memoryHistory(),
    signal: AbortSignal.timeout(10000),
    skillRoots: [],
    allow: [],
    mode: 'dev',
    modelConfig: {
      provider: 'openai-compatible',
      model: 'deepseek-v4.1-flash',
      baseURL: 'http://127.0.0.1:4000/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
    },
    register(_ctx, _isLive, agent) {
      currentModel = agent.model.current()
    },
  })
  try {
    expect(host).toBeDefined()
    expect(currentModel).toEqual({
      provider: 'openai-compatible',
      model: 'deepseek-v4.1-flash',
    })
  } finally {
    await host.close()
  }
})
