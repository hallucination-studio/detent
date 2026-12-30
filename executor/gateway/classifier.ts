import { visible, type GatewayActionRequest, type GatewayCallMeta, type HubSnapshot,
  type Partition, type RatchetTier } from '../contracts.ts';
import { isValidRepoPath } from '../connectors/git.ts';
import { checkedPath } from '../connectors/http.ts';
import { validateCliRequest } from '../exchange/cli.ts';
import { validateHttpRequest } from '../exchange/http.ts';
import { validateQuery } from '../exchange/sql.ts';
import { validateSshRequest } from '../exchange/ssh.ts';
import type { ResolvedService } from '../keyring/index.ts';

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

export function isRead(request: GatewayActionRequest): boolean {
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
  const matched = Object.entries(projects).find(([, p]) => p.repos.some(id =>
    matchesRepoIdentity(id, repo ?? owner.projectId, repoAliases)));
  const project = matched?.[0] ?? meta.project ?? String(repo ?? owner.projectId);
  const serviceEnv = 'environment' in service ? service.environment : undefined;
  const environment = serviceEnv ?? meta.environment;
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
  if (r.carrier === 'plan' && service.kind === 'plan') return gated();

  const rules = hub?.governance.autoApprove ?? [];
  try {
    if (r.carrier === 'http' && service.kind === 'http') {
      const path = validateHttpRequest(service, r);
      if (isRead(r)) return auto();
      const rule = rules.find(a => a.kind === 'http_rule' && a.serviceId === service.id && a.project === project &&
        a.method === r.method && path.startsWith(a.pathPrefix) &&
        (!a.requirePrecheck || meta.precheck?.serviceId === service.id && meta.precheck.carrier === 'http'));
      return gated(rule?.id);
    }
    if (r.carrier === 'sql' && service.kind === 'sql') {
      validateQuery(r.sql);
      return auto();
    }
    if (r.carrier === 'ssh' && service.kind === 'ssh') {
      validateSshRequest(service, r);
      return service.access === 'read' ? auto() : gated();
    }
    if (r.carrier === 'cli' && service.kind === 'cli') {
      validateCliRequest(service, r);
      return service.access === 'read' ? auto() : gated();
    }
    if (r.carrier === 'git' && service.kind === 'git') {
      if (r.action === 'api_get') { checkedPath(r.path); return auto(); }
      if (r.action === 'open_mr' || r.action === 'update_mr') return result('AUTO', 'MR_EDIT');
      if (r.action === 'merge_mr') {
        if (isHubRepo(hubRepoIds, r.repo, repoAliases)) return gated();
        const rule = rules.find(a => a.kind === 'gitlab_mr_merge' && a.project === project &&
          matchesRepoIdentity(a.repo, r.repo, repoAliases));
        return gated(rule?.id);
      }
      if (r.action === 'push_files' && (r.changes.some(c => !isValidRepoPath(c.path)) ||
          new Set(r.changes.map(c => c.path)).size !== r.changes.length)) {
        return deny('INVALID_REPO_PATH');
      }
      return gated();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    return deny(/^[A-Z_]+$/.test(reason) ? reason : 'INVALID_REQUEST');
  }
  return deny('WRONG_SERVICE');
}
