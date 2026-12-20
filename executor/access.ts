import { classification, visible, type Classification } from './connectors/types.ts';
import { digest } from './seal.ts';

export type AccessDecision = 'allow' | 'deny' | 'unknown';

export interface PrincipalIdentity {
  readonly channel: string;
  readonly permissionDomain: string;
  readonly speakerId: string;
  readonly authenticated: boolean;
  readonly currentAuthValid: boolean;
  readonly executionRole?: string;
}

export interface ResourceDescriptor {
  readonly resourceId: string;
  readonly permissionDomain: string;
  readonly classification: Classification;
  readonly projectId?: string | number;
  readonly audiencePolicyId?: string;
  readonly allowedRoles?: readonly string[];
  readonly destinationAllowed?: boolean;
  readonly boundSessionIds?: readonly string[];
}

export interface SessionScope {
  readonly sessionId: string;
  readonly permissionDomain: string;
  readonly audience: Classification;
  readonly audiencePolicyId?: string;
  readonly executionRole?: string;
  readonly authorityRevision: number;
  readonly allowsPersistentExternalHistory?: boolean;
}

export interface InvocationContext {
  readonly principal: PrincipalIdentity;
  readonly origin: {
    readonly channel: string;
    readonly projectId: number | string;
    readonly topic: string;
    readonly threadScope: string;
    readonly internal: boolean;
  };
  readonly authorityRevision: number;
  readonly executionRole: string;
  readonly epoch: number;
}

export interface AudiencePolicyNode {
  readonly id: string;
  readonly level: Classification;
  readonly maxClassification?: Classification;
  readonly includes?: readonly string[];
  readonly allowedProjects?: readonly string[];
  readonly allowsPersistentExternalHistory?: boolean;
  readonly destination?: string;
}

export interface AccessResolverHooks {
  readonly canReadExternal?: (principal: PrincipalIdentity, resource: ResourceDescriptor) => Promise<AccessDecision> | AccessDecision;
  readonly audienceHierarchy?: readonly AudiencePolicyNode[];
}

function stricterClassification(a: Classification, b: Classification): Classification {
  const rank = (c: Classification) => classification.options.indexOf(c);
  return rank(a) <= rank(b) ? a : b;
}

export function hubAudienceNodes(
  audiences: readonly AudiencePolicyNode[],
): AudiencePolicyNode[] {
  return audiences.map(a => ({
    id: a.id,
    level: a.level,
    ...(a.maxClassification !== undefined && { maxClassification: a.maxClassification }),
    ...(a.includes !== undefined && { includes: [...a.includes] }),
    ...(a.allowedProjects !== undefined && { allowedProjects: [...a.allowedProjects] }),
    ...(a.allowsPersistentExternalHistory !== undefined && { allowsPersistentExternalHistory: a.allowsPersistentExternalHistory }),
    ...(a.destination !== undefined && { destination: a.destination }),
  }));
}

/**
 * Computes the shared Session key separate from the 6-dim personal experience partition
 * and the 8-dim workspace/lease partition.
 */
export function sharedSessionKey(input: {
  securityDomainId: string;
  taskId: string;
  audiencePolicyId: string;
  visibilityConstraints: readonly string[];
  executionRole: string;
  authorityRevision: number;
}): string {
  return digest([
    input.securityDomainId,
    input.taskId,
    input.audiencePolicyId,
    [...new Set(input.visibilityConstraints)].sort(),
    input.executionRole,
    input.authorityRevision,
  ]);
}

function audienceIncludes(
  nodes: readonly AudiencePolicyNode[] | undefined,
  fromId: string,
  toId: string,
): boolean {
  if (fromId === toId) return true;
  if (!nodes?.length) return false;
  const byId = new Map(nodes.map(n => [n.id, n]));
  const visited = new Set<string>();
  const stack = [toId];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === fromId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = byId.get(cur);
    for (const child of node?.includes ?? []) stack.push(child);
  }
  return false;
}

