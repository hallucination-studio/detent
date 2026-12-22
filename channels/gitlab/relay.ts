import { z } from 'zod';
import { digest } from '../../executor/seal.ts';
import type { HubGovernance, Partition } from '../../executor/contracts.ts';
import type { CaseRecord, CaseWatch, ClaimedWakeup, RelayStore } from '../../executor/relay/store.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import { wakeupMeta, wakeupPrompt, type UnattendedWakeLimiter } from '../engine.ts';
import type { PipelineEvent, PushEvent } from './events.ts';

export interface RelayOptions {
  relay?: RelayStore;
  limiter?: UnattendedWakeLimiter;
  currentGovernance?: () => HubGovernance;
  canReadWatch?: (watch: CaseWatch) => Promise<boolean>;
  verifyEventProject?: (event: PipelineEvent | PushEvent) => Promise<boolean>;
  checkLiveWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
  onPipelineEvent?: (event: PipelineEvent) => Promise<number>;
  onPushEvent?: (event: PushEvent) => Promise<number>;
  onUnattendedWakeup?: (record: CaseRecord, wake: ClaimedWakeup) => Promise<void>;
}

type Resume = (room: Partition, input: string, key: string, verify: () => Promise<boolean>,
  sourceNoteId?: number) => Promise<void>;

export function relayEvents(
  options: RelayOptions & { client: GitLabClient; permissionDomain: string },
  allowed: (project: number) => boolean,
  resume: Resume,
  drainWakeups: () => Promise<number>,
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
      if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, room.internal ? 30 : 20)) return false;
      const a = await client.resolveWriteAudience(project, topic, { internal: room.internal, discussionId, sourceNoteId, speakerId });
      return a.verified && a.level === room.audience;
    };
    if (!await verify()) throw Error('ACCESS_DENIED');
    await admit();
    await resume(room, wakeupPrompt(wake.payload), wake.dshMessageId, verify, sourceNoteId);
  }

  function canPollWatch(c: CaseRecord, w: CaseWatch) {
    if (c.permissionDomain !== permissionDomain) return false;
    if (w.kind === 'timer' || w.kind === 'http_poll') return true;
    const repo = w.repo ?? w.projectId;
    return allowed(Number(repo)) || Object.values(options.currentGovernance?.().projects ?? {})
      .some(p => p.repos.some(r => r === repo));
  }

  async function pipeline(event: PipelineEvent) {
    await options.onPipelineEvent?.(event);
    if (!relay) return;
    const { id, ref, sha, status } = event.object_attributes;
    const hits = new Map<string, CaseRecord>();
    for (const targetId of [String(id), ref, sha]) {
      const rows = await relay.findCasesByWatch({
        permissionDomain, channels: ['gitlab', 'webhook', 'schedule'], kind: 'gitlab_pipeline', targetId,
      });
      for (const c of rows) hits.set(c.caseId, c);
    }
    for (const c of hits.values()) {
      if (c.permissionDomain !== permissionDomain) continue;
      const matches = c.watches.filter(w => w.kind === 'gitlab_pipeline' && canPollWatch(c, w) &&
        [String(event.project.id), event.project.path_with_namespace].includes(String(w.repo ?? w.projectId)) &&
        [String(id), ref, sha].includes(w.targetId) && (!w.targetSha || w.targetSha === sha) &&
        w.metadata?.priorSha !== sha && (w.terminalStatuses ?? ['success', 'failed', 'canceled']).includes(status));
      const authorized = [];
      for (const w of matches) {
        if (!options.canReadWatch || await options.canReadWatch(w)) authorized.push(w);
      }
      const [first, ...others] = authorized;
      if (!first) continue;
      await relay.satisfyWatch(c.caseId, first.watchId, {
        dedupKey: digest([c.caseId, first.watchId, first.createdAt]), kind: 'WATCH_MATCH',
        payload: { source: 'gitlab', eventKind: 'gitlab_pipeline', branch: ref, sha,
          summary: 'GitLab 流水线 ' + id + ' 状态为 ' + status + '。', data: event.object_attributes },
      }, others.map(w => w.watchId));
    }
    await drainWakeups();
  }

  return { pipeline, handleWakeup, canPollWatch };
}
