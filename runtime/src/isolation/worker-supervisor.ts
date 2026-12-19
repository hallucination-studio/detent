import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface WorkerSupervisorOptions {
  brokerUrl: string;
  secret: string;
  bootId?: string;
  tlsCa?: string;
  connectRetries?: number;
  maxFrameBytes?: number;
  exitProcess?: boolean;
}

export async function runWorkerSupervisor(_options: WorkerSupervisorOptions): Promise<{ bootId: string }> {
  throw Error('WORKER_POOL_DISABLED');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  delete process.env.DETENT_WORKER_SECRET;
  delete process.env.DETENT_WORKER_BROKER_URL;
  console.error('WORKER_POOL_DISABLED: 2-Zone worker-pool has been disabled; rotate any legacy DETENT_WORKER_SECRET.');
  process.exit(1);
}
