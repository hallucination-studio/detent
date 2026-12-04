import { ColdHold, isNativeTool, type NativeToolGrant } from '../agent/permission-gate.js';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentRunner, TurnInput } from '../agent/runner.js';
import { TranscriptHydrator } from '../agent/transcript-hydrator.js';
import { formatUserError, NoteStreamer } from '../gitlab/note-streamer.js';
import { EphemeralSandbox, type TurnSandbox, type WorkspaceGitLab } from '../workspace/ephemeral-sandbox.js';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { ApprovalRequestRow, IssueSessionRow, ParsedUserIntent, SessionInboxRow } from '../types.js';
import { InteractionGateway } from './interaction-gateway.js';
import { configuredSecrets, logError, redactGitUrl, scrubJson, workspacePathFilter } from '../gitlab/redact.js';

import type { GitLabClient } from '../gitlab/client.js';
import type { SessionChannel } from './channel.js';

export class SessionBusy extends Error {}
export class StopTurn extends Error {}
export type Active = { owner: string; controller: AbortController; ownsLease: boolean; speaker?: string; speakerIds?: (number | null)[] };

type AgentPrompt = Pick<TurnInput, 'prompt' | 'systemPrompt' | 'gate' | 'issueLabels' | 'drainInbox'>;
type StartTurn = (note: { heading: string; footer?: string; summary?: () => Promise<string> }) => Promise<{
  host: EphemeralSandbox;
  sandbox: TurnSandbox;
  streamer: NoteStreamer;
  noteId: number;
  checkpoint: () => Promise<void>;
  runAgent: (input: AgentPrompt) => Promise<{ result: string; publish: () => Promise<string> }>;
}>;

export function formatInboxMessages(items: SessionInboxRow[], secret?: string | readonly string[]) {
  return redactGitUrl(items.map(item => `@${item.senderUsername ?? 'GitLab'}: ${item.content}`).join('\n\n'), secret);
}

export function approvedResultPrompt(decision: ApprovalRequestRow, result: unknown, secrets: readonly string[]) {
  const redact = (text: string) => workspacePathFilter()(redactGitUrl(text, secrets));
  return redact(`工具 ${decision.toolName} 已由 @${decision.decidedBy} 批准，系统已按审批参数直接执行完成。请勿重复调用该工具，直接基于结果继续已批准的步骤并完成核验。\n执行结果（JSON）：\n` +
    (JSON.stringify(scrubJson(result, redact)) ?? 'null') + (decision.decisionComment ? '\n审批人补充说明：' + decision.decisionComment : ''));
}

