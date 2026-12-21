import { loadAdapterModule } from '../adapters/runner.ts';

export function moduleSource(meta: object, hooks = '') {
  return 'export const meta = ' + JSON.stringify(meta) + ';\n' + hooks;
}

export function adapterModule(meta: object, hooks: string) {
  return loadAdapterModule(moduleSource(meta, hooks));
}

export function readModule(meta: object, ...steps: object[]) {
  return adapterModule(meta, 'export const reads = () => ' + JSON.stringify(steps));
}

export function renderModule(meta: object, ...steps: object[]) {
  return adapterModule(meta, 'export const render = () => ' + JSON.stringify(steps));
}
