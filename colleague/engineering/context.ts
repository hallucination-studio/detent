import { readFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ServiceSummary } from '../../executor/contracts.ts';

export const inject = ['systemPrompt'];

export function formatScopeContext(raw: string) {
  const { channel, permissionDomain, projectId, speakerId, audience, hub, services = [], repoSnapshots,
    repoSnapshotFailures, time, expiresAt, commitments } = JSON.parse(raw);
  return JSON.stringify({
    channel, permissionDomain, projectId, speakerId, audience,
    hub: hub && { revision: hub.revision, isBootstrap: hub.isBootstrap, path: hub.path },
    services: services.map(({ id, kind, level, description, canWrite }: ServiceSummary) =>
      ({ id, kind, level, description, canWrite })),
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
