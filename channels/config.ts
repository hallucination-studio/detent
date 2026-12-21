import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { ArtifactRef, ArtifactStore } from '../executor/artifact-store.ts';
import type { ScheduleFireStore } from '../executor/relay/control-plane.ts';
import { connectionEnvelope, resolveConnection, type ResolvedConnection } from '../executor/exchange/envelope.ts';
import { isPermittedServiceOrigin } from '../executor/connectors/types.ts';
import { classification, loadHubRepository, syncRepoMirror, type HubProjectSpec, type HubRepository, type LabConfig } from '../executor/index.ts';
import type { LabHistorySync } from '../executor/lab/workspace.ts';

export function controlDatabase(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.DETENT_CONTROL_MYSQL_DATABASE?.trim() || env.MYSQL_DATABASE?.trim() || undefined;
}

export function dataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.BOT_DATA_ROOT?.trim() || '.cache/detent-runtime';
}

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
  const level = classification.parse(env.DETENT_SOURCE_LEVEL ?? 'confidential');
  const provider = env.DETENT_MODEL_PROVIDER ?? env.provider;
  return {
    apiKey: setting('DEEPSEEK_API_KEY'), baseUrl: env.DEEPSEEK_BASE_URL,
    provider: provider === 'openai-compatible' ? 'openai-compatible' : 'deepseek-official',
    model: env.DETENT_MODEL_NAME || env.model || undefined,
    skillsDir: env.DETENT_SKILLS_DIR,
    memoryDir: env.DETENT_MEMORY_DIR?.trim() || join(dataRoot(env), 'memory'),
    sharedExperienceDir: env.DETENT_SHARED_EXPERIENCE_DIR?.trim() || undefined,
    gitRemoteBaseUrl: env.DETENT_GIT_REMOTE_BASE_URL?.trim() || env.GITLAB_BASE_URL?.trim() || env.GITLAB_URL?.trim() || undefined,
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

const SLUG_RE = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/;

function originRoot(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const cleaned = raw.trim().replace(/\/(?:api\/v4\/?)?$/, '').replace(/\/+$/, '');
  return isPermittedServiceOrigin(cleaned) ? cleaned : undefined;
}

function shouldAttachToken(targetUrl: string, allowedOrigins: readonly (string | undefined)[]): boolean {
  const target = URL.parse(targetUrl);
  if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:') || target.username || target.password) {
    return false;
  }
  return allowedOrigins.some(raw => {
    if (!raw) return false;
    const allowed = URL.parse(raw);
    return Boolean(allowed && allowed.origin === target.origin);
  });
}

/**
 * Shared repo remote resolver supporting explicit URLs, `org/repo` slugs, and numeric project IDs
 * (via an optional cached API lookup callback).
 */
