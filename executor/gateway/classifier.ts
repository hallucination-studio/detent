import { matchesBranchPattern, visible, type GatewayActionRequest, type GatewayCallMeta, type HubSnapshot,
  type Partition, type RatchetTier } from '../contracts.ts';
import { isValidRepoPath, refName } from '../connectors/git.ts';
import { checkedRouteSegments } from '../connectors/http.ts';
import { validateCliRequest } from '../exchange/cli.ts';
import { validateHttpRequest } from '../exchange/http.ts';
import { validateQuery } from '../exchange/sql.ts';
import { validateSshRequest } from '../exchange/ssh.ts';
import { isGovernanceFilePath, parseGovernance } from '../hub/loader.ts';
import type { ResolvedService, Service } from '../keyring/index.ts';

export type HubRepoIds = ReadonlySet<string | number> | readonly (string | number)[];
export type RepoAliases = ReadonlyMap<string, ReadonlySet<string>>;

export function normalizeRepoKey(repo: string | number): string {
  return String(repo).trim().toLowerCase().replace(/^0+(?=\d+$)/, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
}

export function matchesRepoIdentity(a: string | number, b: string | number, aliases?: RepoAliases): boolean {
  const ka = normalizeRepoKey(a), kb = normalizeRepoKey(b);
  return ka === kb || Boolean(aliases?.get(ka)?.has(kb) || aliases?.get(kb)?.has(ka));
}

export function isHubRepo(ids: HubRepoIds | undefined, repo: string | number, aliases?: RepoAliases) {
  return !!ids && [...ids].some(id => matchesRepoIdentity(id, repo, aliases));
}

export interface ClassificationResult {
  readonly read: boolean;
  tier: RatchetTier;
  reason: string;
  project: string;
  environment?: string;
  resourceScope: string;
  autoApproveRuleId?: string;
}

export function isProtected(service: Service<'git'>, branch: string) {
  return service.protectedBranches.some(pattern => matchesBranchPattern(pattern, branch));
}

const privateEndpoints = new Set(['admin', 'application', 'personal_access_tokens', 'access_tokens', 'deploy_tokens',
  'impersonation_tokens', 'variables', 'secure_files', 'secrets', 'runners']);

const repositoryContent = new Set(['files', 'blobs', 'raw_blobs', 'tree', 'commits', 'branches', 'tags', 'compare',
  'archive', 'contributors']);

export function gitReadPath(path: string, provider: Service<'git'>['provider'] = 'gitlab') {
  const segments = checkedRouteSegments(path);
  const start = segments[0] === 'api' && segments[1] === 'v4' ? 2 : 0;
  for (let i = start; i < segments.length; i++) {
    const part = segments[i].toLowerCase();
    if (privateEndpoints.has(part)) throw Error('PATH_DENIED');
    if (provider !== 'gitlab' || part !== 'repository') continue;
    if (i !== start && !(i === start + 2 && segments[start] === 'projects')) continue;
    const resource = segments[i + 1]?.toLowerCase();
    if (!repositoryContent.has(resource)) continue;
    if (resource === 'files' && segments.length > i + 2) {
      const file = segments.slice(i + 2);
      if (file.length > 1 && ['raw', 'blame'].includes(file.at(-1)!)) file.pop();
      if (!isValidRepoPath(file.join('/'))) throw Error('INVALID_PATH');
    }
    break;
  }
  return path;
}

const SAFE_OUTPUT_FORMAT = /^(?:json|yaml|yml|wide|name|table|text|csv|tsv)(?:=.*)?$|^(?:jsonpath|jsonpath-as-json|custom-columns|go-template)=[\w.{}:[\]$@*,/=-]+$/i;

function hasSuspiciousCliArgs(args: readonly string[], allowOutputFormat = false): boolean {
  const metacharacters = /[;&|><\x60\r\n]|\$\(/;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (metacharacters.test(arg)) return true;
    if (allowOutputFormat && (arg === '-o' || arg === '--output')) {
      const format = args[++i];
      if (!format || metacharacters.test(format) || !SAFE_OUTPUT_FORMAT.test(format)) return true;
      continue;
    }
    if (allowOutputFormat && /^(?:-o|--output)=/.test(arg) && SAFE_OUTPUT_FORMAT.test(arg.slice(arg.indexOf('=') + 1))) continue;
    if (/^--(?:exec|command|apply|write|delete|force|output|output-file|output-dir|out|post-renderer|plugin|config|kubeconfig|server|token|endpoint-url|context)(?:=|$)/.test(arg) ||
        /^-[a-zA-Z]*[cfo]/.test(arg)) return true;
  }
  return false;
}

export function isRead(request: GatewayActionRequest) {
  if (request.carrier === 'plan') return false;
  if (request.carrier === 'http') return request.method === 'GET' || request.method === 'HEAD';
  if (request.carrier === 'git') return request.action === 'api_get';
  if (request.carrier === 'sql') return true;
  return request.readOnly !== false && request.stdin === undefined &&
    (request.carrier !== 'cli' || !Object.keys(request.env ?? {}).length);
}

export function isStrictRead(request: GatewayActionRequest): boolean {
  switch (request.carrier) {
    case 'plan': return false;
    case 'http': return (request.method === 'GET' || request.method === 'HEAD') && request.readOnly !== false;
    case 'git': return request.action === 'api_get';
    case 'sql': return true;
    case 'ssh': return request.readOnly === true && request.stdin === undefined;
    case 'cli': return request.readOnly === true && request.stdin === undefined && !Object.keys(request.env ?? {}).length;
  }
}

export function classifyRequest({ service, request: r, owner, hub, hubRepoIds, repoAliases, meta = {} }: {
  service: ResolvedService; request: GatewayActionRequest; owner: Partition; hub?: HubSnapshot;
  hubRepoIds?: HubRepoIds; repoAliases?: RepoAliases; meta?: GatewayCallMeta;
}): ClassificationResult {
  const repo = r.carrier === 'git' && 'repo' in r ? r.repo : undefined;
  const projects = hub?.governance.projects ?? {};
  const matches = Object.entries(projects).filter(([, p]) => p.repos.some(id =>
    matchesRepoIdentity(id, repo ?? owner.projectId, repoAliases)));
  const metaMatches = meta.project && !Object.hasOwn(projects, meta.project)
    ? Object.entries(projects).filter(([, p]) => visible(p.audience, owner.audience) &&
      p.repos.some(id => matchesRepoIdentity(id, meta.project!, repoAliases))) : [];
  const resolvedMetaProject = metaMatches.length === 1 ? metaMatches[0][0] : meta.project;
  const project = matches[0]?.[0] ?? resolvedMetaProject ?? String(repo ?? owner.projectId);
  const serviceEnv = 'environment' in service ? service.environment : undefined;
  const environment = meta.environment ?? serviceEnv;
  const resourceScope = meta.targetScope ?? [project, environment, service.id].filter(Boolean).join(':');
  const result = (tier: RatchetTier, reason: string, ruleId?: string, read = false): ClassificationResult => ({
    tier, reason, read, project, ...(environment && { environment }), resourceScope,
    ...(ruleId && { autoApproveRuleId: ruleId }),
  });
  const deny = (reason: string) => result('DENY', reason);
  const auto = () => result('AUTO', 'READ_ONLY', undefined, true);
  const gated = (ruleId?: string) => result('GATED', ruleId ? 'POLICY_REVIEW' : 'APPROVAL_REQUIRED', ruleId);
  if (!visible(service.level, owner.audience)) return deny('AUDIENCE_DENIED');
  if (service.id !== r.serviceId || service.kind !== r.carrier) return deny('WRONG_SERVICE');
  if (metaMatches.length > 1 || matches.length > 1 || matches.length && resolvedMetaProject && resolvedMetaProject !== project)
    return deny('PROJECT_MISMATCH');
  if (serviceEnv && meta.environment && meta.environment !== serviceEnv) return deny('ENVIRONMENT_MISMATCH');
  if (hub && !hub.isBootstrap && environment && Object.hasOwn(projects, project) &&
      !Object.hasOwn(projects[project].environments, environment))
    return deny('UNKNOWN_ENVIRONMENT');
  if (r.carrier === 'plan' && service.kind === 'plan') return gated();
  const rules = hub?.governance.autoApprove ?? [];
  try {
    if (r.carrier === 'http' && service.kind === 'http') {
      const path = validateHttpRequest(service, r);
      if (isRead(r)) return r.readOnly === false ? gated() : auto();
      const rule = rules.find(a => a.kind === 'http_rule' && a.serviceId === service.id && a.project === project &&
        a.method === r.method && path.startsWith(a.pathPrefix) && r.path.startsWith(a.pathPrefix) &&
        (!a.requirePrecheck || meta.precheck?.serviceId === service.id && meta.precheck.carrier === 'http'));
      return gated(rule?.id);
    }
    if (r.carrier === 'sql' && service.kind === 'sql') {
      validateQuery(r.sql, service.database, service.allowedSchemas, service.dialect);
      return auto();
    }
    if (r.carrier === 'ssh' && service.kind === 'ssh') {
      validateSshRequest(service, r);
      const cmd = r.command.trim();
      const unsafe = /[;&|><\x60$\r\n\0]|\b(?:system|exec|popen)\s*\(/.test(r.command) ||
        /--(?:exec|kubeconfig|server|context|output-file|output-dir)\b/.test(cmd) ||
        /(?:--output\b|(?:^|\s)-o\b)(?!(?:=|\s+)(?:json|yaml|yml|wide|name|table|text)(?=\s|$))/.test(cmd);
      const permitted = service.readCommands?.includes(r.command) ??
        service.readCommandPrefixes.some(p => cmd === p || cmd.startsWith(p + ' ') || cmd.startsWith(p + '\t'));
      if (isRead(r) && !unsafe && permitted) return auto();
      return r.readOnly === true ? deny('READ_ONLY_NOT_PERMITTED') : gated();
    }
    if (r.carrier === 'cli' && service.kind === 'cli') {
      const sub = validateCliRequest(service, r);
      const allowOutputFormat = Boolean(service.containerImage || service.allowOutputFormatFlag);
      if (isRead(r) && sub && service.readSubcommands.includes(sub.command) &&
          !hasSuspiciousCliArgs(sub.policyArgs, allowOutputFormat))
        return auto();
      return r.readOnly === true ? deny('READ_ONLY_NOT_PERMITTED') : gated();
    }
    if (r.carrier === 'git' && service.kind === 'git') {
      if (r.action === 'api_get') { gitReadPath(r.path, service.provider); return auto(); }
      if (r.action === 'open_mr' || r.action === 'update_mr') return result('AUTO', 'MR_EDIT');
      if (r.action === 'merge_mr') {
        if (isHubRepo(hubRepoIds, r.repo, repoAliases)) return gated();
        const rule = rules.find(a => a.kind === 'gitlab_mr_merge' && a.project === project &&
          matchesRepoIdentity(a.repo, r.repo, repoAliases));
        return gated(rule?.id);
      }
      if (r.action === 'create_branch' || r.action === 'push_files' ||
          r.action === 'trigger_pipeline' || r.action === 'retry_pipeline') {
        const branch = 'branch' in r ? r.branch : r.ref;
        const protectedBranch = isProtected(service, branch);
        if (r.action === 'push_files') {
          if (r.force && protectedBranch) return deny('FORCE_PUSH_PROTECTED');
          if (r.changes.some(c => !isValidRepoPath(c.path)) ||
              new Set(r.changes.map(c => c.path)).size !== r.changes.length) return deny('INVALID_REPO_PATH');
          if (isHubRepo(hubRepoIds, r.repo, repoAliases)) {
            for (const c of r.changes) {
              if (c.content === null || !isGovernanceFilePath(c.path)) continue;
              let raw = c.content;
              if (c.encoding === 'base64') {
                const buf = Buffer.from(c.content, 'base64');
                if (buf.toString('base64') !== c.content) return deny('INVALID_CONTENT');
                try {
                  raw = new TextDecoder('utf-8', { fatal: true }).decode(buf);
                } catch {
                  return deny('INVALID_HUB_GOVERNANCE');
                }
              }
              parseGovernance(raw, c.path.endsWith('.json'), []);
            }
          }
          if (r.force) return gated();
        }
        if (!protectedBranch && refName.safeParse(branch).success && service.workBranchPrefixes.some(p => branch.startsWith(p)))
          return result('AUTO', 'WORK_BRANCH');
      }
      return gated();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    return deny(/^[A-Z_]+$/.test(reason) ? reason : 'INVALID_REQUEST');
  }
  return deny('WRONG_SERVICE');
}
