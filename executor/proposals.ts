import type { Partition } from '../channels/colleague.ts';
import { inspect } from './connectors/registry.ts';
import { visible, observation, type Limits } from './connectors/types.ts';
import type { ExecutorService } from './service.ts';
import type { Executor } from './execution.ts';
import { digest } from './seal.ts';

// Close over a verified room. Neither the token nor the candidate can select an authority or an owner.
export function proposals(executor: Executor, room: Partition, reference: (id: string) => void): ProposalTools;
export function proposals(executor: ExecutorService, room: Partition, reference: (id: string) => void): ProposalTools | Promise<ProposalTools>;
export function proposals(executor: ExecutorService, room: Partition, reference: (id: string) => void) {
  const allowed = executor.available(room);
  return Array.isArray(allowed) ? tools(executor, room, reference, allowed)
    : allowed.then(regs => tools(executor, room, reference, regs));
}

function tools(executor: ExecutorService, room: Partition, reference: (id: string) => void,
  allowed: Awaited<ReturnType<ExecutorService['available']>>) {
  return {
    operations: allowed.map(({ policy: { operation, target, action } }) => ({ operation, target, kind: action.kind,
      input: action.kind === 'git' ? { base: action.base, paths: action.paths, fields: ['base', 'files', 'deleteFiles', 'branchName'], allowedBranchPrefixes: action.allowedBranchPrefixes }
        : action.kind === 'jumpserver_v4' ? { channel: action.channel, mode: action.mode,
          fields: action.fields, ...(action.ref && { ref: action.ref }) }
        : action.kind === 'gitlab_ops' ? { op: action.op, allowedPaths: action.allowedPaths, allowedBranchPrefixes: action.allowedBranchPrefixes }
        : action.kind === 'http_probe' ? { fields: ['version'] }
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
      reference(id);
      if (level && !visible(level, room.audience)) return observation('observe', 'prepare', 'ok', '受限进展由可信通道单独处理');
      return observation('observe', 'prepare', 'ok', '仅生成候选，未取得执行权', { data: { id, impact, expiresAt } });
    },
    async status(id: string) {
      const c = await executor.change(id);
      if (digest(room) !== digest(c.owner) || c.level && !visible(c.level, room.audience)) throw Error('NOT_VISIBLE');
      const { execution, delivery, receipt } = await executor.status(id);
      reference(id);
      return observation('observe', 'status', 'ok', '只读查证，不会触发执行', {
        data: { id, execution, delivery, confirmed: receipt?.appliedCount, total: c.units },
      });
    },
  };
}
export type ProposalTools = ReturnType<typeof tools>;
