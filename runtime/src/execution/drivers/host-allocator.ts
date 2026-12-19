import { ExecutionError, type ExecutionIsolation, type ExecutionLeaseSpec } from '../types.js';

export interface HostAllocatorClientConfig {
  /** Allowlisted container image references (preferably digest-pinned). */
  allowedImages: readonly string[];
  /** Reject arbitrary docker flags or proxy passthrough. */
  allocate: (request: ApprovedContainerSpec) => Promise<{
    leaseId: string;
    instanceUid: string;
    imageDigest: string;
    attach: () => Promise<import('../types.js').ExecutionTransport>;
    diagnosticTail?: () => string;
  }>;
  destroy: (request: { leaseId: string; instanceUid: string }) => Promise<void>;
}

export interface ApprovedContainerSpec {
  leaseId: string;
  level: 'strict-ephemeral';
  image: string;
  workspace: string;
  readonlyPaths: string[];
  helperHash: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  network: 'none';
}

export interface AllocatedHostLease {
  readonly leaseId: string;
  readonly instanceUid: string;
  readonly level: 'strict-ephemeral';
  readonly isolation: ExecutionIsolation;
  readonly spec: ApprovedContainerSpec;
  readonly attach: () => Promise<import('../types.js').ExecutionTransport>;
  readonly destroy: () => Promise<void>;
  readonly revoked: boolean;
}

/**
 * Docker/Compose host-side allocator client.
 * Control/runtime containers NEVER mount docker.sock or pass arbitrary Docker CLI args;
 * they send only ApprovedContainerSpec to a narrow host daemon exposing allocate/destroy.
 */
export class HostAllocatorDriver {
  private readonly allowedImages: Set<string>;
  private readonly active = new Map<string, AllocatedHostLease>();

  constructor(private readonly config: HostAllocatorClientConfig) {
    if (config.allowedImages.length === 0) {
      throw new ExecutionError('EMPTY_IMAGE_ALLOWLIST', 'HostAllocatorDriver requires a non-empty allowedImages list');
    }
    this.allowedImages = new Set(config.allowedImages);
  }

  async allocate(spec: ExecutionLeaseSpec & { image: string; memory?: string; cpus?: string; pidsLimit?: number }): Promise<AllocatedHostLease> {
    if (spec.level !== 'strict-ephemeral') {
      throw new ExecutionError('UNSUPPORTED_ISOLATION_LEVEL', `host-allocator supports strict-ephemeral only, got ${spec.level}`);
    }
    if (!this.allowedImages.has(spec.image)) {
      throw new ExecutionError('IMAGE_NOT_ALLOWED', `Image is not in host-allocator allowlist: ${spec.image}`);
    }
    const approved: ApprovedContainerSpec = {
      leaseId: spec.leaseId,
      level: 'strict-ephemeral',
      image: spec.image,
      workspace: spec.workspace,
      readonlyPaths: [...(spec.readonlyPaths ?? [])],
      helperHash: spec.helper.helperHash,
      memory: spec.memory ?? '2g',
      cpus: spec.cpus ?? '2',
      pidsLimit: spec.pidsLimit ?? 256,
      network: 'none',
    };
    const handle = await this.config.allocate(approved);
    if (!handle.instanceUid || handle.leaseId !== spec.leaseId) {
      await this.config.destroy({ leaseId: spec.leaseId, instanceUid: handle.instanceUid || '' }).catch(() => undefined);
      throw new ExecutionError('ALLOCATOR_CONTRACT_VIOLATION', 'Host allocator returned mismatched leaseId or empty instanceUid');
    }
    let revoked = false;
    const destroy = async (): Promise<void> => {
      if (revoked) return;
      revoked = true;
      this.active.delete(spec.leaseId);
      await this.config.destroy({ leaseId: spec.leaseId, instanceUid: handle.instanceUid });
    };
    const lease: AllocatedHostLease = {
      leaseId: spec.leaseId,
      instanceUid: handle.instanceUid,
      level: 'strict-ephemeral',
      isolation: {
        boundary: 'container',
        exclusive: 'ephemeral',
        workspacePrivate: true,
        networkRestricted: true,
        destructionGuaranteed: true,
      },
      spec: approved,
      attach: async () => {
        if (revoked) throw new ExecutionError('LEASE_REVOKED', 'Host allocator lease has been destroyed');
        return handle.attach();
      },
      destroy,
      get revoked() { return revoked; },
    };
    this.active.set(spec.leaseId, lease);
    return lease;
  }

  getActiveCount(): number {
    return this.active.size;
  }
}
