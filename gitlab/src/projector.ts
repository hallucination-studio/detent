import { z } from 'zod';
import type { AggregateReceipt } from '../../clearinghouse/src/index.js';
import { classificationSchema, enforceInfoFlow, type Classification } from '../../effects/src/index.js';
import type { ProgressMilestone } from '../../runtime/src/index.js';
import { renderReceiptCard } from '../../verification/src/index.js';
import { overviewMarker, type CoarseLabel, type GitLabClient } from './client.js';

export function redactOutbound(text: string, extraSecrets: readonly string[] = []) {
  for (const secret of extraSecrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text
    .replace(/\b(?:glpat-|sk-)[\w.-]+|Bearer\s+[^\s,;"']+|BOT_TURN_TOKEN(?:["']?\s*[:=]\s*["']?[^\s"']+)?/gi, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?|\b(?:0x)?[a-f0-9]{32,}\b/gi, '[redacted]')
    .replace(/([?&][\w.-]*(?:token|credential|signature|password|key|secret|auth)[\w.-]*=)[^&#\s"'\\<>)]*/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3}){2,3}\b/g, '[private]')
    .replace(/\/(?:private\/var\/folders\/|(?:private\/)?tmp\/detent-|Users\/|home\/)[^\s"'<>)]*/g, '[workspace]')
    .replace(/(^|\n)(\s*)\/(?=\w)/g, '$1$2&#47;'); // Disable GitLab quick actions.
}

export interface IssueContext { projectId: number; issueIid: number }
const unitKinds = ['conversation', 'delivery'] as const;
const projectionSources = ['turn', 'verification', 'approval', 'execution', 'receipt'] as const;
export type UnitKind = typeof unitKinds[number];
export type ProjectionSource = typeof projectionSources[number];
export interface DeliveryUnitView {
  unitId: string;
  unitKind?: UnitKind;
  source?: ProjectionSource;
  title: string;
  status: 'working' | 'waiting_approval' | 'deploying' | 'done' | 'blocked';
  impactSummary: string;
  ownerLabel?: string;
  classification: Classification;
  discussionUrl?: string;
  progressStage?: string;
  updatedAt: string;
}
export function resolveUnitKind(unit: Pick<DeliveryUnitView, 'unitId' | 'unitKind'>): UnitKind {
  return unit.unitKind ?? (unit.unitId.startsWith('chat-') ? 'conversation' : 'delivery');
}
function isAuthoritativeDelivery(unit?: DeliveryUnitView, checkpoint?: number) {
  return (checkpoint ?? 0) > 0 || !!unit &&
    (resolveUnitKind(unit) === 'delivery' || (unit.source !== undefined && unit.source !== 'turn'));
}
function isConversationTurn(unit: Pick<DeliveryUnitView, 'unitId' | 'unitKind' | 'source'>) {
  return resolveUnitKind(unit) === 'conversation' || unit.source === 'turn';
}
export type NotificationCategory = 'accepted' | 'decision' | 'exception' | 'completed';
type Reason = 'decision' | 'exception' | 'high_risk' | 'cross_team';
type Status = DeliveryUnitView['status'];
const statusText = { working: '处理中', waiting_approval: '待批准', deploying: '执行中', done: '已完成', blocked: '受阻' };
const labels: Record<Status, CoarseLabel> = {
  working: 'bot::working', waiting_approval: 'bot::waiting-approval', deploying: 'bot::deploying',
  done: 'bot::done', blocked: 'bot::blocked',
};
const priority: Status[] = ['blocked', 'waiting_approval', 'deploying', 'working', 'done'];
const placeholder = '[高密级单元 · 详情留在受限来源仓]';
const placeholderRow = '| ' + placeholder + ' | — | — | — | — |';
const keyOf = (ctx: IssueContext) => ctx.projectId + '/' + ctx.issueIid;
function visible(unit: DeliveryUnitView, audience: Classification) {
  try {
    enforceInfoFlow({ dataClassification: unit.classification, destinationMaxClassification: audience,
      issueAudienceMaxClassification: audience });
    return true;
  } catch { return false; }
}
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/@/g, '&#64;').replace(/\|/g, '&#124;').replace(/[\r\n]+/g, ' ').replace(/([[\]`])/g, '\\$1');

interface Projection {
  units: Map<string, DeliveryUnitView>;
  audit: Map<string, string>;
  threads: Map<string, { id: string; url: string }>;
  emitted: Map<string, Set<NotificationCategory>>;
  checkpoints: Map<string, number>;
  lastWrite: number;
  noteId?: number;
  noteLoaded?: boolean;
  latestBody?: string;
  unpublished: Set<string>;
  externalHidden: number;
  lastLocalHidden: number;
  timer?: NodeJS.Timeout;
}
type ProjectionClient = Pick<GitLabClient, 'resolveIssueAudience' | 'getBotOverviewNote' | 'upsertBotOverviewNote' | 'setCoarseStateLabel' |
  'createDiscussion' | 'findBotDiscussion' | 'replyDiscussion' | 'resolveDiscussion'>;
interface Options {
  refreshBeforeWrite?: boolean;
  serializeIssue?: <T>(ctx: IssueContext, work: () => Promise<T>) => Promise<T>;
  throttleMs?: number;
  extraSecrets?: readonly string[];
  notify?: (ctx: IssueContext, unitId: string, category: NotificationCategory, body: string) => Promise<void>;
  onError?: (error: unknown) => void;
}

// This is a cache of the visible presentation only. Never use note data as authorization or delivery evidence.
const snapshot = z.object({
  unit: z.object({
    unitId: z.string(), title: z.string(), classification: classificationSchema, impactSummary: z.string(),
    unitKind: z.enum(unitKinds).optional(), source: z.enum(projectionSources).optional(),
    updatedAt: z.string(), status: z.enum(priority), discussionUrl: z.string().optional(),
    progressStage: z.string().optional(), ownerLabel: z.string().optional(),
  }),
  thread: z.object({ noteId: z.int().positive(), url: z.string().regex(/^#note_\d+$/) }).optional(),
  emitted: z.array(z.enum(['accepted', 'decision', 'exception', 'completed'])),
  sequence: z.int().positive().optional(),
});

async function restore(view: Projection, body: string, ctx: IssueContext, client: ProjectionClient) {
  const remoteHidden = body.split('\n').filter(line => line === placeholderRow).length;
  view.externalHidden = Math.max(0, remoteHidden - view.lastLocalHidden);
  for (const match of body.matchAll(/<!-- detent:unit (.+) -->\n[^\n]*\n([\s\S]*?)\n<!-- detent:end -->/g)) {
    const { unit, thread, emitted, sequence } = snapshot.parse(JSON.parse(match[1]));
    const key = unit.unitId;
    const local = view.checkpoints.get(key) ?? 0;
    const remote = sequence ?? 0;
    // Keep throttled progress until flush unless another writer advanced or finished the unit.
    const cached = view.units.get(key);
    const pending = view.unpublished.has(key) && unit.status === 'working' && remote === local &&
      !(cached && isConversationTurn(cached) && isAuthoritativeDelivery(unit, remote));
    if (remote >= local && !pending) {
      view.unpublished.delete(key);
      view.units.set(key, unit);
      if (sequence) view.checkpoints.set(key, sequence);
      if (match[2]) view.audit.set(key, match[2]);
      else view.audit.delete(key);
    }
    view.threads.delete(key);
    if (thread) {
      const id = await client.findBotDiscussion(ctx.projectId, ctx.issueIid, thread.noteId);
      if (id) view.threads.set(key, { id, url: thread.url });
    }
    view.emitted.set(key, new Set([...emitted, ...view.emitted.get(key) ?? []]));
  }
}

export class OverviewProjector {
  readonly #issues = new Map<string, Projection>();
  readonly #writers = new Map<string, Promise<void>>();
  constructor(private readonly client: ProjectionClient, private readonly options: Options = {}) {}

  async #write<T>(ctx: IssueContext, work: (view: Projection) => Promise<T>) {
    const key = keyOf(ctx);
    const prior = this.#writers.get(key);
    const lock = Promise.withResolvers<void>();
    this.#writers.set(key, lock.promise);
    try {
      await prior;
      const write = async () => {
        let view = this.#issues.get(key);
        if (!view || this.options.refreshBeforeWrite) {
          view ??= { units: new Map(), audit: new Map(), threads: new Map(), emitted: new Map(),
            checkpoints: new Map(), unpublished: new Set(), externalHidden: 0, lastLocalHidden: 0, lastWrite: -Infinity };
          const existing = await this.client.getBotOverviewNote(ctx.projectId, ctx.issueIid);
          if (existing && existing.body !== view.latestBody) await restore(view, existing.body, ctx, this.client);
          view.noteId = existing?.id;
          view.latestBody = existing?.body;
          view.noteLoaded = true;
          this.#issues.set(key, view);
        }
        return work(view);
      };
      return await (this.options.serializeIssue ? this.options.serializeIssue(ctx, write) : write());
    } finally {
      lock.resolve();
      if (this.#writers.get(key) === lock.promise) this.#writers.delete(key);
    }
  }

  #clean(value: string) { return redactOutbound(value, this.options.extraSecrets); }

  async #publish(ctx: IssueContext, view: Projection, immediate: boolean) {
    const wait = view.lastWrite + (this.options.throttleMs ?? 3000) - Date.now();
    if (wait > 0 && !immediate) {
      view.timer ??= setTimeout(() => {
        void this.flush(ctx).catch(this.options.onError ?? (() => console.error('OVERVIEW_UPDATE_FAILED')));
      }, wait);
      return;
    }
    clearTimeout(view.timer);
    view.timer = undefined;
    const { projectId, issueIid } = ctx;
    const audience = await this.client.resolveIssueAudience(projectId, issueIid);
    const units = [...view.units.values()].map(unit => visible(unit, audience) ? unit : null);
    const visibleUnits = units.filter(u => u !== null);
    const visibleDelivery = visibleUnits.filter(u => resolveUnitKind(u) === 'delivery');
    const labelScope = visibleDelivery.length ? visibleDelivery : visibleUnits;
    const state = priority.find(s => labelScope.some(u => u.status === s)) ?? 'working';
    const decisions: string[] = [], audit: string[] = [];
    const cell = (s: string) => escape(this.#clean(s));
    const localHidden = units.filter(u => u === null).length;
    const rows = [
      ...units.map((u, index) => {
        if (!u) return placeholderRow;
        const anchor = 'unit-' + (index + 1);
        const name = cell(u.title);
        const url = view.threads.get(u.unitId)?.url ?? this.#clean(u.discussionUrl ?? '');
        const link = /^(?:#note_\d+|https:\/\/[^\s()<>[\]]+)$/.test(url) ? url : '#' + anchor;
        if (u.status === 'waiting_approval') decisions.push('- [' + name + '](' + link + ')');
        const thread = view.threads.get(u.unitId);
        const cached = snapshot.parse({ unit: u, thread: thread && { noteId: Number(thread.url.slice(6)), url: thread.url },
          emitted: [...view.emitted.get(u.unitId) ?? []], sequence: view.checkpoints.get(u.unitId) });
        const data = JSON.stringify(cached, (_, value) => typeof value === 'string' ? this.#clean(value) : value)
          .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('--', '\\u002d\\u002d');
        audit.push('<!-- detent:unit ' + data + ' -->', '- ' + cell(u.unitId) + ' · ' + cell(u.updatedAt),
          view.audit.get(u.unitId) ?? '', '<!-- detent:end -->', '');
        const title = '<a id="' + anchor + '"></a>' + (url ? '[' + name + '](' + link + ')' : name);
        return '| ' + [title, statusText[u.status], cell(u.impactSummary), cell(u.ownerLabel ?? '—'),
          cell(u.progressStage ?? '—')].join(' | ') + ' |';
      }),
      ...Array.from({ length: view.externalHidden }, () => placeholderRow),
    ];
    const done = visibleUnits.filter(u => u.status === 'done').length;
    const markdown = ['## 交付总览 · 可见单元完成 ' + done + '/' + visibleUnits.length, '',
      '| 交付单元 | 状态 | 影响 | 负责人 | 进度 |', '|---|---|---|---|---|', ...rows,
      '', '### 待决策', ...decisions.length ? decisions : ['暂无'], '',
      '<details><summary>审计与回执</summary>', '', ...audit, '</details>'].join('\n');
    const body = this.#clean(markdown);
    if (!this.options.refreshBeforeWrite || (view.latestBody !== body && view.latestBody !== overviewMarker + '\n' + body)) {
      const existing = view.noteId !== undefined && view.latestBody !== undefined
        ? { id: view.noteId, body: view.latestBody }
        : view.noteLoaded && view.noteId === undefined ? null : undefined;
      const note = await this.client.upsertBotOverviewNote(projectId, issueIid, body, existing);
      view.noteId = note?.id;
      view.latestBody = note?.body;
    }
    view.lastLocalHidden = localHidden;
    view.unpublished.clear();
    view.lastWrite = Date.now();
    await this.client.setCoarseStateLabel(projectId, issueIid, labels[state]);
  }

  flush(ctx: IssueContext) { return this.#write(ctx, view => this.#publish(ctx, view, true)); }
  readVisibleUnits(ctx: IssueContext, ceiling?: Classification) {
    return this.#write(ctx, async view => {
      const audience = await this.client.resolveIssueAudience(ctx.projectId, ctx.issueIid);
      return [...view.units.values()].filter(u => visible(u, audience) && (!ceiling || visible(u, ceiling)))
        .map(u => ({
          unitId: this.#clean(u.unitId), unitKind: resolveUnitKind(u), title: this.#clean(u.title), status: u.status,
          impactSummary: this.#clean(u.impactSummary), updatedAt: this.#clean(u.updatedAt),
        }));
    });
  }
  updateUnit(ctx: IssueContext, unit: DeliveryUnitView, receipt?: AggregateReceipt) {
    return this.#write(ctx, async view => {
      if (receipt && (view.checkpoints.get(unit.unitId) ?? 0) > receipt.sequence) return false;
      if (!receipt && isConversationTurn(unit) &&
          isAuthoritativeDelivery(view.units.get(unit.unitId), view.checkpoints.get(unit.unitId))) return false;
      view.units.set(unit.unitId, { ...unit, unitKind: resolveUnitKind(unit) });
      view.unpublished.add(unit.unitId);
      if (receipt) {
        view.checkpoints.set(unit.unitId, receipt.sequence);
        view.audit.set(unit.unitId, this.#clean(renderReceiptCard(receipt)));
      } else view.audit.delete(unit.unitId);
      await this.#publish(ctx, view, unit.status !== 'working');
      return true;
    });
  }
  onProgress(ctx: IssueContext, unitId: string, milestone: ProgressMilestone, callerKind?: UnitKind) {
    return this.#write(ctx, async view => {
      const unit = view.units.get(unitId);
      if (unit?.status !== 'working') return;
      // Legacy working units can still publish their own progress before any delivery evidence.
      if (view.checkpoints.has(unitId) || (unit.source && unit.source !== 'turn') ||
          (callerKind === 'conversation' && isAuthoritativeDelivery(unit))) return;
      const { stage, step, elapsedMs } = milestone;
      unit.progressStage = stage + ' · 第 ' + step + ' 步 · ' + Math.floor(elapsedMs / 1000) + ' 秒';
      unit.updatedAt = new Date().toISOString();
      view.unpublished.add(unitId);
      await this.#publish(ctx, view, false);
    });
  }

  async #allowed(ctx: IssueContext, view: Projection, unit: DeliveryUnitView, category: NotificationCategory) {
    const sent = view.emitted.get(unit.unitId) ?? new Set<NotificationCategory>();
    if (sent.has(category) || !['accepted', 'decision', 'exception', 'completed'].includes(category)) return;
    const audience = await this.client.resolveIssueAudience(ctx.projectId, ctx.issueIid);
    const current = view.units.get(unit.unitId);
    if (!visible(unit, audience) || (current && !visible(current, audience))) return;
    view.emitted.set(unit.unitId, sent);
    return sent;
  }

  notifyOnce(ctx: IssueContext, unit: DeliveryUnitView, category: NotificationCategory, body: string) {
    return this.#write(ctx, async view => {
      const sent = await this.#allowed(ctx, view, unit, category);
      if (!sent || !this.options.notify) return false;
      await this.options.notify(ctx, unit.unitId, category, this.#clean(body));
      sent.add(category);
      if (!view.units.has(unit.unitId)) view.units.set(unit.unitId, { ...unit });
      await this.#publish(ctx, view, true);
      return true;
    });
  }

  openUnitThreadIfNeeded(ctx: IssueContext, unit: DeliveryUnitView, reason: Reason, body: string) {
    return this.#write(ctx, async view => {
      if (!['decision', 'exception', 'high_risk', 'cross_team'].includes(reason)) return;
      if (isConversationTurn(unit) &&
          isAuthoritativeDelivery(view.units.get(unit.unitId), view.checkpoints.get(unit.unitId))) return;
      const category = reason === 'exception' ? 'exception' : 'decision';
      const { projectId, issueIid } = ctx;
      const current = view.threads.get(unit.unitId);
      const sent = await this.#allowed(ctx, view, unit, category);
      if (!sent) return current?.id;
      if (current) {
        await this.client.replyDiscussion(projectId, issueIid, current.id, this.#clean(body));
        sent.add(category);
        await this.#publish(ctx, view, true);
        return current.id;
      }
      const thread = await this.client.createDiscussion(projectId, issueIid, this.#clean(body));
      sent.add(category);
      view.threads.set(unit.unitId, { id: thread.id, url: '#note_' + thread.notes[0].id });
      view.units.set(unit.unitId, view.units.get(unit.unitId) ?? { ...unit });
      await this.#publish(ctx, view, true);
      return thread.id;
    });
  }

  resolveUnitThread(ctx: IssueContext, unitId: string, callerKind?: UnitKind) {
    return this.#write(ctx, async view => {
      if (callerKind === 'conversation' && isAuthoritativeDelivery(view.units.get(unitId), view.checkpoints.get(unitId))) return;
      const thread = view.threads.get(unitId);
      if (!thread) return;
      const { projectId, issueIid } = ctx;
      if (!await this.client.resolveDiscussion(projectId, issueIid, thread.id)) {
        const unit = view.units.get(unitId);
        const sent = unit && await this.#allowed(ctx, view, unit, 'completed');
        if (sent) {
          await this.client.replyDiscussion(projectId, issueIid, thread.id, '已结清。');
          sent.add('completed');
        }
      }
      view.threads.delete(unitId);
      await this.#publish(ctx, view, true);
    });
  }
}
