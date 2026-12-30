import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { type ArtifactRef, ArtifactStore } from '../executor/artifact-store.ts';
import type { ScheduleFireStore } from '../executor/relay/control-plane.ts';
import { isPermittedServiceOrigin } from '../gitlab/src/index.ts';
import { COMMIT_SHA_RE, EMPTY_REPO_REVISION, hubGovernanceSchema, keyringConfigSchema, maxClassification, visible,
  type GatewayService, type HubGovernance, type HubSnapshot } from '../executor/contracts.ts';
import type { LabHistorySync, LabConfig } from '../executor/lab/workspace.ts';
import { createRemoteGatewayClient } from './executor.ts';
export { resolveJevConfig as jevConfiguration } from '../executor/jev.ts';

export function controlDatabase(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.DETENT_CONTROL_MYSQL_DATABASE?.trim() || env.MYSQL_DATABASE?.trim() || undefined;
}

export function dataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.BOT_DATA_ROOT?.trim() || '.cache/detent-runtime';
}

export function loadKeyring(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.DETENT_KEYRING ?? (env.DETENT_KEYRING_FILE ? readFileSync(env.DETENT_KEYRING_FILE, 'utf8') : undefined);
  const config = keyringConfigSchema.parse(raw ? parse(raw, { maxAliasCount: 0 }) : { services: [] });
  if (new Set(config.services.map(s => s.id)).size !== config.services.length) throw Error('DUPLICATE_SERVICE');
  return config;
}

export function loadRootOwners(env: NodeJS.ProcessEnv = process.env) {
  const value = env.DETENT_ROOT_OWNERS?.trim();
  if (!value) return [];
  return z.array(z.string().trim().min(1).max(256)).parse(value.startsWith('[') ? JSON.parse(value) : value.split(','));
}

export function remoteGateway() {
  const url = process.env.DETENT_EXECUTOR_URL?.trim();
  return url ? createRemoteGatewayClient(url, setting('DETENT_EXECUTOR_TOKEN')) : undefined;
}

export function setting(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw Error('MISSING_' + name);
  return value;
}

export function gitlabSettings() {
  return {
    baseUrl: setting('GITLAB_BASE_URL'),
    readToken: setting('GITLAB_READ_TOKEN'),
    internalNotesVerified: process.env.GITLAB_INTERNAL_NOTES_VERIFIED === 'true',
    settings: {
      projectId: Number(setting('GITLAB_PROJECT_ID')),
      botId: Number(setting('GITLAB_BOT_ID')),
      permissionDomain: process.env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
      signingKey: setting('GITLAB_REPLY_KEY'),
    },
  };
}

export function configuration(): LabConfig {
  const env = process.env;
  const provider = env.DETENT_MODEL_PROVIDER;
  return {
    apiKey: setting('DEEPSEEK_API_KEY'), baseUrl: env.DEEPSEEK_BASE_URL,
    provider: provider === 'openai-compatible' ? 'openai-compatible' : 'deepseek-official',
    model: env.DETENT_MODEL_NAME || undefined,
    skillsDir: env.DETENT_SKILLS_DIR,
    memoryDir: env.DETENT_MEMORY_DIR?.trim() || join(dataRoot(env), 'memory'),
  };
}

const SLUG_RE = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/;

