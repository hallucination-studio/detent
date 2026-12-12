import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { requireSop, readProtected } from '../constitution/verify-sop-dag.js';
import { loadPolicy, resolveEffectiveSop, type Policy } from './release.js';
import { sensitiveSkillContent, verifySkill } from './skill-verify.js';
import { gitEnvironment } from './mr-gate.js';
import { trustedUrl } from './gitlab-client.js';

type GapSource = { projectId: number; issueIid: number; gapId: string };
type GapOptions = { serverOrigin?: string; policy?: Policy };
type NotifyOptions = GapOptions & { callbackUrl?: string; callbackSecret?: string };
const revision = /^[a-f0-9]{40}$/;

export function extractPublishedGaps(messages: string[], options: GapOptions = {}): GapSource[] {
  const sources = new Map<string, GapSource>();
  const projects = new Map<string, Set<number>>();
  function bind(path: string, id: number) {
    const key = path.toLowerCase();
    if (!projects.has(key)) projects.set(key, new Set());
    projects.get(key)!.add(id);
  }
  for (const service of Object.values(options.policy?.environments.services ?? {})) {
    for (const source of service.sources ?? [])
      if (source.project && source.project_id) bind(source.project, source.project_id);
    if (service.projects?.length === 1 && service.project_ids?.length === 1)
      bind(service.projects[0], service.project_ids[0]);
  }
  function add(projectId: number, issueIid: number, gapId: string) {
    if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(issueIid) || !/^[a-f0-9]{24}$/.test(gapId)) return;
    sources.set(projectId + '#' + issueIid + ':' + gapId, { projectId, issueIid, gapId });
  }
  const origin = options.serverOrigin && URL.parse(options.serverOrigin)?.origin;
  for (const message of messages) {
    for (const match of message.matchAll(/\bDetent-Gap:\s*([1-9]\d*)#([1-9]\d*):([a-f0-9]{24})\b/gi))
      add(Number(match[1]), Number(match[2]), match[3].toLowerCase());
    if (!origin || !projects.size) continue;
    const markers = [...message.matchAll(/\b(?:detent-capability-gap:v1:|gap_id[:=]\s*)([a-f0-9]{24})\b/gi)];
    if (!markers.length) continue;
    for (const match of message.matchAll(/\bhttps?:\/\/[^\s<>()]+?\/-\/issues\/[1-9]\d*\b/gi)) {
      const url = URL.parse(match[0]);
      if (!url || url.origin !== origin || url.username || url.password) continue;
      const issue = /^\/(.+)\/-\/issues\/([1-9]\d*)$/.exec(url.pathname);
      if (!issue) continue;
      const ids = projects.get(issue[1].toLowerCase());
      if (ids?.size !== 1) continue;
      for (const marker of markers) add([...ids][0], Number(issue[2]), marker[1].toLowerCase());
    }
  }
  return [...sources.values()].sort((a, b) =>
    a.projectId - b.projectId || a.issueIid - b.issueIid || a.gapId.localeCompare(b.gapId)).slice(0, 50);
}

export async function notifyRulesPublished(
  root: string, previousRevision: string | undefined | null, currentRevision: string, options: NotifyOptions = {},
) {
  const callbackUrl = options.callbackUrl ?? process.env.DETENT_CALLBACK_URL;
  const secret = options.callbackSecret ?? process.env.DETENT_CALLBACK_SECRET;
  if (!callbackUrl || !secret || !revision.test(currentRevision)) return;
  try {
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: root, env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8_000_000,
    });
    let previous: string | undefined;
    if (previousRevision && revision.test(previousRevision)) {
      try {
        if (git('cat-file', '-t', previousRevision).trim() === 'commit') previous = previousRevision;
      } catch {
        // Shallow checkouts may only contain the current published commit.
      }
    }
    const messages = previous
      ? git('log', '--format=%B', '-z', previous + '..' + currentRevision).split('\0')
      : [git('show', '-s', '--format=%B', currentRevision)];
    const sources = extractPublishedGaps(messages, {
      serverOrigin: options.serverOrigin ?? process.env.CI_SERVER_URL,
      policy: options.policy ?? (existsSync(join(root, 'policy/environments.yml')) ? loadPolicy(root) : undefined),
    });
    if (!sources.length) return;
    const raw = JSON.stringify({ type: 'rules_published', revision: currentRevision, sources });
    const response = await fetch(trustedUrl(callbackUrl), {
      method: 'POST', body: raw, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: {
        'Content-Type': 'application/json',
        'X-Detent-Signature': createHmac('sha256', secret).update(raw).digest('hex'),
      },
    });
    if (!response.ok) throw Error('callback rejected');
  } catch {
    console.warn('rules_published_callback_failed');
  }
}

