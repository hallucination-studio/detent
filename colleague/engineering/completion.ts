import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-tools';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'colleague-check': { kind: 'colleague-check' } }
}

// Ignore trivial commands and separators inside quoted arguments.
export function evidenceCommands(command: unknown): string[] {
  if (typeof command !== 'string') return [];
  const parts = command.replace(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\./gs, token => token.replace(/[;&|\n]/g, ' '));
  return parts.split(/&&|\|\||[;&|\n]/).map(part => part.trim()).filter(part =>
    !!part && !/^(?:(?:\/\S+\/)?(?:echo|true|exit|pwd|ls|cat|head|tail|stat|wc|grep|rg|find|diff|printf|cd)|:|git\s+(?:diff|status|log|show|rev-parse))(?:\s|$)/.test(part));
}

function latest(previous: string | undefined, value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) return previous;
  return !previous || Date.parse(value) > Date.parse(previous) ? value : previous;
}

// Read whole JSON objects, including multi-line receipts mixed with shell progress.
// Never interpret arbitrary nested service data as an execution or a new observation.
function* messages(raw: string): Generator<Record<string, unknown>> {
  let start = 0, depth = 0, quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (!depth && c !== '{') continue;
    if (quoted && c === '\\') { i++; continue; }
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '{' && depth++ === 0) start = i;
    if (c === '}' && --depth === 0) {
      try { yield JSON.parse(raw.slice(start, i + 1)); }
      catch { continue; }
    }
  }
}

export class Review {
  private dirty = false;
  private lastConfirmedMutationAt?: string;
  private lastConfirmedProposalId?: string;
  private readonly pendingProposals = new Set<string>();
  private lastFreshReadAt?: string;
  private readonly raised = new Set<string>();
  private steers = 0;

  private confirmed(time: unknown, id?: unknown) {
    const proposalId = typeof id === 'string' && /^D-[0-9A-F]{8}$/.test(id) ? id : undefined;
    if (proposalId) this.pendingProposals.delete(proposalId);
    const next = latest(this.lastConfirmedMutationAt, time);
    if (next === this.lastConfirmedMutationAt) return;
    this.lastConfirmedMutationAt = next;
    this.lastConfirmedProposalId = proposalId;
  }

  private receipt(message: Record<string, unknown>) {
    const receipt = (message.receipt ?? message) as Record<string, unknown>;
    if (receipt.status === 'confirmed') this.confirmed(receipt.executedAt, receipt.proposalId);
  }

  recordMessage(raw: string) {
    for (const message of messages(raw)) {
      this.receipt(message);
      if (message.payload && typeof message.payload === 'object') this.receipt(message.payload as Record<string, unknown>);
      if (message.status === undefined && message.outcome === undefined)
        this.confirmed(message.executedAt);
    }
    // A continuation may render the receipt as named fields instead of embedding a JSON object.
    for (const line of raw.split('\n')) {
      if (line.includes('{') || !/\bstatus\s*[:=]\s*confirmed\b/.test(line)) continue;
      const time = /\bexecutedAt\s*[:=]\s*([\dT:.+Z-]+)/.exec(line)?.[1];
      this.confirmed(time, /\bproposalId\s*[:=]\s*(D-[0-9A-F]{8})\b/.exec(line)?.[1]);
    }
  }

  record(name: string, args: unknown, value: unknown, raw: string, isError = false) {
    if (['write', 'edit', 'apply_patch', 'str_replace_editor'].includes(name) && !isError) this.dirty = true;
    if (name !== 'bash') return;
    const { exitCode, stdout } = (value ?? {}) as { exitCode?: number; stdout?: string | { text?: string } };
    const output = typeof stdout === 'string' ? stdout : stdout?.text ?? raw;
    const success = !isError && (exitCode === 0 || exitCode === undefined);
    for (const message of messages(output)) {
      this.receipt(message);
      if (!success) continue;
      const { outcome, tier, status, observedAt, lastReadAt, read } = message;
      if (outcome === 'gated' && !message.autoApproved) {
        const id = typeof message.proposalId === 'string' ? message.proposalId :
          (message.proposal as { id?: unknown } | undefined)?.id;
        if (typeof id === 'string' && /^D-[0-9A-F]{8}$/.test(id)) this.pendingProposals.add(id);
      }
      if (message.canceled === true && typeof message.proposalId === 'string')
        this.pendingProposals.delete(message.proposalId);
      if (outcome === 'executed' && (tier === 'AUTO' || tier === undefined) &&
          (status === undefined || status === 0 || typeof status === 'number' && status >= 200 && status < 300)) {
        if (read === false) this.confirmed(observedAt);
        else if (read === true) this.lastFreshReadAt = latest(this.lastFreshReadAt, observedAt);
      }
      if (outcome === undefined && status === undefined)
        this.lastFreshReadAt = latest(this.lastFreshReadAt, lastReadAt);
    }
    const command = (args as { command?: string })?.command;
    if (success && exitCode === 0 && evidenceCommands(command).some(part => !/^(?:\S+\/)?detent(?:\s|$)/.test(part))) this.dirty = false;
  }

