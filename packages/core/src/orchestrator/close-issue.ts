import type { PermissionMode } from '../types.js';
import { z } from 'zod';
import { defineExtensionTool, type ExtensionToolContext, type TurnProfile } from '../extensions.js';

export async function checkIssueClosure(
  profile: TurnProfile, { session, repo, permissionMode, approvalId }: Pick<ExtensionToolContext, 'session' | 'repo' | 'permissionMode' | 'approvalId'>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!profile.readonly && permissionMode === 'plan' && !profile.allowPlanCloseApproval) return { ok: false, reason: '方案尚未批准，禁止关闭工单' };
  const pending = await repo.getLatestPendingApproval(session.id);
  if (pending && pending.id !== approvalId) return { ok: false, reason: '尚有待审批项，禁止关闭工单' };
  const mrs = await repo.listSessionMergeRequests(session.id);
  if (mrs.some(mr => mr.mrState === 'opened')) return { ok: false, reason: '尚有未合并的 MR，禁止关闭工单' };
  if ((await repo.listSessionWatches(session.id, true)).length)
    return { ok: false, reason: '尚有未决的事件监听，请等待回调完成或先取消监听后再关闭工单' };
  return profile.canCloseIssue?.({ session, repo }) ?? { ok: true };
}

export function readonlyMayClose(profile?: TurnProfile) {
  return profile?.allowReadonlyClose === true && profile.assignedToBot === true && profile.closePolicy === 'auto' &&
    profile.enabledExtensionTools?.includes('detent_close_issue') === true;
}

export function createCloseIssueTool(profile: TurnProfile, permissionMode: PermissionMode, schedule: (request: { summary: string }) => void) {
  if ((profile.readonly && !readonlyMayClose(profile)) || (profile.closePolicy !== 'auto' && profile.closePolicy !== 'approve')) return;
  return defineExtensionTool({
    name: 'detent_close_issue',
    description: '全部验收条件满足后登记关单请求，轮末复核通过后关闭工单。',
    schema: { summary: z.string().trim().min(1).max(2000) },
    policy: profile.closePolicy === 'approve' || (permissionMode === 'plan' && profile.allowPlanCloseApproval)
      ? 'write' : 'workspace',
    async guard(_input, ctx) {
      const checked = await checkIssueClosure(profile, ctx);
      return checked.ok && profile.closePolicy === 'approve' ? { ok: true, policy: 'manual' } : checked;
    },
    describeApproval({ summary }, ctx) {
      return { icon: '✅', title: '工单闭环关闭审批',
        facts: [['操作', '验收通过后关闭本工单']], body: summary,
        approverHint: ctx.approverHint ?? '项目成员' };
    },
    async execute({ summary }) {
      schedule({ summary });
      return { scheduled: true, summary };
    },
  });
}
