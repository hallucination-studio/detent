import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import type { DeepSeekHarnessOptions, SdkUserQuestionAnswer } from '@deepseek-ai/dsh-sdk-client';
import { classification, visible, type Authority, type Partition } from '../../executor/contracts.ts';
import { assemble, parseApprovalReply, redactOutbound } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard, sanitizeCardText } from '../../executor/cards.ts';
import { digest } from '../../executor/seal.ts';

export const localAuthority: Authority = async (proposal, thread, source) => {
  const uid = userInfo().uid;
  if (!process.stdin.isTTY || !process.stdout.isTTY || proposal.owner.channel !== 'cli' ||
      thread.id !== digest(proposal.owner) || thread.root !== uid || uid !== process.getuid?.() ||
      source !== JSON.stringify([proposal.id, '同意']) || !visible(proposal.owner.audience,
        classification.parse(process.env.DETENT_CLI_CEILING ?? 'confidential'))) throw Error('LOCAL_IDENTITY_REQUIRED');
  return 'uid:' + uid;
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

import type { Colleague } from '../colleague.ts';

export function cli(brain: Colleague, flags: { repo?: string; speaker?: string; domain?: string; audience?: string },
  cardKey: string, secrets: string[]) {
  const owner = userInfo();
  const maximum = classification.parse(process.env.DETENT_CLI_CEILING ?? 'confidential');
  const p: Partition = {
    channel: 'cli', permissionDomain: flags.domain || 'local', speakerId: JSON.stringify([owner.uid, flags.speaker || owner.username]),
    audience: classification.parse(flags.audience ?? maximum), internal: false,
    projectId: resolve(flags.repo || '.'), topic: 'local', threadScope: 'terminal',
  };
  const verify = async () => userInfo().uid === owner.uid && visible(p.audience, maximum);
  const pending: import('../../executor/contracts.ts').ActionProposal[] = [];
  const gateway = brain.gateway;
  return async function ask(input: string, interactive = false) {
    const decision = parseApprovalReply(input);
    if (decision) {
      const c = pending.shift();
      if (!interactive || !gateway || !c || !await verify() || !process.stdin.isTTY || !process.stdout.isTTY)
        throw Error('UNVERIFIED');
      if (decision.kind === 'reject') {
        await gateway.rejectVote(c.id, 'uid:' + owner.uid);
        input = '用户拒绝了 ' + c.id + '，请勿重新提交。';
      } else {
        const vote = await gateway.authorizeVote(c.id, JSON.stringify([c.id, '同意']));
        if (!vote.ready) return '仍需其他审批人。';
        const receipt = await gateway.commit(c.id, vote.grantId);
        console.log(assemble(renderReceiptCard(c, receipt, cardKey), secrets));
        input = '执行回执，请继续核实。' + JSON.stringify(receipt);
      }
    }
    const result = await brain.ask(p, input, verify);
    for (const c of result.proposals) {
      await gateway!.bind(c.id, p, digest(p), owner.uid);
      pending.push(c);
    }
    const card = pending[0] && assemble(renderApprovalCard(pending[0], true, cardKey), secrets);
    return [assemble(result.text, secrets), card].filter(Boolean).join('\n\n');
  };
}
