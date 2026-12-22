import type { Grant } from '../../clearinghouse/src/index.ts';
import type { ActionProposal, ApprovalSourceVerifier, ApprovalThread, ApprovalVote, Authority } from '../contracts.ts';
import { digest } from '../seal.ts';

export function authorityFromVerifier(verifier: ApprovalSourceVerifier,
  options: { assurance?: string; audienceId?: string } = {}): Authority {
  const { assurance, audienceId } = options;
  return async (proposal, thread, source, mode) => {
    const challengeDigest = digest({ proposal, thread, source, mode, assurance, audienceId });
    const decision = await verifier.verify({ proposal, thread, source, mode, challengeDigest, assurance, audienceId });
    if (decision.approved !== true || !decision.approverId?.trim() || decision.challengeDigest !== challengeDigest ||
        assurance !== undefined && decision.assurance !== assurance ||
        audienceId !== undefined && decision.audienceId !== audienceId) throw Error('UNVERIFIED_APPROVAL');
    return decision.approverId;
  };
}

export const targetDigest = (p: ActionProposal) => digest([p.resourceScope, p.serviceId, p.effectId, p.requestDigest]);

export function grantFor(proposal: ActionProposal, thread: ApprovalThread, vote: ApprovalVote): Grant {
  const changeDigest = digest({ proposal, thread, vote });
  return { grantId: digest([proposal.id, changeDigest]), issueRef: proposal.id, singleUse: true,
    resourceScope: proposal.resourceScope, grantedBudget: 1, authorizedTargetsDigest: targetDigest(proposal), changeDigest,
    authorization: vote.policyRef ? 'policy' : proposal.owner.channel, approverId: vote.approver,
    expiresAt: proposal.expiresAt, ...(vote.approvalNoteRef && { approvalNoteRef: vote.approvalNoteRef }) };
}
