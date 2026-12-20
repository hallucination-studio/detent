import { dirname, join } from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import { parseDocument, visit } from 'yaml';
import { z } from 'zod';
import { branch, git, isValidRepoPath, refName, resolveRepoRevision } from './connectors/git.ts';
import { policy, type Policy, type Registration } from './connectors/registry.ts';
import type { LocalOptions, Target } from './connectors/target.ts';
import { classification, isPermittedServiceOrigin, type Classification } from './connectors/types.ts';
import { assertSafeJsonValue, parseSafeJson } from './adapters/json-safety.ts';
import { computeAdapterUnits, parseAdapterManifest } from './adapters/runner.ts';
import { fieldSpec, type OperationAdapterManifest } from './adapters/schema.ts';
import { samePathTemplate, type ConnectionRegistry } from './exchange/envelope.ts';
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
const header = z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/), description: z.string().trim().min(1) });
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
const timeWindow = z.strictObject({
  days: z.array(z.int().min(0).max(6)).nonempty().optional(),
  startHourUtc: z.int().min(0).max(23),
  endHourUtc: z.int().min(0).max(23),
  effect: z.enum(['allow', 'require', 'refuse']),
  minApprovers: minimum,
  reason: z.string().max(512).optional(),
});
const metadata = { id: name, description: z.string().optional() };
const rule = z.strictObject({
  ...metadata,
  minApprovers: minimum,
  requiredApprovers: owners.optional(),
  scopes: z.array(label).optional(),
  environments: z.array(name).optional(),
  allowedPaths: branch.shape.paths.optional(),
  blockedPaths: branch.shape.paths.optional(),
  delegation: z.enum(['allow', 'deny', 'require-human']).optional(),
  timeWindows: z.array(timeWindow).max(32).optional(),
  effect: z.enum(['require', 'refuse']).optional(),
  reason: z.string().max(512).optional(),
});
const plan = z.strictObject({
  ...metadata,
  params: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/), fieldSpec).optional(),
  businessKey: z.string().trim().min(1).max(512).optional(),
  level: classification.optional(),
  scopes: z.array(label).optional(),
  steps: z.array(z.strictObject({ operation: policy.shape.operation,
    candidate: z.record(z.string(), z.unknown()) })).nonempty(),
});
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
type HubPolicyRule = z.infer<typeof rule>;
export type HubPlanTemplate = z.infer<typeof plan>;
export type HubAudiencePolicy = z.infer<typeof audience>;
interface HubAdapter { system: string; path: string; manifest: OperationAdapterManifest; digest: string; raw: string }
interface HubAdapterModule { system: string; dir: string; name: string; path: string; source: string }
interface HubPolicyCheck { scope: string; name: string; path: string; source: string }
export interface HubSkill { name: string; markdown: string; scripts?: Record<string, string>; files?: Record<string, string> }
export interface HubRepository {
  revision: string; sources: Sources; hubSkills: HubSkill[]; extraSecrets: string[];
  hubProjects: HubProjectSpec[]; hubAdapters: HubAdapter[]; hubAdapterModules: HubAdapterModule[];
  hubChecks: HubPolicyCheck[]; hubPolicies: HubPolicyRule[]; hubPlans: HubPlanTemplate[]; hubAudiences: HubAudiencePolicy[];
  rootOwners?: readonly string[];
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
  JSON.stringify(data, (key, value) => {
    if (/(?:token|password|secret|api_?key|authorization)$/i.test(key)) throw Error('INLINE_CREDENTIAL');
    return value;
  });
  return data;
}