function repoUrl(base: string | undefined, id: string) {
  if (/^(?:https?|file):\/\//.test(id)) return id;
  if (base && SLUG_RE.test(id) && !id.split('/').some(seg => seg === '.' || seg === '..'))
    return base + '/' + id.replace(/\.git$/, '') + '.git';
}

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

export function createKeyringRepoResolver(env: NodeJS.ProcessEnv = process.env): NonNullable<LabConfig['resolveRepoRemote']> {
  const services = loadKeyring(env).services.filter(s => s.kind === 'git').map(s => ({
    origin: s.origin.replace(/\/+$/, ''), provider: s.provider, level: s.level,
    readToken: s.readTokenEnv ? env[s.readTokenEnv]?.trim() : undefined,
  }));
  return async repo => {
    const id = String(repo.projectId).trim();
    const remoteUrl = repo.remoteUrl?.trim() || repoUrl(services[0]?.origin, id);
    if (!remoteUrl) return;
    const service = services.find(s => shouldAttachToken(remoteUrl, [s.origin]));
    const readToken = service?.readToken;
    const level = service ? maxClassification(service.level, repo.level ?? service.level) : repo.level;
    let authHeader: string | undefined;
    if (readToken && service && service.provider !== 'gitlab')
      authHeader = service.provider === 'github'
        ? 'Authorization: Basic ' + Buffer.from('x-access-token:' + readToken).toString('base64')
        : 'Authorization: Bearer ' + readToken;
    return { remoteUrl, defaultBranch: repo.defaultBranch, level,
      ...(readToken && { readToken }),
      ...(authHeader && { authHeader }) };
  };
}

export function createGovernanceRepoAccessCheck(currentGovernance: () => HubGovernance): NonNullable<LabConfig['canAccessRepo']> {
  return async (repo, _speakerId, audience) => {
    const projects = currentGovernance().projects;
    if (!Object.hasOwn(projects, repo.project)) return false;
    const project = projects[repo.project];
    return project.repos.some(v => String(v) === String(repo.projectId)) && visible(project.audience, audience) &&
      visible(repo.level ?? project.audience, audience);
  };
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
  const cache = new Map<number, { remoteUrl: string; slug?: string; defaultBranch?: string }>();
  return async repo => {
    const base = defaultOrigin;
    const allowedOrigins = [defaultOrigin];
    const rawId = String(repo.projectId).trim();
    const cleanSlug = rawId.replace(/^\/+/, '').replace(/\.git$/, '');
    const slug = !repo.remoteUrl?.trim() && /^[\w.-]+(?:\/[\w.-]+)+$/.test(cleanSlug) ? cleanSlug : undefined;
    const remoteUrl = repo.remoteUrl?.trim() || repoUrl(base, rawId);
    if (remoteUrl) {
      return {
        remoteUrl,
        ...(slug ? { slug } : {}),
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
        const cleanPath = info?.pathWithNamespace?.replace(/^\/+/, '').replace(/\.git$/, '');
        const remoteUrl = info?.remoteUrl?.trim()
          || (cleanPath && base ? `${base}/${cleanPath}.git` : undefined);
        if (remoteUrl) {
          resolved = {
            remoteUrl,
            ...(cleanPath ? { slug: cleanPath } : {}),
            ...(info?.defaultBranch ? { defaultBranch: info.defaultBranch } : {}),
          };
          cache.set(numericId, resolved);
        }
      }
      if (!resolved) return undefined;
      return {
        remoteUrl: resolved.remoteUrl,
        ...(resolved.slug ? { slug: resolved.slug } : {}),
        defaultBranch: repo.defaultBranch === 'HEAD' ? resolved.defaultBranch ?? 'HEAD' : repo.defaultBranch,
        level: repo.level,
        ...(opts.readToken && shouldAttachToken(resolved.remoteUrl, allowedOrigins) ? { readToken: opts.readToken } : {}),
      };
    }
    return undefined;
  };
}

const HISTORY_SUBDIRS = ['sessions', 'rooms'] as const;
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
 * Cross-pod continuity for stock DSH native `sessions/` and `rooms/` directories.
 * Stores content-addressed file blobs in `ArtifactStore` and the latest manifest pointer in `control_cursors`.
 */
export function createArtifactHistorySync(
  artifactStore: ArtifactStore,
  cursorStore: Pick<ScheduleFireStore, 'getCursor' | 'setCursor'>,
  permissionDomain: string,
  channel: string,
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
        // Retired entries still occur in v1 manifests. Never restore their contents.
        if (top === 'learning' && segments.length > 1) continue;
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

export function channelArtifacts(store: ScheduleFireStore | undefined, permissionDomain: string, channel: string) {
  if (!store) return {};
  const artifactStore = new ArtifactStore(process.env.DETENT_ARTIFACT_DIR?.trim() || join(dataRoot(), 'artifacts'));
  return { artifactStore, historySync: createArtifactHistorySync(artifactStore, store, permissionDomain, channel) };
}

function projectConfig(governance: HubGovernance, projectId: number | string) {
  const matches = Object.entries(governance.projects).filter(([id, p]) =>
    id === String(projectId) || p.repos.some(repo => String(repo) === String(projectId)));
  return matches.length === 1 ? matches[0][1] : undefined;
}

// Only read the immutable commit activated by the gateway. Never follow the mirror's working tree or HEAD.
export async function openChannelHub(gateway?: Pick<GatewayService, 'hubInfo'>, env: NodeJS.ProcessEnv = process.env) {
  const repo = env.DETENT_GIT_REPO;
  const empty = hubGovernanceSchema.parse({});
  let snapshot: HubSnapshot | undefined;
  async function refresh() {
    const info = await gateway?.hubInfo();
    if (!info) { snapshot = undefined; return; }
    if (snapshot?.revision === info.revision) return;
    if (!COMMIT_SHA_RE.test(info.revision)) throw Error('INVALID_HUB_REVISION');
    if (repo && info.revision !== EMPTY_REPO_REVISION) {
      if (env.DETENT_GIT_REMOTE) {
        const { syncRepoRefsAsync } = await import('../executor/connectors/git.ts');
        await syncRepoRefsAsync(repo, { remoteUrl: env.DETENT_GIT_REMOTE,
          readToken: env.DETENT_GIT_READ_TOKEN?.trim() || env.GITLAB_READ_TOKEN?.trim() || undefined });
      }
      const { loadHubSnapshotAsync } = await import('../executor/hub/index.ts');
      const loaded = await loadHubSnapshotAsync(repo, info.revision, info.rootOwners);
      snapshot = { ...loaded, isBootstrap: info.isBootstrap, rootOwners: info.rootOwners };
      return;
    }
    snapshot = { revision: info.revision, isBootstrap: info.isBootstrap, rootOwners: info.rootOwners,
      governance: empty, repoPath: repo, fileCount: 0 };
  }
  await refresh();
  let active: Promise<void> | undefined;
  const interval = Number(env.DETENT_HUB_REFRESH_MS ?? 30_000);
  const timer = gateway && interval > 0 ? setInterval(() => {
    active ??= refresh().catch(() => { snapshot = undefined; console.warn('HUB_REFRESH_FAILED'); })
      .finally(() => { active = undefined; });
  }, interval).unref() : undefined;
  return {
    currentHub: () => snapshot,
    currentGovernance: () => snapshot?.governance ?? empty,
    resolveProjectConfig: (id: number | string) => snapshot && projectConfig(snapshot.governance, id),
    async close() { clearInterval(timer); await active; },
  };
}
