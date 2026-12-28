import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-tools';
import { forEachChild, parse as parseBash, type Command, type SyntaxNode } from 'unbash';
import { z } from 'zod';
import { DETENT_GATEWAY_TOOL_NAMES } from './gateway.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'colleague-check': { kind: 'colleague-check' } }
}

const passive = new Set(['echo', 'true', 'false', 'exit', 'pwd', 'ls', 'cat', 'head', 'tail', 'stat', 'wc',
  'find', 'printf', 'cd', ':', 'sleep', 'mkdir']);
const wrappers = new Set(['env', 'command', 'nice', 'nohup', 'time']);

function simpleCommand(command: Command, mode: 'standalone' | 'pipe-upstream' | 'pipe-tail' = 'standalone') {
  const name = command.name?.value ?? '';
  const words = [name, ...command.args.map(arg => arg.type === 'Word' ? arg.value : arg.text)];
  let index = 0;
  let binary = name.split('/').pop()!;
  // Unwrap argv only. A lookup (command -v), option argument or assignment is never the executable.
  while (wrappers.has(binary)) {
    index++;
    while (words[index]?.startsWith('-')) {
      const flag = words[index++];
      if (flag === '--') break;
      if (flag === '--help' || flag === '--version' || binary === 'command' && /[vV]/.test(flag)) {
        index = words.length;
        break;
      }
      if (binary === 'env' && ['-u', '--unset', '-C', '--chdir', '-a', '--argv0'].includes(flag) ||
          binary === 'nice' && ['-n', '--adjustment'].includes(flag) ||
          binary === 'time' && ['-f', '--format', '-o', '--output'].includes(flag)) index++;
    }
    if (binary === 'env') while (/^[A-Za-z_]\w*=/.test(words[index])) index++;
    binary = words[index]?.split('/').pop() ?? '';
  }
  const args = words.slice(index + 1);
  let evidence = !!binary && !passive.has(binary);
  if (binary === 'git') {
    evidence = !['status', 'log', 'show', 'rev-parse', 'branch'].includes(args[0]) &&
      (args[0] !== 'diff' || args.some(arg => ['--exit-code', '--quiet', '--check'].includes(arg)));
  }
  if (binary === 'grep' || binary === 'rg') {
    evidence = mode !== 'pipe-upstream' &&
      (mode === 'pipe-tail' || args.some(arg => ['-q', '--quiet', '-c', '--count'].includes(arg)));
  }
  return { binary, args, evidence, text: words.join(' ') };
}

function shellCommands(command: unknown, depth = 0) {
  const commands: ReturnType<typeof simpleCommand>[] = [];
  if (typeof command !== 'string' || depth > 4) return commands;
  function walk(node: SyntaxNode, mode: 'standalone' | 'pipe-upstream' | 'pipe-tail' = 'standalone') {
    if (node.type === 'HereDoc') return;
    if (node.type === 'Pipeline' && node.operators.length > 0) {
      node.commands.forEach((stage, idx) =>
        walk(stage, idx === node.commands.length - 1 ? (mode === 'pipe-upstream' ? 'pipe-upstream' : 'pipe-tail') : 'pipe-upstream'));
      return;
    }
    if (node.type === 'Command' && node.name) {
      const parsed = simpleCommand(node, mode);
      commands.push(parsed);
      if (['sh', 'bash', 'zsh'].includes(parsed.binary)) {
        for (let i = 0; i < parsed.args.length; i++) {
          const flag = parsed.args[i];
          if (/^-[a-zA-Z]*c$/.test(flag) && parsed.args[i + 1]) {
            commands.push(...shellCommands(parsed.args[i + 1], depth + 1));
            break;
          }
          if (!flag.startsWith('-')) break;
        }
      }
    }
    forEachChild(node, child => walk(child, mode));
  }
  try {
    const script = parseBash(command);
    if (script.errors?.length) return [];
    for (const statement of script.commands) walk(statement);
    return commands;
  } catch { return []; }
}

export function evidenceCommands(command: unknown): string[] {
  return shellCommands(command).filter(c => c.evidence).map(c => c.text);
}

export function invokesDetentCli(command: unknown, commands = shellCommands(command)): boolean {
  return command === undefined || commands.some(c => c.binary === 'detent');
}

const iso = z.iso.datetime({ offset: true });
const proposalCode = /^D-[0-9A-F]{8}$/;
function latest(previous: string | undefined, value: unknown) {
  const parsed = iso.safeParse(value);
  if (!parsed.success) return previous;
  return !previous || Date.parse(parsed.data) > Date.parse(previous) ? parsed.data : previous;
}

type Payload = Record<string, unknown>;
const isPayload = (value: unknown): value is Payload => !!value && typeof value === 'object' && !Array.isArray(value);

