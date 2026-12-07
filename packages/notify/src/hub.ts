import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { configuredSecrets, findHubUserByChannel, loadHubUsers, logError, redactGitUrl,
  type DetentInteractionExtension, type InteractionEvent, type InteractionResolution } from '@detent/core';
import type { ActionAck, DeliveryTarget, ExternalActorIds, InboundAction, NotifyAdapterFactory, NotifyChannelAdapter } from './adapters/types.js';
import { resolveNotifyCard, toNotifyCard, type NotifyCardIR } from './card-ir.js';
import { parseNotifyConfig, type NotifyCategory, type NotifyChannelConfig } from './config.js';
import { NotifyRouter } from './router.js';
import { MySqlNotifyDeliveryStore, type DeliveryRef, type NotifyDeliveryStore, type SavedDelivery } from './store.js';

type Context = Parameters<NonNullable<DetentInteractionExtension['onReady']>>[0];
export interface NotifyOptions {
  adapters?: Readonly<Record<string, NotifyAdapterFactory>>;
  store?: NotifyDeliveryStore;
}

async function forEachBounded<T>(items: readonly T[], work: (item: T) => Promise<void>) {
  const queue = items.values();
  await Promise.all(Array.from({ length: Math.min(items.length, 8) }, async () => {
    for (const item of queue) await work(item);
  }));
}

export class NotifyHub implements DetentInteractionExtension {
  private ctx!: Context;
  private store!: NotifyDeliveryStore;
  private baseSecrets: string[] = [];
  private secrets: string[] = [];
  private readonly running = new Map<string, { config: NotifyChannelConfig; adapter: NotifyChannelAdapter }>();
  private cachedConfig?: { hash: string; parsed: ReturnType<typeof parseNotifyConfig>; until: number };
  private refreshQueue = Promise.resolve();

  constructor(private readonly options: NotifyOptions = {}) {}

  async onReady(ctx: Context) {
    this.ctx = ctx;
    this.cachedConfig = undefined;
    this.store = this.options.store ?? new MySqlNotifyDeliveryStore(ctx.pool);
    this.baseSecrets = [...configuredSecrets(ctx.config), process.env.DINGTALK_CLIENT_SECRET?.trim() ?? ''].filter(Boolean);
    this.secrets = this.baseSecrets;
    await this.store.init();
    try {
      await this.refresh();
    } catch (error) {
      logError('notify-start', error, this.secrets);
    }
    let retrying: Promise<void> | undefined;
    const timer = setInterval(() => {
      retrying ??= this.retryResolved().catch(ctx.report).finally(() => { retrying = undefined; });
    }, 30000).unref();
    return async () => {
      clearInterval(timer);
      await retrying;
      await this.refreshQueue;
      const entries = [...this.running.values()];
      this.running.clear();
      await Promise.all(entries.map(entry => entry.adapter.stop?.()));
    };
  }

  private async readConfig(fresh = false) {
    if (!fresh && this.cachedConfig && Date.now() < this.cachedConfig.until) return this.cachedConfig.parsed;
    const { gitlab, config } = this.ctx;
    const raw = await gitlab.getRepositoryFile(config.gitlabHubProjectId, 'notify.json', config.gitlabHubDefaultBranch);
    const hash = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
    if (this.cachedConfig?.hash === hash) {
      this.cachedConfig.until = Date.now() + 5000;
      return this.cachedConfig.parsed;
    }
    const parsed = parseNotifyConfig(raw, config.secrets);
    this.cachedConfig = { hash, parsed, until: Date.now() + 5000 };
    const channelSecrets = Object.values(parsed.channels).flatMap(c => [c.client_secret, c.secret, c.webhook_url])
      .filter((v): v is string => typeof v === 'string' && !!v);
    this.secrets = [...new Set([...this.baseSecrets, ...channelSecrets])].sort((a, b) => b.length - a.length);
    return parsed;
  }

  private readUsers() {
    const { gitlab, config } = this.ctx;
    return loadHubUsers(gitlab, config.gitlabHubProjectId, config.gitlabHubDefaultBranch);
  }

