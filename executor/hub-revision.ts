import { verifyHubEvolution, type HubRepository } from './hub.ts';

export interface HubActivationApproval {
  readonly authorId: string;
  readonly approverIds: readonly string[];
  readonly botId?: string;
  readonly mrIid?: number | string;
  readonly sourceSha?: string;
}

export interface ActiveHubRevision<TCompiled> {
  readonly revision: string;
  readonly hub: HubRepository;
  readonly compiled: TCompiled;
  readonly activatedAt: string;
  readonly effectiveApprovers: readonly string[];
  readonly authorId: string;
  readonly mrIid?: number | string;
}

export type HubActivationResult<TCompiled> =
  | { readonly ok: true; readonly active: ActiveHubRevision<TCompiled> }
  | { readonly ok: false; readonly reason: string; readonly revision: string };

/**
 * Atomic controller for verified hub evolution:
 *   fetch SHA -> loadHubRepository -> verifyHubEvolution (rootOwners / prior owners)
 *   -> compile -> atomic swap active revision (retaining previous for rollback).
 *
 * A failed verification or compilation never disturbs the currently active revision.
 */
export class HubRevisionManager<TCompiled> {
  private current: ActiveHubRevision<TCompiled> | undefined;
  private previous: ActiveHubRevision<TCompiled> | undefined;

  constructor(private readonly bootstrapOwners: readonly string[]) {}

  get active(): ActiveHubRevision<TCompiled> | undefined {
    return this.current;
  }

  get rollbackTarget(): string | undefined {
    return this.previous?.revision;
  }

  activate(
    nextHub: HubRepository,
    approval: HubActivationApproval,
    compile: (hub: HubRepository) => TCompiled,
    options: { allowUnverifiedInitial?: boolean } = {},
  ): HubActivationResult<TCompiled> {
    if (this.current?.revision === nextHub.revision) {
      return { ok: true, active: this.current };
    }
    let effectiveApprovers: string[] = [];
    if (this.current || !options.allowUnverifiedInitial) {
      const verdict = verifyHubEvolution({
        priorHub: this.current?.hub,
        nextHub,
        bootstrapOwners: this.bootstrapOwners,
        authorId: approval.authorId,
        approverIds: approval.approverIds,
        botId: approval.botId,
      });
      if (!verdict.ok) {
        return { ok: false, reason: verdict.reason, revision: nextHub.revision };
      }
      effectiveApprovers = verdict.effectiveApprovers;
    }
    let compiled: TCompiled;
    try {
      compiled = compile(nextHub);
    } catch (err) {
      const code = err instanceof Error ? err.message : 'COMPILE_FAILED';
      return { ok: false, reason: code, revision: nextHub.revision };
    }
    const nextActive: ActiveHubRevision<TCompiled> = {
      revision: nextHub.revision,
      hub: nextHub,
      compiled,
      activatedAt: new Date().toISOString(),
      effectiveApprovers,
      authorId: approval.authorId,
      ...(approval.mrIid !== undefined && { mrIid: approval.mrIid }),
    };
    this.previous = this.current;
    this.current = nextActive;
    return { ok: true, active: nextActive };
  }

  rollback(): ActiveHubRevision<TCompiled> | undefined {
    if (!this.previous) return undefined;
    const target = this.previous;
    this.previous = this.current;
    this.current = target;
    return this.current;
  }
}
