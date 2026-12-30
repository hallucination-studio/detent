import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'colleague-check': { kind: 'colleague-check' } }
}

const time = z.iso.datetime({ offset: true }).transform(Date.parse).catch(-Infinity);
const hexId = z.hex().length(8).uppercase();
const validId = (id: unknown): id is string => typeof id === 'string' && id.startsWith('D-') && hexId.safeParse(id.slice(2)).success;

export class Review {
  private lastConfirmedMutationAt = -Infinity;
  private lastConfirmedProposalId?: string;
  private lastFreshReadAt = -Infinity;
  private readonly pendingProposals = new Set<string>();
  private readonly raised = new Set<number>();
  constructor(readonly turn = 0) {}

  private confirmed(at: unknown, id?: unknown) {
    const stamp = time.parse(at);
    if (!Number.isFinite(stamp) || id !== undefined && !validId(id)) return;
    if (id) this.pendingProposals.delete(id);
    if (stamp <= this.lastConfirmedMutationAt) return;
    this.lastConfirmedMutationAt = stamp;
    this.lastConfirmedProposalId = id;
  }

  recordReadMark(mark: unknown) {
    if (mark === null || typeof mark === 'object' && !Array.isArray(mark))
      this.recordSyncMark(mark as Record<string, unknown> | null);
  }

  recordSyncMark(mark: Record<string, unknown> | null) {
    this.pendingProposals.clear();
    if (!mark) return;
    this.lastFreshReadAt = Math.max(this.lastFreshReadAt, time.parse(mark.lastReadAt));
    this.confirmed(mark.lastConfirmedMutationAt, mark.lastConfirmedProposalId);
    if (Array.isArray(mark.pendingProposalIds)) mark.pendingProposalIds.filter(validId).forEach(id => this.pendingProposals.add(id));
  }

  needsRemoteReadCheck() {
    return this.lastFreshReadAt < this.lastConfirmedMutationAt && !this.raised.has(this.lastConfirmedMutationAt);
  }

  next() {
    if (this.raised.size >= 2 || !this.needsRemoteReadCheck()) return;
    this.raised.add(this.lastConfirmedMutationAt);
    const id = this.lastConfirmedProposalId;
    const pending = this.pendingProposals.size ? `另有 ${[...this.pendingProposals].join(', ')} 仍在等待人类审批，尚未执行。` : '';
    const change = id ? `已确认执行的提案 ${id} 尚未验证` : '变更已执行，现场尚未验证';
    return `${change}。${pending}请用 detent 回读目标的最新状态。若无法核实，请明确说明证据缺口。`;
  }
}

export const inject = ['agents'];
export function apply(ctx: Context) {
  const reviews = new WeakMap<Agent, Review>();
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const options = agent.options as { subagentDepth?: number };
    const header = agent.session?.header;
    if (signal.aborted || options?.subagentDepth || header?.delegationDepth || header?.origin === 'subagent') return;
    if (reviews.get(agent)?.turn !== turn) reviews.set(agent, new Review(turn));
    const review = reviews.get(agent)!;
    const base = URL.parse('/v1/read-mark', process.env.DETENT_GATEWAY_URL?.trim());
    const token = process.env.DETENT_GATEWAY_TOKEN?.trim();
    if (base && token) {
      const mark = await fetch(base, { headers: { Authorization: 'Bearer ' + token },
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) })
        .then(res => res.status === 200 ? res.json() : res.body?.cancel()).catch(() => undefined);
      if (signal.aborted || reviews.get(agent) !== review) return;
      review.recordReadMark(mark);
    }
    const gap = review.next();
    if (gap) agent.steer(createUserMessage({ source: { kind: 'colleague-check' }, content: [{ type: 'text', text: gap }] }));
  });
}
