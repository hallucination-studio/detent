import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { openLab, syncRepoMirror, type LabConfig } from '../executor/index.ts';
import type { Classification } from '../gitlab/src/index.ts';
import { proposals } from '../executor/proposals.ts';
import type { ExecutorService } from '../executor/service.ts';

export interface Partition {
  channel: 'cli' | 'gitlab';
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
  if (result.finalResponse.trim()) return result.finalResponse;
  const last = result.events.findLast(event => event.type === 'assistant/message');
  if (!last || last.data.interrupted || last.data.message.content.some(b => b.type === 'tool-call')) throw Error('NO_ANSWER');
  const body = last.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
  if (!body.trim()) throw Error('NO_ANSWER');
  return body;
}

type Lab = Awaited<ReturnType<typeof openLab>>;
type Check = () => Promise<boolean>;
interface Room { lab: Lab; check: Check; timer: NodeJS.Timeout; references: Set<string> }
export class Colleague {
  private rooms = new Map<string, Room>();
  private opening = 0;
  private queue = new Map<string, Promise<unknown>>();

  constructor(private readonly config: LabConfig, readonly executor?: ExecutorService) {}

  async ask(p: Partition, input: string, verify: Check, onChange?: (id: string) => void) {
    const key = partition(p);
    const task = (this.queue.get(key) ?? Promise.resolve()).then(async () => {
      if (!await verify()) throw Error('ACCESS_DENIED');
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
          lab = await openLab(this.config, p, () => (this.rooms.get(key)?.check ?? verify)(), tools);
        } finally { this.opening--; }
        const timer = setTimeout(() => void this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED')),
          lab.expiresAt - Date.now()).unref();
        room = { lab, check: verify, timer, references };
        this.rooms.set(key, room);
      }
      room.check = verify;
      room.references.clear();
      try {
        const response = await room.lab.run(input);
        const output = room.lab.clean(answer(response));
        if (onChange) for (const id of room.references) onChange(id);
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
