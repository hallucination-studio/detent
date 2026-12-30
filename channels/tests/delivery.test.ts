import { expect, it, vi } from 'vitest';
import type { ActionProposal, ApprovalThread, ExecutionReceipt, GatewayService } from '../../executor/contracts.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import { assemble, parseDecisionBatch, verifyReply, type GitLabClient, type Note, type OutboundPart } from '../../gitlab/src/index.ts';
import { settleProposalAndContinue, settleRejectionAndContinue, settleBatchAndContinue, type SettlementItem } from '../engine.ts';
import { deliveries, gitlabApprovalVerifier, gitlabAuthority } from '../gitlab/delivery.ts';
import { Colleague } from '../colleague.ts';
import { webhook } from '../gitlab/index.ts';
import { owner, proposal, receipt, scratch, using } from './fixtures.ts';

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
  const rejectVote = vi.fn();
  const authorizeVote = vi.fn<GatewayService['authorizeVote']>(() => ({ ready: true, grantId: 'single-use', approvedCount: 1, requiredCount: 1 }));
  const reconcile = vi.fn(() => r);
  const gateway = { proposal: () => p, thread: () => thread, bound: () => !!thread, voted: () => !!saved,
    bind, receipt: () => saved, rejectVote, authorizeVote, commit, reconcile } as unknown as GatewayService;
  const enqueueWakeup = vi.fn();
  const relay = { ensureCase: async () => ({ caseId: 'case' }), enqueueWakeup } as unknown as RelayStore;
  const settings = { client, botId: 99, projectId: 1, permissionDomain: 'ops', signingKey: crypto.randomUUID(),
    receiptDir: scratch(), cardKey: crypto.randomUUID(),
    onCardRejected: (c: ActionProposal, rejectedBy: string, reason?: string) =>
      settleRejectionAndContinue(c, { rejectedBy, reason, rejectedAt: new Date().toISOString() }, { relay }),
    onBatchSettled: (items: readonly SettlementItem[]) => settleBatchAndContinue(items, { relay }),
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
  return { p, r, root, notes, note, preview, room, check, createDiscussion, updateNote, resolveWriteAudience, gateway,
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
  expect(f.reconcile).not.toHaveBeenCalled();
  expect(f.commit).toHaveBeenCalledExactlyOnceWith(f.p.id, 'single-use');
});

