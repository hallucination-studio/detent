import { parse } from 'yaml';
import { z } from 'zod';
import { isPermittedServiceOrigin, type Classification } from '../gitlab/src/index.ts';
import { httpRoutes } from './connectors/http.ts';
import { jumpserverV4Action } from './connectors/jumpserver.ts';
import { commit, allowsPath, branch, git, isValidRepoPath, refName, resolveRepoRevision } from './connectors/git.ts';
import { policy } from './connectors/registry.ts';
import { classification, visible } from './connectors/types.ts';
import { digest } from './seal.ts';
import type { Sources } from './observe.ts';

const envKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/);
export const registration = z.strictObject({
  http: httpRoutes.optional(), policy, origin: z.string().min(1), gitlabProjectId: z.int().positive().optional(), readKey: envKey, writeKey: envKey,
});
const name = z.string().regex(/^[\w.-]{1,80}$/);
const source = z.strictObject({
  kind: z.literal('http').optional(), name, level: classification,
  baseUrl: z.url().refine(isPermittedServiceOrigin),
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
const owners = z.array(z.union([z.string().trim().min(1), z.int().positive().transform(String)])).nonempty();
const channel = z.enum(['job_center', 'shell']);
const projectSpec = z.strictObject({
  id: name, appProjectId: z.int().positive(), helmProjectId: z.int().positive().optional(), ansibleProjectId: z.int().positive().optional(),
  owners: z.strictObject({ project: owners, environments: z.record(name, z.strictObject({
    owners, minApprovers: z.int().positive().optional(), autoApprove: z.boolean().optional(),
  })).optional() }),
  promotion: z.strictObject({ sourceBranch: refName, targetBranch: refName, autoMerge: z.boolean(),
    requiredJobs: z.array(z.string().trim().min(1).max(255)).optional(), allowedPaths: branch.shape.paths.optional(), requireGreenPipeline: z.boolean().optional() }).optional(),
  jumpserver: z.strictObject({
    defaultUpdateChannel: channel.optional(), defaultInspectChannel: channel.optional(),
    environments: z.record(name, z.strictObject({ assets: z.array(name).nonempty(), account: z.string().optional(),
      autoApprove: z.boolean().optional(), minApprovers: z.int().positive().max(10).optional(),
      projectId: z.int().positive().optional(), commitSha: commit.optional(), ref: refName.optional(),
      updateChannel: channel.optional(), inspectChannel: channel.optional(), jobTemplateId: name.optional(),
      playbookPath: z.string().refine(isValidRepoPath).optional(), command: z.string().optional() })).optional(),
  }).optional(),
  probes: z.record(name, z.strictObject({ source: name, path: z.string(), expectedFields: z.record(z.string(), z.unknown()).optional() })).optional(),
});
const connection = z.strictObject({ name, baseUrl: source.shape.baseUrl, readTokenEnv: source.shape.readTokenEnv.unwrap(),
  writeTokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}_WRITE_TOKEN$/), policy });
const capability = z.union([
  source.extend({ kind: z.enum(['http', 'http_source']) }),
  connection.extend({ kind: z.literal('http_target'), ...httpRoutes.shape }),
  connection.extend({ kind: z.literal('jumpserver_target') }),
  z.strictObject({ kind: z.literal('jumpserver_template'), name, action: jumpserverV4Action }),
]);
export type HubProjectSpec = z.infer<typeof projectSpec>;
export interface HubCapabilityCheck { system: string; name: string; path: string; source: string }
export interface HubCapabilityManifest { system: string; name: string; path: string; manifest: z.infer<typeof capability> }
export interface HubSkill { name: string; markdown: string; scripts?: Record<string, string> }
export interface HubRepository {
  revision: string; sources: Sources; hubSkills: HubSkill[]; extraSecrets: string[]; targets: z.infer<typeof registration>[];
  hubProjects: HubProjectSpec[]; hubChecks: HubCapabilityCheck[]; hubCapabilities: HubCapabilityManifest[];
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
        if (action.allowedBranchPrefixes?.some(prefix => !permitted.allowedBranchPrefixes?.some(p => prefix.startsWith(p))) ||
            action.base !== permitted.base || !action.paths.every(path => allowsPath(permitted.paths, path))) return false;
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
    if (/(?:token|password|secret|api_?key|authorization)$/i.test(key)) throw Error('INLINE_CREDENTIAL');
    return value;
  });
  return data;
}
function restrict(prior?: string[], next?: string[]) {
  return prior && next ? prior.filter(item => next.includes(item)) : prior ?? next;
}