export class TurnRuntime {
  protected active = new Map<string, Active>();
  protected readonly secrets: readonly string[];
  constructor(readonly config: AppConfig, readonly repo: DetentRepository, readonly gateway = new InteractionGateway(config, repo)) {
    this.secrets = configuredSecrets(config);
  }
  protected turnController(active: Active, timeoutMs?: number) {
    const controller = new AbortController();
    const abort = () => controller.abort(active.controller.signal.reason);
    const stop = addAbortListener(active.controller.signal, abort);
    if (active.controller.signal.aborted) abort();
    const timeout = timeoutMs ? setTimeout(() => controller.abort(Error('本轮执行超时')), timeoutMs) : undefined;
    return { controller, dispose() { clearTimeout(timeout); stop[Symbol.dispose](); } };
  }
  protected async executeTurn<T>(s: IssueSessionRow, active: Active,
    options: {
      gitlab: WorkspaceGitLab;
      runner: AgentRunner;
      channel: SessionChannel;
      approvalChannel?: SessionChannel;
      timeoutMs?: number;
      onPlanSubmitted: (plan: string) => Promise<void>;
    },
    execute: (start: StartTurn, controller: AbortController) => Promise<T>,
  ): Promise<T | ColdHold | undefined> {
    const { channel, runner } = options;
    const host = new EphemeralSandbox(this.config, this.repo, options.gitlab);
    // Cold holds cancel just the SDK turn. Lease loss and /abort cancel the entire operation.
    const { controller, dispose } = this.turnController(active, options.timeoutMs);
    let sandbox: TurnSandbox | undefined;
    let streamer: NoteStreamer | undefined;
    const secrets = this.secrets;
    const start: StartTurn = async ({ heading, footer = '', summary = async () => '' }) => {
      controller.signal.throwIfAborted();
      const resume = !!s.agentSessionId && s.lastMessageSeq > 0;
      const note = await channel.createNote(heading + footer);
      s.activeNoteId = note.id;
      s.agentSessionId ??= randomUUID();
      s.status = s.permissionMode === 'plan' ? 'PLANNING' : 'CODING';
      await this.repo.updateSessionState(s.id, { status: s.status, permissionMode: s.permissionMode,
        activeNoteId: note.id, agentSessionId: s.agentSessionId });
      await channel.syncStatusLabel(s.status);
      const stream = new NoteStreamer(this.config.noteStreamThrottleMs,
        body => channel.updateNote(note.id, body + footer), summary, secrets);
      streamer = stream;
      const workspace = await host.prepareTurnSandbox(s);
      sandbox = workspace;
      const { agentHome, workspaceRoot } = workspace;
      stream.scopeWorkspace(workspaceRoot);
      const transcripts = new TranscriptHydrator(this.repo, secrets);
      await transcripts.hydrateTranscriptToTmp(s, agentHome, workspaceRoot);
      const flush = () => transcripts.flushIncrementalTranscriptToMySql(s, agentHome, workspaceRoot, s.agentSessionId!);
      const checkpoint = async () => {
        await flush();
        await host.checkpoint(workspace, s.id);
      };
      const runAgent = async (input: AgentPrompt) => {
        controller.signal.throwIfAborted();
        let result: string;
        try {
          result = await runner.run({ session: s, sandbox: workspace, controller, resume,
            drainInbox: () => this.drainInbox(s.id, active, undefined, true), ...input,
            extensionTools: [...input.gate.extensionTools.values()], externalMcpServers: input.gate.externalMcpServers,
            onTodoUpdate: (todos, parent) => stream.updateTodos(todos, parent),
            onSubagentUpdate: agent => stream.updateSubagent(agent),
            progress: step => stream.push(step), appendText: delta => stream.appendText(delta),
          });
        } finally {
          if (active.ownsLease) await flush();
        }
        controller.signal.throwIfAborted();
        await host.checkpoint(workspace, s.id);
        controller.signal.throwIfAborted();
        // The caller may need to check a close request or publish an approval card first.
        return { result, publish: () => stream.flush(result) };
      };
      return { host, sandbox: workspace, streamer: stream, noteId: note.id, checkpoint, runAgent };
    };
    try {
      return await execute(start, controller);
    } catch (error) {
      const cause = controller.signal.reason ?? error;
      // A failed label sync after GitLab accepted closure cannot undo it.
      if (s.status === 'DONE' || !active.ownsLease) throw cause;
      let hold: ColdHold | undefined;
      try {
        if (sandbox) await host.checkpoint(sandbox, s.id);
      } finally {
        if (cause instanceof ColdHold) {
          if (cause.submittedPlan !== undefined) await options.onPlanSubmitted(cause.submittedPlan);
          else {
            await streamer?.flush(cause.message);
            hold = cause;
          }
        } else {
          const stopped = cause instanceof StopTurn;
          await this.expire(s, options.approvalChannel ?? channel, stopped ? '本轮已中止' : '轮次已结束');
          s.status = stopped ? 'IDLE' : 'FAILED';
          await this.repo.updateSessionState(s.id, { status: s.status });
          try { await channel.syncStatusLabel(s.status); }
          catch (error) { logError('turn-error-label', error, secrets); }
          const message = stopped ? '本轮已中止。' : formatUserError(cause, secrets);
          if (streamer) await streamer.flush(message);
          else await channel.createNote(message);
        }
      }
      return hold;
    } finally {
      dispose();
      if (sandbox) await host.destroy(sandbox);
    }
  }
  protected async drainInbox(id: string, active: Active, sourceKind?: string, hot = false) {
    active.controller.signal.throwIfAborted();
    const items = await this.repo.drainSessionInbox(id, active.owner, sourceKind);
    if (items.length) {
      const contributors = hot ? active.speakerIds ?? [null] : [];
      active.speakerIds = [...new Set([...contributors, ...items.map(item => item.senderId ?? null)])];
    }
    for (const item of items) if (item.sourceKind === 'note' && item.senderUsername) active.speaker = item.senderUsername;
    return items;
  }
  protected async speakerAuthorized(active: Active, gitlab: Pick<GitLabClient, 'hasApprovalPermission'>, projectId: number) {
    const ids = active.speakerIds;
    return !!ids?.length && (await Promise.all(ids.map(id => id !== null &&
      gitlab.hasApprovalPermission(projectId, id)))).every(Boolean);
  }
  protected async withLease(
    s: IssueSessionRow,
    fn: (s: IssueSessionRow, a: Active) => Promise<void>,
    shouldWait?: () => Promise<boolean>,
    expiredAt?: Date,
  ) {
    const owner = this.config.podId + '/' + randomUUID();
    const ttl = this.config.leaseTtlSeconds;
    while (!(await this.repo.acquireSessionLease(s.id, owner, ttl, expiredAt))) {
      if (!shouldWait) throw new SessionBusy('Session has an active turn');
      await delay(500);
      if (!(await shouldWait())) return;
    }
    const active: Active = { owner, controller: new AbortController(), ownsLease: true };
    this.active.set(s.id, active);
    let checking = false;
    const timer = setInterval(
      async () => {
        if (checking) return;
        checking = true;
        try {
          if (!(await this.repo.renewSessionLease(s.id, owner, ttl))) {
            active.ownsLease = false;
            active.controller.abort(Error('Turn lease expired'));
          } else if (await this.repo.stopRequested(s.id, owner)) active.controller.abort(new StopTurn());
        } catch (error) {
          active.ownsLease = false;
          active.controller.abort(error);
        } finally {
          checking = false;
        }
      },
      Math.max(25, Math.min(15000, (ttl * 1000) / 3)),
    );
    try {
      await fn((await this.repo.getSession(s.id))!, active);
    } finally {
      clearInterval(timer);
      if (this.active.get(s.id) === active) this.active.delete(s.id);
      if (active.ownsLease) await this.repo.releaseSessionLease(s.id, owner);
    }
  }
  protected async recover(s: IssueSessionRow, channel: SessionChannel) {
    if (!['PLANNING', 'CODING'].includes(s.status)) return false;
    await this.expire(s, channel);
    if (s.recoveryAttempts >= this.config.watchdogMaxRecoveries) {
      await this.repo.expireSessionWatches(s.id);
      await this.repo.failRecovery(s.id);
      await channel.createNote('自动恢复次数已用尽，请检查会话并重新发送待处理的指示。');
      await channel.syncStatusLabel('FAILED');
      return false;
    }
    s.recoveryAttempts += 1;
    await this.repo.updateSessionState(s.id, { recoveryAttempts: s.recoveryAttempts });
    return true;
  }
  protected async withPendingApproval(s: IssueSessionRow, card: ApprovalRequestRow,
    vote: (session: IssueSessionRow, active: Active) => Promise<boolean | undefined>, held?: Active) {
    const waiting = card.approvalType === 'PLAN' ? 'WAITING_PLAN' : 'WAITING_TOOL';
    const current = async () => (await this.repo.getLatestPendingApproval(s.id))?.id === card.id;
    let applied = false;
    const decide = async (session: IssueSessionRow, active: Active) => {
      if (session.status === waiting && await current()) applied = !!await vote(session, active);
    };
    if (held) await decide(s, held);
    else await this.withLease(s, decide, async () => {
      const session = await this.repo.getSession(s.id);
      return !!session && (session.status === waiting || (!!s.lockedByPod && session.lockedByPod === s.lockedByPod &&
        session.status === s.status && ['PLANNING', 'CODING'].includes(session.status))) && await current();
    });
    return applied;
  }
  protected async applyApproval(s: IssueSessionRow, pending: ApprovalRequestRow, intent: ParsedUserIntent, channel: SessionChannel, active: Active,
    run: (session: IssueSessionRow, active: Active, prompt: string, grant?: NativeToolGrant) => Promise<void>,
    direct: (session: IssueSessionRow, active: Active, decision: ApprovalRequestRow) => Promise<void>) {
    const status = intent.type === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const comment = intent.comment && redactGitUrl(intent.comment, this.secrets);
    if (!await this.gateway.decide(pending, { status: status === 'REJECTED' ? 'rejected' : pending.approvalType === 'ASK_USER' ? 'answered' : 'approved',
      actorUsername: intent.username, source: intent.source ?? 'GitLab', comment }, channel)) return false;
    active.speaker = intent.username;
    active.speakerIds = [intent.userId];
    if (pending.approvalType === 'PLAN') {
      const approved = status === 'APPROVED';
      s.permissionMode = approved ? 'default' : 'plan';
      const instruction = approved ? '实施方案已获批准，请按方案开始实施。' : '实施方案未获批准，请重新调整方案。';
      const feedback = approved ? '附加说明：' : '修改意见：';
      await run(s, active, comment ? instruction + '\n' + feedback + comment : instruction);
    } else {
      const decision = (await this.repo.getApproval(pending.id))!;
      if (decision.status === 'APPROVED' && decision.approvalType === 'TOOL_USE') {
        if (isNativeTool(decision.toolName)) {
          const grant = { name: decision.toolName, input: decision.toolInput };
          await run(s, active, `请执行本轮已批准的 SDK 操作 ${grant.name}。参数：${JSON.stringify(grant.input)}。若沙箱仍拦截该操作，请改用受支持的扩展工具或只读方式，禁止重复或改写受限命令重试。\n${comment ?? ''}`, grant);
        } else await direct(s, active, decision);
      } else {
        const next = status === 'APPROVED' ? '请依据用户的回答继续处理。'
          : '该操作已被审批人拒绝，本轮禁止再次调用或修改描述/参数重试同一操作。';
        const grant = decision.approvalType === 'ASK_USER' && decision.status === 'APPROVED'
          ? { name: decision.toolName, input: decision.toolInput, answer: decision.decisionComment ?? '' } : undefined;
        await run(s, active, `GitLab 审批结果 ${status}，工具 ${decision.toolName}，参数 ${JSON.stringify(decision.toolInput)}。审批说明：${comment ?? ''}\n${next}`, grant);
      }
    }
    return true;
  }
  protected expire(s: IssueSessionRow, channel: SessionChannel, reason = '轮次已结束') {
    return this.gateway.expire(s, channel, reason);
  }
  protected async stop(s: IssueSessionRow) {
    if (!s.lockedByPod) return;
    // The database evaluates lease expiry. The caller then acquires the lease or retries on SessionBusy.
    await this.repo.requestStop(s.id, s.lockedByPod);
    const active = this.active.get(s.id);
    if (active?.owner === s.lockedByPod) active.controller.abort(new StopTurn());
  }
  protected async archiveWorktrees(sessionId: string) {
    for (const tree of await this.repo.listActiveWorktrees(sessionId)) await this.repo.archiveWorktree(tree.id);
  }
}