export function createRepoRemoteResolver(opts: {
  baseUrl?: string;
  readToken?: string;
  lookupProject?: (projectId: number) => Promise<{ remoteUrl?: string; pathWithNamespace?: string; defaultBranch?: string } | undefined>;
}): NonNullable<LabConfig['resolveRepoRemote']> {
  const defaultOrigin = originRoot(opts.baseUrl);
  const cache = new Map<number, { remoteUrl: string; defaultBranch?: string }>();
  return async (repo, connection) => {
    const connOrigin = connection?.envelope.carrier === 'http' ? originRoot(connection.envelope.origin) : undefined;
    const base = connOrigin ?? defaultOrigin;
    const allowedOrigins = [connOrigin, defaultOrigin];
    if (repo.remoteUrl?.trim()) {
      const remoteUrl = repo.remoteUrl.trim();
      return {
        remoteUrl,
        defaultBranch: repo.defaultBranch,
        level: repo.level,
        ...(opts.readToken && shouldAttachToken(remoteUrl, allowedOrigins) ? { readToken: opts.readToken } : {}),
      };
    }
    const rawId = String(repo.projectId).trim();
    if (/^https?:\/\//.test(rawId) || /^file:\/\//.test(rawId)) {
      return {
        remoteUrl: rawId,
        defaultBranch: repo.defaultBranch,
        level: repo.level,
        ...(opts.readToken && shouldAttachToken(rawId, allowedOrigins) ? { readToken: opts.readToken } : {}),
      };
    }
    if (SLUG_RE.test(rawId) && !rawId.split('/').some(seg => seg === '.' || seg === '..')) {
      if (!base) return undefined;
      const slug = rawId.replace(/^\/+/, '').replace(/\.git$/, '');
      const remoteUrl = `${base}/${slug}.git`;
      return {
        remoteUrl,
        defaultBranch: repo.defaultBranch,
        level: repo.level,
        ...(opts.readToken && shouldAttachToken(remoteUrl, allowedOrigins) ? { readToken: opts.readToken } : {}),
      };
    }
    const numericId = Number(rawId);
    if (Number.isSafeInteger(numericId) && numericId > 0) {
      let resolved = cache.get(numericId);
      if (!resolved && opts.lookupProject) {
        const info = await opts.lookupProject(numericId).catch(err => {
          console.warn('REPO_REMOTE_LOOKUP_FAILED', numericId, err instanceof Error ? err.message : 'UNKNOWN');
          return undefined;
        });
        const remoteUrl = info?.remoteUrl?.trim()
          || (info?.pathWithNamespace && base ? `${base}/${info.pathWithNamespace.replace(/^\/+/, '').replace(/\.git$/, '')}.git` : undefined);
        if (remoteUrl) {
          resolved = { remoteUrl, ...(info?.defaultBranch ? { defaultBranch: info.defaultBranch } : {}) };
          cache.set(numericId, resolved);
        }
      }
      if (!resolved) return undefined;
      return {
        remoteUrl: resolved.remoteUrl,
        defaultBranch: repo.defaultBranch || resolved.defaultBranch || 'main',
        level: repo.level,
        ...(opts.readToken && shouldAttachToken(resolved.remoteUrl, allowedOrigins) ? { readToken: opts.readToken } : {}),
      };
    }
    return undefined;
  };
}

const HISTORY_SUBDIRS = ['sessions', 'rooms', 'learning'] as const;
const MAX_HISTORY_FILES = 2048;

function collectHistoryFiles(rootDir: string, relDir: string, out: Array<{ rel: string; content: Buffer }>) {
  const full = join(rootDir, relDir);
  if (!existsSync(full)) return;
  const info = lstatSync(full);
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  for (const name of readdirSync(full).sort()) {
    if (out.length >= MAX_HISTORY_FILES) throw Error('HISTORY_FILE_LIMIT');
    if (name === '.' || name === '..' || name.includes('\0')) continue;
    const childRel = relDir ? `${relDir}/${name}` : name;
    const childFull = join(rootDir, childRel);
    const stat = lstatSync(childFull);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) collectHistoryFiles(rootDir, childRel, out);
    else if (stat.isFile()) out.push({ rel: childRel, content: readFileSync(childFull) });
  }
}

/**
 * Cross-pod continuity for stock DSH native `sessions/`, `rooms/`, and `learning/` directories.
 * Stores content-addressed file blobs in `ArtifactStore` and the latest manifest pointer in `control_cursors`.
 */
