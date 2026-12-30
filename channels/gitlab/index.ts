import { internalNote, parseApprovalReply, signedReply, verifyReply, type Topic } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { visible, type Partition } from '../../executor/contracts.ts';
import type { Colleague } from '../colleague.ts';
import { gitlabAuthority, refs, type Settings } from './delivery.ts';
import type { GitLabHookEvent } from './events.ts';

export function webhook(s: Settings & { brain: Colleague; cardKey: string }) {
  const { client, brain, botId, signingKey, cardKey } = s;
  const gateway = brain.gateway;
  return async function deliver(event: GitLabHookEvent) {
    if (event.object_kind === 'push' || event.object_kind === 'pipeline') return;
    const { user, object_attributes: attrs, project: { id: project } } = event;
    const allowed = () => project === s.projectId || !!s.allowedProjectIds?.(project);
    if (!allowed() || user.id === botId || attrs.system) return;
    const note = event.object_kind === 'note';
    if (note ? attrs.action && attrs.action !== 'create' : attrs.action !== 'open') return;
    const kind = event.object_kind === 'issue' || note && event.issue ? 'issue' : 'mr';
    const iid = note ? (event.issue ?? event.merge_request)?.iid : attrs.iid;
    if (!iid) return;
    const topic: Topic = { kind, iid };
    const origin = note ? await client.getNote(project, topic, attrs.id) : undefined;
    if (origin && (origin.author.id !== user.id || origin.system !== false || origin.id !== attrs.id)) return;
    const internal = origin ? internalNote(origin) : false;
    const discussionId = origin?.type === 'DiscussionNote' ? attrs.discussion_id : undefined;
    if (origin?.type === 'DiscussionNote' && !discussionId) return;
    async function access(speakerId: number, sourceNoteId?: number, thread?: string) {
      const [member, audience] = await Promise.all([
        client.checkSpeakerAccess(project, speakerId, internal ? 30 : 20),
        client.resolveWriteAudience(project, topic, { internal, sourceNoteId, speakerId, discussionId: thread }),
      ]);
      if (!allowed() || !member || !audience.verified) throw Error('ACCESS_DENIED');
      return audience.level;
    }
    const audience = await access(user.id, origin?.id, discussionId);
    const room: Partition = { channel: 'gitlab', permissionDomain: s.permissionDomain, projectId: project,
      topic: kind + '/' + iid, threadScope: discussionId ? 'discussion/' + discussionId : 'timeline',
      internal, audience, speakerId: String(user.id) };
    async function run(owner: Partition, input: string, sourceNoteId?: number) {
      const thread = owner.threadScope.startsWith('discussion/') ? owner.threadScope.slice(11) : undefined;
      const verify = async () => await access(Number(owner.speakerId), sourceNoteId, thread) === owner.audience;
      const send = async (text: string) => {
        if (!await verify()) throw Error('ACCESS_DENIED');
        return thread ? client.replyDiscussion(project, topic, thread, text, internal)
          : client.createNote(project, topic, text, internal);
      };
      const result = await brain.ask(owner, input, verify).catch(async () => {
        await send('本轮执行中断。请核对已有回执，尚未确认的操作请勿重发。');
      });
      if (!result) return;
      if (gateway) for (const c of result.proposals) {
        if (!await verify() || !visible(c.level, audience)) throw Error('ACCESS_DENIED');
        const body = signedReply(renderApprovalCard(c, true, cardKey), {
          v: 2, ...refs(c, signingKey), proposalId: c.id, sourceNoteId, phase: 'running',
          status: 'waiting_approval', time: new Date().toISOString(),
        }, signingKey);
        const d = await client.createDiscussion(project, topic, body, internal);
        const root = d.notes[0];
        if (!root || root.author.id !== botId || verifyReply(root.body, signingKey)?.proposalId !== c.id)
          throw Error('CARD_NOT_CONFIRMED');
        await gateway.bind(c.id, owner, d.id, root.id);
      }
      if (result.text.trim()) await send(result.text);
    }
    if (!origin) {
      const item = kind === 'issue' ? await client.getIssue(project, iid) : await client.getMergeRequest(project, iid);
      if (item.author?.id === user.id && item.iid === iid && item.title)
        await run(room, [item.title, item.description].filter(Boolean).join('\n\n'));
      return;
    }
    const decision = parseApprovalReply(origin.body);
    if (!decision) return run(room, origin.body, origin.id);
    if (!discussionId || !gateway) return;
    const discussion = await client.getDiscussion(project, topic, discussionId);
    const signed = verifyReply(discussion.notes[0]?.body ?? '', signingKey);
    const id = signed?.proposalId;
    if (!id) return;
    const [c, thread] = await Promise.all([gateway.proposal(id), gateway.thread(id)]);
    const owner = c.owner;
    if (thread?.id !== discussionId || thread.root !== discussion.notes[0].id || Number(owner.projectId) !== project ||
        owner.topic !== room.topic || owner.internal !== internal || owner.audience !== audience ||
        owner.permissionDomain !== room.permissionDomain || !visible(c.level, audience)) throw Error('WRONG_THREAD');
    const raw = JSON.stringify({ id: origin.id, speaker: user.id });
    let input: string;
    if (decision.kind === 'reject') {
      const who = await gitlabAuthority(s, 'reject')(c, thread, raw);
      await gateway.rejectVote(id, who, decision.reason);
      input = '审批人拒绝了 ' + id + (decision.reason ? '（原因：' + decision.reason + '）' : '') + '，请勿重新提交。';
    } else {
      let vote;
      try { vote = await gateway.authorizeVote(id, raw); }
      catch (err) {
        if (err instanceof Error && err.message === 'ALREADY_AUTHORIZED') return;
        throw err;
      }
      if (!vote.ready) return;
      const receipt = await Promise.resolve(gateway.commit(id, vote.grantId)).catch(() => gateway.receipt(id));
      if (await access(user.id, origin.id, discussionId) !== audience) return;
      await client.replyDiscussion(project, topic, discussionId,
        receipt ? renderReceiptCard(c, receipt, cardKey) : '执行结果未知，禁止重发，请只读查证。', internal)
        .catch(() => console.warn('RECEIPT_DELIVERY_FAILED', id));
      input = '请继续核实原任务，未知结果禁止重发。执行回执\n' + JSON.stringify(receipt ?? { id, status: 'unknown' });
    }
    await run(owner, input, signed.sourceNoteId);
  };
}
