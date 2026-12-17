import { readFileSync } from 'node:fs';
import { classification, loadHubRepository, syncRepoMirror, type HubProjectSpec, type LabConfig } from '../executor/index.ts';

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
      gitlab: env.GITLAB_OBSERVE_PROJECTS && env.GITLAB_READ_TOKEN ? {
        baseUrl: settingAny('GITLAB_BASE_URL', 'GITLAB_URL'), readToken: env.GITLAB_READ_TOKEN,
        allowedProjects: env.GITLAB_OBSERVE_PROJECTS.split(',').map(item => item.trim()).filter(Boolean), level,
      } : undefined,
      jumpserver: { baseUrl: env.JUMPSERVER_BASE_URL, readToken: env.JUMPSERVER_READ_TOKEN,
        readonlyAccount: env.JUMPSERVER_READONLY_ACCOUNT, level,
        ...(env.JUMPSERVER_API_VERSION === 'v4' && {
          apiVersion: 'v4', orgId: env.JUMPSERVER_ORG_ID, accessKeyId: env.JUMPSERVER_ACCESS_KEY_ID,
          accessKeySecret: env.JUMPSERVER_ACCESS_KEY_SECRET, allowPrefixes: env.JUMPSERVER_READ_PREFIXES?.split(','),
          shellTransport: env.JUMPSERVER_SHELL_TRANSPORT === 'adhoc' ? 'adhoc' :
            env.JUMPSERVER_SHELL_TRANSPORT === 'koko' ? 'koko' : 'auto',
          kokoHost: env.JUMPSERVER_KOKO_HOST, kokoPort: Number(env.JUMPSERVER_KOKO_PORT || 2222),
          kokoHostKey: env.JUMPSERVER_KOKO_HOST_KEY,
        }),
        allowedAssets: env.JUMPSERVER_ASSETS?.split(','), blockedAssets: env.JUMPSERVER_BLOCKED_ASSETS?.split(','),
        commands: env.JUMPSERVER_READ_OPERATIONS?.split(',') },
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
    [p.appProjectId, p.helmProjectId, p.ansibleProjectId].includes(id));
  return { currentProjects, allowedProjectIds };
}
