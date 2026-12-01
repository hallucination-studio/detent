import { isValidUserRef, resolveSecretRef, type HubCapabilityEntry, type HubUsersDocument } from '@detent/core';
import { z } from 'zod';
import { resolveEnvironmentOwners, type DeliveryConfig } from './config.js';
import type { JumpServerAuth } from './jumpserver/client.js';

const tier = z.enum(['standard', 'prod']).default('prod');
const userRef = z.string().refine(isValidUserRef);
const owner = z.union([userRef, z.array(userRef).nonempty()]).transform(value => [value].flat());
export const releaseSettings = z.object({ approver_tier: tier, block_failed_pipeline: z.boolean().optional() });
const settings = z.object({
  base_url: z.string().trim().url().refine(raw => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !/[?#]/.test(raw);
  }),
  auth: z.union([z.object({ access_key_id: z.string().min(1), access_key_secret: z.string().min(1) }).strict(),
    z.object({ token: z.string().min(1) }).strict()]),
  default_account: z.string().trim().optional(),
  org_id: z.string().trim().min(1).optional(),
  koko_host: z.string().trim().min(1).optional(),
  koko_port: z.number().int().min(1).max(65535).optional(),
  koko_host_key: z.string().trim().min(1).optional(),
  blocked_commands: z.array(z.string().trim().min(1)).optional(),
  blocked_assets: z.array(z.string().trim().min(1)).optional(),
  environments: z.record(z.string().trim().min(1).max(64), z.object({
    match: z.array(z.string().trim().min(1)).nonempty(), approver_tier: tier, owner: owner.optional(),
  })).optional(),
  block_failed_pipeline: z.boolean().optional(),
});

export function resolveJumpServerSettings(entry: HubCapabilityEntry, vault: Record<string, string>, fallback: DeliveryConfig,
  { users, botUsername, skipOwnerValidation }: { users?: HubUsersDocument; botUsername?: string; skipOwnerValidation?: boolean } = {}):
  { config: DeliveryConfig; defaultAccount?: string } | { setupHint: string } {
  if (entry.enabled === false) return { setupHint: 'Hub capabilities.json 已禁用此能力' };
  if (!entry.base_url) return { setupHint: '请在 Hub 仓库 capabilities.json 配置 jumpserver.base_url' };
  if (!skipOwnerValidation && users?.invalid) return { setupHint: users.error ?? '请检查 Hub 仓库 users.json 配置' };
  const parsed = settings.safeParse(entry);
  if (!parsed.success) {
    const ownerIssue = parsed.error.issues.find(issue => issue.path[0] === 'environments' && issue.path[2] === 'owner');
    if (ownerIssue) return { setupHint: '环境 ' + String(ownerIssue.path[1]) + ' 的 owner 必须使用 Hub users.json 引用（user:<id>、group:<id>、role:<role>）或 bot' };
    return { setupHint: '请检查 Hub capabilities.json 中的 jumpserver 配置' };
  }
  const hub = parsed.data;
  let environments: DeliveryConfig['environments'];
  if (!skipOwnerValidation) {
    const rawEnvironments = hub.environments && Object.fromEntries(Object.entries(hub.environments).map(([name, env]) =>
      [name, { match: env.match, approverTier: env.approver_tier, ownerRefs: env.owner }]));
    const resolved = resolveEnvironmentOwners(rawEnvironments, users?.directory ?? { version: 1, users: [], groups: {} }, botUsername);
    if ('setupHint' in resolved) return resolved;
    environments = resolved.environments;
  }
  const missing = new Set<string>();
  function resolve(value: string) {
    const result = resolveSecretRef(value, vault);
    if (result.ok) return result.value;
    missing.add(result.missing);
    return '';
  }
  const auth: JumpServerAuth = 'token' in hub.auth ? { kind: 'bearer', token: resolve(hub.auth.token) }
    : { kind: 'signature', accessKeyId: resolve(hub.auth.access_key_id), accessKeySecret: resolve(hub.auth.access_key_secret) };
  if (missing.size) return { setupHint: '服务端缺少密钥 ' + [...missing].join('、') };

  const config: DeliveryConfig = { ...fallback, jumpserverBaseUrl: hub.base_url, jumpserverOrgId: hub.org_id,
    jumpserverReadonlyAuth: auth, jumpserverJobAuth: auth, jumpserverReadonlyAccount: undefined,
    kokoHost: hub.koko_host ?? fallback.kokoHost, kokoPort: hub.koko_port ?? fallback.kokoPort,
    kokoHostKey: hub.koko_host_key ?? fallback.kokoHostKey, blockedCommands: hub.blocked_commands ?? fallback.blockedCommands,
    environments,
    blockedAssets: hub.blocked_assets ?? fallback.blockedAssets, blockFailedPipeline: hub.block_failed_pipeline ?? fallback.blockFailedPipeline };
  return { config, defaultAccount: hub.default_account || undefined };
}
