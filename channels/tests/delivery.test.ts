import { expect, it, vi } from 'vitest';
import type { ActionProposal, ApprovalThread, ExecutionReceipt, GatewayService } from '../../executor/contracts.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import { assemble, verifyReply, type GitLabClient, type Note, type OutboundPart } from '../../gitlab/src/index.ts';
import { settleProposalAndContinue } from '../engine.ts';
import { deliveries, gitlabApprovalVerifier, gitlabAuthority } from '../gitlab/delivery.ts';
import { owner, proposal, receipt, scratch } from './fixtures.ts';

vi.mock('../../executor/cards.ts', async () => {
  const { outbound } = await import('../../gitlab/src/index.ts');
  return {
    renderApprovalCard: (p: ActionProposal, registered: boolean) =>
      [outbound.prose(registered ? '同意 ' + p.id : 'unregistered')],
    renderReceiptCard: (_p: ActionProposal, r: ExecutionReceipt) => [outbound.prose(r.summary)],
  };
});

function setup() {
  const p = proposal(), r = receipt(p);
  const root: Note = { id: 1, author: { id: 99 }, internal: false, body: '', system: false };
  const notes = [root];
  const discussion = { id: 'abc', individual_note: false, notes };
  const createDiscussion = vi.fn(async (_pid: number, _topic: unknown, body: OutboundPart[]) => {
    root.body = assemble(body);
    expect(root.body).not.toContain('同意');
    return discussion;
  });
  const updateNote = vi.fn(async (_pid: number, _topic: unknown, _root: number, body: OutboundPart[]) => {
    root.body = assemble(body);
    return root;
  });
  const resolveWriteAudience = vi.fn().mockResolvedValue({ verified: true, level: owner.audience, internal: false });
  const client = { createDiscussion, getDiscussion: async () => discussion, updateNote, resolveWriteAudience,
    listDiscussions: async () => [discussion], humanMember: async () => true, replyDiscussion: vi.fn() } as unknown as GitLabClient;
  let thread: ApprovalThread | undefined;
  let saved: ExecutionReceipt | undefined;
  const bind = vi.fn((_id, _owner, id, root) => { thread = { id, root, boundAt: Date.now() }; });
  const commit = vi.fn(() => { saved = r; return r; });
  const authorizeVote = vi.fn(() => ({ ready: true, grantId: 'single-use', approvedCount: 1, requiredCount: 1 }));
  const reconcile = vi.fn(() => r);
  const gateway = { proposal: () => p, thread: () => thread, bound: () => !!thread, voted: () => !!saved,
    bind, receipt: () => saved, authorizeVote, commit, reconcile } as unknown as GatewayService;
  const enqueueWakeup = vi.fn();
  const relay = { ensureCase: async () => ({ caseId: 'case' }), enqueueWakeup } as unknown as RelayStore;
  const settings = { client, botId: 99, projectId: 1, permissionDomain: 'ops', signingKey: crypto.randomUUID(),
    receiptDir: scratch(), cardKey: crypto.randomUUID(),
    onCardSettled: (c: ActionProposal, receipt: ExecutionReceipt) => settleProposalAndContinue(c, receipt, { relay }) };
  const delivery = deliveries(settings, gateway);
  const check = async () => {
    if (!(await resolveWriteAudience()).verified) throw Error('AUDIENCE_CHANGED');
  };
  const preview = () => delivery.preview(p.id, owner, check);
  const room = { ...owner, threadScope: 'discussion/abc', speakerId: '12' };
  function note(body: string) {
    const time = new Date().toISOString();
    const n: Note = { id: notes.length + 1, author: { id: 12 }, body, internal: false,
      created_at: time, updated_at: time, system: false };
    notes.push(n);
    return n;
  }
  return { p, r, root, note, preview, room, check, createDiscussion, updateNote, resolveWriteAudience, gateway,
    bind, commit, authorizeVote, reconcile, settings, delivery, enqueueWakeup };
}

