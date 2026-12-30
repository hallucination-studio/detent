import type { GatewayService } from '../executor/contracts.ts';
import type { GitLabClient } from '../gitlab/src/index.ts';
import type { HubActivationApproval } from './approvals.ts';

export function createRemoteGatewayClient(baseUrl: string, token: string, send = fetch): GatewayService {
  const root = URL.parse(baseUrl);
  if (!root || baseUrl.includes('?') || baseUrl.includes('#') || root.username || root.password || root.search || root.hash || !(root.protocol === 'https:' ||
      root.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(root.hostname)))
    throw Error('INVALID_GATEWAY_URL');
  if (token.trim().length < 32 || /[\r\n]/.test(token)) throw Error('INVALID_GATEWAY_TOKEN');
  const url = root.href.replace(/\/$/, '') + '/rpc';
  async function call<T>(method: keyof GatewayService, args: unknown[]): Promise<T> {
    if (args.length && args.at(-1) === undefined) while (args.length && args.at(-1) === undefined) args.pop();
    const timeoutMs = method === 'dispatch' || method === 'commit' ? 630_000 : 120_000;
    const res = await send(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ method, args }) }).catch(() => { throw Error('GATEWAY_UNAVAILABLE'); });
    const data = await res.json().catch(() => undefined);
    if (!res.ok || data?.ok !== true) {
      if (res.status === 403) throw Error('FORBIDDEN');
      if (['WRONG_THREAD', 'INELIGIBLE', 'UNVERIFIED_DECISION', 'ALREADY_AUTHORIZED', 'ALREADY_REJECTED', 'STALE_PROPOSAL',
        'POLICY_NOT_DELEGATED', 'BUDGET_EXCEEDED', 'POLICY_CHANGED', 'EXPIRED', 'INVALID_BINDING', 'DUPLICATE_APPROVER',
        'PROTECTION_HELD', 'STALE_PROTECTION_EPOCH'].includes(data?.code))
        throw Error(data.code);
      throw Error('GATEWAY_UNAVAILABLE');
    }
    return data.value ?? undefined;
  }
  return {
    hubInfo: (...args) => call('hubInfo', args),
    listServices: (...args) => call('listServices', args),
    dispatch: (...args) => call('dispatch', args),
    sessionReadMark: (...args) => call('sessionReadMark', args),
    proposal: (...args) => call('proposal', args),
    bind: (...args) => call('bind', args),
    thread: (...args) => call('thread', args),
    bound: (...args) => call('bound', args),
    voted: (...args) => call('voted', args),
    votes: (...args) => call('votes', args),
    rejectVote: (...args) => call('rejectVote', args),
    authorizeVote: (...args) => call('authorizeVote', args),
    authorizeByPolicy: (...args) => call('authorizeByPolicy', args),
    authorizeAutoReview: (...args) => call('authorizeAutoReview', args),
    commit: (...args) => call('commit', args),
    receipt: (...args) => call('receipt', args),
    reconcile: (...args) => call('reconcile', args),
  };
}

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
