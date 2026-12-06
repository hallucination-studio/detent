import type { SessionOrchestrator } from './session-orchestrator.js';
import { SessionBusy } from './turn-runtime.js';
import type { WatchEngine } from './watch-engine.js';

export class Watchdog {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private reconciling?: Promise<void>;
  private readonly wakes = new Set<Promise<void>>();
  constructor(private sessions: Pick<SessionOrchestrator, 'config' | 'repo' | 'wakeSession'>, private report: (error: unknown) => void,
    private watchEngine?: Pick<WatchEngine, 'reconcileDueWatches'>) {}
  private recovering = new Map<string, Promise<void>>();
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
    await Promise.all([...this.wakes, ...this.recovering.values()]);
  }
  private reconcile() {
    return this.watchEngine ? this.watchEngine.reconcileDueWatches().catch(this.report) : Promise.resolve();
  }
  private async recoverAndWake() {
    const { repo } = this.sessions;
    const [expired, inbox] = await Promise.all([repo.listExpiredActiveSessions(), repo.listSessionsWithPendingInbox()]);
    for (const [candidates, reason] of [[expired, 'expired'], [inbox, 'inbox']] as const) {
      for (const session of candidates) {
        if (this.recovering.size >= 8) return;
        if (this.recovering.has(session.id)) continue;
        const work = this.sessions.wakeSession(session, reason).catch(error => {
          if (!(error instanceof SessionBusy)) this.report(error);
        }).finally(() => this.recovering.delete(session.id));
        this.recovering.set(session.id, work);
      }
    }
  }
  async scan() {
    await Promise.all([this.recoverAndWake(), this.reconcile()]);
    await Promise.all(this.recovering.values());
  }
}
