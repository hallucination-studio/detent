import { createHash } from 'node:crypto';
import { z } from 'zod';

const project = z.number().int().positive();
const sessionId = z.string().regex(/^[a-f0-9-]+$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const tagHash = z.string().regex(/^[a-f0-9]{64}$/);
const environment = z.enum(['dev', 'pre', 'prod']);
export const nextRolloutStation = { dev: 'pre', pre: 'prod', prod: null } as const;
const rollout = z.object({ project, root: sessionId, sha, tagHash, environment });
const envOps = z.object({ sessionId, environment });
const projectRole = z.discriminatedUnion('role', [
  z.object({ project, role: z.enum(['branch-sync', 'branch-promote']), scope: z.undefined().optional() }),
  z.object({ project, role: z.literal('mr-assist'), scope: z.string().regex(/^[1-9]\d*$/) }),
  z.object({ project, role: z.enum(['code-delivery', 'release', 'audit']), scope: tagHash }),
]);
type Key = string | null | undefined;
const projectNumber = (id: string) => /^[1-9]\d*$/.test(id) ? Number(id) : NaN;
export const sourceHash = (text: string) => createHash('sha256').update(text).digest('hex');

// Reserved prefixes also identify malformed stored keys, so consumers can fail closed.
export function sourceKeyKind(key: Key) {
  const [prefix, , kind] = key?.split('/') ?? [];
  if (prefix === 'env-ops') return 'env-ops';
  if (prefix === 'project') return kind === 'rollout' ? 'rollout' : 'project';
}
export function encodeRolloutSourceKey(input: z.input<typeof rollout>) {
  const { project, root, sha, tagHash, environment } = rollout.parse(input);
  return ['project', project, 'rollout', root, sha, tagHash, environment].join('/');
}
export function parseRolloutSourceKey(key: Key) {
  const parts = key?.split('/');
  if (parts?.length !== 7 || sourceKeyKind(key) !== 'rollout') return;
  const [, id, , root, sha, tagHash, environment] = parts;
  return rollout.safeParse({ project: projectNumber(id), root, sha, tagHash, environment }).data;
}
export function encodeEnvOpsSourceKey(input: z.input<typeof envOps>) {
  const { sessionId, environment } = envOps.parse(input);
  return ['env-ops', sessionId, environment].join('/');
}
export function parseEnvOpsSourceKey(key: Key) {
  const parts = key?.split('/');
  if (parts?.length !== 3 || parts[0] !== 'env-ops') return;
  return envOps.safeParse({ sessionId: parts[1], environment: parts[2] }).data;
}
export function encodeProjectRoleSourceKey(input: z.input<typeof projectRole>) {
  const { project, role, scope } = projectRole.parse(input);
  return ['project', project, role, ...(scope ? [scope] : [])].join('/');
}
export function parseProjectRoleSourceKey(key: Key) {
  const parts = key?.split('/');
  if (!parts || parts.length < 3 || parts.length > 4 || parts[0] !== 'project') return;
  const [, id, role, scope] = parts;
  return projectRole.safeParse({ project: projectNumber(id), role, ...(scope !== undefined && { scope }) }).data;
}

export function rolloutRootForNextStation(session: { id: string; sourceKey: Key },
  input: { environment?: unknown; project?: unknown; commit_sha?: unknown; tag?: unknown }) {
  if (!project.safeParse(input.project).success || !sha.safeParse(input.commit_sha).success ||
      typeof input.tag !== 'string' || !input.tag.trim()) return;
  if (input.environment === 'dev') {
    const source = parseProjectRoleSourceKey(session.sourceKey);
    if (!session.sourceKey || (source?.role === 'release' || source?.role === 'code-delivery') && source.project === input.project) return session.id;
  }
  const source = parseRolloutSourceKey(session.sourceKey);
  if (source && source.project === input.project && source.sha === input.commit_sha &&
      source.tagHash === sourceHash(input.tag) && source.environment !== 'prod' &&
      input.environment === nextRolloutStation[source.environment]) return source.root;
}
