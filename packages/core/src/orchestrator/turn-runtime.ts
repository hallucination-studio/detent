import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { ApprovalRequestRow, IssueSessionRow, ParsedUserIntent, SessionInboxRow } from '../types.js';
import type { SessionLifecycleHooks } from '../extensions.js';
import { configuredSecrets, logError, redactGitUrl } from '../gitlab/redact.js';
import { escapeTableCell, renderNote } from '../gitlab/note-streamer.js';
import { reportExpiredApprovals, resolveApproval } from './lifecycle.js';

import type { GitLabClient } from '../gitlab/client.js';
import type { SessionChannel } from './channel.js';

export class SessionBusy extends Error {}
export class StopTurn extends Error {}
export type Active = { owner: string; controller: AbortController; ownsLease: boolean; speaker?: string; speakerIds?: (number | null)[] };

export function formatInboxMessages(items: SessionInboxRow[], secret?: string | readonly string[]) {
  return redactGitUrl(items.map(item => `@${item.senderUsername ?? 'GitLab'}: ${item.content}`).join('\n\n'), secret);
}

export class TurnRuntime {
  protected active = new Map<string, Active>();
  protected readonly secrets: readonly string[];
  constructor(readonly config: AppConfig, readonly repo: DetentRepository, private hooks?: SessionLifecycleHooks) {
    this.secrets = configuredSecrets(config);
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
  protected async writeApprovalDecision(channel: SessionChannel, pending: ApprovalRequestRow, status: 'APPROVED' | 'REJECTED', username: string, comment?: string) {
    if (pending.approvalType !== 'ASK_USER' && pending.gitlabNoteId && channel.getNote) {
      try {
        const note = await channel.getNote(pending.gitlabNoteId);
        const user = '@' + escapeTableCell(username);
        const badge = status === 'APPROVED' ? '✅ **已批准** · 由 ' + user + ' 确认' :
          '❌ **已拒绝** · 由 ' + user + ' 拒绝' + (comment ? '（' + escapeTableCell(comment) + '）' : '');
        await channel.updateNote(pending.gitlabNoteId, renderNote(note.body + '\n\n> ' + badge, this.secrets));
      } catch (error) {
        logError('approval-note', error, this.secrets);
      }
    }
  }
  protected async applyApproval(s: IssueSessionRow, pending: ApprovalRequestRow, intent: ParsedUserIntent, channel: SessionChannel,
    run: (session: IssueSessionRow, active: Active, prompt: string, previous?: ApprovalRequestRow) => Promise<void>,
    direct?: (session: IssueSessionRow, active: Active, decision: ApprovalRequestRow) => Promise<void>, held?: Active) {
    const status = intent.type === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const comment = intent.comment && redactGitUrl(intent.comment, this.secrets);
    if (!(await resolveApproval(
      this.repo, s, pending.id, status, intent.username, comment, this.hooks?.onApprovalResolved, this.secrets,
    ))) return;
    const expected = pending.approvalType === 'PLAN' ? 'WAITING_PLAN' : 'WAITING_TOOL';
    const currentCard = async () => (await this.repo.getLatestApproval(s.id))?.id === pending.id;
    const resume = async (session: IssueSessionRow, active: Active) => {
      active.speaker = intent.username;
      active.speakerIds = [intent.userId];
      if (session.status !== expected || !await currentCard()) return;
      await this.writeApprovalDecision(channel, pending, status, intent.username, comment);
      if (pending.approvalType === 'PLAN') {
        const approved = status === 'APPROVED';
        session.permissionMode = approved ? 'default' : 'plan';
        const instruction = approved ? '实施方案已获批准，请按方案开始实施。' : '实施方案未获批准，请重新调整方案。';
        const feedback = approved ? '附加说明：' : '修改意见：';
        await run(session, active, comment ? instruction + '\n' + feedback + comment : instruction);
      } else {
        const decision = (await this.repo.getApproval(pending.id))!;
        if (direct && decision.status === 'APPROVED' && decision.approvalType === 'TOOL_USE') return direct(session, active, decision);
        let replay = '';
        if (decision.approvalType === 'TOOL_USE') {
          replay = status === 'APPROVED'
            ? '\n上次工具调用在执行前暂停。现在按上述原始参数调用该工具一次，依据工具实际返回的结果继续已批准的流程。还有可执行步骤时在本轮继续，遇到人工审批、评审或已登记的异步回调时再交接。'
            : '\n该操作已被审批人拒绝，本轮禁止再次调用或修改描述/参数重试同一操作，请直接汇报当前状态或用 AskUserQuestion 询问用户下一步。';
        }
        const prompt = `GitLab 审批结果 ${status}，工具 ${decision.toolName}，参数 ${JSON.stringify(decision.toolInput)}。审批说明：${comment ?? ''}${replay}`;
        await run(session, active, prompt, decision);
      }
    };
    if (held) return resume(s, held);
    await this.withLease(s, resume, async () => {
      const current = await this.repo.getSession(s.id);
      if (!current) return false;
      // A vote can arrive after the card appears but before its publisher saves WAITING_TOOL.
      const publishing = s.lockedByPod && current.lockedByPod === s.lockedByPod &&
        current.status === s.status && ['PLANNING', 'CODING'].includes(current.status);
      return (current.status === expected || !!publishing) && await currentCard();
    });
  }
  protected async expire(s: IssueSessionRow, channel?: SessionChannel, reason = '轮次已结束') {
    const ids = await this.repo.expirePendingApprovals(s.id, reason);
    await reportExpiredApprovals(this.repo, s, ids, channel, this.hooks?.onApprovalResolved, this.secrets);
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
