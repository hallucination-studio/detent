import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { classification, visible } from '../../executor/index.ts';
import { assemble, lookupReply, parseShortCodeReply } from '../../gitlab/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../../executor/cards.ts';
import { digest } from '../../executor/seal.ts';
import type { Authority } from '../../executor/change.ts';
import type { ApprovalVerifier } from '../approvals.ts';
import { decide, reconcile } from '../executor.ts';
import { partition, type Colleague, type Partition } from '../colleague.ts';

const cliApprovalVerifier: ApprovalVerifier = {
  kind: 'cli',
  async verify({ change, thread, source, challengeDigest }) {
    const uid = userInfo().uid;
    if (!process.stdin.isTTY || !process.stdout.isTTY || change.owner.channel !== 'cli' ||
        thread.id !== digest(change.owner) || thread.root !== uid || uid !== process.getuid?.() ||
        parseShortCodeReply(source) !== change.id || !visible(change.owner.audience,
          classification.parse(process.env.DETENT_CLI_CEILING ?? 'confidential'))) throw Error('LOCAL_IDENTITY_REQUIRED');
    return { challengeDigest, approverId: 'uid:' + uid, approved: true, assurance: 'local-tty' };
  },
};

export const localAuthority: Authority = async (c, thread, raw, mode) => {
  const challengeDigest = digest({ change: c, thread, source: raw });
  const decision = await cliApprovalVerifier.verify({ change: c, thread, source: raw, mode, challengeDigest });
  if (!decision.approved) throw Error('LOCAL_IDENTITY_REQUIRED');
  return decision.approverId;
};

export function cli(brain: Colleague, flags: { repo?: string; speaker?: string; domain?: string; audience?: string },
  trusted?: { cardKey: string; secrets: string[] }) {
  const owner = userInfo();
  const maximum = classification.parse(process.env.DETENT_CLI_CEILING ?? 'confidential');
  const p: Partition = {
    channel: 'cli', permissionDomain: flags.domain || 'local', speakerId: JSON.stringify([owner.uid, flags.speaker || owner.username]),
    audience: classification.parse(flags.audience ?? maximum), internal: false,
    projectId: resolve(flags.repo || '.'), topic: 'local', threadScope: 'terminal',
  };
  const verify = async () => userInfo().uid === owner.uid && visible(p.audience, maximum);
  const executor = brain.executor;
  return async (input: string, interactive = false) => {
    const approve = parseShortCodeReply(input);
    const id = approve ?? lookupReply(input);
    if (id && executor && trusted) {
      const c = await executor.change(id);
      if (!await verify() || partition(p) !== partition(c.owner) || approve && !interactive) throw Error('UNVERIFIED');
      if (!await executor.bound(id)) throw Error('UNREGISTERED');
      const result = approve ? await decide(executor, id, input, async waiting => {
        console.log(assemble(renderReceiptCard(c, waiting, trusted.cardKey), trusted.secrets));
      }) : await reconcile(executor, id);
      return assemble(result.execution === 'waiting' && !await executor.voted(id) ? renderApprovalCard(c, true, trusted.cardKey)
        : renderReceiptCard(c, result, trusted.cardKey), trusted.secrets);
    }
    const references = new Set<string>();
    const output = assemble(await brain.ask(p, input, verify, ref => references.add(ref)), trusted?.secrets);
    if (!references.size || !executor || !trusted) return output;
    const cards = [];
    for (const ref of references) {
      const c = await executor.change(ref);
      if (!await verify() || partition(p) !== partition(c.owner)) throw Error('UNVERIFIED');
      if (!await executor.bound(ref)) await executor.bind(ref, p, digest(p), owner.uid);
      const result = await executor.status(ref);
      const parts = result.execution === 'waiting' && !await executor.voted(ref)
        ? renderApprovalCard(c, true, trusted.cardKey) : renderReceiptCard(c, result, trusted.cardKey);
      cards.push(assemble(parts, trusted.secrets));
    }
    return cards.join('\n\n') + '\n\n---\n\n**AI 研判**\n\n' + output;
  };
}
