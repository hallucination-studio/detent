import type { Decision, DetentRepository } from '../db/repository.js';
import type { SessionLifecycleHooks } from '../extensions.js';
import { redactGitUrl } from '../gitlab/client.js';
import { logError } from '../gitlab/redact.js';
import { renderNote } from '../gitlab/note-streamer.js';
import type { SessionChannel } from './channel.js';
import type { IssueSessionRow } from '../types.js';

// An observer failure must not undo a committed decision or strand a waiting turn.
export async function notifyHook(notify: () => void | Promise<void>, secret?: string | readonly string[]) {
  try {
    await notify();
  } catch (error) {
    console.error(redactGitUrl(error instanceof Error ? error.message : String(error), secret));
  }
}

export async function resolveApproval(
  repo: DetentRepository, session: IssueSessionRow, id: string,
  status: Decision, user: string, comment?: string, hook?: SessionLifecycleHooks['onApprovalResolved'], secret?: string | readonly string[],
) {
  if (!(await repo.resolveApprovalRequest(id, status, user, comment))) return false;
  if (hook) await notifyHook(async () => hook((await repo.getApproval(id))!, session), secret);
  return true;
}

export async function reportExpiredApprovals(repo: DetentRepository, session: IssueSessionRow, ids: string[],
  channel?: Partial<Pick<SessionChannel, 'getNote' | 'updateNote'>>, hook?: SessionLifecycleHooks['onApprovalResolved'], secrets?: readonly string[]) {
  await Promise.all(ids.map(async id => {
    try {
      const approval = (await repo.getApproval(id))!;
      if (hook) await notifyHook(() => hook(approval, session), secrets);
      if (!approval.gitlabNoteId || !channel?.updateNote) return;
      const old = await channel.getNote?.(approval.gitlabNoteId);
      const badge = '⏹️ **已失效** · ' + approval.decisionComment;
      await channel.updateNote(approval.gitlabNoteId, renderNote([badge, old?.body].filter(Boolean).join('\n\n'), secrets));
    } catch (error) {
      logError('expired-approval-note', error, secrets);
    }
  }));
}
