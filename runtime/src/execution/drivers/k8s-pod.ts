import { ExecutionError, type ExecutionIsolation } from '../types.js';

const DIGEST_IMAGE_RE = /^[\w./:-]+@sha256:[0-9a-f]{64}$/;

export interface K8sPodSpecInput {
  name: string;
  namespace: string;
  image: string;
  helperBundleImage: string;
  leaseId: string;
  mode: 'on-demand' | 'warm-pool';
  cpuLimit?: string;
  memoryLimit?: string;
  tmpSizeLimit?: string;
}

export interface K8sPodManifest {
  apiVersion: 'v1';
  kind: 'Pod';
  metadata: {
    name: string;
    namespace: string;
    labels: Record<string, string>;
  };
  spec: {
    restartPolicy: 'Never';
    automountServiceAccountToken: false;
    shareProcessNamespace: false;
    securityContext: {
      runAsNonRoot: true;
      seccompProfile: { type: 'RuntimeDefault' };
    };
    containers: Array<{
      name: string;
      image: string;
      stdin: boolean;
      tty: false;
      securityContext: {
        allowPrivilegeEscalation: false;
        readOnlyRootFilesystem: true;
        capabilities: { drop: ['ALL'] };
      };
      resources: {
        limits: { cpu: string; memory: string };
      };
      volumeMounts: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
    }>;
    volumes: Array<{ name: string; emptyDir: { sizeLimit: string } }>;
  };
}

/**
 * Build a hardened digest-pinned Kubernetes Pod manifest for Zone 3 compute.
 * Enforces restartPolicy=Never, automountServiceAccountToken=false, shareProcessNamespace=false,
 * readOnlyRootFilesystem=true, drop ALL capabilities, non-TTY exec stream.
 */
export function buildK8sPodManifest(input: K8sPodSpecInput): K8sPodManifest {
  if (!DIGEST_IMAGE_RE.test(input.image) || !DIGEST_IMAGE_RE.test(input.helperBundleImage)) {
    throw new ExecutionError('IMAGE_DIGEST_REQUIRED', 'K8s compute and helper images must be pinned by @sha256 digest');
  }
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(input.name) || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(input.namespace)) {
    throw new ExecutionError('INVALID_K8S_NAME', 'Invalid Kubernetes Pod name or namespace');
  }
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: input.namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'detent-allocator',
        'detent.io/lease-id': input.leaseId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 63),
        'detent.io/mode': input.mode,
      },
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      shareProcessNamespace: false,
      securityContext: {
        runAsNonRoot: true,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: 'compute',
          image: input.image,
          stdin: true,
          tty: false,
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          resources: {
            limits: {
              cpu: input.cpuLimit ?? '2',
              memory: input.memoryLimit ?? '2Gi',
            },
          },
          volumeMounts: [
            { name: 'workspace', mountPath: '/workspace' },
            { name: 'tmp', mountPath: '/tmp' },
          ],
        },
      ],
      volumes: [
        { name: 'workspace', emptyDir: { sizeLimit: input.tmpSizeLimit ?? '2Gi' } },
        { name: 'tmp', emptyDir: { sizeLimit: '512Mi' } },
      ],
    },
  };
}

export interface K8sPodApi {
  createPod(manifest: K8sPodManifest): Promise<{ uid: string; name: string; namespace: string }>;
  getPodUid(namespace: string, name: string): Promise<string | undefined>;
  deletePodWithUidPrecondition(namespace: string, name: string, uid: string): Promise<void>;
}

export interface K8sPodLease {
  readonly leaseId: string;
  readonly podUid: string;
  readonly name: string;
  readonly namespace: string;
  readonly state: 'ACTIVE' | 'RETIRED';
  readonly isolation: ExecutionIsolation;
  verifyUidBeforeExec(): Promise<void>;
  retire(): Promise<void>;
}

/**
 * Kubernetes Pod lease driver supporting:
 *  - `on-demand` (`strict-ephemeral`): creates Pod, records pod.uid, verifies UID before exec, deletes with UID precondition.
 *  - `warm-pool` (`strict-retiring-pool`): Pod is the atomic unit; retired UIDs never re-enter IDLE and are reaped by UID precondition.
 */
export class K8sPodDriver {
  private readonly retiredUids = new Set<string>();
  private readonly claimedWarmUids = new Set<string>();

  constructor(private readonly api: K8sPodApi) {}

  async allocateOnDemand(input: Omit<K8sPodSpecInput, 'mode'>): Promise<K8sPodLease> {
    const manifest = buildK8sPodManifest({ ...input, mode: 'on-demand' });
    const created = await this.api.createPod(manifest);
    return this.wrapLease(input.leaseId, created.namespace, created.name, created.uid, 'ephemeral');
  }

  async claimWarmPod(input: { leaseId: string; namespace: string; name: string; expectedUid: string }): Promise<K8sPodLease> {
    if (this.retiredUids.has(input.expectedUid) || this.claimedWarmUids.has(input.expectedUid)) {
      throw new ExecutionError('POD_UID_ALREADY_CONSUMED', `Warm Pod UID ${input.expectedUid} is already claimed or retired`);
    }
    const liveUid = await this.api.getPodUid(input.namespace, input.name);
    if (liveUid !== input.expectedUid) {
      throw new ExecutionError('POD_UID_MISMATCH', `Expected Pod UID ${input.expectedUid}, observed ${liveUid ?? 'missing'}`);
    }
    this.claimedWarmUids.add(input.expectedUid);
    return this.wrapLease(input.leaseId, input.namespace, input.name, input.expectedUid, 'retired');
  }

  isRetired(uid: string): boolean {
    return this.retiredUids.has(uid);
  }

  private wrapLease(
    leaseId: string,
    namespace: string,
    name: string,
    podUid: string,
    exclusive: 'ephemeral' | 'retired',
  ): K8sPodLease {
    const retiredSet = this.retiredUids;
    const api = this.api;
    let state: 'ACTIVE' | 'RETIRED' = 'ACTIVE';

    return {
      leaseId,
      podUid,
      name,
      namespace,
      isolation: {
        boundary: 'container',
        exclusive,
        workspacePrivate: true,
        networkRestricted: true,
        destructionGuaranteed: exclusive === 'ephemeral',
      },
      get state() { return state; },
      verifyUidBeforeExec: async () => {
        if (state === 'RETIRED' || retiredSet.has(podUid)) {
          throw new ExecutionError('LEASE_REVOKED', `Pod UID ${podUid} has been retired`);
        }
        const liveUid = await api.getPodUid(namespace, name);
        if (liveUid !== podUid) {
          state = 'RETIRED';
          retiredSet.add(podUid);
          throw new ExecutionError('POD_UID_MISMATCH', `Pod UID changed before exec: expected ${podUid}, got ${liveUid ?? 'missing'}`);
        }
      },
      retire: async () => {
        if (state === 'RETIRED') return;
        state = 'RETIRED';
        retiredSet.add(podUid);
        await api.deletePodWithUidPrecondition(namespace, name, podUid);
      },
    };
  }
}
