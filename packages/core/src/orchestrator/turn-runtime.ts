import { ColdHold, isNativeTool, type NativeToolGrant } from '../agent/permission-gate.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentRunner, TurnInput } from '../agent/runner.js';
import { TranscriptHydrator } from '../agent/transcript-hydrator.js';
import { formatUserError, NoteStreamer } from '../gitlab/note-streamer.js';
import { EphemeralSandbox, type TurnSandbox, type WorkspaceGitLab } from '../workspace/ephemeral-sandbox.js';
import type { AppConfig } from '../config.js';
import { LeaseLostError, type DetentRepository } from '../db/repository.js';
import type { ApprovalRequestRow, IssueSessionRow, ParsedUserIntent, SessionInboxRow } from '../types.js';
import { InteractionGateway } from './interaction-gateway.js';
import { configuredSecrets, logError, redactGitUrl, scrubJson, workspacePathFilter } from '../gitlab/redact.js';

import type { GitLabClient } from '../gitlab/client.js';
import { parseProjectRoleSourceKey, parseRolloutSourceKey } from './source-key.js';
import type { SessionChannel } from './channel.js';

export class SessionBusy extends Error {}
export class StopTurn extends Error {
  constructor(readonly reason: 'abort' | 'plan' = 'abort') {
    super(reason === 'plan' ? '> 📋 已切换至方案阶段，正在下方拟定实施方案。' : '本轮已中止。');
  }
}
export class TurnPrincipal {
  constructor(readonly userId?: number, readonly speaker?: string) {}

  get speakerIds(): readonly number[] {
    return this.userId ? [this.userId] : [];
  }

  static human(id: number, username: string) {
    return new TurnPrincipal(id, username);
  }
}

