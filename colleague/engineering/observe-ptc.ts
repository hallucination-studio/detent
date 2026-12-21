import type { Context } from '@deepseek-ai/cordis';
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc';

export const inject = ['tools', 'systemPrompt', 'ptcRuntime'];

function isObservation(name: string) {
  return name.startsWith('mcp__observe__observe_') || name === 'mcp__observe__list_watches' ||
    name === 'mcp__observe__delivery_status' || name === 'mcp__observe__receipt_status';
}

export function apply(ctx: Context) {
  const runtime = ctx.get('ptcRuntime');
  if (!runtime || runtime.language !== 'typescript') return;
  const registry = new PtcToolRegistry(ctx, { name: 'run_observe_code', runtime });
  // Resolve both listings and individual calls in the requesting Agent's live scope.
  registry.include({
    get: (name, scope) => isObservation(name) ? ctx.tools.get(name, scope) : undefined,
    getAll: scope => ctx.tools.getAll(scope).filter(tool => isObservation(tool.name)),
  });
  ctx.tools.register(registry.getAll()[0]);
  ctx.systemPrompt.section({
    name: 'observe-ptc', order: 16, interpolate: false,
    text: ({ toolStep }) => registry.declaredBy(toolStep)
      ? '可用 run_observe_code 写 TypeScript 循环翻页、并行读取和汇总。用 await tools.mcp__observe__observe_resource({...}) 等只读调用，保留来源、采样时间与缺口。其他工具仍可直接调用。'
      : '',
  });
}
