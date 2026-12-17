import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { canonical, digest } from '../../executor/seal.ts';

const id = z.int().positive();
const baseHook = z.object({
  object_kind: z.enum(['issue', 'merge_request', 'note']),
  project: z.object({ id }), user: z.object({ id }),
  issue: z.object({ iid: id }).optional(), merge_request: z.object({ iid: id }).optional(),
  object_attributes: z.object({ id, iid: id.optional(), action: z.string().optional(), system: z.boolean().optional(),
    internal: z.boolean().optional(), confidential: z.boolean().optional(), discussion_id: z.string().optional(),
    type: z.string().nullable().optional(), noteable_type: z.string().optional() }),
});

const pipelineHook = z.object({
  object_kind: z.literal('pipeline'), project: z.object({ id }), user: z.object({ id }).optional(),
  object_attributes: z.object({ id, ref: z.string(), sha: z.string(), status: z.string(), source: z.string().optional() }),
  merge_request: z.object({ iid: id, source_branch: z.string().optional(), target_branch: z.string().optional() }).nullable().optional(),
});
const pushHook = z.object({
  object_kind: z.literal('push'), project: z.object({ id }), user_id: id.optional(), ref: z.string(),
  before: z.string(), after: z.string(), total_commits_count: z.int().nonnegative().optional(),
});
export const hook = z.discriminatedUnion('object_kind', [
  baseHook.extend({ object_kind: z.literal('issue') }), baseHook.extend({ object_kind: z.literal('merge_request') }),
  baseHook.extend({ object_kind: z.literal('note') }), pipelineHook, pushHook,
]);
export type PipelineEvent = z.infer<typeof pipelineHook>;
export type PushEvent = z.infer<typeof pushHook>;
type Event = z.infer<typeof hook>;
type Completion = { status: 204 | 409 };

function sync(dir: string) {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class WebhookInbox {
  private readonly dir: string;
  private readonly active = new Map<string, Promise<Completion>>();
  private closed = false;

  constructor(receiptDir: string, private readonly deliver: (event: Event) => Promise<number>) {
    this.dir = join(receiptDir, 'inbox');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.dir);
    if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw Error('UNSAFE_INBOX');
    sync(receiptDir);
  }

  private key(event: Event) {
    if (event.object_kind === 'push') return digest([event.project.id, event.object_kind, event.ref, event.before, event.after]);
    if (event.object_kind === 'pipeline') {
      const { id, ref, sha, status } = event.object_attributes;
      return digest([event.project.id, event.object_kind, id, ref, sha, status]);
    }
    const { project, object_kind, object_attributes, user } = event;
    return digest([project.id, object_kind, object_attributes.id, object_attributes.action ?? 'create', user.id]);
  }

  private schedule(event: Event, path: string) {
    const key = this.key(event);
    const prior = this.active.get(key);
    if (prior) return prior;
    const task = Promise.resolve().then(async (): Promise<Completion> => {
      const status = await this.deliver(event);
      if (status !== 204 && status !== 409) throw Error('INCOMPLETE_DELIVERY');
      unlinkSync(path);
      sync(this.dir);
      return { status };
    }).finally(() => this.active.delete(key));
    this.active.set(key, task);
    void task.catch(() => console.error('INBOX_DELIVERY_PENDING'));
    return task;
  }

  recover() {
    if (this.closed) throw Error('INBOX_CLOSED');
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const path = join(this.dir, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.mode & 0o077 || stat.size > 1048576) throw Error('INVALID_INBOX_FILE');
      const event = hook.parse(JSON.parse(readFileSync(path, 'utf8')));
      if (name !== this.key(event) + '.json') throw Error('INBOX_MISMATCH');
      this.schedule(event, path);
    }
  }

  async submit(rawEvent: unknown, ackTimeoutMs?: number): Promise<{ status: 202 | 204 | 400 | 409 }> {
    const parsed = hook.safeParse(rawEvent);
    if (!parsed.success) return { status: 400 };
    if (this.closed) throw Error('INBOX_CLOSED');
    const key = this.key(parsed.data);
    let task = this.active.get(key);
    if (!task) {
      const path = join(this.dir, key + '.json');
      const temp = join(this.dir, randomUUID() + '.tmp');
      writeFileSync(temp, canonical(parsed.data), { flag: 'wx', mode: 0o600, flush: true });
      try { linkSync(temp, path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (readFileSync(path, 'utf8') !== canonical(parsed.data)) return { status: 409 };
      } finally { unlinkSync(temp); }
      sync(this.dir);
      task = this.schedule(parsed.data, path);
    }
    if (ackTimeoutMs === undefined) return task;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ status: 202 }>(resolve => {
      timer = setTimeout(() => resolve({ status: 202 }), ackTimeoutMs);
    });
    try { return await Promise.race([task, timeout]); }
    finally { clearTimeout(timer); }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.active.values());
  }
}