it('publishes a signed preview, binds its real discussion and commits once before resuming', async () => {
  const f = setup();
  expect(await f.preview()).toBe('waiting_approval');
  expect(f.bind).toHaveBeenCalledExactlyOnceWith(f.p.id, owner, 'abc', 1, undefined);
  expect(f.bind).toHaveBeenCalledBefore(f.updateNote);
  expect(verifyReply(f.root.body, f.settings.signingKey)).toMatchObject({ v: 2, status: 'waiting_approval' });
  const n = f.note('同意 ' + f.p.id);
  const verified = await gitlabApprovalVerifier(f.settings).verify({
    proposal: f.p, thread: (await f.gateway.thread(f.p.id))!, challengeDigest: 'digest',
    source: JSON.stringify({ id: n.id, speaker: 12 }),
  });
  await expect(gitlabAuthority(f.settings)(f.p, (await f.gateway.thread(f.p.id))!,
    JSON.stringify({ id: n.id, speaker: 13 }))).rejects.toThrow('UNVERIFIED_DECISION');
  expect(verified).toEqual({ approved: true, approverId: 'gitlab:12', challengeDigest: 'digest' });
  await f.delivery.reply(f.p.id, 'approve', f.room, n.id, f.check);
  expect(f.enqueueWakeup).toHaveBeenCalledWith(expect.objectContaining({ kind: 'APPROVAL_SETTLED',
    payload: expect.objectContaining({ receipt: f.r }) }));
  expect(verifyReply(f.root.body, f.settings.signingKey)).toMatchObject({ phase: 'sealed', status: 'done' });
  await f.delivery.reply(f.p.id, 'approve', f.room, n.id, f.check);
  await f.delivery.reply(f.p.id, 'inspect', f.room, f.note('查证 ' + f.p.id).id, f.check);
  expect(f.reconcile).toHaveBeenCalledExactlyOnceWith(f.p.effectId);
  expect(f.commit).toHaveBeenCalledExactlyOnceWith(f.p.id, 'single-use');
});

it('persists settlement even when GitLab cannot update the receipt card', async () => {
  const f = setup();
  await f.preview();
  f.updateNote.mockRejectedValueOnce(Error('network'));
  await expect(f.delivery.reply(f.p.id, 'approve', f.room, f.note('同意 ' + f.p.id).id, f.check)).rejects.toThrow('network');
  expect(f.enqueueWakeup).toHaveBeenCalledOnce();
  expect(f.commit).toHaveBeenCalledOnce();
});

it('fails closed for uncertain audience, wrong discussion, edited, multiline or old protocol replies', async () => {
  const f = setup();
  f.resolveWriteAudience.mockResolvedValueOnce({ verified: false });
  await expect(f.preview()).rejects.toThrow('AUDIENCE_CHANGED');
  expect(f.createDiscussion).not.toHaveBeenCalled();
  await f.preview();
  const n = f.note('同意 ' + f.p.id);
  await expect(f.delivery.reply(f.p.id, 'approve', { ...f.room, threadScope: 'timeline' }, n.id, f.check))
    .rejects.toThrow('WRONG_THREAD');
  const approve = () => f.delivery.reply(f.p.id, 'approve', f.room, n.id, f.check);
  n.updated_at = new Date(0).toISOString();
  await expect(approve()).rejects.toThrow('UNVERIFIED_DECISION');
  n.updated_at = n.created_at;
  n.body += '\nmore';
  await expect(approve()).rejects.toThrow('UNVERIFIED_DECISION');
  n.body = '同意 ' + f.p.id;
  f.root.body = f.root.body.replace('"v":2', '"v":1');
  await expect(approve()).rejects.toThrow('UNVERIFIED_DECISION');
  expect(f.authorizeVote).not.toHaveBeenCalled();
  expect(f.commit).not.toHaveBeenCalled();
});

it('remembers a verified refusal and prevents a later vote', async () => {
  const f = setup();
  await f.preview();
  await f.delivery.reply(f.p.id, 'reject', f.room, f.note('拒绝 ' + f.p.id).id, f.check);
  await expect(f.delivery.reply(f.p.id, 'approve', f.room, f.note('同意 ' + f.p.id).id, f.check))
    .rejects.toThrow('ALREADY_REJECTED');
  expect(f.commit).not.toHaveBeenCalled();
  expect(f.enqueueWakeup).not.toHaveBeenCalled();
});

it('recovers a signed discussion after a lost POST response without posting twice', async () => {
  const f = setup();
  const create = f.createDiscussion.getMockImplementation()!;
  f.createDiscussion.mockImplementationOnce(async (...args) => { await create(...args); throw Error('network'); });
  await expect(f.preview()).rejects.toThrow('network');
  expect(await f.preview()).toBe('waiting_approval');
  expect(f.createDiscussion).toHaveBeenCalledOnce();
});
