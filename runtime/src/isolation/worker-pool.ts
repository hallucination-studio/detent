import { createHmac } from 'node:crypto';
import type { TlsOptions } from 'node:tls';
import type { IsolationDriver, IsolationLaunch, IsolationSpec } from './types.js';

export type WorkerLifecycleState =
  | 'AUTHENTICATING'
  | 'IDLE'
  | 'RESERVED'
  | 'BOUND'
  | 'RUNNING'
  | 'CHECKPOINTED'
  | 'EXITED';

export interface WorkerPoolBrokerOptions {
  secret: string;
  host?: string;
  port?: number;
  tls?: TlsOptions;
  acquireTimeoutMs?: number;
  bindTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxFrameBytes?: number;
  maxRpcLineBytes?: number;
}

export function computeWorkerAuthMac(secret: string, nonce: string, bootId: string): string {
  return createHmac('sha256', secret).update('detent-worker-v1\n' + nonce + '\n' + bootId).digest('hex');
}

export class WorkerPoolBroker {
  readonly ipcSocketPath = '';
  port = 0;

  static async start(_options: WorkerPoolBrokerOptions): Promise<WorkerPoolBroker> {
    throw Error('WORKER_POOL_DISABLED');
  }

  idleCount() {
    return 0;
  }

  async close() {
    return;
  }
}

export class WorkerPoolIsolationDriver implements IsolationDriver {
  readonly platform = 'worker-pool' as const;

  constructor(_broker: WorkerPoolBroker) {}

  prepareLaunch(_spec: IsolationSpec): IsolationLaunch {
    throw Error('WORKER_POOL_DISABLED');
  }
}