  needsRemoteReadCheck() {
    const at = this.lastConfirmedMutationAt;
    return Boolean(at && (!this.lastFreshReadAt || Date.parse(this.lastFreshReadAt) < Date.parse(at)) && !this.raised.has(at));
  }

  recordReadMark(lastReadAt: unknown) {
    this.lastFreshReadAt = latest(this.lastFreshReadAt, lastReadAt);
  }

  next() {
    if (this.steers >= 2) return;
    const gaps = [];
    if (this.dirty && !this.raised.has('local')) {
      this.raised.add('local');
      gaps.push('最后一次修改后尚未验证，请原样重跑失败样本和未受影响的对照。');
    }
    const at = this.lastConfirmedMutationAt;
    if (at && this.needsRemoteReadCheck()) {
      this.raised.add(at);
      const id = this.lastConfirmedProposalId;
      const pendingNote = this.pendingProposals.size ?
        '（注意：本轮新提交的 ' + [...this.pendingProposals].join(', ') + ' 仍在等待人类审批，尚未执行，请勿误报其已执行）' : '';
      if (id) {
        gaps.push(`已确认执行的提案 ${id} 尚未验证${pendingNote}。请用 detent 回读目标的最新状态。若无法核实，请明确告诉对方 ${id} 变更已执行，现场状态尚未验证。`);
      } else {
        gaps.push(`变更已执行${pendingNote}。请用 detent 回读目标的最新状态。若无法核实，请明确告诉对方变更已执行，现场状态尚未验证。`);
      }
    }
    if (!gaps.length) return;
    this.steers++;
    return gaps.join('\n');
  }
}

async function fetchSessionReadMark(signal: AbortSignal): Promise<string | undefined> {
  const base = process.env.DETENT_GATEWAY_URL?.trim();
  const token = process.env.DETENT_GATEWAY_TOKEN?.trim();
  if (!base || !token) return;
  try {
    const response = await fetch(new URL('/v1/read-mark', base), {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return;
    }
    const data = await response.json() as { lastReadAt?: unknown } | null;
    return typeof data?.lastReadAt === 'string' ? data.lastReadAt : undefined;
  } catch { return undefined; }
}

export const inject = ['agents', 'tools', 'systemPrompt'];
export function apply(ctx: Context) {
  ctx.systemPrompt.section({ name: 'verification', order: 15, interpolate: false, retirement: '本轮实验约束已结束。',
    text: '改完后重跑原失败样本和对照。执行回执只证明执行结果，还要用新样本核实现场和最初的业务目标。' });
  const reviews = new WeakMap<Agent, { turn: number; review: Review }>();
  ctx.on('agent/pre-step', async ({ agent, turn, messages }, next) => {
    if (reviews.get(agent)?.turn !== turn) reviews.set(agent, { turn, review: new Review() });
    const review = reviews.get(agent)!.review;
    for (const message of messages) {
      review.recordMessage(message.content.map(part => part.type === 'text' ? part.text : '').join(''));
    }
    return next();
  });
  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent) return;
    reviews.get(exec.agent)?.review.record(exec.name, exec.arguments, result.value,
      result.content.map(block => block.type === 'text' ? block.text : '').join(''), !!result.isError);
  });
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const entry = reviews.get(agent);
    const { options, session } = agent as {
      options?: { subagentDepth?: number }; session?: { header?: { meta?: { delegationDepth?: number } } };
    };
    if (signal.aborted || entry?.turn !== turn || (options?.subagentDepth ?? 0) > 0 ||
        (session?.header?.meta?.delegationDepth ?? 0) > 0) return;
    const steer = () => {
      const gap = entry.review.next();
      if (gap) agent.steer(createUserMessage({ source: { kind: 'colleague-check' }, content: [{ type: 'text', text: gap }] }));
    };
    if (entry.review.needsRemoteReadCheck() && process.env.DETENT_GATEWAY_URL?.trim() && process.env.DETENT_GATEWAY_TOKEN?.trim()) {
      return (async () => {
        const mark = await fetchSessionReadMark(signal);
        if (signal.aborted || reviews.get(agent)?.turn !== turn) return;
        if (mark) entry.review.recordReadMark(mark);
        steer();
      })();
    }
    steer();
  });
}