  private refresh() {
    // Serialize reconciling live channel instances. Sends and callbacks run outside the queue.
    const result = this.refreshQueue.then(async () => {
      const config = await this.readConfig();
      const names = new Set([...this.running.keys(), ...Object.keys(config.channels)]);
      await forEachBounded([...names], async name => {
        const current = this.running.get(name);
        const next = Object.hasOwn(config.channels, name) ? config.channels[name] : undefined;
        if (isDeepStrictEqual(current?.config, next)) return;
        try {
          this.running.delete(name);
          await current?.adapter.stop?.();
          const factories = this.options.adapters;
          if (!next || !factories || !Object.hasOwn(factories, next.type)) return;
          const adapter = factories[next.type](next, {
            onAction: action => this.inbound(name, next, action.externalActorIds, action),
            whoami: ids => this.inbound(name, next, ids),
          });
          this.running.set(name, { config: next, adapter });
          try {
            await adapter.start?.();
          } catch (error) {
            this.running.delete(name);
            await adapter.stop?.();
            throw error;
          }
        } catch (error) {
          logError('notify-adapter', error, this.secrets, name);
        }
      });
      const adapters = new Map([...this.running].map(([name, entry]) => [name, entry.adapter]));
      return { config, adapters };
    });
    this.refreshQueue = result.then(() => {}, error => { logError('notify-refresh', error, this.secrets); });
    return result;
  }

  private async inbound(instance: string, original: NotifyChannelConfig, ids: ExternalActorIds, action?: InboundAction): Promise<ActionAck> {
    try {
      const [config, users] = await Promise.all([this.readConfig(true), this.readUsers()]);
      const current = this.running.get(instance);
      if (!current?.adapter.interactive || current.config !== original || !isDeepStrictEqual(original, config.channels[instance])) {
        return { ok: false, message: '此渠道已停用或配置已变更' };
      }
      const identities = Object.entries(ids).filter(([key, id]) => (key === 'user_id' || key === 'union_id') && typeof id === 'string' && !!id);
      const identity = identities.map(([key, id]) => key + '=' + redactGitUrl(id, this.secrets)).join('，');
      const found = findHubUserByChannel(users.directory, instance, contact => identities.some(([key, id]) =>
        typeof contact === 'string' ? contact === id : Object.hasOwn(contact, key) && contact[key] === id));
      if (!found.ok) {
        let message = '渠道身份未绑定活跃用户，请核对 users.json';
        if (users.invalid) message = 'Hub users.json 无效';
        else if (found.reason === 'duplicate_channel_identity') message = '渠道身份重复绑定，请联系管理员';
        return { ok: false, message: action ? message : [identity, message].filter(Boolean).join(' · ') };
      }
      const actorUsername = found.user.gitlab.username;
      if (!action) return { ok: true, message: identity + ' · 已绑定 @' + redactGitUrl(actorUsername, this.secrets) };
      const ref = { refKind: action.ticket.kind, refKey: action.ticket.refKey };
      const resolution = await this.store.resolution(ref);
      if (resolution) {
        await this.refreshResolved(ref, resolution);
        return { ok: false, message: '审批已处理，已刷新卡片。' };
      }
      const result = await this.ctx.dispatchInteraction({ ticket: action.ticket, action: action.action, comment: action.comment,
        source: instance, actorUsername });
      return { ...result, message: redactGitUrl(result.message, this.secrets) };
    } catch (error) {
      logError('notify-inbound', error, this.secrets);
      return { ok: false, message: '无法核验身份或完成操作，请在 GitLab 查看审批状态' };
    }
  }

  private async retryResolved() {
    const due = await this.store.dueRefreshes?.() ?? [];
    if (!due.length) return;
    const { adapters } = await this.refresh();
    await forEachBounded(due, async ref => {
      const resolution = await this.store.resolution(ref);
      if (resolution) await this.refreshResolved(ref, resolution, adapters, true);
    });
  }

  private async refreshResolved(ref: DeliveryRef, resolution: InteractionResolution, adapters?: ReadonlyMap<string, NotifyChannelAdapter>, dueOnly = false) {
    const active = await this.store.active(ref, dueOnly);
    const channels = adapters ?? (await this.refresh()).adapters;
    await forEachBounded(active, d => this.update(d, resolution, channels));
  }

