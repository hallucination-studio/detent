import { LinuxContainerIsolationDriver } from './linux-container.js';
import { MacosSeatbeltIsolationDriver } from './macos-seatbelt.js';
import type { IsolationDriver } from './types.js';
import { WorkerPoolBroker, WorkerPoolIsolationDriver } from './worker-pool.js';

export type { IsolationDriver, IsolationLaunch, IsolationSpec } from './types.js';
export * from './linux-container.js';
export { MacosSeatbeltIsolationDriver };
export { endpoints as validateAllowedEndpoints } from './types.js';
export { computeWorkerAuthMac, WorkerPoolBroker, WorkerPoolIsolationDriver, type WorkerLifecycleState, type WorkerPoolBrokerOptions } from './worker-pool.js';
export { runWorkerSupervisor, type WorkerSupervisorOptions } from './worker-supervisor.js';

let activeBroker: WorkerPoolBroker | undefined;

function assertSupportedDriver(env: NodeJS.ProcessEnv = process.env): 'darwin' | 'linux' | undefined {
  const raw = env.DETENT_ISOLATION_DRIVER?.trim();
  if (!raw) return undefined;
  if (raw === 'worker-pool') throw Error('WORKER_POOL_DISABLED');
  if (raw === 'darwin' || raw === 'linux') return raw;
  throw Error('UNSUPPORTED_ISOLATION_DRIVER');
}

export async function ensureProcessWorkerBroker(env: NodeJS.ProcessEnv = process.env): Promise<WorkerPoolBroker | undefined> {
  assertSupportedDriver(env);
  return undefined;
}

export async function closeProcessWorkerBroker(): Promise<void> {
  const current = activeBroker;
  activeBroker = undefined;
  await current?.close();
}

export function selectIsolationDriver(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): IsolationDriver {
  const requested = assertSupportedDriver(env);
  const target = requested ?? platform;
  if (target !== platform) throw Error('UNSUPPORTED_ISOLATION_DRIVER');
  switch (target) {
    case 'darwin': return new MacosSeatbeltIsolationDriver();
    case 'linux': return new LinuxContainerIsolationDriver({
      dockerBin: env.DETENT_LINUX_DOCKER_BIN || undefined,
      image: env.DETENT_LINUX_DSH_IMAGE || undefined,
      proxyNetwork: env.DETENT_LINUX_PROXY_NETWORK || undefined,
    });
    default: throw Error('UNSUPPORTED_ISOLATION_PLATFORM');
  }
}
