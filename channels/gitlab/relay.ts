import { z } from 'zod';
import { digest } from '../../executor/seal.ts';
import type { HubGovernance, Partition, WakeupPayload } from '../../executor/contracts.ts';
import type { CaseRecord, CaseWatch, ClaimedWakeup, RelayStore } from '../../executor/relay/store.ts';
import { gitlabTransientError, type GitLabClient } from '../../gitlab/src/index.ts';
import { wakeupMeta, wakeupPrompt, type UnattendedWakeLimiter } from '../engine.ts';
import type { GitLabHookEvent, PipelineEvent, PushEvent } from './events.ts';

export interface RelayOptions {
  relay?: RelayStore;
  limiter?: UnattendedWakeLimiter;
  currentGovernance?: () => HubGovernance;
  canReadWatch?: (watch: CaseWatch) => Promise<boolean>;
  verifyEventProject?: (event: PipelineEvent | PushEvent) => Promise<boolean>;
  checkLiveWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
  onPipelineEvent?: (event: PipelineEvent, opts?: { suppressRepair?: boolean }) => Promise<number>;
  onPushEvent?: (event: PushEvent) => Promise<number>;
  onUnattendedWakeup?: (record: CaseRecord, wake: ClaimedWakeup) => Promise<void>;
}

type Resume = (room: Partition, input: string, key: string, verify: () => Promise<boolean>,
  sourceNoteId?: number, options?: { continuation?: boolean; wakePayload?: WakeupPayload }) => Promise<void>;