/**
 * Evaluates the 7-predicate read authorization formula:
 *   AllowRead(P, R, S) = Auth(P) ∧ CurAuth(P) ∧ Bind(R, S) ∧ CanRead(P, R)
 *                        ∧ CanFlow(R, S.audience) ∧ Role(S.role, R) ∧ Dest(R, S)
 *
 * Returns 'allow' | 'deny' | 'unknown' (for sensitive data callers treat 'unknown' as deny).
 */
export class AccessResolver {
  private readonly audiences: Map<string, AudiencePolicyNode>;

  constructor(private readonly hooks: AccessResolverHooks = {}) {
    this.audiences = new Map((hooks.audienceHierarchy ?? []).map(n => [n.id, n]));
  }

  audiencePolicy(policyId?: string): AudiencePolicyNode | undefined {
    return policyId ? this.audiences.get(policyId) : undefined;
  }

  effectiveCeiling(session: SessionScope): Classification | undefined {
    if (!session.audiencePolicyId) return session.audience;
    if (!this.audiences.size) return session.audience;
    const node = this.audiences.get(session.audiencePolicyId);
    if (!node) return undefined;
    let ceiling = stricterClassification(session.audience, node.level);
    if (node.maxClassification) ceiling = stricterClassification(ceiling, node.maxClassification);
    return ceiling;
  }

  canFlow(resource: ResourceDescriptor, session: SessionScope): AccessDecision {
    if (resource.permissionDomain !== session.permissionDomain) return 'deny';
    const ceiling = this.effectiveCeiling(session);
    if (!ceiling) return 'deny';
    if (!visible(resource.classification, ceiling)) return 'deny';
    const policy = session.audiencePolicyId ? this.audiences.get(session.audiencePolicyId) : undefined;
    if (policy?.allowedProjects?.length && resource.projectId !== undefined &&
        !policy.allowedProjects.includes(String(resource.projectId))) {
      return 'deny';
    }
    if (resource.audiencePolicyId) {
      if (!session.audiencePolicyId || !this.hooks.audienceHierarchy?.length) return 'deny';
      if (!audienceIncludes(this.hooks.audienceHierarchy, resource.audiencePolicyId, session.audiencePolicyId)) {
        return 'deny';
      }
    }
    return 'allow';
  }

  async canRead(principal: PrincipalIdentity, resource: ResourceDescriptor, session: SessionScope): Promise<AccessDecision> {
    // 1. Auth(P) & 2. CurAuth(P)
    if (!principal.authenticated || !principal.currentAuthValid) return 'deny';
    if (principal.permissionDomain !== session.permissionDomain || resource.permissionDomain !== session.permissionDomain) {
      return 'deny';
    }
    // 3. Bind(R, S)
    if (resource.boundSessionIds && !resource.boundSessionIds.includes(session.sessionId)) {
      return 'deny';
    }
    // 5. CanFlow(R, S.audience)
    const flow = this.canFlow(resource, session);
    if (flow !== 'allow') return flow;
    // 6. Role(S.role, R)
    if (resource.allowedRoles?.length) {
      const role = session.executionRole ?? principal.executionRole;
      if (!role || !resource.allowedRoles.includes(role)) return 'deny';
    }
    // 7. Dest(R, S)
    if (resource.destinationAllowed === false) return 'deny';
    const policy = session.audiencePolicyId ? this.audiences.get(session.audiencePolicyId) : undefined;
    const persistentAllowed = policy?.allowsPersistentExternalHistory !== false &&
      session.allowsPersistentExternalHistory !== false;
    if (!persistentAllowed && resource.classification === 'restricted') {
      return 'deny';
    }
    // 4. CanRead(P, R)
    if (!this.hooks.canReadExternal) return 'unknown';
    return await this.hooks.canReadExternal(principal, resource);
  }

  /** Helper collapsing 'unknown' to false for sensitive data paths. */
  async allowRead(principal: PrincipalIdentity, resource: ResourceDescriptor, session: SessionScope): Promise<boolean> {
    return (await this.canRead(principal, resource, session)) === 'allow';
  }
}