  private async update(d: SavedDelivery, resolution: InteractionResolution, adapters: ReadonlyMap<string, NotifyChannelAdapter>) {
    try {
      const adapter = adapters.get(d.channelInstance);
      if (!adapter?.update || this.running.get(d.channelInstance)?.config.type !== d.channelType) throw Error('原渠道不可用');
      const card = resolveNotifyCard(d.card, resolution);
      await adapter.update(d, d, card);
      await this.store.updated(d, card);
    } catch (error) {
      logError('notify-update', error, this.secrets, d.channelInstance);
      await this.store.deferRefresh?.(d);
    }
  }

  async onEvent(event: InteractionEvent) {
    try {
      if (event.type === 'interaction.resolved') {
        const ref = { refKind: event.ticket.kind, refKey: event.refKey };
        const resolution = this.redact(event.resolution);
        await this.store.resolve(ref, resolution);
        const [{ adapters }, active, final] = await Promise.all([this.refresh(), this.store.active(ref), this.store.resolution(ref)]);
        await forEachBounded(active, d => this.update(d, final ?? resolution, adapters));
        return;
      }
      const { config, adapters } = await this.refresh();
      if (!adapters.size) return;
      const ir = toNotifyCard(event);
      const card = { ...this.redact(ir), ticket: ir.ticket };
      const ref: DeliveryRef = event.type === 'notification.published' ? { refKind: event.category, refKey: event.eventId }
        : { refKind: event.ticket.kind, refKey: event.refKey };
      if (event.type === 'interaction.opened' && await this.store.resolution(ref)) return;
      let category: NotifyCategory = 'approval';
      if (event.type === 'notification.published') category = event.category;
      else if (event.ticket.kind === 'ask_user') category = 'ask_user';
      const refs = event.spec.recipientRefs ?? [];
      const users = refs.length || config.routes[category]?.recipients?.length ? (await this.readUsers()).directory
        : { version: 1 as const, users: [], groups: {} };
      const targets = new NotifyRouter(config, adapters).resolve(category, event.projectPath, refs, users);
      if (!targets.length) return;
      const delivered = await this.store.deliveredIds(ref);
      // Several endpoints can share the same fallback. Send and save only once per destination.
      const sends = new Map<string, Promise<boolean>>();
      await forEachBounded(targets, async ({ fallback, ...primary }) => {
        const candidates = [primary, ...fallback].map(target => ({ target,
          key: createHash('sha256').update(JSON.stringify([ref.refKind, ref.refKey, target.channelInstance,
            target.channelType, target.kind, target.externalTarget])).digest('hex') }));
        if (candidates.some(({ key }) => delivered.has(key))) return;
        for (const { target, key } of candidates) {
          let sent = sends.get(key);
          if (!sent) {
            sent = this.deliver(key, ref, target, card, adapters);
            sends.set(key, sent);
          }
          if (await sent) return;
        }
      });
    } catch (error) {
      logError('notify-event', error, this.secrets);
    }
  }

  private redact<T extends NotifyCardIR | InteractionResolution>(value: T): T {
    return JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'string' ? redactGitUrl(item, this.secrets) : item));
  }

  private async deliver(id: string, ref: DeliveryRef, target: DeliveryTarget, card: NotifyCardIR, adapters: ReadonlyMap<string, NotifyChannelAdapter>) {
    const adapter = adapters.get(target.channelInstance)!;
    const outgoing = adapter.interactive ? card : { ...card, actions: [],
      plainText: [card.title, card.summary ?? card.body, card.primaryUrl?.href].filter(Boolean).join('\n') };
    let receipt;
    try {
      receipt = await adapter.send(target, outgoing, id);
    } catch (error) {
      logError('notify-send', error, this.secrets, target.channelInstance);
      return false;
    }
    // Once a platform accepted the message, a database failure must not trigger another send.
    try {
      const delivery = { ...ref, ...target, ...receipt, externalTarget: receipt.externalTarget ?? target.externalTarget,
        id, card: outgoing };
      const active = !!card.ticket && !!adapter.update;
      await this.store.save(delivery, active);
      if (active) {
        const final = await this.store.resolution(ref);
        if (final) await this.update(delivery, final, adapters);
      }
    } catch (error) {
      logError('notify-receipt', error, this.secrets, target.channelInstance);
    }
    return true;
  }
}
