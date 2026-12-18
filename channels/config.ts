import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { connectionEnvelope, resolveConnection, type ResolvedConnection } from '../executor/exchange/envelope.ts';
import { classification, loadHubRepository, syncRepoMirror, type HubProjectSpec, type LabConfig } from '../executor/index.ts';

export function loadConnections(env: NodeJS.ProcessEnv = process.env) {
  const data = env.DETENT_CONNECTIONS ? JSON.parse(env.DETENT_CONNECTIONS) : env.DETENT_CONNECTIONS_FILE
    ? parse(readFileSync(env.DETENT_CONNECTIONS_FILE, 'utf8'), { maxAliasCount: 0 }) : [];
  const connections = new Map<string, ResolvedConnection>();
  for (const raw of z.array(connectionEnvelope).parse(data)) {
    if (connections.has(raw.binding)) throw Error('DUPLICATE_CONNECTION');
    connections.set(raw.binding, resolveConnection(raw, env));
  }
  return connections;
}

export function settingAny(...names: string[]) {
  for (const name of names) {
    const value = process.env[name];
    if (value?.trim()) return value;
  }
  throw Error('MISSING_' + names[0]);
}

export const setting = (name: string) => settingAny(name);

export function gitlabSettings() {
  return {
    baseUrl: settingAny('GITLAB_BASE_URL', 'GITLAB_URL'),
    readToken: setting('GITLAB_READ_TOKEN'),
    internalNotesVerified: process.env.GITLAB_INTERNAL_NOTES_VERIFIED === 'true',
    settings: {
      projectId: Number(settingAny('GITLAB_PROJECT_ID', 'GITLAB_HUB_PROJECT_ID', 'DETENT_PROJECT_ID')),
      botId: Number(setting('GITLAB_BOT_ID')),
      permissionDomain: process.env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
      signingKey: settingAny('GITLAB_REPLY_KEY', 'BOT_TURN_KEY'),
    },
  };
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
      connections: loadConnections(env),
      http: env.MONITORING_BASE_URL && env.MONITORING_PATHS ? [{
        name: 'monitoring', baseUrl: env.MONITORING_BASE_URL, readToken: env.MONITORING_READ_TOKEN, level,
        paths: env.MONITORING_PATHS.split(','), maxStalenessSeconds: Number(env.MONITORING_MAX_AGE_SECONDS ?? 120),
      }] : [],
    },
  };
}

// Both processes consult the same protected mirror. Never accept a project ID from the event as a registration.
export function projectRouting(hubProjectId: number) {
  const env = process.env;
  const extra = new Set((env.GITLAB_ADDITIONAL_PROJECT_IDS ?? '').split(',').map(Number).filter(id => id > 0));
  let revision: string | undefined;
  let projects: HubProjectSpec[] = [];
  function currentProjects() {
    const repo = env.DETENT_GIT_REPO;
    if (repo) {
      const sha = syncRepoMirror(repo, { remoteUrl: env.DETENT_GIT_REMOTE || undefined, ref: env.DETENT_GIT_REF || undefined,
        readToken: env.GITLAB_READ_TOKEN });
      if (sha !== revision) {
        projects = loadHubRepository(repo, sha, {}, {}).hubProjects;
        revision = sha;
      }
    }
    return projects;
  }
  const allowedProjectIds = (id: number) => id === hubProjectId || extra.has(id) || currentProjects().some(p =>
    Object.values(p.repositories).some(r => Number(r.projectId) === id));
  return { currentProjects, allowedProjectIds };
}
