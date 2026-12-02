import type { InteractionAction, InteractionEvent, InteractionResolution, InteractionSpec } from '@detent/core';

export interface NotifyCardIR extends Omit<InteractionSpec, 'recipientRefs' | 'url' | 'actions'> {
  primaryUrl?: InteractionSpec['url'];
  ticket?: InteractionAction['ticket'];
  actions: NonNullable<InteractionSpec['actions']>;
  finalState?: InteractionResolution;
  plainText?: string;
}

export function toNotifyCard(event: Exclude<InteractionEvent, { type: 'interaction.resolved' }>,
  allowProdProxyMerge: boolean | undefined, gitlabBaseUrl: string): NotifyCardIR {
  const { recipientRefs: _refs, url, actions = [], ...content } = event.spec;
  if (event.type === 'notification.published') return { ...content, primaryUrl: url, actions: [] };
  const ticket = event.ticket;
  const mr = 'mrIid' in ticket;
  const primaryUrl = url ?? (mr ? { label: '前往 GitLab MR',
    href: gitlabBaseUrl.replace(/\/$/, '') + '/' + ticket.projectPath + '/-/merge_requests/' + ticket.mrIid } : undefined);
  return { ...content, ticket: { kind: ticket.kind, refKey: event.refKey }, primaryUrl,
    actions: mr && ticket.isProd && allowProdProxyMerge === false ? actions.filter(a => a.action !== 'merge') : actions };
}

export function resolutionBanner(resolution: InteractionResolution) {
  const status = { approved: '已批准', rejected: '已拒绝', answered: '已回答', merged: '已合并',
    waived: '已豁免', expired: '已失效', superseded: '已被替代' }[resolution.status];
  return [status, resolution.actorUsername, resolution.source, resolution.comment].filter(Boolean).join(' · ');
}

export function resolveNotifyCard(card: NotifyCardIR, resolution: InteractionResolution): NotifyCardIR {
  return { ...card, actions: [], finalState: resolution, ...(card.plainText ? {
    plainText: [card.plainText, resolutionBanner(resolution)].join('\n'),
  } : {}) };
}
