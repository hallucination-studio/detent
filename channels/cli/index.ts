import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import type { DeepSeekHarnessOptions, SdkUserQuestionAnswer } from '@deepseek-ai/dsh-sdk-client';
import { classification, visible, type Authority, type ExecutionReceipt, type WakeupPayload } from '../../executor/contracts.ts';
import { assemble, isMalformedDecisionAttempt, MALFORMED_DECISION_HINT, parseDecisionBatch, redactOutbound } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard, sanitizeCardText } from '../../executor/cards.ts';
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
    const decision = parseDecisionBatch(source);
    if (!process.stdin.isTTY || !process.stdout.isTTY || proposal.owner.channel !== 'cli' ||
        thread.id !== digest(proposal.owner) || thread.root !== uid || uid !== process.getuid?.() ||
        decision?.kind !== 'approve' || !decision.proposalIds.includes(proposal.id) || !visible(proposal.owner.audience,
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

export function openTerminal(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const terminal = createInterface({ input, output });
  return { terminal, lines: terminal[Symbol.asyncIterator]() };
}

export function terminalQuestions(terminal: Interface, secrets: readonly string[] = []): NonNullable<DeepSeekHarnessOptions['onUserQuestion']> {
  const closed = new AbortController();
  const clean = (text: string) => sanitizeCardText(stripVTControlCharacters(text), secrets);
  terminal.once('close', () => closed.abort());
  return async (request, context) => {
    const signal = AbortSignal.any([closed.signal, context.signal]);
    const answers: SdkUserQuestionAnswer['answers'] = [];
    for (const { id, header, question, detail, options = [] } of request.questions) {
      if (signal.aborted) return { cancelled: true };
      const menu = options.map(({ label, description }, i) =>
        (i + 1) + '. ' + clean(label) + (description ? ' · ' + clean(description) : ''));
      const prompt = [header && clean(header), clean(question), detail && clean(detail), ...menu, '> '].filter(Boolean).join('\n');
      const line = await terminal.question(prompt, { signal }).catch(() => undefined);
      const value = line?.trim();
      if (!value || signal.aborted) return { cancelled: true };
      const choice = options.find((_, i) => String(i + 1) === value) ?? options.find(o => o.label === value);
      answers.push(choice ? { id, selected: [choice.label] } : { id, selected: [], custom: value });
    }
    return { answers };
  };
}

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
  const engine = trusted && createChannelEngine({
    channel: p.channel, permissionDomain: p.permissionDomain, gateway, relay: trusted.relay,
    reconcileQueue: trusted.reconcileQueue,
    checkLiveWatch: watch => checkLiveWatch(watch, { gateway }),
    async handleWakeup(record, wake, admit) {
      if (JSON.stringify(caseIdentity(p)) !== JSON.stringify(caseIdentity({ ...p, speakerId: record.speakerId,
        projectId: record.originProjectId, threadScope: record.threadScope, topic: record.originTopic,
        audience: record.audience, internal: record.internal }))) throw Error('ACCESS_DENIED');
      await admit();
      console.log(await ask(wakeupPrompt(wake.payload), false, true, wake.payload));
    },
  });
  async function ask(input: string, interactive = false, continuation = false, wakePayload?: WakeupPayload): Promise<string> {
    const decision = continuation ? undefined : parseDecisionBatch(input);
    if (!continuation && !decision && isMalformedDecisionAttempt(input)) return MALFORMED_DECISION_HINT;
    if (decision) {
      if (!gateway || !trusted || !engine) throw Error('UNVERIFIED');
      const replies: string[] = [];
      for (const id of decision.proposalIds) {
        const c = await gateway.proposal(id);
        const thread = await gateway.thread(id);
        if (!await verify() || c.id !== id || partition(p) !== partition(c.owner) || !visible(c.level, p.audience) ||
            !thread || thread.id !== digest(p) || thread.root !== owner.uid) throw Error('UNVERIFIED');
        if (decision.kind === 'reject') {
          if (!interactive || !process.stdin.isTTY || !process.stdout.isTTY || process.getuid?.() !== owner.uid)
            throw Error('UNVERIFIED');
          const rejectedBy = 'uid:' + owner.uid;
          const { reason } = decision;
          await gateway.rejectVote(id, rejectedBy, reason);
          await engine.settleRejectionAndContinue(c, { rejectedBy, ...(reason && { reason }), rejectedAt: new Date().toISOString() });
          replies.push('已记录拒绝 ' + id + (reason ? '：' + redactOutbound(reason, trusted.secrets, true) : '') + '。');
          continue;
        }
        let receipt = await gateway.receipt(id);
        if (decision.kind === 'inspect' || await gateway.voted(id)) {
          if (!receipt && !await gateway.voted(id)) throw Error('NO_DECISION');
          if (!receipt || ['waiting', 'unknown', 'partial'].includes(receipt.status)) receipt = await gateway.reconcile(c.effectId);
        } else if (!receipt || receipt.status === 'waiting') {
          if (!interactive) throw Error('UNVERIFIED');
          const voteSource = decision.proposalIds.length > 1 ? '同意 ' + id : input;
          await localAuthority(c, thread, voteSource);
          const vote = await gateway.authorizeVote(id, voteSource);
          if (!vote.ready) {
            replies.push(assemble(renderApprovalCard(c, true, trusted.cardKey, vote), trusted.secrets));
            continue;
          }
          receipt = await commitOnce(gateway, c, vote.grantId);
        }
        await engine.settleProposalAndContinue(c, receipt);
        replies.push(assemble(renderReceiptCard(c, receipt, trusted.cardKey), trusted.secrets));
      }
      return replies.join('\n\n');
    }
    if (trusted && !continuation && await verify()) {
      const record = await trusted.relay.findCaseByIdentity(caseIdentity(p));
      if (record) {
        await trusted.relay.clearRejectedDigests(record.caseId);
        await trusted.relay.reopenWaitingCase(record.caseId);
      }
    }
    const references = new Map<string, ExecutionReceipt | undefined>();
    const output = assemble(await brain.ask(p, input, verify, (ref, { receipt }) =>
      references.set(ref, receipt), undefined, { continuation, wakePayload }), trusted?.secrets);
    if (!references.size || !gateway || !trusted || !engine) return output;
    const cards = [];
    const caseRecord = await trusted.relay.findCaseByIdentity(caseIdentity(p));
    for (const [ref, dispatched] of references) {
      const c = await gateway.proposal(ref);
      if (!await verify() || partition(p) !== partition(c.owner) || !visible(c.level, p.audience)) throw Error('UNVERIFIED');
      let receipt = dispatched ?? await gateway.receipt(ref);
      if (!receipt || receipt.status === 'waiting') {
        receipt = await tryDelegatedAutoApprove({
          gateway, proposal: c, caseRecord,
          beforeCommit: async () => { if (!await verify()) throw Error('UNVERIFIED'); },
          settle: engine.settleProposalAndContinue,
        });
      } else await engine.settleProposalAndContinue(c, receipt);
      if (receipt && receipt.status !== 'waiting') {
        cards.push(assemble(renderReceiptCard(c, receipt, trusted.cardKey), trusted.secrets));
      } else {
        if (!await gateway.bound(ref)) await gateway.bind(ref, p, digest(p), owner.uid);
        cards.push(assemble(renderApprovalCard(c, true, trusted.cardKey), trusted.secrets));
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