function extractStructuredJsonPayloads(raw: string): Payload[] {
  const result: Payload[] = [];
  function parse(text: string) {
    try {
      const value: unknown = JSON.parse(text);
      if (isPayload(value)) result.push(value);
      else if (Array.isArray(value)) result.push({ batch: value });
      return true;
    } catch { return false; }
  }
  const trimmed = raw.trim();
  const complete = (text: string) => text.startsWith('{') && text.endsWith('}') ||
    text.startsWith('[') && text.endsWith(']');
  if (complete(trimmed) && parse(trimmed)) return result;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (complete(line) && parse(line)) continue;
    if (lines[i].startsWith('{') || /^\[\s*(?:\{|$)/.test(lines[i])) {
      const closing = lines[i][0] === '{' ? '}' : ']';
      for (let end = i + 1; end < lines.length; end++) {
        if (lines[end].trimEnd() !== closing) continue;
        if (parse(lines.slice(i, end + 1).join('\n'))) i = end;
        break;
      }
    }
  }
  return result;
}

interface ReadMark {
  readCount?: unknown;
  lastReadAt?: unknown;
  lastConfirmedMutationAt?: unknown;
  lastConfirmedProposalId?: unknown;
  pendingProposalIds?: unknown;
}

export class Review {
  sawDetentCommand = false;
  private dirty = false;
  private lastConfirmedMutationAt?: string;
  private lastConfirmedProposalId?: string;
  private readonly pendingProposals = new Set<string>();
  private lastFreshReadAt?: string;
  private readonly raised = new Set<string>();
  private steers = 0;

  private confirmed(time: unknown, id?: unknown) {
    if (!iso.safeParse(time).success || id !== undefined && (typeof id !== 'string' || !proposalCode.test(id))) return;
    if (id) this.pendingProposals.delete(id);
    const next = latest(this.lastConfirmedMutationAt, time);
    if (next === this.lastConfirmedMutationAt) return;
    this.lastConfirmedMutationAt = next;
    this.lastConfirmedProposalId = id;
  }

  private receipt(message: Payload) {
    const inspect = (item: Payload) => {
      const receipt = isPayload(item.receipt) ? item.receipt : item;
      if (receipt.status === 'confirmed')
        this.confirmed(receipt.executedAt, receipt.proposalId === undefined ? item.proposalId : receipt.proposalId);
    };
    inspect(message);
    if (Array.isArray(message.batch)) message.batch.filter(isPayload).forEach(inspect);
  }

  recordMessage(raw: string) {
    for (const message of extractStructuredJsonPayloads(raw)) {
      this.receipt(message);
      if (isPayload(message.payload)) this.receipt(message.payload);
    }
  }

  record(name: string, args: unknown, value: unknown, raw: string, isError = false) {
    if (['write', 'edit', 'apply_patch', 'str_replace_editor'].includes(name) && !isError) this.dirty = true;
    if (DETENT_GATEWAY_TOOL_NAMES.some(tool => tool === name)) {
      this.sawDetentCommand = true;
      if (!isError && name === 'detent_services' && isPayload(value) && 'readMark' in value)
        this.recordReadMark(value.readMark);
      this.recordPayloads(isPayload(value) ? [value] : Array.isArray(value) ? [{ batch: value }] : [], !isError);
      return;
    }
    if (name !== 'bash') return;
    const { exitCode, stdout } = (value ?? {}) as { exitCode?: number; stdout?: string | { text?: string } };
    const output = typeof stdout === 'string' ? stdout : stdout?.text ?? raw;
    const success = !isError && (exitCode === 0 || exitCode === undefined);
    const command = (args as { command?: unknown })?.command;
    const commands = shellCommands(command);
    if (success && exitCode === 0 && commands.some(c => c.evidence && c.binary !== 'detent')) this.dirty = false;
    if (!invokesDetentCli(command, commands)) return;
    if (command !== undefined) this.sawDetentCommand = true;
    this.recordPayloads(extractStructuredJsonPayloads(output), success);
  }

  private recordPayloads(messages: Payload[], success: boolean) {
    for (const message of messages) {
      this.receipt(message);
      if (!success) continue;
      const { outcome, tier, status, observedAt, lastReadAt, read } = message;
      if (outcome === 'gated' && !message.autoApproved) {
        const id = typeof message.proposalId === 'string' ? message.proposalId :
          (message.proposal as { id?: unknown } | undefined)?.id;
        if (typeof id === 'string' && proposalCode.test(id)) this.pendingProposals.add(id);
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
  }

  needsRemoteReadCheck() {
    const at = this.lastConfirmedMutationAt;
    return Boolean(at && (!this.lastFreshReadAt || Date.parse(this.lastFreshReadAt) < Date.parse(at)) && !this.raised.has(at));
  }

  recordReadMark(mark: unknown) {
    if (mark === null || isPayload(mark)) this.recordSyncMark(mark);
    else this.lastFreshReadAt = latest(this.lastFreshReadAt, mark);
  }

  recordSyncMark(mark: ReadMark | null) {
    if (mark === null || 'readCount' in mark || 'pendingProposalIds' in mark || 'lastReadAt' in mark)
      this.pendingProposals.clear();
    if (mark === null) return;
    this.lastFreshReadAt = latest(this.lastFreshReadAt, mark.lastReadAt);
    this.confirmed(mark.lastConfirmedMutationAt, mark.lastConfirmedProposalId);
    if (Array.isArray(mark.pendingProposalIds)) {
      for (const id of mark.pendingProposalIds)
        if (typeof id === 'string' && proposalCode.test(id)) this.pendingProposals.add(id);
    }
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

async function fetchSessionReadMark(signal: AbortSignal): Promise<ReadMark | null | undefined> {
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
    const data: unknown = await response.json();
    return data === null || isPayload(data) ? data : undefined;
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
    if ((entry.review.needsRemoteReadCheck() || entry.review.sawDetentCommand) &&
        process.env.DETENT_GATEWAY_URL?.trim() && process.env.DETENT_GATEWAY_TOKEN?.trim()) {
      return (async () => {
        entry.review.sawDetentCommand = false;
        const mark = await fetchSessionReadMark(signal);
        if (signal.aborted || reviews.get(agent)?.turn !== turn) return;
        if (mark !== undefined) entry.review.recordSyncMark(mark);
        steer();
      })();
    }
    steer();
  });
}