it.each(['STALE_PROTECTION_EPOCH', 'PROTECTION_HELD'])(
  'seals one signed hold notice and marks %s as a permanent inbox conflict', async code => {
    const f = setup();
    await f.preview();
    const approval = f.note('同意 ' + f.p.id);
    f.authorizeVote.mockRejectedValue(Error(code));
    const client = f.settings.client;
    client.checkSpeakerAccess = vi.fn(async () => true);
    client.getNote = vi.fn(async () => approval);
    client.replyDiscussion = vi.fn(async (_project, _topic, thread, body) => {
      expect(thread).toBe('abc');
      const note = f.note(assemble(body));
      note.author = { id: f.settings.botId };
      return note;
    });
    const event = { object_kind: 'note', project: { id: 1 }, user: approval.author, issue: { iid: 2 },
      object_attributes: { id: approval.id, noteable_type: 'Issue', type: 'DiscussionNote', discussion_id: 'abc' } };
    const inbox = { claimNext: vi.fn().mockResolvedValueOnce({ eventKey: 'vote', payload: { kind: 'gitlab', event } }),
      markDone: vi.fn(), markFailed: vi.fn() };
    const brain = using(new Colleague({ apiKey: 'unused' }, f.gateway));
    const handler = using(webhook({ ...f.settings, brain, secret: 'hook', inbox: inbox as unknown as MysqlWebhookInbox }));
    expect(await handler.drainInbox()).toBe(1);
    expect(inbox.markDone).toHaveBeenCalledExactlyOnceWith('vote', expect.any(String), true);
    expect(inbox.markFailed).not.toHaveBeenCalled();
    expect(f.authorizeVote).toHaveBeenCalledOnce();
    expect(client.replyDiscussion).toHaveBeenCalledOnce();
    const notice = f.notes.at(-1)!.body;
    expect(notice).toContain('PROTECTION_HELD');
    expect(verifyReply(notice, f.settings.signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
    await expect(f.delivery.reply(f.p.id, 'approve', f.room, approval.id, f.check)).rejects.toThrow(code);
    expect(client.replyDiscussion).toHaveBeenCalledOnce();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
  });

it('keeps the original approval thread pending through preview retries and a partial vote', async () => {
  const f = setup();
  await f.preview();
  await f.preview();
  expect(f.createDiscussion).toHaveBeenCalledOnce();
  f.authorizeVote.mockReturnValueOnce({ ready: false, approvedCount: 1, requiredCount: 2 });
  await f.delivery.reply(f.p.id, 'approve', f.room, f.note('同意 ' + f.p.id).id, f.check);
  expect(verifyReply(f.root.body, f.settings.signingKey)).toMatchObject({ phase: 'running', status: 'waiting_approval' });
  expect(f.enqueueWakeup).not.toHaveBeenCalled();
  expect(f.commit).not.toHaveBeenCalled();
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

it.each([false, true])('remembers a verified refusal and prevents a later vote (partial approval %s)', async partial => {
  const f = setup();
  await f.preview();
  if (partial) {
    f.authorizeVote.mockReturnValueOnce({ ready: false, approvedCount: 1, requiredCount: 2 });
    await f.delivery.reply(f.p.id, 'approve', f.room, f.note('同意 ' + f.p.id).id, f.check);
  }
  await f.delivery.reply(f.p.id, 'reject', f.room, f.note('拒绝 ' + f.p.id).id, f.check);
  expect(f.gateway.rejectVote).toHaveBeenCalledExactlyOnceWith(f.p.id, 'gitlab:12');
  expect(verifyReply(f.root.body, f.settings.signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
  expect(f.root.body).not.toContain('同意');
  await expect(f.delivery.reply(f.p.id, 'approve', f.room, f.note('同意 ' + f.p.id).id, f.check))
    .rejects.toThrow('ALREADY_REJECTED');
  expect(f.commit).not.toHaveBeenCalled();
  expect(f.enqueueWakeup).toHaveBeenCalledOnce();
  expect(f.enqueueWakeup.mock.calls[0][0]).toMatchObject({ kind: 'APPROVAL_SETTLED',
    payload: { rejection: { proposalId: f.p.id, rejectedBy: 'gitlab:12' } } });
});

it('only accepts intact decision lines, with ordered unique codes and a reason only for rejection', () => {
  const a = 'D-12345678', b = 'D-ABCDEF12';
  expect(parseDecisionBatch('同意 ' + [a, b, a].join(' '))).toEqual({ kind: 'approve', proposalIds: [a, b] });
  expect(parseDecisionBatch('拒绝 ' + a + ' ' + b + '： 未验证 ')).toEqual({
    kind: 'reject', proposalIds: [a, b], reason: '未验证' });
  expect(parseDecisionBatch('查证 ' + a)).toEqual({ kind: 'inspect', proposalIds: [a] });
  for (const suffix of [' ', '\n'])
    expect(parseDecisionBatch('同意 ' + a + suffix)).toEqual({ kind: 'approve', proposalIds: [a] });
  for (const body of [' 同意 ' + a, '同意 ' + a + ': hey',
    '查证 ' + a + '：原因', '拒绝 ' + a + ': x\ny', '同意 ' + a + '  ' + b, '同意 ' + b.toLowerCase(),
    '> 同意 ' + a, '同意 ' + Array.from({ length: 17 }, (_, i) => 'D-' + String(i).padStart(8, '0')).join(' ')])
    expect(parseDecisionBatch(body), body).toBeUndefined();
});

it.each(['approve', 'reject'] as const)('binds each signed card, verifies every %s slice and resumes once', async action => {
  const f = setup(), p = f.p, q = proposal({ id: 'D-1111FFFF', effectId: 'e'.repeat(64), requestDigest: 'f'.repeat(64) });
  const ids = [p.id, q.id];
  const threads = new Map<string, ApprovalThread>();
  const saved = new Map<string, ExecutionReceipt>();
  const gateway: GatewayService = { ...f.gateway, proposal: id => id === p.id ? p : q,
    thread: id => threads.get(id), bound: id => threads.has(id), receipt: id => saved.get(id), voted: id => saved.has(id),
    bind(id, _owner, thread, root) { threads.set(id, { id: thread, root, boundAt: Date.now() }); },
    commit(id) { const r = receipt(id === p.id ? p : q); saved.set(id, r); return r; } };
  const client = f.settings.client;
  client.updateNote = vi.fn(async (_project, _topic, root, body) => {
    const n = f.notes.find(n => n.id === root)!;
    n.body = assemble(body);
    return n;
  });
  let lost = true;
  client.replyDiscussion = vi.fn(async (_project, _topic, thread, body) => {
    expect(thread).toBe('abc');
    const n = f.note(assemble(body));
    n.author = { id: 99 };
    if (lost) { lost = false; throw Error('network'); }
    return n;
  });
  const delivery = deliveries(f.settings, gateway);
  const preview = () => delivery.previewBatch(ids.map(proposalId => ({ proposalId })), owner, f.check);
  expect(await preview()).toEqual(['waiting_approval', 'waiting_approval']);
  await preview();
  expect(f.createDiscussion).toHaveBeenCalledOnce();
  expect(f.notes).toHaveLength(3);
  expect(f.notes[2].body).toContain('同意 ' + ids.join(' '));
  expect(verifyReply(f.notes[2].body, f.settings.signingKey)).toMatchObject({ phase: 'sealed' });
  for (const [i, id] of ids.entries()) {
    expect(threads.get(id)).toMatchObject({ id: 'abc', root: i + 1 });
    expect(verifyReply(f.notes[i].body, f.settings.signingKey)).toMatchObject({ status: 'waiting_approval' });
  }
  const authority = gitlabAuthority(f.settings);
  const single = f.note('同意 ' + p.id);
  await expect(authority(p, threads.get(p.id)!, JSON.stringify({ id: single.id, speaker: 12, proposalId: p.id })))
    .rejects.toThrow('UNVERIFIED_DECISION');
  const both = f.note('同意 ' + ids.join(' '));
  for (const proposalId of [undefined, q.id]) {
    await expect(authority(p, threads.get(p.id)!, JSON.stringify({ id: both.id, speaker: 12, proposalId })))
      .rejects.toThrow('UNVERIFIED_DECISION');
  }
  const n = action === 'approve' ? both : f.note('拒绝 ' + ids.join(' ') + '：缺少证据');
  const decide = () => delivery.batchReply(ids, action, f.room, n.id, f.check, action === 'reject' ? '缺少证据' : undefined);
  const original = threads.get(q.id)!;
  threads.set(q.id, { ...original, id: 'different' });
  await expect(decide()).rejects.toThrow('WRONG_THREAD');
  threads.set(q.id, { ...original, root: 1 });
  await expect(decide()).rejects.toThrow('UNVERIFIED_DECISION');
  expect(f.authorizeVote).not.toHaveBeenCalled();
  expect(gateway.rejectVote).not.toHaveBeenCalled();
  threads.set(q.id, original);
  await decide();
  await decide();
  expect(f.enqueueWakeup).toHaveBeenCalledOnce();
  const wake = f.enqueueWakeup.mock.calls[0][0];
  expect(wake.kind).toBe('APPROVAL_SETTLED');
  expect(wake.payload.data.batch).toMatchObject(ids.map(proposalId => action === 'approve'
    ? { proposalId, receipt: { proposalId } } : { proposalId, rejection: { rejectedBy: 'gitlab:12', reason: '缺少证据' } }));
  if (action === 'approve') expect(f.authorizeVote.mock.calls).toEqual(ids.map(proposalId =>
    [proposalId, JSON.stringify({ id: n.id, speaker: 12, proposalId })]));
  else {
    expect(gateway.rejectVote).toHaveBeenCalledTimes(2);
    for (const id of ids) expect(gateway.rejectVote).toHaveBeenCalledWith(id, 'gitlab:12', '缺少证据');
    expect(saved.size).toBe(0);
  }
});

it('recovers a signed discussion after a lost POST response without posting twice', async () => {
  const f = setup();
  const create = f.createDiscussion.getMockImplementation()!;
  f.createDiscussion.mockImplementationOnce(async (...args) => { await create(...args); throw Error('network'); });
  await expect(f.preview()).rejects.toThrow('network');
  expect(await f.preview()).toBe('waiting_approval');
  expect(f.createDiscussion).toHaveBeenCalledOnce();
});
