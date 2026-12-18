import { randomUUID } from 'node:crypto';
import type { CaseWatch, RelayStore } from '../executor/relay/store.ts';
import { observation } from '../executor/connectors/types.ts';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { openLab, syncRepoMirror, type LabConfig } from '../executor/index.ts';
import type { Classification } from '../gitlab/src/index.ts';
import { proposals } from '../executor/proposals.ts';
import type { ExecutorService } from '../executor/service.ts';

export interface Partition {
  channel: string;
  permissionDomain: string;
  projectId: number | string;
  topic: string;
  threadScope: string;
  speakerId: string;
  audience: Classification;
  internal: boolean;
}

export function partition(p: Partition) {
  return JSON.stringify([p.channel, p.permissionDomain, p.projectId, p.topic, p.threadScope, p.speakerId, p.audience, p.internal]);
}

export function answer(result: RunResult) {
  if (result.finishReason !== 'completed') throw Error('INCOMPLETE_TURN');
  const { events } = result;
  let body = result.finalResponse;
  if (!body.trim()) {
    const last = events.findLast(event => event.type === 'assistant/message');
    if (!last || last.data.interrupted || last.data.message.content.some(b => b.type === 'tool-call')) throw Error('NO_ANSWER');
    body = last.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    if (!body.trim()) throw Error('NO_ANSWER');
  }
  const acknowledgement = /^(?:(?:重跑完成|按要求到此收尾|已按要求重跑)[\s，。！？、：；,.!:;-]*)+/;
  if (!acknowledgement.test(body.trimStart())) return body;
  let steered = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'user/message') {
      if (event.data.source?.kind !== 'colleague-check') break;
      steered = true;
    }
    if (!steered || event.type !== 'assistant/message' || event.data.interrupted ||
        event.data.message.content.some(b => b.type === 'tool-call')) continue;
    const prior = event.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (prior.length < 80 || acknowledgement.test(prior)) continue;
    const update = body.trimStart().replace(acknowledgement, '');
    if (!update || prior.endsWith(update)) return prior;
    return update.startsWith(prior) ? update : prior + '\n\n' + update;
  }
  return body;
}

type Lab = Awaited<ReturnType<typeof openLab>>;
type Check = () => Promise<boolean>;
interface Room { sourceNoteId?: number; yieldedOnWatch?: boolean; lab: Lab; check: Check; timer: NodeJS.Timeout; references: Set<string> }
export class Colleague {
  private rooms = new Map<string, Room>();
  private opening = 0;
  private queue = new Map<string, Promise<unknown>>();

  constructor(private readonly config: LabConfig, readonly executor?: ExecutorService,
    private readonly relay?: RelayStore, private readonly checkLiveWatch?: (watch: CaseWatch) =>
      Promise<{ terminal: boolean; summary: string; data?: unknown }>) {}

  async ask(p: Partition, input: string, verify: Check, onChange?: (id: string) => void, sourceNoteId?: number) {
    const key = partition(p);
    const task = (this.queue.get(key) ?? Promise.resolve()).then(async () => {
      if (!await verify()) throw Error('ACCESS_DENIED');
      const relay = this.relay;
      const record = await relay?.ensureCase({ originChannel: p.channel, originProjectId: String(p.projectId),
        originTopic: p.topic, threadScope: p.threadScope, permissionDomain: p.permissionDomain, speakerId: p.speakerId,
        audience: p.audience, internal: p.internal, sessionId: 'session-' + randomUUID().replaceAll('-', ''),
        budget: { maxRepairCommits: 4 } });
      let room = this.rooms.get(key);
      const git = this.config.sources?.git;
      if (room && (Date.now() >= room.lab.expiresAt ||
          git && room.lab.revision && syncRepoMirror(git.repo, git) !== room.lab.revision)) {
        await this.drop(key);
        room = undefined;
      }
      if (!room) {
        const full = this.rooms.size + this.opening >= 16;
        const idle = full && [...this.rooms.keys()].find(k => !this.queue.has(k));
        if (full && !idle) throw Error('LAB_LIMIT');
        this.opening++;
        let lab: Lab;
        const references = new Set<string>();
        try {
          if (idle) await this.drop(idle);
          const tools = this.executor && await proposals(this.executor, p, id => references.add(id));
          const config = { ...this.config };
          if (relay && record) {
            if (config.memoryDir) config.sessionId = record.sessionId;
            config.watchTools = { registerWatch: async ({ timeoutSeconds = 3600, ...args }) => {
              if (args.kind === 'adapter' && (!args.adapterId?.trim() ||
                  args.projectId !== undefined && String(args.projectId) !== String(p.projectId) && !args.resourceKey))
                throw Error('OUT_OF_SCOPE');
              const watch: CaseWatch = { ...args, projectId: args.projectId ?? p.projectId,
                metadata: { audience: p.audience, callerProject: p.projectId, sessionId: record.sessionId, sourceNoteId: this.rooms.get(key)?.sourceNoteId }, watchId: randomUUID(), createdAt: new Date().toISOString(),
                timeoutAt: new Date(Date.now() + timeoutSeconds * 1000).toISOString() };
              const live = await this.checkLiveWatch?.(watch);
              if (live?.terminal) return observation('observe', 'watch', 'ok', '目标已处于终态，无需挂起等待',
                { data: live.data ?? { summary: live.summary } });
              const active = this.rooms.get(key);
              if (!active || !await active.check()) throw Error('ACCESS_DENIED');
              await relay.registerWatch(record.caseId, watch);
              active.yieldedOnWatch = true;
              return observation('observe', 'watch', 'ok', '已登记等待，请结束本轮。目标完成或超时后会唤醒原会话。');
            } };
          }
          lab = await openLab(config, p, () => (this.rooms.get(key)?.check ?? verify)(), tools);
        } finally { this.opening--; }
        const timer = setTimeout(() => void this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED')),
          lab.expiresAt - Date.now()).unref();
        room = { lab, check: verify, timer, references };
        this.rooms.set(key, room);
      }
      room.check = verify;
      room.sourceNoteId = sourceNoteId;
      room.references.clear();
      try {
        const response = await room.lab.run(input);
        const output = room.lab.clean(answer(response));
        if (onChange) for (const id of room.references) onChange(id);
        if (room.yieldedOnWatch) await this.drop(key);
        return output;
      } catch (error) {
        await this.drop(key);
        throw error;
      }
    });
    this.queue.set(key, task.then(() => undefined, () => undefined));
    const queued = this.queue.get(key);
    try { return await task; }
    finally { if (queued === this.queue.get(key)) this.queue.delete(key); }
  }

  private async drop(key: string) {
    const room = this.rooms.get(key);
    if (!room) return;
    this.rooms.delete(key);
    clearTimeout(room.timer);
    await room.lab.close();
  }

  async close() {
    await Promise.all(this.queue.values());
    await Promise.all([...this.rooms.keys()].map(key => this.drop(key)));
  }
}