function publishedRevision(link: string) {
  const path = join(link, '.revision');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 41) return;
  const value = readFileSync(path, 'utf8').replace(/\n$/, '');
  return revision.test(value) ? value : undefined;
}

export function publish(root: string, link: string, sha: string, options?: NotifyOptions) {
  if (!revision.test(sha)) throw Error('invalid revision');
  const previous = publishedRevision(link);
  const store = join(dirname(link), '.detent-rules');
  mkdirSync(store, { recursive: true, mode: 0o755 });
  const dest = join(store, sha);
  if (!existsSync(dest)) {
    const stage = mkdtempSync(join(store, 'publish-'));
    try {
      const policy = loadPolicy(root);
      for (const service of Object.keys(policy.environments.services)) resolveEffectiveSop(root, service, policy);
      const copy = (path: string) => {
        const src = resolve(root, path),
          info = lstatSync(src),
          target = join(stage, path);
        if (info.isSymbolicLink()) throw Error('symlink in rule bundle');
        if (info.isDirectory()) {
          mkdirSync(target, { recursive: true });
          for (const name of readdirSync(src)) copy(join(path, name));
          chmodSync(target, 0o555);
        } else if (info.isFile() && /\.(md|yml|json)$/.test(path)) {
          if (path.endsWith('.sop.yml')) requireSop(path, { root });
          if (path.startsWith('skills/')) {
            const content = readProtected(root, path);
            verifySkill(content);
            if (sensitiveSkillContent(content)) throw Error('anti-script or secret check failed');
          }
          copyFileSync(src, target);
          chmodSync(target, 0o444);
        }
      };
      for (const dir of ['constitution', 'policy', 'sop', 'skills', 'dsh']) copy(dir);
      writeFileSync(join(stage, '.revision'), sha + '\n');
      chmodSync(join(stage, '.revision'), 0o444);
      chmodSync(stage, 0o555);
      renameSync(stage, dest);
    } catch (e) {
      // Make read-only staging directories removable after a validation failure.
      const unlock = (dir: string) => {
        chmodSync(dir, 0o755);
        for (const item of readdirSync(dir, { withFileTypes: true }))
          if (item.isDirectory()) unlock(join(dir, item.name));
      };
      unlock(stage);
      rmSync(stage, { recursive: true, force: true });
      throw e;
    }
  }
  const next = join(dirname(link), '.publish-' + randomUUID());
  symlinkSync(dest, next);
  try {
    renameSync(next, link);
  } finally {
    rmSync(next, { force: true });
  }
  if (options) return notifyRulesPublished(root, previous, sha, options);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const sha = process.env.CI_COMMIT_SHA;
  const branch = process.env.CI_DEFAULT_BRANCH;
  if (
    !sha ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !branch ||
    process.env.CI_COMMIT_REF_PROTECTED !== 'true' ||
    process.env.CI_COMMIT_BRANCH !== branch
  )
    throw Error('protected revision required');
  const head = execFileSync('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/' + branch], {
    encoding: 'utf8',
  }).split(/\s/)[0];
  if (head === sha && execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() === sha)
    await publish(process.cwd(), '/srv/ops-release', sha, {});
}
