import type { SessionOrchestrator } from './session-orchestrator.js';
import { SessionBusy } from './turn-runtime.js';
import type { PromotionController } from './promotion-controller.js';
import type { WatchEngine } from './watch-engine.js';
import type { NormalizedGitLabEvent } from '../types.js';

export class Watchdog {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private reconciling?: Promise<void>;
  private readonly wakes = new Set<Promise<void>>();
  constructor(private sessions: Pick<SessionOrchestrator, 'config' | 'repo' | 'wakeSession'>, private report: (error: unknown) => void,
    private mrs?: Pick<SessionOrchestrator, 'wakeSession'>,
    private watchEngine?: Pick<WatchEngine, 'reconcileDueWatches'>, private promotion?: PromotionController,
    private submitPush?: (event: NormalizedGitLabEvent, due: Date) => void) {}
  start() {
    const ms = this.sessions.config.watchdogIntervalMs;
    if (!ms || this.timer) return;
    const interval = Math.max(15000, ms);
    this.timer = setInterval(() => {
      this.running ??= this.recoverAndWake().catch(this.report).finally(() => { this.running = undefined; });
      if (this.watchEngine)
        this.reconciling ??= this.watchEngine.reconcileDueWatches(work => {
          this.wakes.add(work);
          void work.finally(() => this.wakes.delete(work)).catch(this.report);
        }).catch(this.report).finally(() => { this.reconciling = undefined; });
    }, Math.min(2 ** 31 - 1, interval + Math.floor(Math.random() * interval * 0.1)));
    this.timer.unref();
  }
  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([this.running, this.reconciling]);
    await Promise.all(this.wakes);
  }
  private reconcile() {
    return this.watchEngine ? this.watchEngine.reconcileDueWatches().catch(this.report) : Promise.resolve();
  }
  private async recoverAndWake() {
    const { repo } = this.sessions;
    await this.promotion?.scan().catch(this.report);
    if (this.submitPush) {
      try { for (const { event, due } of await repo.listDuePushes()) this.submitPush(event, due); }
      catch (error) { this.report(error); }
    }
    for (const reason of ['expired', 'inbox'] as const) {
      const candidates = reason === 'expired' ? await repo.listExpiredActiveSessions() : await repo.listSessionsWithPendingInbox();
      for (const s of candidates) {
        try {
          // Expired active leases always go through the bounded recovery path.
          const expired = s.lockExpiresAt && ['PLANNING', 'CODING'].includes(s.status);
          const worker = s.sessionKind === 'mr' ? this.mrs : this.sessions;
          await worker?.wakeSession(s, expired ? 'expired' : reason);
        } catch (error) {
          if (!(error instanceof SessionBusy)) this.report(error);
        }
      }
    }
  }
  async scan() {
    await Promise.all([this.recoverAndWake(), this.reconcile()]);
  }
}
