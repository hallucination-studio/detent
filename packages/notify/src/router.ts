import { matchGlob, resolveUserRefs, type HubUsersDirectory } from '@detent/core';
import type { DeliveryTarget, NotifyChannelAdapter } from './adapters/types.js';
import type { NotifyCategory, NotifyConfig } from './config.js';

interface RoutedTarget extends DeliveryTarget {
  fallback: DeliveryTarget[];
}

export class NotifyRouter {
  constructor(private readonly config: NotifyConfig, private readonly adapters: ReadonlyMap<string, NotifyChannelAdapter>) {}

  resolve(category: NotifyCategory, projectPath: string | undefined, recipientRefs: readonly string[],
    directory: HubUsersDirectory): RoutedTarget[] {
    const { config, adapters } = this;
    const route = config.routes[category] ?? {};
    const interactive = category !== 'notification' && category !== 'alert';
    const fallback = route.fallback ?? [];
    const channels = route.channels ?? Object.keys(config.channels).filter(name => !fallback.includes(name));
    const targets: RoutedTarget[] = [];

    function add(destinations: Map<string, DeliveryTarget[]>, preference?: string[]) {
      const available = [...new Set(preference ?? channels)].filter(name => destinations.has(name));
      if (interactive) available.sort((a, b) => Number(adapters.get(b)?.interactive) - Number(adapters.get(a)?.interactive));
      // Personal preferences and interactions select one channel. Broadcasts fan out.
      const primary = interactive || preference ? available.slice(0, 1) : available;
      const fallbackSet = new Set(fallback.filter(name => destinations.has(name)));
      const secondary = [...new Set([...(preference ? available.slice(1) : []), ...fallbackSet])]
        .filter(name => !primary.includes(name));
      if (!primary.length && secondary.length) primary.push(secondary.shift()!);
      const alternatives = secondary.flatMap(name => destinations.get(name)!);
      for (const name of primary) {
        for (const target of destinations.get(name)!) targets.push({ ...target, fallback: alternatives });
      }
    }

    const users = resolveUserRefs(directory, [...recipientRefs, ...(route.recipients ?? [])]).users;
    for (const user of users) {
      const destinations = new Map<string, DeliveryTarget[]>();
      for (const [instance, contacts] of Object.entries(user.channels ?? {})) {
        if (!adapters.has(instance)) continue;
        const addresses = (Array.isArray(contacts) ? contacts : [contacts]).map(contact =>
          typeof contact === 'string' ? contact : contact.user_id);
        const dm = [...new Set(addresses)].filter((id): id is string => typeof id === 'string' && !!id)
          .map(externalTarget => ({ kind: 'dm' as const, channelInstance: instance, channelType: config.channels[instance].type,
            recipientUserId: user.id, externalTarget }));
        if (dm.length) destinations.set(instance, dm);
      }
      add(destinations, user.notify_preferences?.[category] ?? user.notify_preferences?.default);
    }

    const project = projectPath && Object.entries(config.projects).find(([pattern]) => matchGlob(pattern, projectPath));
    const groups = project ? project[1] : config.default_groups;
    const selected = interactive ? (route.cc_groups === true ? groups : route.cc_groups || []) : groups;
    for (const group of new Set(selected)) {
      const destinations = new Map<string, DeliveryTarget[]>();
      for (const [instance, externalTarget] of Object.entries(Object.hasOwn(config.groups, group) ? config.groups[group] : {})) {
        if (adapters.has(instance)) destinations.set(instance, [{ kind: 'group', channelInstance: instance,
          channelType: config.channels[instance].type, externalTarget }]);
      }
      add(destinations);
    }
    return targets;
  }
}