function skillHasCredential(raw: string, secrets: readonly (string | undefined)[], adapter?: OperationAdapterManifest) {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:glpat-|sk-)[\w.-]+|\beyJ[\w-]+\.[\w-]+|https?:\/\/[^/\s@]+@|\bBearer\s+(?!<|\$)[^\s,"']+/i.test(raw))
    return true;
  const assignments = /\b[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\b["']?\s*[:=]\s*["']?([^\s"',}]{8,})/gi;
  // The parsed manifest has already rejected literal values at secret keys. Injection values name host secrets.
  const aliases = new Set([adapter?.render, ...adapter?.pipeline ?? []].flatMap(step => {
    if (!step) return [];
    const secretVals = 'secretInjections' in step ? Object.values(step.secretInjections ?? {}) : [];
    const envVals = 'carrier' in step && step.carrier === 'pinned-cli' && step.env
      ? Object.values(step.env).filter((v): v is string => typeof v === 'string')
      : [];
    return [...secretVals, ...envVals];
  }));
  for (const [, value] of raw.matchAll(assignments)) {
    if (!aliases.has(value) && !/^(?:<|\$\{|[A-Z0-9_]+$)/.test(value)) return true;
  }
  return secrets.some(value => value && raw.includes(value));
}

export function loadHubRepository(repo: string, sha: string, host: Sources = {},
  env: NodeJS.ProcessEnv = process.env): HubRepository {
  if (!/^[a-f0-9]{40}$/.test(sha) || resolveRepoRevision(repo, sha) !== sha) throw Error('INVALID_REVISION');
  const sources: Sources = { ...host, http: [...host.http ?? []] };
  const hub: HubRepository = { revision: sha, sources, extraSecrets: [], hubSkills: [], hubProjects: [],
    hubAdapters: [], hubAdapterModules: [], hubChecks: [], hubPolicies: [], hubPlans: [], hubAudiences: [] };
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
    if (!isRootOwners && !/^(projects|adapters|policies|plans|audiences|skills)(?:\/|$)/.test(file)) continue;
    const item = /^(?:100644|100755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/u.exec(entry);
    if (!item || Number(item[2]) > HUB_FILE_MAX_BYTES || !isValidRepoPath(file)) throw Error('UNSAFE_HUB_ENTRY');
    const raw = git(repo, ['cat-file', 'blob', item[1]], undefined, HUB_FILE_MAX_BYTES);
    if (isRootOwners) {
      if (hub.rootOwners) throw Error('DUPLICATE_ROOT_OWNERS');
      const parsedOwners = manifest(raw, file);
      const list = Array.isArray(parsedOwners) ? parsedOwners
        : parsedOwners && typeof parsedOwners === 'object' && 'owners' in parsedOwners
          ? (parsedOwners as { owners: unknown }).owners : parsedOwners;
      if (skillHasCredential(raw, credentials)) throw Error('INLINE_CREDENTIAL');
      hub.rootOwners = owners.parse(list);
      continue;
    }
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    const script = /^skills\/([^/]+)\/scripts\/(.+)$/.exec(file);
    const skillAsset = !skill && !script ? /^skills\/([^/]+)\/(.+)$/.exec(file) : null;
    const check = /^policies\/([\w.-]+)\/(?:[\w.-]+\/)*checks\/([\w.-]+)\.mjs$/.exec(file);
    const adapter = /^adapters\/([\w.-]+)\/(?:[\w.-]+\/)*([\w.-]+)\.(yml|yaml|json|mjs)$/.exec(file);
    const spec = /^(projects|policies|plans|audiences)\/([\w.-]+)\.(?:yml|yaml|json)$/.exec(file);
    if (!script && !skill && !skillAsset && !check && !adapter && !spec) throw Error('UNSAFE_HUB_ENTRY');
    try {
      const parsed = adapter && adapter[3] !== 'mjs' ? parseAdapterManifest(raw, file) : undefined;
      if (skillHasCredential(raw, credentials, parsed)) throw Error('INLINE_CREDENTIAL');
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
        if (!meta || ['patch-replay', 'sample-freshness', 'hub-onboarding'].includes(skill[1]) ||
            header.parse(manifest(meta[1], file)).name !== skill[1]) throw Error('INVALID_SKILL');
        hub.hubSkills.push({ name: skill[1], markdown: raw });
      } else if (check) {
        hub.hubChecks.push({ scope: check[1], name: check[2], path: file, source: raw });
      } else if (adapter) {
        if (!parsed) hub.hubAdapterModules.push({ system: adapter[1], dir: dirname(file),
          name: adapter[2] + '.mjs', path: file, source: raw });
        else {
          if (hub.hubAdapters.some(a => a.manifest.id === parsed.id)) throw Error('DUPLICATE_ADAPTER');
          hub.hubAdapters.push({ system: adapter[1], path: file, manifest: parsed, digest: '', raw });
        }
      } else if (spec) {
        const value = manifest(raw, file);
        function add<T extends { id: string }>(items: T[], item: T) {
          if (item.id !== spec![2] || items.some(p => p.id === item.id)) throw Error('INVALID_ID');
          items.push(item);
        }
        switch (spec[1]) {
          case 'projects': add(hub.hubProjects, projectSpec.parse(value)); break;
          case 'policies': add(hub.hubPolicies, rule.parse(value)); break;
          case 'plans': add(hub.hubPlans, plan.parse(value)); break;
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
  for (const adapter of hub.hubAdapters) adapter.digest = digest([adapter.manifest, moduleFor(hub, adapter) ?? null]);
  if (hub.hubPlans.length) sources.plans = [...hub.hubPlans];
  if (hub.hubAudiences.length) sources.audiences = [...hub.hubAudiences];
  return hub;
}

function moduleFor(hub: HubRepository, adapter: HubAdapter) {
  if (!adapter.manifest.module) return;
  const path = join(dirname(adapter.path), adapter.manifest.module);
  const module = hub.hubAdapterModules.find(m => m.path === path);
  if (!module) throw Error('MISSING_ADAPTER_MODULE');
  return module.source;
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
  const globals = (hub: Governance) => digest([hub.rootOwners, hub.hubSkills, hub.hubChecks, hub.hubAdapters,
    hub.hubAdapterModules, hub.hubPolicies, hub.hubPlans, hub.hubAudiences,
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
  domain: string; defaultIdentityPrefix?: string; ttlSeconds?: number;
  makeGitTarget?: (spec: { projectId: number | string; binding?: string; policy: Policy }) =>
    { origin: string; endpoint: Target } | undefined;
  stateDir: string; signingKey: string; stop?: LocalOptions['stop'];
}

function callers(project: HubProjectSpec, host: ReadHost) {
  const repos = Object.values(project.repositories).map(r => String(r.projectId));
  return [...new Set([...repos.length ? repos : [project.id], ...host.callerProjects ?? []])];
}

// Intersect every declared step with the mounted connection. Render hooks are checked again at dispatch.
function checkSteps(m: OperationAdapterManifest, resource: Resource, connections: ConnectionRegistry) {
  const steps = [...m.reads ?? [], ...m.reconcile?.reads ?? [], ...m.healthy?.reads ?? [],
    ...m.pipeline ?? [], ...(m.render && !('hook' in m.render) ? [m.render] : [])];
  const used = new Set([m.binding]);
  function check(binding: string, id: string, type: string, effect: string, method?: string, path?: string,
    expectedCarrier?: 'http' | 'ssh' | 'pinned-cli') {
    used.add(binding);
    const c = connections.get(binding)?.envelope;
    if (!c) return;
    if (expectedCarrier && c.carrier !== expectedCarrier) throw Error('OPERATION_DENIED');
    const op = c.operations.find(o => o.id === id);
    const effectOk = effect === 'read-or-write'
      ? op?.effect === 'read' || op?.effect === 'write'
      : op?.effect === effect;
    if (c.binding !== binding || !op || op.resourceType !== type || !effectOk ||
        ('method' in op ? op.method !== method || !path || !samePathTemplate(op.pathTemplate, path) : !!method)) throw Error('OPERATION_DENIED');
  }
  const slots = new Set(Object.keys(resource.identity));
  function requireSlots(value: unknown, available: Set<string>) {
    for (const [, key] of JSON.stringify(value).matchAll(/\{resource\.([\w.-]+)\}/g))
      if (!available.has(key)) throw Error('MISSING_RESOURCE_SLOT');
  }
  function mappedSlots(mapping?: Record<string, string>) {
    const available = new Set(slots);
    for (const [to, from] of Object.entries(mapping ?? {})) {
      if (!slots.has(from)) throw Error('MISSING_RESOURCE_SLOT');
      available.add(to);
    }
    return available;
  }
  requireSlots([m.plan, m.verify, m.healthy?.verify], slots);
  for (const s of steps) {
    const binding = s.binding ?? m.binding, type = s.resourceType ?? m.resourceType;
    if ('carrier' in s && s.carrier === 'ssh') {
      check(binding, s.operation, type, m.effect === 'write' ? 'read-or-write' : 'read', undefined, undefined, 'ssh');
    } else if ('carrier' in s && s.carrier === 'pinned-cli') {
      check(binding, s.operation, type, m.effect === 'write' ? 'read-or-write' : 'read', undefined, undefined, 'pinned-cli');
    } else {
      const effect = 'effect' in s && s.effect || (['GET', 'HEAD'].includes(s.method) ? 'read' : 'write');
      if (effect === 'write' && m.effect !== 'write') throw Error('WRITE_DENIED');
      check(binding, s.operation ?? m.id, type, effect, s.method, s.path, 'http');
      if ('multipart' in s) for (const part of s.multipart ?? []) if ('archive' in part) {
        const a = part.archive;
        requireSlots(a, mappedSlots(a.resourceOverride));
        if (a.binding && a.operation) check(a.binding, a.operation, a.resourceType ?? m.resourceType, 'read', 'GET', a.path, 'http');
      }
    }
    const available = mappedSlots('resourceOverride' in s ? s.resourceOverride : undefined);
    if ('forEachResource' in s && s.forEachResource && slots.has(s.forEachResource)) {
      available.add('item');
      available.add(s.forEachResource + '_item');
    }
    requireSlots('multipart' in s ? { ...s, multipart: s.multipart?.filter(p => !('archive' in p)) } : s, available);
  }
  return [...used];
}

function resolveBindings(hub: HubRepository, host: ReadHost) {
  validateResourceOwnership(hub.hubProjects);
  const adapters = new Map(hub.hubAdapters.map(a => [a.manifest.id, a]));
  const unconfigured = new Set<string>(), names = new Set<string>();
  const bound = hub.hubProjects.flatMap(project => [...bindings(project)].flatMap(({ key, env, resource }) =>
    resource.allowedOperations.flatMap(adapterId => {
      const adapter = adapters.get(adapterId);
      if (!adapter) throw Error('UNKNOWN_ADAPTER');
      const { manifest } = adapter;
      if (manifest.binding !== resource.binding || manifest.resourceType !== resource.type) throw Error('ADAPTER_BINDING_MISMATCH');
      const used = checkSteps(manifest, resource, host.connections);
      const missing = used.filter(id => !host.connections.has(id));
      if (missing.length) {
        if (host.strictConnections) throw Error('MISSING_CONNECTION');
        for (const id of missing) unconfigured.add(id);
        return [];
      }
      const connection = host.connections.get(resource.binding)!.envelope;
      if (connection.binding !== resource.binding ||
          (manifest.carrier !== 'pipeline' && connection.carrier !== manifest.carrier))
        throw Error('ADAPTER_BINDING_MISMATCH');
      const levels = [host.defaultLevel ?? 'internal', env && project.environments[env].level, resource.level, manifest.level,
        ...used.map(id => host.connections.get(id)!.envelope.level)];
      const level = classification.options.findLast(l => levels.includes(l))!;
      const resourceKey = [project.id, ...(env ? [env] : []), key].join('.');
      const operation = resourceKey + '.' + adapterId;
      if (names.has(operation)) throw Error('DUPLICATE_OPERATION');
      names.add(operation);
      const read: BoundReadAdapter = { key: resourceKey, adapterId, projectId: project.id, callerProjects: callers(project, host),
        manifest, moduleSource: moduleFor(hub, adapter), resourceSlots: resource.identity, level };
      return [{ project, env, resource, operation, adapter, read, connection }];
    })));
  return { bound, readAdapters: bound.filter(b => b.read.manifest.effect !== 'write').map(b => b.read),
    unconfigured: [...unconfigured] };
}

export function synthesizeHubReadAdapters(hub: HubRepository, connections: ConnectionRegistry,
  options: Omit<ReadHost, 'connections'> = {}) {
  return resolveBindings(hub, { ...options, connections }).readAdapters;
}

export function synthesizeHubRegistrations(hub: HubRepository, host: RegistrationHost) {
  const { bound, readAdapters, unconfigured } = resolveBindings(hub, host);
  const registrations: Registration[] = [];
  function base(project: HubProjectSpec, operation: string, owners = project.owners.project) {
    return { domain: host.domain, operation, target: operation, budgetKey: operation, resourceScope: project.id,
      project: String(Object.values(project.repositories)[0]?.projectId ?? project.id), callerProjects: callers(project, host),
      approvers: [...new Set(owners.map(id => /^\d+$/.test(id) ? (host.defaultIdentityPrefix ?? 'uid:') + id : id))],
      level: host.defaultLevel ?? 'internal', ttlSeconds: host.ttlSeconds ?? 1800, unknowns: '执行结果与服务恢复情况待回读' };
  }
  if (host.makeGitTarget) for (const project of hub.hubProjects) for (const [role, repo] of Object.entries(project.repositories)) {
    if (repo.proposeMr === false) continue;
    const p = policy.parse({ ...base(project, project.id + '.' + role + '.propose_mr'), action: {
      kind: 'git', base: repo.defaultBranch, paths: repo.allowedPaths ?? ['**'],
      ...(repo.allowedBranchPrefixes && { allowedBranchPrefixes: repo.allowedBranchPrefixes }) } });
    const gitTarget = host.makeGitTarget({ projectId: repo.projectId, binding: repo.binding, policy: p });
    if (gitTarget) registrations.push({ policy: p, ...gitTarget });
  }
  for (const { project, env, resource, operation, adapter, read, connection } of bound) {
    const { manifest: m, level, moduleSource, resourceSlots } = read;
    if (m.effect === 'read') continue;
    const group = env ? project.owners.environments?.[env] : undefined;
    const p = policy.parse({ ...base(project, operation, group?.owners), level,
      minApprovers: Math.max(resource.minApprovers ?? 1, group?.minApprovers ?? 1),
      delegatedAutoApprove: (resource.autoApprove ?? group?.autoApprove) === true && group?.autoApprove !== false,
      resourceKeys: resource.resourceKeys ?? [digest(ownershipKey(resource))],
      action: { kind: 'adapter', adapterId: m.id, adapterDigest: adapter.digest, binding: resource.binding,
        carrier: m.carrier, effect: m.effect, resourceType: resource.type, resourceSlots, inputSchema: m.input,
        units: computeAdapterUnits(m, resourceSlots) } });
    const origin = connection.carrier === 'http'
      ? connection.origin
      : connection.carrier === 'ssh'
        ? 'ssh://' + connection.host + ':' + connection.port
        : 'cli://' + connection.binary;
    const endpoint = createAdapterTarget({ ...host, stateDir: join(host.stateDir, digest(operation)), policy: p, manifest: m, moduleSource, resourceSlots,
      extraSecrets: [...host.extraSecrets ?? [], ...hub.extraSecrets] });
    registrations.push({ policy: p, origin, endpoint });
  }
  if (new Set(registrations.map(r => r.policy.operation)).size !== registrations.length) throw Error('DUPLICATE_OPERATION');
  return { registrations, readAdapters, unconfigured };
}
