import { expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'

const baseEnv = {
  DETENT_GITLAB_ORIGIN:'https://git.example.invalid',DETENT_HUB_PROJECT_ID:'1',DETENT_HUB_REF:'main',
  DETENT_WEBHOOK_SECRET:'fixed-test-secret',
  DETENT_TOKENS:JSON.stringify({bot:'bot-token'}),
  DETENT_TLS_PROXY: '1',
}

it('keeps default and explicit production HTTPS-only and model-locked', () => {
  const defaultCfg = loadConfig({ ...baseEnv })
  expect(defaultCfg.mode).toBe('production')
  expect(defaultCfg.modelConfig).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    baseURL: 'https://api.deepseek.com/anthropic',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  })
  expect(() => loadConfig({ ...baseEnv, DETENT_GITLAB_ORIGIN:'http://127.0.0.1:18080' })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODE: 'production', DETENT_GITLAB_ORIGIN:'http://127.0.0.1:18080' })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODE: 'staging' })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODEL_BASE_URL: 'http://127.0.0.1:9999' })).toThrow('CONFIG_INVALID')
  expect(() => loadConfig({ ...baseEnv, DETENT_MODEL_PROVIDER: 'custom' })).toThrow('CONFIG_INVALID')
})

it('accepts exact HTTP/HTTPS origins only in dev mode and rejects malformed origins', () => {
  const devHttp = loadConfig({ ...baseEnv, DETENT_MODE: 'dev', DETENT_GITLAB_ORIGIN:'http://127.0.0.1:18080' })
  expect(devHttp.mode).toBe('dev')
  expect(devHttp.instance).toBe('http://127.0.0.1:18080')
  expect(devHttp.modelConfig.baseURL).toBe('https://api.deepseek.com/anthropic')

  const devHttps = loadConfig({ ...baseEnv, DETENT_MODE: 'dev' })
  expect(devHttps.instance).toBe('https://git.example.invalid')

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
      DETENT_GITLAB_ORIGIN:bad,
    })).toThrow('CONFIG_INVALID')
  }
})

it('requires a numeric hub, named tokens and a fixed secret and defaults to main',()=>{
  expect(()=>loadConfig({...baseEnv,DETENT_HUB_PROJECT_ID:'../1'})).toThrow('CONFIG_INVALID')
  expect(()=>loadConfig({...baseEnv,DETENT_TOKENS:'{}'})).toThrow('CONFIG_INVALID')
  expect(()=>loadConfig({...baseEnv,DETENT_WEBHOOK_SECRET:''})).toThrow('CONFIG_INVALID')
  expect(loadConfig({...baseEnv,DETENT_HUB_REF:undefined}).hubRef).toBe('main')
  expect(loadConfig({...baseEnv}).host).toBe('127.0.0.1')
  expect(loadConfig({...baseEnv,DETENT_HOST:'10.244.0.12'}).host).toBe('10.244.0.12')
  expect(()=>loadConfig({...baseEnv,DETENT_HOST:'0.0.0.0'})).toThrow('CONFIG_INVALID')
  expect(()=>loadConfig({...baseEnv,DETENT_HOST:'::'})).toThrow('CONFIG_INVALID')
})