function skillHasCredential(raw: string, secrets: readonly (string | undefined)[]) {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:glpat-|sk-)[\w.-]+|\beyJ[\w-]+\.[\w-]+|https?:\/\/[^/\s@]+@|\bBearer\s+(?!<|\$)[^\s,"']+/i.test(raw))
    return true;
  const assignments = /\b[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\b["']?\s*[:=]\s*["']?([^\s"',}]{8,})/gi;
  for (const [, value] of raw.matchAll(assignments)) {
    if (!/^(?:<|\$\{|[A-Z0-9_]+$)/.test(value)) return true;
  }
  return secrets.some(value => value && raw.includes(value));
}

export function loadHubRepository(repo: string, sha: string, host: Sources = {},
  env: NodeJS.ProcessEnv = process.env): HubRepository {
  if (!/^[a-f0-9]{40}$/.test(sha) || resolveRepoRevision(repo, sha) !== sha) throw Error('INVALID_REVISION');
  const sources: Sources = { ...host, http: [...host.http ?? []] };
  const hubSkills: HubSkill[] = [], extraSecrets: string[] = [], targets: HubRepository['targets'] = [];
  const hubProjects: HubProjectSpec[] = [], hubChecks: HubCapabilityCheck[] = [], hubCapabilities: HubCapabilityManifest[] = [];
  const scripts = new Map<string, Map<string, string>>();
  const credentials = [host.git?.readToken, host.gitlab?.readToken, host.jumpserver?.readToken, host.jumpserver?.accessKeySecret,
    ...Object.values(host.repos ?? {}).map(r => r.readToken), ...host.http?.map(s => s.readToken) ?? [],
    ...Object.entries(env).filter(([key]) => /(?:TOKEN|PASSWORD|SECRET|_KEY)$/i.test(key)).map(([, value]) => value)];
  const entries = git(repo, ['ls-tree', '-r', '-l', '-z', sha, '--', 'observe', 'targets', 'skills', 'projects', 'capabilities', 'cordis.patch.yml']).split('\0');
  for (const entry of entries) {
    if (!entry) continue;
    const item = /^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/u.exec(entry);
    if (!item || Number(item[3]) > 65536) throw Error('UNSAFE_HUB_ENTRY');
    const [, , oid, , file] = item;
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    if (file.split('/').includes('cordis.patch.yml')) throw Error('UNSAFE_HUB_ENTRY');
    const script = /^skills\/([^/]+)\/scripts\/([a-zA-Z0-9._-]{1,64})$/.exec(file);
    const check = /^capabilities\/([\w.-]+)\/(?:[\w.-]+\/)*checks\/([\w.-]+)\.mjs$/.exec(file);
    const spec = /^capabilities\/([\w.-]+)\/(?:[\w.-]+\/)*[\w.-]+\.(?:yml|yaml|json)$/.exec(file);
    const project = /^projects\/([\w.-]+)\.(?:yml|yaml|json)$/.exec(file);
    if (!isValidRepoPath(file) || !script && /^skills\/[^/]+\/scripts\//.test(file) ||
        !check && !spec && file.startsWith('capabilities/') && /\.(?:m?js|cjs|ts)$/.test(file)) throw Error('UNSAFE_HUB_ENTRY');
    if (!script && !check && !project && !spec && !skill && !/^(observe|targets)\/[^/]+\.(yml|yaml|json)$/.test(file)) continue;
    const raw = git(repo, ['cat-file', 'blob', oid], undefined, 65536);
    try {
      if ((script || check || project || spec) && skillHasCredential(raw, [...credentials, ...extraSecrets]))
        throw Error('INLINE_CREDENTIAL');
      if (script) {
        const items = scripts.get(script[1]) ?? new Map<string, string>();
        items.set(script[2], raw);
        scripts.set(script[1], items);
        continue;
      }
      if (check) {
        hubChecks.push({ system: check[1], name: check[2], path: file, source: raw });
        continue;
      }
      if (skill) {
        const meta = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
        if (!meta || ['patch-replay', 'sample-freshness', 'hub-onboarding'].includes(skill[1]) ||
            header.parse(parse(meta[1], { maxAliasCount: 0 })).name !== skill[1] ||
            skillHasCredential(raw, [...credentials, ...extraSecrets])) throw Error('INVALID_SKILL');
        hubSkills.push({ name: skill[1], markdown: raw });
        continue;
      }
      let value = manifest(raw, file);
      if (project) {
        const item = projectSpec.parse(value);
        if (item.id !== project[1] || hubProjects.some(p => p.id === item.id)) throw Error('INVALID_PROJECT');
        hubProjects.push(item);
        continue;
      }
      if (spec) {
        const parsed = capability.parse(value);
        hubCapabilities.push({ system: spec[1], name: parsed.name, path: file, manifest: parsed });
        if (parsed.kind === 'jumpserver_template') continue;
        if (parsed.kind === 'http_target' || parsed.kind === 'jumpserver_target') {
          const { policy, baseUrl, readTokenEnv, writeTokenEnv } = parsed;
          if (policy.action.kind !== (parsed.kind === 'http_target' ? 'http' : 'jumpserver_v4')) throw Error('INVALID_TARGET');
          for (const key of [readTokenEnv, writeTokenEnv]) if (env[key]) extraSecrets.push(env[key]!);
          const route = parsed.kind === 'http_target' && { readPath: parsed.readPath, writePath: parsed.writePath,
            writeMethod: parsed.writeMethod, reconcilePath: parsed.reconcilePath, idempotencyHeader: parsed.idempotencyHeader };
          targets.push(registration.parse({ policy, origin: baseUrl, readKey: readTokenEnv, writeKey: writeTokenEnv,
            ...(route && { http: route }) }));
          continue;
        }
        value = { ...parsed, kind: 'http' };
      }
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
  for (const [name, files] of scripts) {
    const item = hubSkills.find(s => s.name === name);
    if (!item) throw Error('INVALID_HUB_MANIFEST');
    item.scripts = Object.fromEntries(files);
  }
  if (sources.jumpserver && hubProjects.length) {
    const channels = new Map<string, 'shell' | 'job_center'>();
    for (const { jumpserver } of hubProjects) for (const spec of Object.values(jumpserver?.environments ?? {})) {
      for (const asset of spec.assets) channels.set(asset, spec.inspectChannel ?? jumpserver?.defaultInspectChannel ?? 'shell');
    }
    sources.jumpserver = { ...sources.jumpserver, inspectChannels: Object.fromEntries(channels) };
  }
  return { revision: sha, sources, hubSkills, extraSecrets, targets, hubProjects, hubCapabilities, hubChecks };
}

type Governance = Pick<HubRepository, 'hubProjects'> &
  Partial<Pick<HubRepository, 'hubSkills' | 'hubChecks' | 'hubCapabilities' | 'targets'>> & { rootOwners?: readonly string[] };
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
  for (const before of prior?.hubProjects ?? []) {
    const after = byId.get(before.id);
    if (!after || digest(before) !== digest(after)) required.push([...before.owners.project, ...bootstrapOwners]);
    byId.delete(before.id);
  }
  const globals = (hub: Governance) => digest([hub.rootOwners, hub.hubSkills, hub.hubChecks, hub.hubCapabilities, hub.targets]);
  if (!prior || !required.length || byId.size || globals(prior) !== globals(next)) required.push(globalOwners);
  if (required.some(group => !approvers.some(id => group.includes(id))))
    return { ok: false, reason: 'PRIOR_OWNER_REQUIRED' };
  return { ok: true, effectiveApprovers: approvers.filter(id => required.some(group => group.includes(id))) };
}

export function synthesizeHubProjectRegistrations(hub: Pick<HubRepository, 'hubProjects'> & Partial<Pick<HubRepository, 'sources'>>, host: {
  domain: string; hubProjectId?: number; gitlabBaseUrl: string; gitlabReadKey: string; gitlabWriteKey: string;
  jumpserverBaseUrl?: string; jumpserverReadKey?: string; jumpserverWriteKey?: string;
  webhookUrl?: string; defaultLevel?: Classification; ttlSeconds?: number;
}): z.infer<typeof registration>[] {
  const entries: HubRepository['targets'] = [];
  const ids = (values: string[]) => [...new Set(values.map(v => /^\d+$/.test(v) ? 'gitlab:' + v : v))];
  for (const proj of hub.hubProjects) {
    const { id, appProjectId: app, promotion, jumpserver, owners } = proj;
    const hubId = host.hubProjectId ?? Number(process.env.GITLAB_PROJECT_ID || process.env.GITLAB_HUB_PROJECT_ID || process.env.DETENT_PROJECT_ID);
    const base = { domain: host.domain, project: String(app), level: host.defaultLevel ?? 'internal',
      callerProjects: hubId ? [String(hubId)] : [],
      approvers: ids(owners.project), ttlSeconds: host.ttlSeconds ?? 1800,
      unknowns: '执行结果与服务恢复情况待回读' };
    type Policy = z.infer<typeof policy>;
    function add(suffix: string, action: Policy['action'], options: Partial<Policy> = {}, gitlabProjectId?: number) {
      const operation = id + '.' + suffix;
      const connection = action.kind === 'jumpserver_v4' ?
        { origin: host.jumpserverBaseUrl, readKey: host.jumpserverReadKey, writeKey: host.jumpserverWriteKey } :
        { origin: host.gitlabBaseUrl, readKey: host.gitlabReadKey, writeKey: host.gitlabWriteKey, gitlabProjectId };
      entries.push(registration.parse({ ...connection, policy: { ...base, operation, action, target: operation,
        resourceScope: id, budgetKey: operation, ...options } }));
    }
    for (const [role, projectId] of [['app', app], ['helm', proj.helmProjectId], ['ansible', proj.ansibleProjectId]] as const) {
      if (!projectId) continue;
      add(role + '.propose_mr', { kind: 'git', base: 'main', paths: ['**'] }, {}, projectId);
      if (role !== 'app') add(role + '.merge', { kind: 'gitlab_ops', op: 'merge_mr', projectId, targetBranch: 'main' },
        { resourceKeys: ['gitlab-branch:' + projectId + ':main'] });
      if (host.webhookUrl) add(role + '.configure_webhook', { kind: 'gitlab_ops', op: 'configure_webhook',
        projectId, webhookUrl: host.webhookUrl });
    }
    const gitlab = { kind: 'gitlab_ops' as const, projectId: app };
    add('app.append_commit', { ...gitlab, op: 'append_commit_cas', allowedBranchPrefixes: ['detent/'],
      allowGateModification: false }, { delegatedAutoApprove: true });
    if (promotion?.autoMerge) add('app.open_mr', { ...gitlab, op: 'open_mr', sourceBranch: promotion.sourceBranch,
      targetBranch: promotion.targetBranch }, { delegatedAutoApprove: true,
      resourceKeys: ['gitlab-mr:' + app + ':' + promotion.sourceBranch] });
    if (promotion) add('app.promote', { ...gitlab, op: 'merge_mr', sourceBranch: promotion.sourceBranch,
      targetBranch: promotion.targetBranch, allowedPaths: promotion.allowedPaths, requiredJobs: promotion.requiredJobs,
      requireGreenPipeline: promotion.requiredJobs?.length ? true : promotion.requireGreenPipeline ?? true }, { delegatedAutoApprove: promotion.autoMerge,
      resourceKeys: ['gitlab-branch:' + app + ':' + promotion.targetBranch] });
    add('app.create_branch', { ...gitlab, op: 'create_branch' });
    add('app.tag_release', { ...gitlab, op: 'create_tag_and_release' });
    for (const [env, probe] of Object.entries(proj.probes ?? {})) {
      const source = hub.sources?.http?.find(s => s.name === probe.source && s.paths.includes(probe.path));
      if (!source || !probe.expectedFields || !Object.keys(probe.expectedFields).length) continue;
      const group = owners.environments?.[env];
      add('probe.' + env, { ...probe, expectedFields: probe.expectedFields, kind: 'http_probe' }, {
        level: visible(source.level, base.level) ? base.level : source.level, approvers: ids(group?.owners ?? owners.project),
        minApprovers: group?.minApprovers ?? 1 });
    }
    if (!jumpserver || !host.jumpserverBaseUrl || !host.jumpserverReadKey || !host.jumpserverWriteKey) continue;
    for (const [env, spec] of Object.entries(jumpserver.environments ?? {})) {
      const group = owners.environments?.[env];
      const channel = spec.updateChannel ?? jumpserver.defaultUpdateChannel ?? 'job_center';
      const mode = channel === 'shell' ? 'shell_command' : spec.jobTemplateId ? 'template_job' :
        spec.playbookPath ? 'playbook_job' : 'command_job';
      // A project can register assets for inspection before it has a trusted update command.
      if ((mode === 'command_job' || mode === 'shell_command') && !spec.command?.trim()) continue;
      const repo = mode === 'playbook_job' || mode === 'command_job';
      add('jms.' + env + '.update', { kind: 'jumpserver_v4', channel, mode,
        inspectChannel: spec.inspectChannel ?? jumpserver.defaultInspectChannel ?? 'shell',
        assetIds: spec.assets, account: spec.account ?? 'ops', jobTemplateId: spec.jobTemplateId,
        playbookPath: spec.playbookPath, command: spec.command,
        ...(repo && { projectId: spec.projectId ?? (spec.playbookPath ? proj.ansibleProjectId : proj.helmProjectId) ?? app,
          ...(spec.commitSha ? { commitSha: spec.commitSha } : { ref: spec.ref ?? 'main' }) }) },
      { approvers: ids(group?.owners ?? owners.project), minApprovers: spec.minApprovers ?? group?.minApprovers ?? 1,
        delegatedAutoApprove: (spec.autoApprove ?? group?.autoApprove) === true,
        level: env === 'prod' && visible(base.level, 'confidential') ? 'confidential' : base.level,
        resourceKeys: spec.assets.map(a => 'jms-asset:' + a) });
    }
  }
  return entries;
}
