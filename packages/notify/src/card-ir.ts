import type { InteractionAction, InteractionEvent, InteractionResolution, InteractionSpec } from '@detent/core';

export interface NotifyCardIR extends Omit<InteractionSpec, 'recipientRefs' | 'url' | 'actions'> {
  primaryUrl?: InteractionSpec['url'];
  ticket?: InteractionAction['ticket'];
  actions: NonNullable<InteractionSpec['actions']>;
  finalState?: InteractionResolution;
  plainText?: string;
}

export function toNotifyCard(event: Exclude<InteractionEvent, { type: 'interaction.resolved' }>): NotifyCardIR {
  const { recipientRefs: _refs, url, actions = [], ...content } = event.spec;
  if (event.type === 'notification.published') return { ...content, primaryUrl: url, actions: [] };
  return { ...content, ticket: { kind: event.ticket.kind, refKey: event.refKey }, primaryUrl: url, actions };
}

export function resolutionBanner(resolution: InteractionResolution) {
  const status = { approved: '已批准', rejected: '已拒绝', answered: '已回答', expired: '已失效' }[resolution.status];
  return [status, resolution.actorUsername, resolution.source, resolution.comment].filter(Boolean).join(' · ');
}

export function resolveNotifyCard(card: NotifyCardIR, resolution: InteractionResolution): NotifyCardIR {
  return { ...card, actions: [], finalState: resolution, ...(card.plainText ? {
    plainText: [card.plainText, resolutionBanner(resolution)].join('\n'),
  } : {}) };
}
