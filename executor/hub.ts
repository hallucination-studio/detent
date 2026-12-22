import { dirname, join, posix } from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import { parseSync } from 'oxc-parser';
import { parseDocument, visit } from 'yaml';
import { z } from 'zod';
import { branch, EMPTY_REPO_REVISION, git, isValidRepoPath, refName, resolveRepoRevision } from './connectors/git.ts';
import { policy, type Policy, type Registration } from './connectors/registry.ts';
import type { LocalOptions, Target } from './connectors/target.ts';
import { classification, isPermittedServiceOrigin, type Classification } from './connectors/types.ts';
import { assertSafeJsonValue, parseSafeJson } from './adapters/json-safety.ts';
import { computeAdapterUnits, inspectAdapterModuleSync } from './adapters/runner.ts';
import { type AdapterModule } from './adapters/schema.ts';
import type { ArtifactStore } from './artifact-store.ts';
import { type ConnectionRegistry } from './exchange/envelope.ts';
import type { SessionOptions } from './exchange/session.ts';
import { createAdapterTarget } from './exchange/target.ts';
import { digest } from './seal.ts';
import type { BoundReadAdapter, Sources } from './observe.ts';

const HUB_FILE_MAX_BYTES = 512 * 1024;
const name = z.string().regex(/^[\w.-]{1,80}$/);
const containerImage = z.string().min(1).max(255).regex(
  /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})?$/i,
);
const timezone = z.string().min(1).max(64).refine(tz => {
  try { Intl.DateTimeFormat(undefined, { timeZone: tz }); return true; }
  catch { return false; }
});
const cronExpr = z.string().trim().min(1).max(128).refine(expr => {
  try { CronExpressionParser.parse(expr); return true; }
  catch { return false; }
});
const scheduleSpec = z.strictObject({
  id: name,
  cron: cronExpr,
  timezone: timezone.optional(),
  prompt: z.string().trim().min(1).max(4096),
  audience: classification.default('internal'),
  target: z.string().trim().min(1).max(256).optional(),
  operation: policy.shape.operation.optional(),
  enabled: z.boolean().default(true),
}).superRefine((s, ctx) => {
  if (s.timezone) {
    try { CronExpressionParser.parse(s.cron, { tz: s.timezone }); }
    catch { ctx.addIssue({ code: 'custom', message: 'INVALID_CRON_TIMEZONE', path: ['cron'] }); }
  }
});
const source = z.strictObject({
  kind: z.literal('http').optional(), name, level: classification,
  baseUrl: z.url().refine(isPermittedServiceOrigin),
  paths: z.array(z.string().max(256).regex(/^\/(?!\/)/).refine(path => !/[\\?#]|\.\.|%(?:2e|2f|5c)/i.test(path))).nonempty(),
  allowedParams: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/)).optional(),
  maxStalenessSeconds: z.int().nonnegative().default(120), windowSeconds: z.int().nonnegative().optional(),
  readTokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}_READ_TOKEN$/).optional(),
});
const header = z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/), description: z.string().trim().min(1), project: name.optional() });
const owners = z.array(z.union([z.string().trim().min(1), z.int().positive().transform(String)])).nonempty();
const label = z.string().regex(/^[\w.-]{1,128}$/);
const minimum = z.int().positive().max(10).optional();
const resourceBinding = z.strictObject({
  binding: label, type: label, canonicalId: z.string().min(1).max(256).optional(),
  identity: z.record(z.string(), z.unknown()), allowedOperations: z.array(label).nonempty(),
  level: classification.optional(), autoApprove: z.boolean().optional(), minApprovers: minimum, shared: z.boolean().optional(),
  resourceKeys: policy.shape.resourceKeys,
});
const repoBinding = z.strictObject({
  projectId: z.union([z.int().positive(), z.string().min(1).max(256)]), binding: label.optional(),
  defaultBranch: refName.default('main'), allowedPaths: branch.shape.paths.optional(),
  allowedBranchPrefixes: branch.shape.allowedBranchPrefixes, proposeMr: z.boolean().optional(),
});
const resources = z.record(name, resourceBinding).default({});
const projectSpec = z.strictObject({
  id: name,
  labImage: containerImage.optional(),
  labResources: z.strictObject({
    cpus: z.number().positive().max(32), memoryMb: z.int().min(256).max(65536), pidsLimit: z.int().min(64).max(8192),
  }).optional(),
  maxWatchTimeoutSeconds: z.int().min(60).max(86400).optional(),
  schedules: z.array(scheduleSpec).max(64).optional(),
  owners: z.strictObject({ project: owners, environments: z.record(name, z.strictObject({
    owners, minApprovers: minimum, autoApprove: z.boolean().optional(),
  })).optional() }),
  repositories: z.record(name, repoBinding).default({}),
  promotion: z.strictObject({ repository: name.default('app'), sourceBranch: refName, targetBranch: refName,
    autoMerge: z.boolean(), requiredJobs: z.array(z.string().trim().min(1).max(255)).optional(),
    allowedPaths: branch.shape.paths.optional(), requireGreenPipeline: z.boolean().optional(),
    openOperation: policy.shape.operation.optional(), mergeOperation: policy.shape.operation.optional() }).optional(),
  resources, environments: z.record(name, z.strictObject({ level: classification.optional(), resources })).default({}),
  httpSources: z.array(source).default([]), metadata: z.record(z.string(), z.unknown()).optional(),
});
const metadata = { id: name, description: z.string().optional() };
const audience = z.strictObject({
  ...metadata,
  level: classification,
  maxClassification: classification.optional(),
  includes: z.array(name).optional(),
  allowedProjects: z.array(label).optional(),
  allowsPersistentExternalHistory: z.boolean().optional(),
  destination: z.string().optional(),
});

