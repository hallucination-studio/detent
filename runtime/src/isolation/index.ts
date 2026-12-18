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
let brokerOpening: Promise<WorkerPoolBroker> | undefined;

export async function ensureProcessWorkerBroker(env: NodeJS.ProcessEnv = process.env): Promise<WorkerPoolBroker | undefined> {
  if (env.DETENT_ISOLATION_DRIVER !== 'worker-pool') return undefined;
  if (activeBroker) return activeBroker;
  brokerOpening ??= WorkerPoolBroker.start({
    secret: env.DETENT_WORKER_SECRET ?? '',
    host: env.DETENT_WORKER_BROKER_HOST ?? '127.0.0.1',
    port: Number(env.DETENT_WORKER_BROKER_PORT ?? 3004),
    acquireTimeoutMs: env.DETENT_WORKER_ACQUIRE_TIMEOUT_MS ? Number(env.DETENT_WORKER_ACQUIRE_TIMEOUT_MS) : undefined,
  }).then(broker => {
    activeBroker = broker;
    brokerOpening = undefined;
    return broker;
  }, err => {
    brokerOpening = undefined;
    throw err;
  });
  return brokerOpening;
}

export async function closeProcessWorkerBroker(): Promise<void> {
  const pending = brokerOpening;
  brokerOpening = undefined;
  const current = activeBroker ?? (pending ? await pending.catch(() => undefined) : undefined);
  activeBroker = undefined;
  await current?.close();
}

export function selectIsolationDriver(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): IsolationDriver {
  if (env.DETENT_ISOLATION_DRIVER === 'worker-pool') {
    if (!activeBroker) throw Error('WORKER_BROKER_NOT_STARTED');
    return new WorkerPoolIsolationDriver(activeBroker);
  }
  switch (platform) {
    case 'darwin': return new MacosSeatbeltIsolationDriver();
    case 'linux': return new LinuxContainerIsolationDriver({
      dockerBin: env.DETENT_LINUX_DOCKER_BIN || undefined,
      image: env.DETENT_LINUX_DSH_IMAGE || undefined,
      proxyNetwork: env.DETENT_LINUX_PROXY_NETWORK || undefined,
    });
    default: throw Error('UNSUPPORTED_ISOLATION_PLATFORM');
  }
}