export function relayEvents(
  options: RelayOptions & { client: GitLabClient; permissionDomain: string },
  allowed: (project: number) => boolean,
  resume: Resume,
  drainWakeups: () => Promise<number> | void,
) {
  const { relay, client, permissionDomain } = options;

  async function handleWakeup(c: CaseRecord, wake: ClaimedWakeup, admit: () => Promise<void>) {
    if (c.permissionDomain !== permissionDomain) throw Error('OUT_OF_SCOPE');
    if (c.originChannel === 'schedule' || c.originChannel === 'webhook') {
      if (!options.onUnattendedWakeup) throw Error('WRONG_CHANNEL');
      await admit();
      return options.onUnattendedWakeup(c, wake);
    }
    if (c.originChannel !== 'gitlab') throw Error('WRONG_CHANNEL');
    const [kind, iid] = c.originTopic.split('/');
    const topic = { kind: z.enum(['mr', 'issue']).parse(kind), iid: z.int().positive().parse(Number(iid)) };
    const project = Number(c.originProjectId), speakerId = Number(c.speakerId);
    const room: Partition = { channel: c.originChannel, permissionDomain, audience: c.audience,
      projectId: project, topic: c.originTopic, threadScope: c.threadScope, speakerId: c.speakerId, internal: c.internal };
    const discussionId = c.threadScope === 'timeline' ? undefined : c.threadScope.split('/')[1];
    const sourceNoteId = z.int().positive().optional().parse(wakeupMeta(wake.payload).sourceNoteId);
    const verify = async () => {
      if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, room.internal ? 30 : 20, { throwOnTransient: true }))
        return false;
      const a = await client.resolveWriteAudience(project, topic, { internal: room.internal, discussionId, sourceNoteId, speakerId });
      if (!a.verified && a.reason === 'GITLAB_TRANSIENT') throw gitlabTransientError();
      return a.verified && a.level === room.audience;
    };
    if (!await verify()) throw Error('ACCESS_DENIED');
    await admit();
    await resume(room, wakeupPrompt(wake.payload), wake.dshMessageId, verify, sourceNoteId, { continuation: true, wakePayload: wake.payload });
  }

  function canPollWatch(c: CaseRecord, w: CaseWatch) {
    if (c.permissionDomain !== permissionDomain) return false;
    if (w.kind === 'timer' || w.kind === 'http_poll') return true;
    const repo = w.repo ?? w.projectId;
    return allowed(Number(repo)) || Object.values(options.currentGovernance?.().projects ?? {})
      .some(p => p.repos.some(r => r === repo));
  }

  function repoMatcher(project: { id: number; path_with_namespace?: string }) {
    let verifiedSlug: Promise<string | undefined> | undefined;
    return async (repo: CaseWatch['repo']) => {
      if (String(repo) === String(project.id)) return true;
      if (typeof repo !== 'string' || !repo || repo !== project.path_with_namespace) return false;
      verifiedSlug ??= client.getProject(project.id).then(p => p.path_with_namespace).catch(() => undefined);
      return repo === await verifiedSlug;
    };
  }

  async function pipeline(event: PipelineEvent) {
    let suppressRepair = false;
    if (relay) {
      const { id, ref, sha, status } = event.object_attributes;
      const targets = [String(id), ref, sha];
      const hits = new Map<string, CaseRecord>();
      for (const targetId of targets) {
        const rows = await relay.findCasesByWatch({
          permissionDomain, channels: ['gitlab', 'webhook', 'schedule'], kind: 'gitlab_pipeline', targetId,
        });
        for (const c of rows) hits.set(c.caseId, c);
      }
      const repoMatches = repoMatcher(event.project);
      for (const c of hits.values()) {
        const authorizedActive = [];
        for (const w of c.watches) {
          if (w.kind === 'gitlab_pipeline' && canPollWatch(c, w) && await repoMatches(w.repo ?? w.projectId) &&
              targets.includes(w.targetId) && (!w.targetSha || w.targetSha === sha) &&
              w.metadata?.priorSha !== sha && (!options.canReadWatch || await options.canReadWatch(w))) {
            authorizedActive.push(w);
          }
        }
        // A watch can own this branch even if it only wakes on success.
        if (status === 'failed' && authorizedActive.length) suppressRepair = true;
        const [first, ...others] = authorizedActive.filter(w =>
          (w.terminalStatuses ?? ['success', 'failed', 'canceled']).includes(status));
        if (!first) continue;
        await relay.satisfyWatch(c.caseId, first.watchId, {
          dedupKey: digest([c.caseId, first.watchId, first.createdAt]), kind: 'WATCH_MATCH',
          payload: { source: 'gitlab', eventKind: 'gitlab_pipeline', branch: ref, sha,
            ...(typeof first.metadata?.approvedPlanId === 'string' && { approvedPlanId: first.metadata.approvedPlanId }),
            summary: 'GitLab 流水线 ' + id + ' 状态为 ' + status + '。', data: event.object_attributes },
        }, others.map(w => w.watchId));
      }
    }
    await options.onPipelineEvent?.(event, suppressRepair ? { suppressRepair: true } : undefined);
    if (relay) await drainWakeups();
  }

  async function mergeRequest(event: Extract<GitLabHookEvent, { object_kind: 'merge_request' }>) {
    if (!relay) return;
    const { action, iid, last_commit } = event.object_attributes;
    if (action !== 'merge' && action !== 'close') return;
    if (!iid || iid < 1) return;
    const state = action === 'merge' ? 'merged' : 'closed';
    const sha = last_commit?.id;
    const cases = await relay.findCasesByWatch({
      permissionDomain, channels: ['gitlab', 'webhook', 'schedule'], kind: 'gitlab_mr', targetId: String(iid),
    });
    const repoMatches = repoMatcher(event.project);
    for (const c of cases) {
      const matches = [];
      for (const w of c.watches) {
        if (w.kind === 'gitlab_mr' && canPollWatch(c, w) && await repoMatches(w.repo ?? w.projectId) &&
            w.targetId === String(iid) && (!w.targetSha || (sha && w.targetSha === sha)) &&
            (w.terminalStatuses ?? ['merged', 'closed']).includes(state) &&
            (!options.canReadWatch || await options.canReadWatch(w))) {
          matches.push(w);
        }
      }
      const [first, ...others] = matches;
      if (!first) continue;
      await relay.satisfyWatch(c.caseId, first.watchId, {
        dedupKey: digest([c.caseId, first.watchId, first.createdAt]), kind: 'WATCH_MATCH',
        payload: { source: 'gitlab', eventKind: 'gitlab_mr', projectId: event.project.id, topic: { kind: 'mr', iid },
          ...(typeof first.metadata?.approvedPlanId === 'string' && { approvedPlanId: first.metadata.approvedPlanId }),
          ...(sha ? { sha } : {}), summary: 'GitLab MR 状态为 ' + state, data: { iid, state, ...(sha ? { sha } : {}) } },
      }, others.map(w => w.watchId));
    }
    await drainWakeups();
  }

  return { pipeline, mergeRequest, handleWakeup, canPollWatch };
}
