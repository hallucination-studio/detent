import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { internalNote, parseApprovalReply, verifyReply, type GitLabClient, type Topic } from '../../gitlab/src/index.ts';
import type { ActionProposal, Authority } from '../../executor/contracts.ts';
import { digest } from '../../executor/seal.ts';

export interface Settings {
  client: GitLabClient; projectId: number; botId: number; signingKey: string; permissionDomain: string;
  minApproverAccessLevel?: number;
  allowedProjectIds?: (projectId: number) => boolean;
}

export function refs(c: ActionProposal, key: string) {
  const ref = (kind: string, data: unknown) => createHmac('sha256', key).update(kind + '\n' + digest(data)).digest('hex');
  return { conversationRef: ref('delivery', c.owner), turnRef: ref('card', c) };
}

export function parseMinApproverAccessLevel(raw?: string) {
  return raw?.trim() ? z.coerce.number().int().min(30).max(50).parse(raw) : undefined;
}

export function gitlabAuthority(s: Settings, action: 'approve' | 'reject' = 'approve'): Authority {
  return async (proposal, thread, raw) => {
    const { id, speaker } = z.strictObject({ id: z.int().positive(), speaker: z.int().positive() }).parse(JSON.parse(raw));
    const { owner } = proposal;
    const project = Number(owner.projectId);
    const [kind, iid] = owner.topic.split('/');
    if (owner.channel !== 'gitlab' || owner.permissionDomain !== s.permissionDomain ||
        project !== s.projectId && !s.allowedProjectIds?.(project) || kind !== 'issue' && kind !== 'mr' ||
        speaker === s.botId || id <= thread.root) throw Error('WRONG_THREAD');
    const topic: Topic = { kind, iid: Number(iid) };
    const [human, discussion, audience] = await Promise.all([
      s.client.humanMember(project, speaker, s.minApproverAccessLevel),
      s.client.getDiscussion(project, topic, thread.id),
      s.client.resolveWriteAudience(project, topic, { internal: owner.internal, sourceNoteId: id,
        speakerId: speaker, discussionId: thread.id }),
    ]);
    const root = discussion.notes[0], reply = discussion.notes.find(n => n.id === id);
    const signed = root && verifyReply(root.body, s.signingKey);
    if (!human || !audience.verified || audience.level !== owner.audience || discussion.id !== thread.id ||
        discussion.individual_note !== false || !root || root.author.id !== s.botId || root.id !== thread.root ||
        internalNote(root) !== owner.internal || signed?.proposalId !== proposal.id ||
        signed.turnRef !== refs(proposal, s.signingKey).turnRef || !reply || reply.author.id !== speaker ||
        reply.system !== false || parseApprovalReply(reply.body)?.kind !== action) throw Error('UNVERIFIED_DECISION');
    return 'gitlab:' + speaker;
  };
}