export function createArtifactHistorySync(
  artifactStore: ArtifactStore,
  cursorStore: Pick<ScheduleFireStore, 'getCursor' | 'setCursor'>,
  permissionDomain: string,
  channel = '',
): LabHistorySync {
  const scope = { permissionDomain, channel };
  const cursorKeyFor = (sessionKey: string) => `history:${sessionKey}`;
  return {
    async load(sessionKey, historyDir) {
      const rawRef = await cursorStore.getCursor(cursorKeyFor(sessionKey), scope);
      if (!rawRef) return;
      const manifestRef = JSON.parse(rawRef) as ArtifactRef;
      const manifest = JSON.parse(artifactStore.get(manifestRef, permissionDomain).toString('utf8')) as {
        v: 1;
        files: Array<{ rel: string; ref: ArtifactRef }>;
      };
      if (manifest.v !== 1 || !Array.isArray(manifest.files)) throw Error('INVALID_HISTORY_MANIFEST');
      mkdirSync(historyDir, { recursive: true, mode: 0o700 });
      if (lstatSync(historyDir).isSymbolicLink()) throw Error('UNSAFE_HISTORY_SYMLINK');
      for (const entry of manifest.files) {
        const segments = entry.rel?.split('/') ?? [];
        if (!entry.rel || entry.rel.startsWith('/') || entry.rel.includes('\\') || segments.some(s => s === '..' || s === '.' || !s || s.includes('\0'))) {
          throw Error('INVALID_HISTORY_PATH');
        }
        const top = segments[0];
        if (!(HISTORY_SUBDIRS as readonly string[]).includes(top)) throw Error('INVALID_HISTORY_PATH');
        const dest = join(historyDir, ...segments);
        const relCheck = relative(historyDir, dest);
        if (relCheck.startsWith('..') || relCheck.includes(`..${sep}`)) throw Error('INVALID_HISTORY_PATH');
        // Reject symlinks on every nested directory segment before creating or writing.
        let cursor = historyDir;
        for (const seg of segments.slice(0, -1)) {
          cursor = join(cursor, seg);
          if (existsSync(cursor)) {
            const st = lstatSync(cursor);
            if (st.isSymbolicLink() || !st.isDirectory()) throw Error('UNSAFE_HISTORY_SYMLINK');
          } else {
            mkdirSync(cursor, { mode: 0o700 });
          }
        }
        if (existsSync(dest)) {
          const st = lstatSync(dest);
          if (st.isSymbolicLink() || !st.isFile()) throw Error('UNSAFE_HISTORY_SYMLINK');
        }
        const buf = artifactStore.get(entry.ref, permissionDomain);
        const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
        try {
          writeFileSync(fd, buf);
        } finally {
          closeSync(fd);
        }
      }
    },
    async save(sessionKey, historyDir) {
      if (!existsSync(historyDir)) return;
      const files: Array<{ rel: string; content: Buffer }> = [];
      for (const sub of HISTORY_SUBDIRS) collectHistoryFiles(historyDir, sub, files);
      if (!files.length) return;
      const entries = files.map(file => ({
        rel: file.rel,
        ref: artifactStore.put(file.content, permissionDomain),
      }));
      const manifestRef = artifactStore.put(JSON.stringify({ v: 1, files: entries }), permissionDomain);
      await cursorStore.setCursor(cursorKeyFor(sessionKey), JSON.stringify(manifestRef), scope);
    },
  };
}

export function projectConfig(projects: readonly HubProjectSpec[], projectId: number | string) {
  const project = projects.find(p => p.id === String(projectId) ||
    Object.values(p.repositories).some(r => String(r.projectId) === String(projectId)));
  if (!project) return;
  const { labImage, labResources, maxWatchTimeoutSeconds } = project;
  return { labImage, labResources, maxWatchTimeoutSeconds };
}

// Both processes consult the same protected mirror. Never accept a project ID from the event as a registration.
export function projectRouting(hubProjectId: number, currentHub?: () => HubRepository | undefined) {
  const env = process.env;
  const extra = new Set((env.GITLAB_ADDITIONAL_PROJECT_IDS ?? '').split(',').map(Number).filter(id => id > 0));
  let revision: string | undefined;
  let projects: HubProjectSpec[] = [];
  function currentProjects() {
    const active = currentHub?.();
    if (active) return active.hubProjects;
    const repo = env.DETENT_GIT_REPO;
    if (repo) {
      const sha = syncRepoMirror(repo, { remoteUrl: env.DETENT_GIT_REMOTE || undefined, ref: env.DETENT_GIT_REF || undefined,
        readToken: env.GITLAB_READ_TOKEN });
      if (sha !== revision) {
        projects = loadHubRepository(repo, sha, {}, env).hubProjects;
        revision = sha;
      }
    }
    return projects;
  }
  const allowedProjectIds = (id: number) => id === hubProjectId || extra.has(id) || currentProjects().some(p =>
    Object.values(p.repositories).some(r => Number(r.projectId) === id));
  return { currentProjects, allowedProjectIds };
}
