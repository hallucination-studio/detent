import { randomUUID } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import type { HubGovernance, HubWakeupSpec } from '../executor/contracts.ts';
import type { ScheduleFireStore } from '../executor/relay/control-plane.ts';
import type { RelayStore } from '../executor/relay/store.ts';
import { digest } from '../executor/seal.ts';

type HubScheduleSpec = Extract<HubWakeupSpec, { kind: 'schedule' }>;

interface DueScheduleFire {
  readonly projectId: string;
  readonly schedule: HubScheduleSpec;
  readonly scheduledFor: string;
  readonly fireKey: string;
}

export interface SchedulerOptions {
  currentGovernance: () => HubGovernance;
  fireStore?: ScheduleFireStore;
  relay?: RelayStore;
  permissionDomain: string;
  channel?: string;
  acceptSchedule?: (schedule: HubScheduleSpec) => boolean;
  ownerId?: string;
  tickMs?: number;
  now?: () => Date;
  /**
   * Fail-closed outbound audience verification invoked before dispatching scheduled replies.
   * When omitted, `onTrigger` may still run internal-only tasks, while external deliveries must verify explicitly.
   */
  verifyOutbound?: (fire: DueScheduleFire) => Promise<boolean>;
  onTrigger?: (fire: DueScheduleFire) => Promise<string | void> | string | void;
}

export function findDueSlots(
  schedule: HubScheduleSpec,
  windowStart: Date,
  windowEnd: Date,
): string[] {
  if (!schedule.enabled) return [];
  const interval = CronExpressionParser.parse(schedule.cron, {
    currentDate: new Date(windowStart.getTime()),
    ...(schedule.timezone ? { tz: schedule.timezone } : {}),
  });
  const slots: string[] = [];
  for (let i = 0; i < 64; i++) {
    const next = interval.next().toDate();
    if (next.getTime() > windowEnd.getTime()) break;
    slots.push(next.toISOString());
  }
  return slots;
}

/**
 * Multi-replica cron scheduler powered by `cron-parser`.
 * Reads enabled schedule wakeups, claims each slot atomically via `ScheduleFireStore`
 * (or idempotent `RelayStore.enqueueWakeup` dedupKey), and dispatches wakeups without double-firing.
 */