export type HubProjectSpec = z.infer<typeof projectSpec>;
export type HubScheduleSpec = z.infer<typeof scheduleSpec>;
export type HubAudiencePolicy = z.infer<typeof audience>;
interface HubAdapter extends AdapterModule { system: string; path: string; digest: string }
interface HubAdapterModule { system: string; dir: string; name: string; path: string; source: string }
interface HubPolicyCheck { scope: string; name: string; path: string; source: string }
export interface HubSkill { name: string; project?: string; markdown: string; scripts?: Record<string, string>; files?: Record<string, string> }
export interface HubRepository {
  revision: string; sources: Sources; hubSkills: HubSkill[]; extraSecrets: string[];
  hubProjects: HubProjectSpec[]; hubAdapters: HubAdapter[]; hubAdapterModules: HubAdapterModule[];
  hubChecks: HubPolicyCheck[]; hubAudiences: HubAudiencePolicy[];
  rootOwners?: readonly string[];
}

export function emptyHubRepository(sources: Sources = {}): HubRepository {
  return { revision: EMPTY_REPO_REVISION, sources, hubSkills: [], extraSecrets: [], hubProjects: [],
    hubAdapters: [], hubAdapterModules: [], hubChecks: [], hubAudiences: [] };
}

type Resource = z.infer<typeof resourceBinding>;
function* bindings(project: HubProjectSpec) {
  for (const [key, resource] of Object.entries(project.resources)) yield { key, resource, env: undefined };
  for (const [env, spec] of Object.entries(project.environments))
    for (const [key, resource] of Object.entries(spec.resources)) yield { key, resource, env };
}
const ownershipKey = (r: Resource) => JSON.stringify([r.binding, r.type, r.canonicalId ?? digest(r.identity)]);

function validateResourceOwnership(projects: readonly HubProjectSpec[]) {
  const claims = new Map<string, Map<string, boolean>>();
  for (const project of projects) for (const { resource } of bindings(project)) {
    const key = ownershipKey(resource);
    const owners = claims.get(key) ?? new Map<string, boolean>();
    owners.set(project.id, resource.shared === true && owners.get(project.id) !== false);
    if (owners.size > 1 && [...owners.values()].includes(false)) throw Error('DUPLICATE_RESOURCE_OWNERSHIP');
    claims.set(key, owners);
  }
}

