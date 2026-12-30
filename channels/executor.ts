export { createGatewayClient as createRemoteGatewayClient } from '../executor/service.ts';
import type { GitLabClient } from '../gitlab/src/index.ts';
import type { HubActivationApproval } from './approvals.ts';

export async function resolveGitLabRevisionApproval(
  client: GitLabClient,
  hubProjectId: number | string,
  sha: string,
  botId?: string,
): Promise<HubActivationApproval | undefined> {
  const merged = await client.listMergedMergeRequestsForCommit(hubProjectId, sha);
  const matching = merged.filter(item => item.state === 'merged' && (item.merge_commit_sha === sha ||
    !item.merge_commit_sha && item.sha === sha));
  if (matching.length !== 1) return;
  const [mr] = matching;
  if (!mr?.author?.id) return undefined;
  const approvals = await client.getMergeRequestApprovals(hubProjectId, mr.iid);
  if (!approvals.approved) return;
  const approverIds: string[] = [];
  for (const { user } of approvals.approved_by ?? []) {
    if (!user || user.bot || user.id === mr.author.id || String(user.id) === botId ||
        !Number.isSafeInteger(user.id) || user.id < 1) continue;
    if (await client.humanMember(hubProjectId, user.id, 30)) approverIds.push('gitlab:' + user.id);
  }
  if (!approverIds.length) return;
  return {
    authorId: 'gitlab:' + mr.author.id,
    approverIds: [...new Set(approverIds)],
    mrIid: mr.iid,
    sourceSha: sha,
    ...(botId ? { botId: 'gitlab:' + botId } : {}),
  };
}