export function startScheduler(options: SchedulerOptions) {
  const owner = options.ownerId ?? 'scheduler-' + randomUUID();
  const tickMs = options.tickMs ?? 30_000;
  const nowFn = options.now ?? (() => new Date());
  const channel = options.channel ?? 'schedule';
  const cursorScope = { permissionDomain: options.permissionDomain, channel };
  const cursorKey = `scheduler:${digest([options.permissionDomain, channel])}`;
  let lastCheck: Date | undefined;
  let active: Promise<number> | undefined;
  let stopped = false;

  async function resolveWindowStart(windowEnd: Date): Promise<Date> {
    if (lastCheck) return lastCheck;
    if (options.fireStore) {
      const persisted = await options.fireStore.getCursor(cursorKey, cursorScope).catch(err => {
        console.warn('SCHEDULER_CURSOR_READ_FAILED', err instanceof Error ? err.message : 'UNKNOWN');
        return undefined;
      });
      const parsed = persisted ? Date.parse(persisted) : Number.NaN;
      if (Number.isFinite(parsed) && parsed <= windowEnd.getTime()) return new Date(parsed);
    }
    return new Date(windowEnd.getTime() - tickMs);
  }

  async function tick(): Promise<number> {
    if (stopped) return 0;
    const windowEnd = nowFn();
    const windowStart = await resolveWindowStart(windowEnd);
    let fired = 0;
    let hadFailure = false;
    const governance = options.currentGovernance();
    for (const schedule of governance.wakeups) {
      if (schedule.kind !== 'schedule' || !schedule.enabled || options.acceptSchedule && !options.acceptSchedule(schedule)) continue;
      const projectId = schedule.project ?? 'hub';
      let slots: string[];
      try {
        slots = findDueSlots(schedule, windowStart, windowEnd);
      } catch (err) {
        console.warn('SCHEDULE_PARSE_FAILED', projectId, schedule.id, err instanceof Error ? err.message : 'UNKNOWN');
        continue;
      }
      for (const scheduledFor of slots) {
        const fallbackKey = digest(['schedule', options.permissionDomain, 'schedule', projectId, schedule.id, scheduledFor]);
        let fireKey = fallbackKey;
        if (options.fireStore) {
          const claim = await options.fireStore.claimFire({
            projectId,
            scheduleId: schedule.id,
            scheduledFor,
            owner,
            permissionDomain: options.permissionDomain,
            channel: 'schedule',
            nowIso: windowEnd.toISOString(),
          });
          if (!claim.claimed) continue;
          fireKey = claim.fireKey;
        }
        const fire: DueScheduleFire = { projectId, schedule, scheduledFor, fireKey };
        try {
          if (options.verifyOutbound) {
            const allowed = await options.verifyOutbound(fire);
            if (!allowed) {
              if (options.fireStore) {
                await options.fireStore.markFailed(fireKey, owner, 'AUDIENCE_DENIED', nowFn().toISOString());
              }
              continue;
            }
          }
          let caseId: string | undefined;
          if (options.onTrigger) {
            const result = await options.onTrigger(fire);
            if (typeof result === 'string') caseId = result;
          } else if (options.relay) {
            const c = await options.relay.ensureCase({
              permissionDomain: options.permissionDomain,
              originChannel: 'schedule',
              originProjectId: projectId,
              originTopic: `schedule/${schedule.id}/${fireKey.slice(0, 16)}`,
              threadScope: schedule.id,
              speakerId: 'system:scheduler',
              audience: schedule.audience,
              internal: false,
              sessionId: 'session-' + fireKey.slice(0, 32),
            });
            caseId = c.caseId;
            await options.relay.enqueueWakeup({
              caseId: c.caseId,
              kind: 'OVERDUE_POLL',
              dedupKey: 'schedule:' + fireKey,
              payload: {
                source: 'schedule', eventKind: 'schedule', projectId, summary: schedule.prompt,
                data: { scheduleId: schedule.id, scheduledFor },
              },
            });
          }
          if (options.fireStore) {
            await options.fireStore.markDispatched(fireKey, owner, caseId, nowFn().toISOString());
          }
          fired++;
        } catch (err) {
          hadFailure = true;
          const code = err instanceof Error ? err.message : 'SCHEDULE_TRIGGER_FAILED';
          console.warn('SCHEDULE_DISPATCH_FAILED', projectId, schedule.id, code);
          if (options.fireStore) {
            await options.fireStore.markFailed(fireKey, owner, code, nowFn().toISOString()).catch(e =>
              console.warn('SCHEDULE_MARK_FAILED_ERROR', fireKey, e instanceof Error ? e.message : 'UNKNOWN'));
          }
        }
      }
    }
    if (!hadFailure) {
      lastCheck = windowEnd;
      if (options.fireStore) {
        await options.fireStore.setCursor(cursorKey, windowEnd.toISOString(), cursorScope, windowEnd.toISOString()).catch(err =>
          console.warn('SCHEDULER_CURSOR_SAVE_FAILED', err instanceof Error ? err.message : 'UNKNOWN'));
      }
    } else if (!lastCheck) {
      lastCheck = windowStart;
    }
    return fired;
  }

  const timer = setInterval(() => {
    if (stopped) return;
    active ??= tick().catch(err => {
      console.warn('SCHEDULER_TICK_FAILED', err instanceof Error ? err.message : 'UNKNOWN');
      return 0;
    }).finally(() => { active = undefined; });
  }, tickMs).unref();

  return {
    tick,
    async close() {
      stopped = true;
      clearInterval(timer);
      await active;
    },
  };
}
