import { matchesBranchPattern, visible, type GatewayActionRequest, type GatewayCallMeta, type HubSnapshot,
  type Partition, type RatchetTier } from '../contracts.ts';
import { isValidRepoPath, refName } from '../connectors/git.ts';
import { checkedPath } from '../connectors/http.ts';
import { validateCliRequest } from '../exchange/cli.ts';
import { validateHttpRequest } from '../exchange/http.ts';
import { validateQuery } from '../exchange/sql.ts';
import { validateSshRequest } from '../exchange/ssh.ts';
import { isGovernanceFilePath, parseGovernance } from '../hub/loader.ts';
import type { ResolvedService, Service } from '../keyring/index.ts';

export type HubRepoIds = ReadonlySet<string | number> | readonly (string | number)[];
function repositoryKey(repo: string | number) {
  return String(repo).trim().toLowerCase().replace(/^0+(?=\d+$)/, '');
}
export function isHubRepo(ids: HubRepoIds | undefined, repo: string | number) {
  return !!ids && [...ids].some(id => repositoryKey(id) === repositoryKey(repo));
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

export function gitReadPath(path: string) {
  const decoded = checkedPath(path).toLowerCase();
  if (decoded.split('/').some(part => privateEndpoints.has(part))) throw Error('PATH_DENIED');
  return path;
}

export function isRead(request: GatewayActionRequest) {
  if (request.carrier === 'http') return request.method === 'GET' || request.method === 'HEAD';
  if (request.carrier === 'git') return request.action === 'api_get';
  if (request.carrier === 'sql') return true;
  return request.readOnly !== false && request.stdin === undefined &&
    (request.carrier !== 'cli' || !Object.keys(request.env ?? {}).length);
}

export function classifyRequest({ service, request: r, owner, hub, hubRepoIds, meta = {} }: {
  service: ResolvedService; request: GatewayActionRequest; owner: Partition; hub?: HubSnapshot;
  hubRepoIds?: HubRepoIds; meta?: GatewayCallMeta;
}): ClassificationResult {
  const repo = r.carrier === 'git' && 'repo' in r ? r.repo : undefined;
  const projects = hub?.governance.projects ?? {};
  const matches = Object.entries(projects).filter(([, p]) => p.repos.some(id => repositoryKey(id) === repositoryKey(repo ?? owner.projectId)));
  const project = matches[0]?.[0] ?? meta.project ?? String(repo ?? owner.projectId);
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
  if (matches.length > 1 || matches.length && meta.project && meta.project !== project)
    return deny('PROJECT_MISMATCH');
  if (serviceEnv && meta.environment && meta.environment !== serviceEnv) return deny('ENVIRONMENT_MISMATCH');
  if (hub && !hub.isBootstrap && environment && Object.hasOwn(projects, project) &&
      !Object.hasOwn(projects[project].environments, environment))
    return deny('UNKNOWN_ENVIRONMENT');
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
      validateQuery(r.sql, service.database, service.allowedSchemas);
      return auto();
    }
    if (r.carrier === 'ssh' && service.kind === 'ssh') {
      validateSshRequest(service, r);
      const cmd = r.command.trim();
      const unsafe = /[;&|><\x60$\r\n\0]|\b(?:system|exec|popen)\s*\(|--(?:exec|output|kubeconfig|server|context)\b/.test(r.command);
      if (isRead(r) && !unsafe && service.readCommandPrefixes.some(p => cmd === p || cmd.startsWith(p + ' ') || cmd.startsWith(p + '\t')))
        return auto();
      return r.readOnly === true ? deny('READ_ONLY_NOT_PERMITTED') : gated();
    }
    if (r.carrier === 'cli' && service.kind === 'cli') {
      const sub = validateCliRequest(service, r);
      const suspicious = /[;&|><\x60\r\n]|\$\(|^--(?:exec|command|apply|write|delete|force|output|output-file|output-dir|out|post-renderer|plugin|config|kubeconfig|server|token|endpoint-url|context)(?:=|$)|^-[a-zA-Z]*[cfo]/;
      if (isRead(r) && sub && service.readSubcommands.includes(sub) && !r.args.some(arg => suspicious.test(arg)))
        return auto();
      return r.readOnly === true ? deny('READ_ONLY_NOT_PERMITTED') : gated();
    }
    if (r.carrier === 'git' && service.kind === 'git') {
      if (r.action === 'api_get') { gitReadPath(r.path); return auto(); }
      if (r.action === 'open_mr' || r.action === 'update_mr') return result('AUTO', 'MR_EDIT');
      if (r.action === 'merge_mr') {
        if (isHubRepo(hubRepoIds, r.repo)) return gated();
        const rule = rules.find(a => a.kind === 'gitlab_mr_merge' && a.project === project && String(a.repo) === String(r.repo));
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
          if (isHubRepo(hubRepoIds, r.repo)) {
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
    if (r.carrier === 'sql') return deny('SQL_READ_ONLY');
    const reason = error instanceof Error ? error.message : '';
    return deny(/^[A-Z_]+$/.test(reason) ? reason : 'INVALID_REQUEST');
  }
  return deny('WRONG_SERVICE');
}
