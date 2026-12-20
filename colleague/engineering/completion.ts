import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { FieldMap } from './context.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'colleague-check': { kind: 'colleague-check' } }
}

export interface CheckEvidence {
  readonly candidateDigest: string;
  readonly checkId: string;
  readonly executionSpecDigest: string;
  readonly environmentDigest: string;
  readonly result: 'pass' | 'fail' | 'unknown';
  readonly evidenceRef: string;
}

export class Review {
  private modified = false;
  private dirty = false;
  private waiting = false;
  private gaps = new Map<string, string>();
  private raised = new Set<string>();
  private failed = new Set<string>();
  private field = new FieldMap();
  private checks: CheckEvidence[] = [];
  private candidateRevision = 0;

  currentCandidateDigest(): string {
    return this.candidateRevision > 0 ? `workspace-r${this.candidateRevision}` : 'workspace';
  }

  evidence(): readonly CheckEvidence[] {
    return this.checks;
  }

  recordEvidence(entry: CheckEvidence): void {
    this.checks.push(entry);
    if (entry.result === 'fail' || entry.result === 'unknown') {
      this.failed.add(entry.checkId);
    } else {
      this.failed.delete(entry.checkId);
    }
  }

  record(name: string, args: unknown, value: unknown, raw: string, isError = false) {
    if (name === 'register_watch' && !isError) {
      this.waiting = true;
      return;
    }
    if (name === 'write' || name === 'edit' || name === 'apply_patch' || name === 'str_replace_editor') {
      this.modified = this.dirty = true;
      this.candidateRevision++;
      if (isError) this.failed.add(name);
      return;
    }
    if (name === 'bash') {
      const code = (value as { exitCode?: number })?.exitCode;
      const command = (args as { command?: string })?.command;
      const checkId = command ? createHash('sha256').update(command).digest('hex').slice(0, 16) : 'bash';
      const candidateDigest = this.currentCandidateDigest();
      if (isError && command) {
        this.failed.add(command);
        this.checks.push({
          candidateDigest,
          checkId,
          executionSpecDigest: checkId,
          environmentDigest: 'lab',
          result: 'fail',
          evidenceRef: 'tool:bash',
        });
        return;
      }
      if (!command || !Number.isInteger(code)) return;
      if (/^\s*(?:grep|rg|ls|cat|echo|pwd|head|tail|wc|stat|find|diff|git\s+(?:diff|status|log|show|rev-parse))\b[^;&|\n]*$/.test(command)) return;
      const verification = /\b(test|tests|check|verify|pytest|vitest|assert|repro(?:duce)?|probe|spec|lint|template|syntax-check|validate|dry-run)\b/.test(command);
      if (code !== 0) {
        if (verification || /^\s*(?:node|deno|bun|python\d*|ruby|bash|sh|\.\/)/.test(command)) {
          this.failed.add(command);
          this.checks.push({
            candidateDigest,
            checkId,
            executionSpecDigest: checkId,
            environmentDigest: 'lab',
            result: 'fail',
            evidenceRef: 'tool:bash',
          });
        }
      } else {
        this.checks.push({
          candidateDigest,
          checkId,
          executionSpecDigest: checkId,
          environmentDigest: 'lab',
          result: 'pass',
          evidenceRef: 'tool:bash',
        });
        if ((this.failed.delete(command) || verification) && !this.failed.size) this.dirty = false;
      }
    }
    if (isError && (name === 'prepare_workspace' || name === 'mcp__observe__prepare')) {
      this.failed.add(name);
      return;
    }
    if (name.startsWith('mcp__observe__') || name === 'prepare_workspace') {
      const fact = this.field.record(raw, '');
      if (!fact) return;
      if (fact.status === 'conflicting_evidence') this.gaps.set(fact.key, '证据矛盾，需并列来源核对采样口径');
      else if (fact.status === 'discovered_unverified' && fact.gap) this.gaps.set(fact.key, fact.gap);
      else this.gaps.delete(fact.key);
    }
  }

  next() {
    if (this.waiting || this.raised.size >= 2) return;
    const latestByCheck = new Map<string, CheckEvidence>();
    for (const item of this.evidence()) {
      latestByCheck.set(item.checkId, item);
    }
    const unpassedEvidence = [...latestByCheck.values()].filter(
      item => item.result === 'fail' || item.result === 'unknown',
    );
    const gaps = [...this.gaps].map(([key, reason]) => key + ' ' + reason);
    if (this.dirty || (this.modified && (this.failed.size > 0 || unpassedEvidence.length > 0))) {
      gaps.unshift('最后一次修改后尚未验证，请原样重跑失败样本和未受影响的对照。');
    } else if (unpassedEvidence.length > 0) {
      const detail = unpassedEvidence.map(e => `${e.checkId}:${e.result}`).join(', ');
      gaps.push(`存在未通过或未知的检查证据（${detail}），请补齐可验证证据或说明阻塞原因。`);
    }
    const gap = gaps.join('\n');
    if (!gap || this.raised.has(gap)) return;
    this.raised.add(gap);
    return gap + '\n只补可取得的新证据。若已解释、缺权限或没有新信息，请直接输出面向提问者的完整最终答复（整合此前结论与本次核查边界，切勿提及内部重跑提示或“按要求收尾”）。';
  }
}

export const inject = ['agents', 'tools', 'systemPrompt'];
export function apply(ctx: Context) {
  ctx.systemPrompt.section({ name: 'verification', order: 15, interpolate: false, retirement: '本轮实验约束已结束。',
    text: `如果这次修错了，哪个观察结果会暴露它？简单问答无需子代理。疑难问题可用 subagent_fork 继承上下文深挖主假设，
让 subagent 从零父上下文出发，只给原问题、同等可见原始样本和验收条件，独立找反例。用可重跑实验裁决分歧。
工程成功要原失败样本转绿、对照稳定。执行成功要可信执行端回读。交付成功要复核最初业务目标。过期绿图不能证明现状。` });
  const reviews = new WeakMap<Agent, { turn: number; review: Review }>();
  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    if (reviews.get(agent)?.turn !== turn) reviews.set(agent, { turn, review: new Review() });
    return next();
  });
  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent) return;
    reviews.get(exec.agent)?.review.record(exec.name, exec.arguments, result.value,
      result.content.map(block => block.type === 'text' ? block.text : '').join(''), !!result.isError);
  });
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const entry = reviews.get(agent);
    if (signal.aborted || entry?.turn !== turn) return;
    const gap = entry.review.next();
    if (gap) agent.steer(createUserMessage({ source: { kind: 'colleague-check' }, content: [{ type: 'text', text: gap }] }));
  });
}