function manifest(raw: string, file: string) {
  const doc = parseDocument(raw, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw Error('INVALID_YAML');
  visit(doc, { Node(_, node) { if (node.tag) throw Error('INVALID_YAML_TAG'); } });
  const data = file.endsWith('.json') ? parseSafeJson(raw) : doc.toJS({ maxAliasCount: 0 });
  assertSafeJsonValue(data);
  function check(value: unknown, path: string[], freeForm: boolean) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith('$') || /^(?:steps|conditions?)$/.test(key) ||
          !freeForm && /^(?:variables|rules|when)$/.test(key)) throw Error('DSL_FORBIDDEN');
      if (/(?:token|password|secret|api_?key|authorization)$/i.test(key)) throw Error('INLINE_CREDENTIAL');
      const identity = key === 'identity' && (path.length === 2 && path[0] === 'resources' ||
        path.length === 4 && path[0] === 'environments' && path[2] === 'resources');
      check(child, [...path, key], freeForm || file.startsWith('projects/') &&
        (identity || !path.length && key === 'metadata'));
    }
  }
  check(data, [], false);
  return data;
}

function hasCredential(raw: string, secrets: readonly (string | undefined)[], mode: 'text' | 'module' | 'auxiliary' = 'text') {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:glpat-|sk-)[\w.-]+|\beyJ[\w-]+\.[\w-]+|https?:\/\/[^/\s@]+@|\bBearer\s+(?!<|\$)[^\s,"']+/i.test(raw))
    return true;
  const assignments = mode === 'module'
    ? /(?<![\/\w])[\w]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)\b["']?\s*[:=]\s*["'\x60]([^"'\x60\n]+)["'\x60]/gi
    : mode === 'auxiliary'
    ? /\b[\w]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)\b["']?[ \t]*[:=][ \t]*["']?([^\s"',}]+)/gi
    : /\b[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\b["']?\s*[:=]\s*["']?([^\s"',}]{8,})/gi;
  for (const [, value] of raw.matchAll(assignments)) {
    if (mode === 'auxiliary' && /^\$[A-Za-z_]\w*$/.test(value)) continue;
    if (!/^(?:<[^>]+>|\$\{[^}]+\}?|[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD))$/.test(value)) return true;
  }
  return secrets.some(value => value && raw.includes(value));
}