export type Active = {
  owner: string; controller: AbortController; ownsLease: boolean; principal: TurnPrincipal;
  claimed?: SessionInboxRow[]; dispatching?: boolean;
};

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
  private shutdown = new AbortController();
  beginShutdown() { this.shutdown.abort(new Error('服务正在停止，本轮已中断。')); }
  private webhookSignal = new AsyncLocalStorage<AbortSignal>();
  runWithSignal<T>(signal: AbortSignal, fn: () => Promise<T>) {
    return this.webhookSignal.run(signal, fn);
  }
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
      gitlab: WorkspaceGitLab & Pick<GitLabClient, 'hasApprovalPermission'>;
      runner: AgentRunner;
      channel: SessionChannel;
      approvalChannel?: SessionChannel;
      timeoutMs?: number;
      onPlanSubmitted: (plan: string) => Promise<void>;
    },
    execute: (start: StartTurn, controller: AbortController) => Promise<T>,
  ): Promise<T | ColdHold | undefined> {
    const { channel, runner } = options;
    // Cold holds cancel just the SDK turn. Lease loss and /abort cancel the entire operation.
    const { controller, dispose } = this.turnController(active, options.timeoutMs);
    const host = new EphemeralSandbox(this.config, this.repo, options.gitlab, controller.signal,
      project => this.mayReadProject(s, active, options.gitlab, project));
    let sandbox: TurnSandbox | undefined;
    let streamer: NoteStreamer | undefined;
    const secrets = this.secrets;
    const firstCodingTurn = s.lastMessageSeq === 0 && s.permissionMode === 'default';
    const interruptedStart = async () => {
      const reason = controller.signal.reason;
      if (!firstCodingTurn || s.lastMessageSeq !== 0 || !(reason instanceof StopTurn) || reason.reason !== 'plan') return false;
      const resources = await Promise.all([this.repo.listActiveWorktrees(s.id),
        this.repo.listSessionMergeRequests(s.id), this.repo.listSessionWatches(s.id)]);
      return resources.every(rows => rows.length === 0);
    };
    const start: StartTurn = async ({ heading, footer = '', summary = async () => '' }) => {
      controller.signal.throwIfAborted();
      const resume = !!s.agentSessionId && s.lastMessageSeq > 0;
      const note = await channel.createNote(heading + footer);
      s.activeNoteId = note.id;
      s.agentSessionId ??= randomUUID();
      s.status = s.permissionMode === 'plan' ? 'PLANNING' : 'CODING';
      await this.repo.updateSessionState(s.id, { status: s.status, permissionMode: s.permissionMode,
        activeNoteId: note.id, agentSessionId: s.agentSessionId }, s.lockedByPod);
      await channel.syncStatusLabel(s.status);
      const stream = new NoteStreamer(this.config.noteStreamThrottleMs,
        async (body, signal) => {
          // After orderly shutdown only the final edit of this turn's own note is allowed.
          if (!active.ownsLease && !(signal && this.shutdown.signal.aborted &&
              controller.signal.reason === this.shutdown.signal.reason &&
              await this.repo.renewSessionLease(s.id, active.owner, this.config.leaseTtlSeconds))) throw new LeaseLostError();
          signal?.throwIfAborted();
          if (signal) await channel.updateNote(note.id, body + footer, signal);
          else await channel.updateNote(note.id, body + footer);
        }, summary, secrets);
      streamer = stream;
      const workspace = await host.prepareTurnSandbox(s);
      sandbox = workspace;
      const { agentHome, workspaceRoot } = workspace;
      stream.scopeWorkspace(workspaceRoot);
      const transcripts = new TranscriptHydrator(this.repo, secrets);
      await transcripts.hydrateTranscriptToTmp(s, agentHome, workspaceRoot);
      const flush = async (handled = false, acknowledge = true) => {
        const before = s.lastMessageSeq;
        const claimed = acknowledge ? active.claimed?.slice() ?? [] : [];
        await transcripts.flushIncrementalTranscriptToMySql(s, agentHome, workspaceRoot, s.agentSessionId!, claimed.map(item => item.id));
        if (claimed.length && handled && !runner.managesTranscript && s.lastMessageSeq === before) {
          // Non-SDK runners can complete without a private JSONL. Checkpoint the inputs they handled.
          await transcripts.recordInboxCheckpoint(s, agentHome, workspaceRoot, formatInboxMessages(claimed, secrets), claimed.map(item => item.id));
        }
        if (s.lastMessageSeq > before) active.claimed?.splice(0, claimed.length);
      };
      const checkpoint = async (handled = true) => {
        try { await host.checkpoint(workspace, s.id); }
        catch (workspaceError) {
          try { await flush(false, false); }
          catch (transcriptError) { throw new AggregateError([workspaceError,transcriptError], [workspaceError,transcriptError].map(String).join('\n')); }
          throw workspaceError;
        }
        await flush(handled);
      };
      const runAgent = async (input: AgentPrompt) => {
        controller.signal.throwIfAborted();
        let result: string | undefined;
        try {
          result = await runner.run({ session: s, sandbox: workspace, controller, resume,
            ...input,
            checkpointWorkspace: async () => {
              controller.signal.throwIfAborted();
              await host.checkpoint(workspace, s.id);
            },
            drainInbox: () => host.serialize(async () => {
              const items = await this.drainInbox(s.id, active);
              if (items.length) {
                const projects = [...new Set((await this.repo.listActiveWorktrees(s.id)).map(tree => tree.targetProjectId))];
                for (let i = 0; i < projects.length; i += 8)
                  await Promise.all(projects.slice(i, i + 8).map(project => host.requireProjectRead(project)));
              }
              return items;
            }),
            extensionTools: [...input.gate.extensionTools.values()], externalMcpServers: input.gate.externalMcpServers,
            onTodoUpdate: (todos, parent) => stream.updateTodos(todos, parent),
            onSubagentUpdate: agent => stream.updateSubagent(agent),
            progress: step => stream.push(step), appendText: delta => stream.appendText(delta),
          });
        } finally {
          if (active.ownsLease) {
            if (controller.signal.reason instanceof ColdHold) await flush(result !== undefined);
            else if (!await interruptedStart()) await checkpoint(result !== undefined);
          }
        }
        controller.signal.throwIfAborted();
        // The caller may need to check a close request or publish an approval card first.
        return { result, publish: () => stream.finish(result) };
      };
      return { host, sandbox: workspace, streamer: stream, noteId: note.id, checkpoint, runAgent };
    };
    try {
      return await execute(start, controller);
    } catch (error) {
      const cause = controller.signal.reason ?? error;
      if (this.shutdown.signal.aborted && cause === this.shutdown.signal.reason) {
        try { await streamer?.finishInterrupted(this.shutdown.signal.reason.message); }
        catch (error) { logError('shutdown-note', error, secrets); }
        throw cause;
      }
      // A failed label sync after GitLab accepted closure cannot undo it.
      if (s.status === 'DONE' || !active.ownsLease) throw cause;
      if (error instanceof LeaseLostError) throw error;
      let hold: ColdHold | undefined;
      if (cause instanceof ColdHold) {
        if (cause.submittedPlan !== undefined) {
          // SDK shutdown emits the final trace after the plan card is published.
          // Drain its edit under the lease before a vote can update that same note.
          await Promise.all([cause.labelSync, streamer?.finish()]);
          await options.onPlanSubmitted(cause.submittedPlan);
        } else {
          await Promise.all([cause.labelSync, streamer?.finish(cause.message, { keepDraft: true })]);
          hold = cause;
        }
      } else {
        const stopped = cause instanceof StopTurn;
        const message = stopped ? cause.message : formatUserError(cause, secrets);
        const interrupted = controller.signal.aborted || error instanceof Error && error.name === 'AbortError';
        if (interrupted && streamer) {
          try { await streamer.finishInterrupted(message); }
          catch (error) { logError('interrupted-note', error, secrets); }
        }
        await this.expire(s, options.approvalChannel ?? channel, stopped ? '本轮已中止' : '轮次已结束');
        s.status = stopped ? 'IDLE' : 'FAILED';
        if (stopped && await interruptedStart()) s.agentSessionId = null;
        await this.repo.updateSessionState(s.id, { status: s.status, agentSessionId: s.agentSessionId }, s.lockedByPod);
        try { await channel.syncStatusLabel(s.status); }
        catch (error) { logError('turn-error-label', error, secrets); }
        if (!streamer) await channel.createNote(message);
        else if (!interrupted) await streamer.finish(message);
      }
      return hold;
    } finally {
      dispose();
      if (sandbox) await host.destroy(sandbox);
    }
  }
  protected async drainInbox(id: string, active: Active, sourceKind?: string) {
    active.controller.signal.throwIfAborted();
    const items = await this.repo.drainSessionInbox(id, active.owner, sourceKind);
    if (items.length) {
      (active.claimed ??= []).push(...items);
      // A continuation inherits its human speaker. Unattributed events use the session's bound projects.
      const latest = items.slice().reverse().find(item => item.senderId || !item.continuesTurn);
      if (latest) {
        const principal = latest.senderId && Number.isSafeInteger(latest.senderId) && latest.senderId > 0
          ? new TurnPrincipal(latest.senderId, latest.senderUsername ?? undefined) : new TurnPrincipal();
        await this.setPrincipal(id, active, principal);
      }
    }
    return items;
  }
  protected async setPrincipal(id: string, active: Active, principal: TurnPrincipal) {
    await this.repo.updateSessionState(id, { continuationSpeakerId: principal.userId ?? null }, active.owner);
    active.principal = principal;
  }
  protected async mayReadProject(session: IssueSessionRow, active: Active, gitlab: Pick<GitLabClient, 'hasApprovalPermission'>, project: number) {
    const { userId } = active.principal;
    if (userId) return gitlab.hasApprovalPermission(project, userId, 20);
    if (project !== session.hubProjectId) {
      const source = parseProjectRoleSourceKey(session.sourceKey) ?? parseRolloutSourceKey(session.sourceKey);
      if (project !== source?.project) {
        const bindings = await Promise.all([this.repo.listActiveWorktrees(session.id), this.repo.listSessionMergeRequests(session.id),
          this.repo.listSessionWatches(session.id)]);
        if (!bindings.some(rows => rows.some(row => row.targetProjectId === project))) return false;
      }
    }
    return true;
  }
  protected async speakerAuthorized(active: Active, gitlab: Pick<GitLabClient, 'hasApprovalPermission'>, projectId: number) {
    const { userId } = active.principal;
    return !!userId && gitlab.hasApprovalPermission(projectId, userId);
  }
  protected async withLease(
    s: IssueSessionRow,
    fn: (s: IssueSessionRow, a: Active) => Promise<void>,
    shouldWait?: () => Promise<boolean>,
    expiredAt?: Date,
  ) {
    const owner = this.config.podId + '/' + randomUUID();
    const ttl = this.config.leaseTtlSeconds;
    const webhook = this.webhookSignal.getStore();
    const signal = webhook ? AbortSignal.any([webhook, this.shutdown.signal]) : this.shutdown.signal;
    signal.throwIfAborted();
    const waitUntil = Date.now() + Math.max(1000, ttl * 1000);
    while (!(await this.repo.acquireSessionLease(s.id, owner, ttl, expiredAt))) {
      if (!shouldWait || Date.now() >= waitUntil) throw new SessionBusy('Session has an active turn');
      await delay(500, undefined, { signal });
      if (!(await shouldWait())) return;
    }
    const active: Active = { owner, controller: new AbortController(), ownsLease: true, principal: new TurnPrincipal() };
    const interrupt = () => {
      active.ownsLease = false;
      active.controller.abort(signal.reason);
    };
    const listener = addAbortListener(signal, interrupt);
    if (signal.aborted) interrupt();
    this.active.set(s.id, active);
    let checking = false;
    const timer = setInterval(
      async () => {
        if (checking || !active.ownsLease) return;
        checking = true;
        try {
          if (!(await this.repo.renewSessionLease(s.id, owner, ttl))) {
            active.ownsLease = false;
            active.controller.abort(Error('Turn lease expired'));
          } else if (await this.repo.stopRequested(s.id, owner)) {
            const current = await this.repo.getSession(s.id);
            active.controller.abort(new StopTurn(current?.planStopOwner === owner ? 'plan' : 'abort'));
          }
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
      const current = await this.repo.getSession(s.id);
      if (current?.lockedByPod !== owner) throw new LeaseLostError();
      active.controller.signal.throwIfAborted();
      active.principal = new TurnPrincipal(current.continuationSpeakerId ?? undefined);
      await fn(current, active);
    } finally {
      clearInterval(timer);
      listener[Symbol.dispose]();
      if (this.active.get(s.id) === active) this.active.delete(s.id);
      if (active.ownsLease) await this.repo.releaseSessionLease(s.id, owner);
    }
  }
  protected async recover(s: IssueSessionRow, channel: SessionChannel) {
    if (!['PLANNING', 'CODING'].includes(s.status)) return false;
    await this.expire(s, channel);
    if (s.recoveryAttempts >= this.config.watchdogMaxRecoveries) {
      await this.repo.expireSessionWatches(s.id);
      await this.repo.failRecovery(s.id, s.lockedByPod);
      await channel.createNote('自动恢复次数已用尽，请检查会话并重新发送待处理的指示。');
      await channel.syncStatusLabel('FAILED');
      return false;
    }
    s.recoveryAttempts += 1;
    await this.repo.updateSessionState(s.id, { recoveryAttempts: s.recoveryAttempts }, s.lockedByPod);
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
      actorUsername: intent.username, source: intent.source ?? 'GitLab', comment }, channel, { sessionId: s.id, owner: active.owner, userId: intent.userId }, intent.onCommitted)) return false;
    const decision = (await this.repo.getApproval(pending.id))!;
    await this.continueDecision(s, decision, intent, active, run, direct);
    return true;
  }
  protected async continueDecision(s: IssueSessionRow, decision: ApprovalRequestRow, intent: ParsedUserIntent, active: Active,
    run: (session: IssueSessionRow, active: Active, prompt: string, grant?: NativeToolGrant) => Promise<void>,
    direct: (session: IssueSessionRow, active: Active, decision: ApprovalRequestRow) => Promise<void>) {
    const { status, decisionComment: comment } = decision;
    const directWrite = status === 'APPROVED' && decision.approvalType === 'TOOL_USE' && !isNativeTool(decision.toolName);
    if (decision.dispatchState === 'QUEUED' && decision.approvalType !== 'PLAN' && !directWrite) {
      active.dispatching = true;
      if (status === 'APPROVED') await this.repo.transitionDispatch(decision, active.owner, 'QUEUED', 'IN_FLIGHT');
    }
    await this.setPrincipal(s.id, active, TurnPrincipal.human(intent.userId, intent.username));
    if (decision.approvalType === 'PLAN') {
      const approved = status === 'APPROVED';
      s.permissionMode = approved ? 'default' : 'plan';
      const instruction = approved ? '实施方案已获批准，请按方案开始实施。' : '实施方案未获批准，请重新调整方案。';
      const feedback = approved ? '附加说明：' : '修改意见：';
      const content = comment ? instruction + '\n' + feedback + comment : instruction;
      if (decision.dispatchState === 'QUEUED') {
        if (!await this.repo.stagePlanningInput({ sessionId: s.id, eventId: 'plan:' + decision.id,
          sourceKind: 'approval', senderUsername: intent.username, senderId: intent.userId, content }, active.owner, decision)) return;
        const items = await this.drainInbox(s.id, active);
        await run(s, active, items.length === 1 ? items[0].content : formatInboxMessages(items, this.secrets));
      } else await run(s, active, content);
      return;
    } else {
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
    if (decision.dispatchState === 'QUEUED' && !directWrite)
      await this.repo.transitionDispatch(decision, active.owner, status === 'REJECTED' ? 'QUEUED' : 'IN_FLIGHT', 'COMPLETED');

  }
  protected expire(s: IssueSessionRow, channel: SessionChannel, reason = '轮次已结束') {
    return this.gateway.expire(s, channel, reason);
  }
  protected async stop(s: IssueSessionRow, reason: 'abort' | 'plan' = 'abort') {
    if (!s.lockedByPod) return;
    // The database evaluates lease expiry. The caller then acquires the lease or retries on SessionBusy.
    await this.repo.requestStop(s.id, s.lockedByPod, reason);
    const active = this.active.get(s.id);
    if (active?.owner === s.lockedByPod) active.controller.abort(new StopTurn(reason));
  }
  protected async archiveWorktrees(sessionId: string, owner: string | null) {
    for (const tree of await this.repo.listActiveWorktrees(sessionId)) await this.repo.archiveWorktree(tree.id, owner);
  }
}
