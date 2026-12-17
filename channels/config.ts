import { readFileSync } from 'node:fs';
import { classification, type LabConfig } from '../executor/index.ts';

export function setting(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw Error('MISSING_' + name);
  return value;
}

export function configuration(repo?: string): LabConfig {
  const env = process.env;
  const contracts = env.DETENT_SKILL_CONTRACTS_FILE;
  const level = classification.parse(env.DETENT_SOURCE_LEVEL ?? 'confidential');
  const provider = env.DETENT_MODEL_PROVIDER ?? env.provider;
  return {
    apiKey: setting('DEEPSEEK_API_KEY'), baseUrl: env.DEEPSEEK_BASE_URL,
    provider: provider === 'openai-compatible' ? 'openai-compatible' : 'deepseek-official',
    model: env.DETENT_MODEL_NAME || env.model || undefined,
    skillsDir: env.DETENT_SKILLS_DIR,
    memoryDir: env.DETENT_MEMORY_DIR || undefined,
    skillContracts: contracts ? name => {
      const cases = JSON.parse(readFileSync(contracts, 'utf8'));
      return Object.hasOwn(cases, name) ? cases[name] : undefined;
    } : undefined,
    sources: {
      git: repo ? { repo, level, ref: env.DETENT_GIT_REF || undefined,
        ...(env.DETENT_GIT_REMOTE && { remoteUrl: env.DETENT_GIT_REMOTE, readToken: env.GITLAB_READ_TOKEN }) } : undefined,
      jumpserver: { baseUrl: env.JUMPSERVER_BASE_URL, readToken: env.JUMPSERVER_READ_TOKEN,
        readonlyAccount: env.JUMPSERVER_READONLY_ACCOUNT, level,
        allowedAssets: env.JUMPSERVER_ASSETS?.split(','), blockedAssets: env.JUMPSERVER_BLOCKED_ASSETS?.split(','),
        commands: env.JUMPSERVER_READ_OPERATIONS?.split(',') },
      http: env.MONITORING_BASE_URL && env.MONITORING_PATHS ? [{
        name: 'monitoring', baseUrl: env.MONITORING_BASE_URL, readToken: env.MONITORING_READ_TOKEN, level,
        paths: env.MONITORING_PATHS.split(','), maxStalenessSeconds: Number(env.MONITORING_MAX_AGE_SECONDS ?? 120),
      }] : [],
    },
  };
}