function adapterImports(modules: HubAdapterModule[]) {
  const byPath = new Map(modules.map(file => [file.path.slice('adapters/'.length), file]));
  const imports = new Map<HubAdapterModule, HubAdapterModule[]>();
  for (const [path, file] of byPath) {
    const parsed = parseSync(path, file.source);
    if (parsed.errors.length) throw Error('INVALID_HUB_MANIFEST');
    if (parsed.module.dynamicImports.length) throw Error('IMPORT_DENIED');
    const dependencies: HubAdapterModule[] = [];
    for (const node of parsed.program.body) {
      if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration' && node.type !== 'ExportAllDeclaration')
        continue;
      if (!node.source) continue;
      const spec = node.source.value;
      if (!/^\.\.?\//.test(spec) || !spec.endsWith('.mjs') || /[\\?#%\0]/.test(spec)) throw Error('IMPORT_DENIED');
      const dependency = byPath.get(posix.join(posix.dirname(path), spec));
      if (!dependency) throw Error('IMPORT_DENIED');
      dependencies.push(dependency);
    }
    imports.set(file, dependencies);
  }
  return imports;
}

export function loadHubRepository(repo: string, sha: string, host: Sources = {},
  env: NodeJS.ProcessEnv = process.env): HubRepository {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || sha === EMPTY_REPO_REVISION ||
      resolveRepoRevision(repo, sha) !== sha) throw Error('INVALID_REVISION');
  const sources: Sources = { ...host, http: [...host.http ?? []] };
  const hub: HubRepository = { revision: sha, sources, extraSecrets: [], hubSkills: [], hubProjects: [],
    hubAdapters: [], hubAdapterModules: [], hubChecks: [], hubAudiences: [] };
  const modules: HubAdapterModule[] = [];
  const scripts = new Map<string, Map<string, string>>();
  const skillFiles = new Map<string, Map<string, string>>();
  const credentials = [host.git?.readToken, ...Object.values(host.repos ?? {}).map(r => r.readToken),
    ...host.http?.map(s => s.readToken) ?? [], ...[...host.connections?.values() ?? []].flatMap(c => c.allSecrets),
    ...Object.entries(env).filter(([key]) => /(?:TOKEN|PASSWORD|SECRET|_KEY)$/i.test(key)).map(([, value]) => value)];
  const entries = git(repo, ['ls-tree', '-r', '-l', '-z', sha], undefined, 16 << 20).split('\0');
  for (const entry of entries) {
    if (!entry) continue;
    const file = entry.slice(entry.indexOf('\t') + 1);
    if (file.split('/').includes('cordis.patch.yml')) throw Error('UNSAFE_HUB_ENTRY');
    const isRootOwners = /^rootOwners\.(?:yml|yaml|json)$/.test(file);
    const item = /^(?:100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?) +(\d+)\t(.+)$/u.exec(entry);
    if (!item || Number(item[2]) > HUB_FILE_MAX_BYTES || !isValidRepoPath(file)) throw Error('UNSAFE_HUB_ENTRY');
    const raw = git(repo, ['cat-file', 'blob', item[1]], undefined, HUB_FILE_MAX_BYTES);
    if (file === 'README.md' || file === '.gitignore' || file === '.gitattributes' || /^docs\/.+$/.test(file) ||
        /^\.[a-z0-9][a-z0-9._-]*\.(?:yml|yaml|json)$/.test(file) ||
        /^\.[a-z0-9][a-z0-9._-]*\/workflows\/[\w.-]+\.(?:yml|yaml)$/.test(file)) {
      if (hasCredential(raw, credentials, 'auxiliary')) throw Error('INLINE_CREDENTIAL');
      continue;
    }
    if (isRootOwners) {
      if (hub.rootOwners) throw Error('DUPLICATE_ROOT_OWNERS');
      const parsedOwners = manifest(raw, file);
      const list = Array.isArray(parsedOwners) ? parsedOwners : z.strictObject({ owners }).parse(parsedOwners).owners;
      if (hasCredential(raw, credentials)) throw Error('INLINE_CREDENTIAL');
      hub.rootOwners = owners.parse(list);
      continue;
    }
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    const script = /^skills\/([^/]+)\/scripts\/(.+)$/.exec(file);
    const skillAsset = !skill && !script ? /^skills\/([^/]+)\/(.+)$/.exec(file) : null;
    const check = /^policies\/([\w.-]+)\/(?:[\w.-]+\/)*([\w.-]+)\.mjs$/.exec(file);
    const adapter = /^adapters\/([\w.-]+)\/(?:[\w.-]+\/)*([\w.-]+)\.mjs$/.exec(file);
    const spec = /^(projects|audiences)\/([\w.-]+)\.(?:yml|yaml|json)$/.exec(file);
    if (!script && !skill && !skillAsset && !check && !adapter && !spec) throw Error('UNSAFE_HUB_ENTRY');
    try {
      if (hasCredential(raw, credentials, adapter || check ? 'module' : 'text')) throw Error('INLINE_CREDENTIAL');
      if (script) {
        if (!isValidRepoPath(script[2])) throw Error('UNSAFE_HUB_ENTRY');
        const items = scripts.get(script[1]) ?? new Map<string, string>();
        items.set(script[2], raw);
        scripts.set(script[1], items);
      } else if (skillAsset) {
        if (!isValidRepoPath(skillAsset[2])) throw Error('UNSAFE_HUB_ENTRY');
        const items = skillFiles.get(skillAsset[1]) ?? new Map<string, string>();
        items.set(skillAsset[2], raw);
        skillFiles.set(skillAsset[1], items);
      } else if (skill) {
        const meta = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
        if (!meta || ['patch-replay', 'sample-freshness', 'hub-onboarding'].includes(skill[1])) throw Error('INVALID_SKILL');
        const parsedHeader = header.parse(manifest(meta[1], file));
        if (parsedHeader.name !== skill[1]) throw Error('INVALID_SKILL');
        hub.hubSkills.push({ name: skill[1], markdown: raw, ...(parsedHeader.project && { project: parsedHeader.project }) });
      } else if (check) {
        hub.hubChecks.push({ scope: check[1], name: check[2], path: file, source: raw });
      } else if (adapter) {
        modules.push({ system: adapter[1], dir: dirname(file), name: adapter[2] + '.mjs', path: file, source: raw });
      } else if (spec) {
        const value = manifest(raw, file);
        function add<T extends { id: string }>(items: T[], item: T) {
          if (item.id !== spec![2] || items.some(p => p.id === item.id)) throw Error('INVALID_ID');
          items.push(item);
        }
        switch (spec[1]) {
          case 'projects': add(hub.hubProjects, projectSpec.parse(value)); break;
          case 'audiences': add(hub.hubAudiences, audience.parse(value)); break;
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      const code = /^[A-Z0-9_]+$/.test(detail) ? detail : 'SCHEMA_OR_PARSE_ERROR';
      throw Error('INVALID_HUB_MANIFEST: ' + file + ' (' + code + ')');
    }
  }
  validateResourceOwnership(hub.hubProjects);
  for (const project of hub.hubProjects) for (const spec of project.httpSources) {
    if (sources.http!.some(item => item.name === spec.name)) throw Error('DUPLICATE_SOURCE');
    const readToken = spec.readTokenEnv && env[spec.readTokenEnv];
    if (readToken) hub.extraSecrets.push(readToken);
    sources.http!.push({ ...spec, readToken });
  }
  for (const [name, files] of scripts) {
    const item = hub.hubSkills.find(s => s.name === name);
    if (!item) throw Error('INVALID_HUB_MANIFEST');
    item.scripts = Object.fromEntries(files);
  }
  for (const [name, files] of skillFiles) {
    const item = hub.hubSkills.find(s => s.name === name);
    if (!item) throw Error('INVALID_HUB_MANIFEST');
    item.files = Object.fromEntries(files);
  }
  // Resolve every edge against the committed tree before executing any adapter.
  const imports = adapterImports(modules);
  for (const file of modules) {
    if (file.system === '_shared') {
      hub.hubAdapterModules.push(file);
      continue;
    }
    const bundle = new Set([file]);
    for (const item of bundle) for (const dependency of imports.get(item)!) bundle.add(dependency);
    const local = [...bundle].every(item => item.path.startsWith(file.dir + '/'));
    const root = local ? file.dir + '/' : 'adapters/';
    const entryPath = file.path.slice(root.length);
    const sources = [...bundle].map(item => [item.path.slice(root.length), item.source])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const extraFiles = Object.fromEntries(sources.filter(([path]) => path !== entryPath));
    const { meta, exports } = inspectAdapterModuleSync(file.source, extraFiles, entryPath);
    if (!meta) {
      hub.hubAdapterModules.push(file);
      continue;
    }
    if (hub.hubAdapters.some(a => a.meta.id === meta.id)) throw Error('DUPLICATE_ADAPTER');
    hub.hubAdapters.push({ system: file.system, path: file.path, meta, exports, moduleSource: file.source,
      entryPath, extraFiles, digest: digest(local ? [meta, sources] : [meta, entryPath, sources]) });
  }
  if (hub.hubAudiences.length) sources.audiences = [...hub.hubAudiences];
  return hub;
}

type Governance = Pick<HubRepository, 'hubProjects'> &
  Partial<Omit<HubRepository, 'revision' | 'sources' | 'extraSecrets'>>;

export function verifyHubEvolution(input: {
  priorHub?: Governance; nextHub: Governance; bootstrapOwners: readonly string[];
  authorId: string; approverIds: readonly string[]; botId?: string;
}): { ok: true; effectiveApprovers: string[] } | { ok: false; reason: string } {
  const { priorHub: prior, nextHub: next, bootstrapOwners, authorId, botId } = input;
  const approvers = [...new Set(input.approverIds)].filter(v => !!v && v !== authorId && v !== botId);
  const required: (readonly string[])[] = [];
  const globalOwners = prior?.rootOwners?.length ? prior.rootOwners : bootstrapOwners;
  const byId = new Map(next.hubProjects.map(p => [p.id, p]));
  if (byId.size !== next.hubProjects.length) return { ok: false, reason: 'DUPLICATE_PROJECT' };
  try { validateResourceOwnership(next.hubProjects); }
  catch { return { ok: false, reason: 'DUPLICATE_RESOURCE_OWNERSHIP' }; }
  for (const before of prior?.hubProjects ?? []) {
    const after = byId.get(before.id);
    if (!after || digest(before) !== digest(after)) required.push([...before.owners.project, ...bootstrapOwners]);
    byId.delete(before.id);
  }
  const skillsByName = (hub?: Governance) => new Map(hub?.hubSkills?.map(skill => [skill.name, skill]));
  const oldSkills = skillsByName(prior), newSkills = skillsByName(next);
  for (const name of new Set([...oldSkills.keys(), ...newSkills.keys()])) {
    const before = oldSkills.get(name), after = newSkills.get(name);
    const project = before?.project ?? after?.project;
    if (!project || before && after && digest(before) === digest(after)) continue;
    const owner = prior?.hubProjects.find(p => p.id === project);
    if (!owner || before && after && before.project !== after.project) required.push(globalOwners);
    else required.push([...owner.owners.project, ...bootstrapOwners]);
  }
  const globals = (hub: Governance) => digest([hub.rootOwners, (hub.hubSkills ?? []).filter(s => !s.project),
    hub.hubChecks, hub.hubAdapters,
    hub.hubAdapterModules, hub.hubAudiences,
    hub.hubProjects.map(p => [p.id, Object.values(p.repositories).map(r => [r.binding, r.projectId]),
      [...bindings(p)].filter(b => !b.resource.shared).map(b => [ownershipKey(b.resource), b.resource.identity])])]);
  if (!prior || !required.length || byId.size || globals(prior) !== globals(next)) required.push(globalOwners);
  if (required.some(group => !approvers.some(id => group.includes(id))))
    return { ok: false, reason: 'PRIOR_OWNER_REQUIRED' };
  return { ok: true, effectiveApprovers: approvers.filter(id => required.some(group => group.includes(id))) };
}

interface ReadHost {
  connections: ConnectionRegistry; callerProjects?: string[]; defaultLevel?: Classification; strictConnections?: boolean;
}
interface RegistrationHost extends ReadHost, SessionOptions {
  domain: string; defaultIdentityPrefix?: string | ((binding?: string) => string); ttlSeconds?: number;
  makeGitTarget?: (spec: { projectId: number | string; binding?: string; policy: Policy }) =>
    { origin: string; endpoint: Target } | undefined;
  stateDir: string; signingKey: string; stop?: LocalOptions['stop'];
  sealBackend?: LocalOptions['sealBackend']; requireBackendLock?: boolean; artifactDomain?: LocalOptions['artifactDomain'];
  artifactStore?: ArtifactStore;
}

function callers(project: HubProjectSpec, host: ReadHost) {
  const repos = Object.values(project.repositories).map(r => String(r.projectId));
  return [...new Set([...repos, project.id, ...host.callerProjects ?? []])];
}

function intersectPaths(project: string[], resource: string[]) {
  const covers = (rule: string, path: string) => {
    const prefix = rule.endsWith('/**') ? rule.slice(0, -2) : rule;
    return rule === '*' || rule === '**' || rule === path || prefix.endsWith('/') && path.startsWith(prefix);
  };
  const paths = new Set<string>();
  for (const a of project) for (const b of resource) {
    if (covers(b, a)) paths.add(a);
    else if (covers(a, b)) paths.add(b);
  }
  return [...paths];
}

function slotsFor(project: HubProjectSpec, key: string, resource: Resource, adapterId: string) {
  const { promotion } = project, { identity } = resource;
  if (!promotion) return identity;
  const repository = project.repositories[promotion.repository];
  // A repository may also grant unrelated operations with their own path limits.
  if (key !== 'promotion' && (!repository || resource.canonicalId !== String(repository.projectId) ||
      ![promotion.openOperation, promotion.mergeOperation].some(op => op === adapterId || op?.endsWith('.' + adapterId))))
    return identity;
  const { sourceBranch, targetBranch, autoMerge, requireGreenPipeline = true, requiredJobs, allowedPaths } = promotion;
  return { ...identity, sourceBranch, targetBranch, autoMerge, requireGreenPipeline,
    ...(requiredJobs && { requiredJobs: [...new Set([...requiredJobs,
      ...z.array(z.string()).parse(identity.requiredJobs ?? [])])] }),
    ...(allowedPaths && { allowedPaths: identity.allowedPaths === undefined ? [...allowedPaths] :
      intersectPaths(allowedPaths, z.array(z.string()).parse(identity.allowedPaths)) }) };
}

function resolveBindings(hub: HubRepository, host: ReadHost) {
  validateResourceOwnership(hub.hubProjects);
  const adapters = new Map(hub.hubAdapters.map(a => [a.meta.id, a]));
  for (const { meta } of hub.hubAdapters) {
    const id = meta.capabilities?.rollbackAdapterId;
    if (meta.effect !== 'write' || !id) continue;
    const rollback = adapters.get(id)?.meta;
    if (rollback?.effect !== 'write') throw Error('UNKNOWN_ROLLBACK_ADAPTER');
    if (rollback.binding !== meta.binding || rollback.resourceType !== meta.resourceType)
      throw Error('ADAPTER_BINDING_MISMATCH');
  }
  const unconfigured = new Set<string>(), names = new Set<string>();
  const bound = hub.hubProjects.flatMap(project => [...bindings(project)].flatMap(({ key, env, resource }) =>
    resource.allowedOperations.flatMap(adapterId => {
      const adapter = adapters.get(adapterId);
      if (!adapter) throw Error('UNKNOWN_ADAPTER');
      const { meta } = adapter;
      if (meta.binding !== resource.binding || meta.resourceType !== resource.type) throw Error('ADAPTER_BINDING_MISMATCH');
      const connection = host.connections.get(resource.binding)?.envelope;
      if (!connection) {
        if (host.strictConnections) throw Error('MISSING_CONNECTION');
        unconfigured.add(resource.binding);
        return [];
      }
      if (connection.binding !== resource.binding ||
          (connection.carrier === 'sql' ? meta.effect === 'write' : !connection.operations.some(op => op.resourceType === resource.type)) ||
          (meta.carrier !== 'pipeline' && connection.carrier !== meta.carrier))
        throw Error('ADAPTER_BINDING_MISMATCH');
      const levels = [host.defaultLevel ?? 'internal', env && project.environments[env].level, resource.level, meta.level,
        connection.level];
      const level = classification.options.findLast(l => levels.includes(l))!;
      const resourceKey = [project.id, ...(env ? [env] : []), key].join('.');
      const operation = resourceKey + '.' + adapterId;
      if (names.has(operation)) throw Error('DUPLICATE_OPERATION');
      names.add(operation);
      const read: BoundReadAdapter = { key: resourceKey, adapterId, projectId: project.id, callerProjects: callers(project, host),
        adapter, resourceSlots: slotsFor(project, key, resource, adapterId), level };
      return [{ project, env, key, resource, operation, adapter, read, connection }];
    })));
  return { bound, readAdapters: bound.filter(b => b.adapter.meta.effect !== 'write').map(b => b.read),
    unconfigured: [...unconfigured] };
}

export function synthesizeHubReadAdapters(hub: HubRepository, connections: ConnectionRegistry,
  options: Omit<ReadHost, 'connections'> = {}) {
  return resolveBindings(hub, { ...options, connections }).readAdapters;
}

export function synthesizeHubRegistrations(hub: HubRepository, host: RegistrationHost) {
  const { bound, readAdapters, unconfigured } = resolveBindings(hub, host);
  const registrations: Registration[] = [];
  function base(project: HubProjectSpec, operation: string, owners = project.owners.project, resourceScope = project.id,
    binding?: string) {
    const prefix = typeof host.defaultIdentityPrefix === 'function' ? host.defaultIdentityPrefix(binding) : host.defaultIdentityPrefix;
    return { domain: host.domain, operation, target: operation, budgetKey: operation, resourceScope,
      project: String(Object.values(project.repositories)[0]?.projectId ?? project.id), callerProjects: callers(project, host),
      approvers: [...new Set(owners.map(id => /^\d+$/.test(id) ? (prefix ?? 'uid:') + id : id))],
      level: host.defaultLevel ?? 'internal', ttlSeconds: host.ttlSeconds ?? 1800, unknowns: '执行结果与服务恢复情况待回读' };
  }
  if (host.makeGitTarget) for (const project of hub.hubProjects) for (const [role, repo] of Object.entries(project.repositories)) {
    if (repo.proposeMr === false) continue;
    const p = policy.parse({ ...base(project, project.id + '.' + role + '.propose_mr',
      project.owners.project, project.id + ':' + role, repo.binding), action: {
      kind: 'git', base: repo.defaultBranch, paths: repo.allowedPaths ?? ['**'],
      ...(repo.allowedBranchPrefixes && { allowedBranchPrefixes: repo.allowedBranchPrefixes }) } });
    const gitTarget = host.makeGitTarget({ projectId: repo.projectId, binding: repo.binding, policy: p });
    if (gitTarget) registrations.push({ policy: p, ...gitTarget });
  }
  for (const { project, env, key, resource, operation, adapter, read, connection } of bound) {
    const { meta: m } = adapter;
    const { level, resourceSlots } = read;
    if (m.effect === 'read') continue;
    const group = env ? project.owners.environments?.[env] : undefined;
    const rollbackAdapterId = m.effect === 'write' && m.capabilities?.rollbackAdapterId;
    const resourceScope = [project.id, ...(env ? [env] : []), key].join(':');
    const p = policy.parse({ ...base(project, operation, group?.owners, resourceScope), level,
      minApprovers: Math.max(resource.minApprovers ?? 1, group?.minApprovers ?? 1),
      delegatedAutoApprove: (resource.autoApprove ?? group?.autoApprove) === true && group?.autoApprove !== false,
      resourceKeys: resource.resourceKeys ?? [digest(ownershipKey(resource))],
      action: { kind: 'adapter', adapterId: m.id, adapterDigest: adapter.digest, binding: resource.binding,
        ...(rollbackAdapterId && { rollbackAdapterId,
          ...(resource.allowedOperations.includes(rollbackAdapterId) && { rollbackOperation: read.key + '.' + rollbackAdapterId }) }),
        carrier: m.carrier, effect: m.effect, resourceType: resource.type, resourceSlots, inputSchema: m.input,
        units: computeAdapterUnits(m, resourceSlots) } });
    const origin = connection.carrier === 'http'
      ? connection.origin
      : connection.carrier === 'ssh' || connection.carrier === 'sql'
        ? connection.carrier + '://' + connection.host + ':' + connection.port
        : 'cli://' + connection.binary;
    const endpoint = createAdapterTarget({ ...host, stateDir: join(host.stateDir, digest(operation)), policy: p, adapter, resourceSlots,
      extraSecrets: [...host.extraSecrets ?? [], ...hub.extraSecrets] });
    registrations.push({ policy: p, origin, endpoint });
  }
  if (new Set(registrations.map(r => r.policy.operation)).size !== registrations.length) throw Error('DUPLICATE_OPERATION');
  return { registrations, readAdapters, unconfigured };
}
