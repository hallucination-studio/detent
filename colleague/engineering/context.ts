import { readFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ServiceSummary } from '../../executor/contracts.ts';

export const inject = ['systemPrompt'];

const serviceFields = ['id', 'kind', 'level', 'description', 'canWrite', 'environment', 'origin', 'host',
  'database', 'dialect', 'allowedSchemas', 'provider', 'apiPathPrefix', 'workBranchPrefixes', 'protectedBranches', 'readCommandPrefixes',
  'readPathPrefixes', 'readCommands', 'readSubcommands', 'allowedSubcommands', 'globalBooleanFlags', 'globalValueFlags'] as const satisfies readonly (keyof ServiceSummary)[];

export function publicServiceSummary(service: ServiceSummary) {
  return Object.fromEntries(serviceFields.filter(key => service[key] !== undefined).map(key => [key, service[key]]));
}

export function formatScopeContext(raw: string) {
  const { channel, permissionDomain, projectId, speakerId, audience, lab, hub, services = [], repoSnapshots,
    repoSnapshotFailures, time, expiresAt, commitments } = JSON.parse(raw);
  return JSON.stringify({
    channel, permissionDomain, projectId, speakerId, audience,
    ...(lab !== undefined && { lab }),
    hub: hub && { revision: hub.revision, isBootstrap: hub.isBootstrap, path: hub.path,
      ...(hub.files !== undefined && { files: hub.files }),
      ...(hub.projects !== undefined && { projects: hub.projects }) },
    services: services.map(publicServiceSummary),
    repoSnapshots, repoSnapshotFailures, time, expiresAt, commitments,
  });
}

export function apply(ctx: Context) {
  ctx.systemPrompt.context({
    name: 'colleague-scope', order: 10, required: true, interpolate: false,
    text: () => {
      const file = process.env.DETENT_CONTEXT_FILE;
      if (!file) return '当前身份和可见服务未知。';
      return '当前身份、只读快照和可见服务\n' + formatScopeContext(readFileSync(file, 'utf8'));
    },
  });
}
