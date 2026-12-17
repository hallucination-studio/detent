import { parse } from 'yaml';
import { z } from 'zod';
import { redactOutbound } from '../gitlab/src/index.ts';
import { allowsPath, git, resolveRepoRevision } from './connectors/git.ts';
import { policy } from './connectors/registry.ts';
import { classification, visible } from './connectors/types.ts';
import { digest } from './seal.ts';
import type { Sources } from './observe.ts';

const envKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
export const registration = z.strictObject({
  policy, origin: z.string().min(1), gitlabProjectId: z.int().positive().optional(), readKey: envKey, writeKey: envKey,
});
const name = z.string().regex(/^[\w.-]{1,80}$/);
const source = z.strictObject({
  kind: z.literal('http').optional(), name, level: classification,
  baseUrl: z.url().refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !/[?#]/.test(value) && (url.protocol === 'https:' ||
      url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  }),
  paths: z.array(z.string().max(256).regex(/^\/(?!\/)/).refine(path => !/[\\?#]|\.\.|%(?:2e|2f|5c)/i.test(path))).nonempty(),
  allowedParams: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/)).optional(),
  maxStalenessSeconds: z.int().nonnegative().default(120), windowSeconds: z.int().nonnegative().optional(),
  readTokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}_READ_TOKEN$/).optional(),
});
const bundle = z.strictObject({
  http: z.array(source).default([]),
  jumpserver: z.strictObject({
    level: classification.optional(), allowedAssets: z.array(name).optional(), blockedAssets: z.array(name).optional(),
    commands: z.array(name).optional(),
  }).optional(),
});
const header = z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/), description: z.string().trim().min(1) });
export interface HubSkill { name: string; markdown: string }
export interface HubRepository {
  revision: string; sources: Sources; hubSkills: HubSkill[]; extraSecrets: string[]; targets: z.infer<typeof registration>[];
}

// A repository may specialize an operator grant. Never resolve credentials for an unpinned destination.
export function hubRegistrations(host: HubRepository['targets'], entries: HubRepository['targets']) {
  const names = new Set<string>();
  for (const entry of entries) {
    const { operation, action, approvers, ttlSeconds, level } = entry.policy;
    if (names.has(operation)) throw Error('DUPLICATE_OPERATION');
    names.add(operation);
    const pinned = host.find(r => r.policy.operation === operation);
    const approved = (pinned ? [pinned] : host).some(candidate => {
      const p = candidate.policy;
      if (!visible(p.level, level) || ttlSeconds > p.ttlSeconds || approvers.some(id => !p.approvers.includes(id))) return false;
      const permitted = p.action;
      if (permitted.kind === 'git' && action.kind === 'git') {
        if (action.base !== permitted.base || !action.paths.every(path => allowsPath(permitted.paths, path))) return false;
      } else if (digest(action) !== digest(permitted)) return false;
      return digest({ ...candidate, policy: { ...p, operation, action, approvers, ttlSeconds, level } }) === digest(entry);
    });
    if (!approved) throw Error('UNAPPROVED_HUB_TARGET');
  }
  return [...host.filter(r => !names.has(r.policy.operation)), ...entries];
}

function manifest(raw: string, file: string) {
  const data = file.endsWith('.json') ? JSON.parse(raw) : parse(raw, { maxAliasCount: 0 });
  JSON.stringify(data, (key, value) => {
    if (/^(readToken|writeToken|password|secret|apiKey)$/i.test(key)) throw Error('INLINE_CREDENTIAL');
    return value;
  });
  return data;
}
function restrict(prior?: string[], next?: string[]) {
  return prior && next ? prior.filter(item => next.includes(item)) : prior ?? next;
}

export function loadHubRepository(repo: string, sha: string, host: Sources = {},
  env: NodeJS.ProcessEnv = process.env): HubRepository {
  if (!/^[a-f0-9]{40}$/.test(sha) || resolveRepoRevision(repo, sha) !== sha) throw Error('INVALID_REVISION');
  const sources: Sources = { ...host, http: [...host.http ?? []] };
  const hubSkills: HubSkill[] = [], extraSecrets: string[] = [], targets: HubRepository['targets'] = [];
  const entries = git(repo, ['ls-tree', '-r', '-l', '-z', sha, '--', 'observe', 'targets', 'skills']).split('\0');
  for (const entry of entries) {
    if (!entry) continue;
    const item = /^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/u.exec(entry);
    if (!item || Number(item[3]) > 65536) throw Error('UNSAFE_HUB_ENTRY');
    const [, , oid, , file] = item;
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    if (!skill && !/^(observe|targets)\/[^/]+\.(yml|yaml|json)$/.test(file)) continue;
    const raw = git(repo, ['cat-file', 'blob', oid], undefined, 65536);
    try {
      if (skill) {
        const meta = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
        if (!meta || ['patch-replay', 'sample-freshness'].includes(skill[1]) ||
            header.parse(parse(meta[1], { maxAliasCount: 0 })).name !== skill[1] ||
            redactOutbound(raw, [], true) !== raw) throw Error('INVALID_SKILL');
        hubSkills.push({ name: skill[1], markdown: raw });
        continue;
      }
      const value = manifest(raw, file);
      if (file.startsWith('targets/')) {
        targets.push(...z.array(registration).nonempty().parse(Array.isArray(value) ? value : [value]));
        continue;
      }
      const { http, jumpserver } = bundle.parse(value?.name !== undefined ? { http: [value] } : value);
      for (const { kind, ...spec } of http) {
        if (sources.http!.some(item => item.name === spec.name)) throw Error('DUPLICATE_SOURCE');
        const readToken = spec.readTokenEnv && env[spec.readTokenEnv];
        if (readToken) extraSecrets.push(readToken);
        sources.http!.push({ ...spec, readToken });
      }
      if (jumpserver) {
        const prior = sources.jumpserver;
        const level = jumpserver.level ?? prior?.level ?? 'confidential';
        sources.jumpserver = { ...prior, level: prior && !visible(prior.level, level) ? prior.level : level,
          allowedAssets: restrict(prior?.allowedAssets, jumpserver.allowedAssets),
          commands: restrict(prior?.commands, jumpserver.commands),
          blockedAssets: [...new Set([...prior?.blockedAssets ?? [], ...jumpserver.blockedAssets ?? []])] };
      }
    } catch { throw Error('INVALID_HUB_MANIFEST'); }
  }
  return { revision: sha, sources, hubSkills, extraSecrets, targets };
}
