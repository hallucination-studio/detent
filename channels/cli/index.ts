import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { classification, visible, type Authority, type ExecutionReceipt, type ReviewSummary } from '../../executor/contracts.ts';
import { assemble, lookupReply, parseShortCodeReply } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { digest } from '../../executor/seal.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import type { ReconcileQueue } from '../../executor/relay/control-plane.ts';
import type { ApprovalVerifier } from '../approvals.ts';
import { checkLiveWatch } from '../gitlab/automation.ts';
import { commitOnce, createChannelEngine, tryDelegatedAutoApprove, wakeupPrompt } from '../engine.ts';
import { caseIdentity, partition, type Colleague, type Partition } from '../colleague.ts';

const cliApprovalVerifier: ApprovalVerifier = {
  kind: 'cli',
  async verify({ proposal, thread, source, challengeDigest }) {
    const uid = userInfo().uid;
    if (!process.stdin.isTTY || !process.stdout.isTTY || proposal.owner.channel !== 'cli' ||
        thread.id !== digest(proposal.owner) || thread.root !== uid || uid !== process.getuid?.() ||
        parseShortCodeReply(source) !== proposal.id || !visible(proposal.owner.audience,
          classification.parse(process.env.DETENT_CLI_CEILING ?? 'confidential'))) throw Error('LOCAL_IDENTITY_REQUIRED');
    return { challengeDigest, approverId: 'uid:' + uid, approved: true, assurance: 'local-tty' };
  },
};

export const localAuthority: Authority = async (c, thread, raw, mode) => {
  const challengeDigest = digest({ proposal: c, thread, source: raw });
  const decision = await cliApprovalVerifier.verify({ proposal: c, thread, source: raw, mode, challengeDigest });
  if (!decision.approved) throw Error('LOCAL_IDENTITY_REQUIRED');
  return decision.approverId;
};

export function cli(brain: Colleague, flags: { repo?: string; speaker?: string; domain?: string; audience?: string },
  trusted?: { cardKey: string; secrets: string[]; relay: RelayStore; reconcileQueue: ReconcileQueue }) {
  const owner = userInfo();
  const maximum = classification.parse(process.env.DETENT_CLI_CEILING ?? 'confidential');
  const p: Partition = {
    channel: 'cli', permissionDomain: flags.domain || 'local', speakerId: JSON.stringify([owner.uid, flags.speaker || owner.username]),
    audience: classification.parse(flags.audience ?? maximum), internal: false,
    projectId: resolve(flags.repo || '.'), topic: 'local', threadScope: 'terminal',
  };
  const verify = async () => userInfo().uid === owner.uid && visible(p.audience, maximum);
  const gateway = brain.gateway;
  const reviews = new Map<string, ReviewSummary>();
  const engine = trusted && createChannelEngine({
    channel: p.channel, permissionDomain: p.permissionDomain, gateway, relay: trusted.relay,
    reconcileQueue: trusted.reconcileQueue,
    checkLiveWatch: watch => checkLiveWatch(watch, { gateway }),
    async handleWakeup(record, wake, admit) {
      if (JSON.stringify(caseIdentity(p)) !== JSON.stringify(caseIdentity({ ...p, speakerId: record.speakerId,
        projectId: record.originProjectId, threadScope: record.threadScope, topic: record.originTopic,
        audience: record.audience, internal: record.internal }))) throw Error('ACCESS_DENIED');
      await admit();
      console.log(await ask(wakeupPrompt(wake.payload), false, true));
    },
  });
  async function ask(input: string, interactive = false, continuation = false): Promise<string> {
    const approve = !continuation && parseShortCodeReply(input);
    const id = !continuation && (approve || lookupReply(input));
    if (id && gateway && trusted && engine) {
      const c = await gateway.proposal(id);
      const thread = await gateway.thread(id);
      if (!await verify() || partition(p) !== partition(c.owner) || !visible(c.level, p.audience) ||
          !thread || thread.id !== digest(p) || thread.root !== owner.uid) throw Error('UNVERIFIED');
      let receipt = await gateway.receipt(id);
      if (!approve || await gateway.voted(id)) {
        if (receipt && receipt.status !== 'waiting' && receipt.status !== 'unknown' && receipt.status !== 'partial') {
          await engine.settleProposalAndContinue(c, receipt);
          return assemble(renderReceiptCard(c, receipt, trusted.cardKey), trusted.secrets);
        }
        if (!receipt && !await gateway.voted(id)) throw Error('NO_DECISION');
        receipt = await gateway.reconcile(c.effectId);
      } else if (!receipt || receipt.status === 'waiting') {
        if (!interactive) throw Error('UNVERIFIED');
        await localAuthority(c, thread, input);
        const vote = await gateway.authorizeVote(id, input);
        if (!vote.ready) return assemble(renderApprovalCard(c, true, trusted.cardKey, vote, reviews.get(id)), trusted.secrets);
        receipt = await commitOnce(gateway, c, vote.grantId);
      }
      await engine.settleProposalAndContinue(c, receipt);
      return assemble(renderReceiptCard(c, receipt, trusted.cardKey), trusted.secrets);
    }
    if (trusted && !continuation && await verify()) {
      const record = await trusted.relay.findCaseByIdentity(caseIdentity(p));
      if (record) {
        await trusted.relay.clearRejectedDigests(record.caseId);
        await trusted.relay.reopenWaitingCase(record.caseId);
      }
    }
    const references = new Map<string, { receipt?: ExecutionReceipt; review?: ReviewSummary }>();
    const output = assemble(await brain.ask(p, input, verify, (ref, { receipt, review }) =>
      references.set(ref, { receipt, review })), trusted?.secrets);
    if (!references.size || !gateway || !trusted || !engine) return output;
    const cards = [];
    const caseRecord = await trusted.relay.findCaseByIdentity(caseIdentity(p));
    for (const [ref, { receipt: dispatched, review }] of references) {
      const c = await gateway.proposal(ref);
      if (!await verify() || partition(p) !== partition(c.owner) || !visible(c.level, p.audience)) throw Error('UNVERIFIED');
      let receipt = dispatched ?? await gateway.receipt(ref);
      if (!receipt || receipt.status === 'waiting') {
        receipt = await tryDelegatedAutoApprove({
          gateway, proposal: c, caseRecord, review,
          beforeCommit: async () => { if (!await verify()) throw Error('UNVERIFIED'); },
          settle: engine.settleProposalAndContinue,
        });
      } else await engine.settleProposalAndContinue(c, receipt);
      if (receipt && receipt.status !== 'waiting') {
        cards.push(assemble(renderReceiptCard(c, receipt, trusted.cardKey), trusted.secrets));
      } else {
        if (!await gateway.bound(ref)) await gateway.bind(ref, p, digest(p), owner.uid);
        if (review) reviews.set(ref, review);
        cards.push(assemble(renderApprovalCard(c, true, trusted.cardKey, undefined, review), trusted.secrets));
        if (caseRecord) await trusted.relay.markCaseWaitingApproval(caseRecord.caseId);
      }
    }
    return cards.join('\n\n') + '\n\n---\n\n**AI 研判**\n\n' + output;
  }
  return Object.assign(ask, {
    async resume() {
      const record = await trusted?.relay.findCaseByIdentity(caseIdentity(p));
      if (record && engine) {
        await engine.drainReconciles();
        await engine.pollWatches(record.caseId);
      }
    },
    async close() { await engine?.close(); },
  });
}
