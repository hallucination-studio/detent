import type { Partition } from '../channels/colleague.ts';
import { inspect } from './connectors/registry.ts';
import { visible, observation, redactSecretsOnly, type Limits } from './connectors/types.ts';
import type { Result } from './change.ts';
import { scrub } from './exchange/http.ts';
import type { ExecutorService } from './service.ts';
import type { Executor } from './execution.ts';
import { digest } from './seal.ts';

// Call only after checking the destination audience. The executor verified the original bytes.
export function safeVerifiedOutput({ verifiedOutput, outputDigest }: Result, maxBytes = 4096, secrets: readonly string[] = []) {
  if (verifiedOutput === undefined) return;
  const truncated = { _truncated: true, outputDigest };
  if (Buffer.byteLength(JSON.stringify(verifiedOutput)) > maxBytes) return truncated;
  const clean = scrub(verifiedOutput, secrets);
  const json = JSON.stringify(clean);
  if (Buffer.byteLength(json) > maxBytes) return truncated;
  return redactSecretsOnly(json, secrets) === json ? clean : { _redacted: true };
}

// Close over a verified room. Neither the token nor the candidate can select an authority or an owner.
export function proposals(executor: Executor, room: Partition, reference: (id: string) => void | Promise<void>): ProposalTools;
export function proposals(executor: ExecutorService, room: Partition, reference: (id: string) => void | Promise<void>): ProposalTools | Promise<ProposalTools>;
export function proposals(executor: ExecutorService, room: Partition, reference: (id: string) => void | Promise<void>) {
  const allowed = executor.available(room);
  return Array.isArray(allowed) ? tools(executor, room, reference, allowed)
    : allowed.then(regs => tools(executor, room, reference, regs));
}

function tools(executor: ExecutorService, room: Partition, reference: (id: string) => void | Promise<void>,
  allowed: Awaited<ReturnType<ExecutorService['available']>>) {
  return {
    operations: allowed.map(({ policy: { operation, target, action } }) => ({ operation, target, kind: action.kind,
      input: action.kind === 'git' ? { base: action.base, baseFieldFormat: '40- or 64-hex commit SHA on branch ' + action.base,
        paths: action.paths, fields: ['base', 'files', 'deleteFiles', 'branchName', 'title', 'summary'],
        allowedBranchPrefixes: action.allowedBranchPrefixes }
        : action.kind === 'adapter' ? { binding: action.binding, carrier: action.carrier, effect: action.effect,
          resourceType: action.resourceType, fields: action.inputSchema }
        : action.kind === 'deploy' ? action.condition ? {} : { fields: ['weight'], artifactPrefix: action.artifact.slice(0, 12) }
        : action.kind === 'db' ? { keys: action.keys, values: action.values } : action.fields })),
    async read(kind: 'db' | 'deploy', operation: string, limits: Limits) {
      const reg = allowed.find(r => r.policy.operation === operation);
      if (!reg) throw Error('NOT_VISIBLE');
      if ('endpoint' in reg) return inspect(reg, kind, limits);
      if (!executor.inspect) throw Error('NOT_VISIBLE');
      return executor.inspect(room, kind, operation, limits);
    },
    async prepare(operation: string, candidate: unknown) {
      const { id, impact, expiresAt, level } = await executor.prepare(room, operation, candidate);
      await reference(id);
      if (level && !visible(level, room.audience)) return observation('observe', 'prepare', 'ok', '受限进展由可信通道单独处理');
      return observation('observe', 'prepare', 'ok', '仅生成候选，未取得执行权', { data: { id, impact, expiresAt } });
    },
    async status(id: string) {
      const c = await executor.change(id);
      if (digest(room) !== digest(c.owner) || c.level && !visible(c.level, room.audience)) throw Error('NOT_VISIBLE');
      const status = await executor.status(id);
      const { execution, delivery, receipt, outputDigest } = status;
      const verifiedOutput = safeVerifiedOutput(status);
      const awaiting = execution === 'waiting' && !await executor.voted(id);
      await reference(id);
      const summary = awaiting ? '候选已就绪并将在本轮结束时由通道发布审批卡，等待授权人回复同意；请直接结束本轮，无需轮询 receipt_status' :
        '只读查证，不会触发执行';
      return observation('observe', 'status', 'ok', summary, {
        data: { id, execution, delivery, confirmed: receipt?.appliedCount, total: c.units,
          ...(receipt && { outcome: receipt.outcome }), ...(outputDigest && { outputDigest }),
          ...(verifiedOutput !== undefined && { verifiedOutput }),
          ...(awaiting && { approvalState: 'awaiting_human_approval', cardDelivery: 'published_by_channel_on_turn_end' }) },
      });
    },
  };
}
export type ProposalTools = ReturnType<typeof tools>;
