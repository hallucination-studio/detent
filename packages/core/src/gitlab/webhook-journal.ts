import { createHash, randomUUID } from 'node:crypto';
import type { DetentRepository } from '../db/repository.js';
import type { NormalizedGitLabEvent } from '../types.js';

function webhookLane(event: NormalizedGitLabEvent, hub: number) {
  const resource = event.issue?.iid ?? event.mr?.iid ?? event.ref ?? event.eventId;
  // A steering note or interrupt must reach a running turn while its opening event holds the Issue lane.
  const concurrent = event.project.id === hub && ['note', 'emoji', 'issue'].includes(event.kind);
  const key = concurrent ? event.eventId : [event.project.id, event.kind, resource].join('/');
  const control = concurrent && (event.kind !== 'issue' || !['open','reopen'].includes(event.action ?? ''));
  return (control ? 'control/' : '') + createHash('sha256').update(key).digest('hex');
}

export class WebhookJournal {
  private readonly workers = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly controllers = new Set<AbortController>();
  private closed = false;
  private saturated = false;
  private rescan?: Promise<void>;
  private recovery?: NodeJS.Timeout;
  async startRecovery(interval: number) {
    await this.scan();
    this.recovery = setInterval(() => { void this.scan().catch(this.report); }, Math.max(15000, interval)).unref();
  }
  constructor(private repo: DetentRepository, private hub: number,
    private dispatch: (batch: NormalizedGitLabEvent[], signal: AbortSignal) => Promise<void>,
    private report: (error: unknown) => void, private pushDebounceMs = 4000) {}

  async receive(event: NormalizedGitLabEvent) {
    const extensionKey = event.extensionRoute;
    const key = extensionKey ? createHash('sha256').update('extension/' + extensionKey).digest('hex') : webhookLane(event, this.hub);
    const delay = event.project.id && event.project.id !== this.hub && event.kind === 'push' ? this.pushDebounceMs : 0;
    await this.repo.receiveWebhook(event, key, delay);
    if (this.closed || this.timers.has(key)) return;
    if (!delay) this.start(key);
    else this.timers.set(key, setTimeout(() => { this.timers.delete(key); this.start(key); }, delay + 10).unref());
  }
  scan() {
    this.rescan ??= this.repo.listDueWebhookKeys().then(keys => { for (const key of keys) this.start(key); })
      .finally(() => { this.rescan = undefined; });
    return this.rescan;
  }
  private start(key: string) {
    if (this.closed || this.workers.has(key)) return;
    if (this.workers.size >= (key.startsWith('control/') ? 32 : 24)) {
      this.saturated = true;
      return;
    }
    const task = this.run(key).catch(this.report).finally(() => {
      this.workers.delete(key);
      if (!this.closed && this.saturated) {
        this.saturated = false;
        void this.scan().catch(this.report);
      }
    });
    this.workers.set(key, task);
  }
  private async run(key: string) {
    while (!this.closed) {
      const owner = randomUUID();
      const batch = await this.repo.claimWebhooks(key, owner);
      if (!batch.length) return;
      const controller = new AbortController();
      this.controllers.add(controller);
      if (this.closed) controller.abort();
      let renewal: Promise<void> | undefined;
      const timer = setInterval(() => {
        if (controller.signal.aborted) return;
        renewal ??= this.repo.renewWebhooks(owner).then(ok => {
          if (!ok) controller.abort(Error('Webhook lease lost'));
        }).catch(error => controller.abort(error)).finally(() => { renewal = undefined; });
      }, 15000).unref();
      try {
        await this.dispatch(batch, controller.signal);
        controller.signal.throwIfAborted();
        await this.repo.finishWebhooks(owner, true);
      } catch (error) {
        await this.repo.finishWebhooks(owner, false);
        throw error;
      } finally { this.controllers.delete(controller); clearInterval(timer); await renewal; }
    }
  }
  async drain() {
    do {
      while (this.timers.size) await new Promise(resolve => setTimeout(resolve, 25));
      await Promise.all([...this.workers.values(), this.rescan]);
    } while (this.timers.size || this.workers.size || this.rescan);
  }
  async stop() {
    this.closed = true;
    clearInterval(this.recovery);
    for (const controller of this.controllers) controller.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(this.workers.values()), new Promise<void>(resolve => {
        timeout = setTimeout(resolve, 5000);
      })]);
    } finally { clearTimeout(timeout); }
  }
}
