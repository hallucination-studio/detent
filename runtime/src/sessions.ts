import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { classificationSchema, digest } from '../../effects/src/index.js';
import { TurnBinding } from './auth.js';
import { storageRoot } from './paths.js';

export type RuntimeMode = 'lab' | 'hot-chat';
export interface SessionPaths {
  key: string;
  sessionId: string;
  workspace: string;
  sessionHome: string;
  tmpDir: string;
  mode: RuntimeMode;
}

function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw Error('SESSION_PATH_DENIED');
  chmodSync(dir, 0o700);
  return dir;
}

export function hasPersistedSession(sessionHome: string, sessionId: string) {
  if (!/^[\w-][\w.-]*$/.test(sessionId)) throw Error('INVALID_SESSION_ID');
  const sessions = join(sessionHome, 'sessions');
  if (!lstatSync(sessions, { throwIfNoEntry: false })?.isDirectory()) return false;
  return readdirSync(sessions, { withFileTypes: true }).some(project => {
    if (!project.isDirectory()) return false;
    const dir = join(sessions, project.name, sessionId);
    return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(join(dir, 'session.v4.jsonl.zstd'), { throwIfNoEntry: false })?.isFile();
  });
}

export function assertCleanSession({ workspace, sessionHome }: SessionPaths) {
  // Node's recursive readdir can follow directory symlinks, including loops and host paths.
  const dirs = [workspace, sessionHome];
  for (const root of dirs) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (['.env', '.credentials.yaml'].includes(entry.name.toLowerCase()))
        throw Error('UNEXPECTED_CREDENTIAL_FILE');
      if (entry.isDirectory()) dirs.push(join(root, entry.name));
    }
  }
}

const metadata = z.strictObject({ trustDomain: z.string(), classification: classificationSchema });
const locks = new Map<string, Promise<void>>();

export class SessionManager {
  readonly dataRoot: string;
  constructor(dataRoot: string) {
    this.dataRoot = storageRoot(dataRoot);
  }

  open(binding: TurnBinding, mode: RuntimeMode = 'lab'): SessionPaths {
    const { projectId, issueIid, unitId, trustDomain, audienceLevel } = TurnBinding.parse(binding);
    const slug = trustDomain.replace(/[^a-z0-9_-]/g, '-').slice(0, 64);
    const key = [projectId, issueIid, slug === trustDomain ? slug : slug + '-' + digest(trustDomain).slice(0,16)].join('-');
    // The high-water mark covers every unit sharing the same session, including after a restart.
    const files = ['unit-' + digest([projectId, issueIid, unitId]), 'domain-' + key]
      .map(id => join(this.dataRoot, id + '.json'));
    for (const file of files) {
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!entry.isFile() || entry.nlink !== 1) throw Error('SESSION_PATH_DENIED');
      const stored = metadata.parse(JSON.parse(readFileSync(file, 'utf8')));
      if (stored.trustDomain !== trustDomain ||
          classificationSchema.options.indexOf(stored.classification) > classificationSchema.options.indexOf(audienceLevel))
        throw Error('TRUST_DOMAIN_ISOLATION_VIOLATION');
    }
    for (const file of files) writeFileSync(file, JSON.stringify({ trustDomain, classification: audienceLevel }), { mode: 0o600 });
    const root = privateDir(join(this.dataRoot, key));
    const base = mode === 'lab' ? root : privateDir(join(root, mode));
    return {
      key, sessionId: key, mode, workspace: privateDir(join(base, 'workspace')),
      sessionHome: privateDir(join(base, 'session-home')), tmpDir: privateDir(join(base, 'tmp')),
    };
  }

  async runExclusive<T>(binding: TurnBinding, mode: RuntimeMode, run: (paths: SessionPaths) => Promise<T>) {
    const { sessionHome } = this.open(binding, mode);
    const previous = locks.get(sessionHome);
    const { promise, resolve } = Promise.withResolvers<void>();
    locks.set(sessionHome, promise);
    try {
      await previous;
      const paths = this.open(binding, mode);
      assertCleanSession(paths);
      return await run(paths);
    } finally {
      resolve();
      if (locks.get(sessionHome) === promise) locks.delete(sessionHome);
    }
  }
}
