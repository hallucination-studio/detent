import type { HubSnapshot } from '../contracts.ts';

export interface HubApproval {
  readonly authorId: string;
  readonly approverIds: readonly string[];
  readonly botId?: string;
  readonly sourceSha?: string;
  readonly mrIid?: number;
}

export function verifyHubEvolution(input: HubApproval & {
  prior?: HubSnapshot;
  next: HubSnapshot;
  bootstrapOwners: readonly string[];
}): boolean {
  const { prior, next, bootstrapOwners, authorId, approverIds, botId, sourceSha } = input;
  const owners = prior?.rootOwners ?? bootstrapOwners;
  return !!authorId.trim() && (sourceSha === undefined || sourceSha === next.revision) &&
    approverIds.some(id => id.trim() && id !== authorId.trim() && id !== botId?.trim() && owners.includes(id));
}

interface Activation<T> {
  readonly revision: string;
  readonly hub: HubSnapshot;
  readonly compiled: T;
}

export class HubRevisionManager<T> {
  private current?: Activation<T>;
  private previous?: Activation<T>;
  private readonly bootstrapOwners: readonly string[];

  constructor(bootstrapOwners: readonly string[]) {
    this.bootstrapOwners = [...bootstrapOwners];
  }

  get active() { return this.current; }
  get rollbackTarget() { return this.previous; }

  activate(next: HubSnapshot, approval: HubApproval | undefined, compile: (hub: HubSnapshot) => T,
    options: { allowUnverifiedInitial?: boolean } = {}) {
    if (!(options.allowUnverifiedInitial && !this.current && next.isBootstrap) &&
        (!approval || !verifyHubEvolution({ ...approval, prior: this.current?.hub, next, bootstrapOwners: this.bootstrapOwners })))
      return { ok: false, reason: 'HUB_APPROVAL_REQUIRED' } as const;
    try {
      // Snapshot the prior-owner boundary independently of the caller's mutable input arrays.
      const hub = Object.freeze({ ...structuredClone(next), rootOwners: Object.freeze([...next.rootOwners]) });
      const compiled = compile(hub);
      const active = Object.freeze({ revision: hub.revision, hub, compiled });
      this.previous = this.current;
      this.current = active;
      return { ok: true, active } as const;
    } catch {
      return { ok: false, reason: 'HUB_COMPILE_FAILED' } as const;
    }
  }

  rollback() {
    if (!this.previous) return;
    this.current = this.previous;
    this.previous = undefined;
    return this.current;
  }
}
