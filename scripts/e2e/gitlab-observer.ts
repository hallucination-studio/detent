import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Environment } from './environment.js';
import { check, E2eError } from './evidence.js';

const id = z.int().positive();
const author = z.object({ id });
const issue = z.object({ iid: id, description: z.string(), labels: z.array(z.string()) });
const note = z.object({ id, body: z.string(), author, system: z.boolean().default(false) });
type Options = Pick<Environment, 'gitlabUrl' | 'projectId' | 'gitlabReadToken' | 'gitlabHumanToken' | 'botUserId'>;

export class BoundedGitLabObserver {
  readonly #open = new Set<number>();
  readonly #api: string;
  readonly #project: string;
  readonly #limit: number;
  #count = 0;
  #opening = 0;
  #identity?: Promise<number>;

  constructor(private readonly options: Options, maxQueries = 30, private readonly request: typeof fetch = fetch) {
    this.#limit = z.int().positive().max(30).parse(maxQueries);
    this.#api = options.gitlabUrl.replace(/\/api\/v4$/, '') + '/api/v4';
    this.#project = this.#api + '/projects/' + id.parse(options.projectId);
    check(options.gitlabHumanToken && options.gitlabReadToken, 'GITLAB_TOKENS_REQUIRED');
  }
  get queryCount() { return this.#count; }

  async #call(url: string, method = 'GET', body?: object, closing = false) {
    // Every successful open must leave a request for cleanup, even when polling exhausts the budget.
    const reserved = closing ? 0 : this.#open.size + this.#opening;
    check(this.#count + reserved < this.#limit, 'GITLAB_QUERY_BUDGET_EXCEEDED');
    this.#count++;
    const human = method !== 'GET' || url === this.#api + '/user';
    const res = await this.request(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'PRIVATE-TOKEN': human ? this.options.gitlabHumanToken : this.options.gitlabReadToken,
        'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    check(res.ok, 'GITLAB_REQUEST_FAILED');
    check(!res.headers.get('x-next-page'), 'GITLAB_PAGE_TRUNCATED');
    return res.json() as Promise<unknown>;
  }

  #human() {
    return this.#identity ??= this.#call(this.#api + '/user').then(raw => {
      const user = author.extend({ bot: z.boolean().optional() }).parse(raw);
      check(!user.bot && user.id !== this.options.botUserId, 'GITLAB_HUMAN_REQUIRED');
      return user.id;
    });
  }

  async createIssue(title: string, description: string) {
    await this.#human();
    this.#opening++;
    try {
      const raw = await this.#call(this.#project + '/issues', 'POST', { title, description });
      const { iid } = z.object({ iid: id }).parse(raw);
      this.#open.add(iid);
      return iid;
    } finally { this.#opening--; }
  }

  async closeIssue(iid: number) {
    check(this.#open.has(iid), 'ISSUE_NOT_OWNED');
    const closed = await this.#call(this.#project + '/issues/' + iid, 'PUT', { state_event: 'close' }, true);
    z.object({ iid: z.literal(iid), state: z.literal('closed') }).parse(closed);
    this.#open.delete(iid);
  }

  async closeAll() {
    for (let attempt = 0; this.#open.size && attempt < 2 && this.#count < this.#limit; attempt++)
      await Promise.allSettled([...this.#open].map(iid => this.closeIssue(iid)));
    check(this.#open.size === 0, 'GITLAB_CLEANUP_FAILED');
  }

  async createNote(iid: number, body: string) {
    const human = await this.#human();
    const created = note.parse(await this.#call(this.#project + '/issues/' + id.parse(iid) + '/notes', 'POST', { body }));
    check(created.author.id === human && !created.system, 'GITLAB_HUMAN_REQUIRED');
    return created;
  }

  async getIssue(iid: number) {
    return issue.parse(await this.#call(this.#project + '/issues/' + id.parse(iid)));
  }

  async getNotes(iid: number) {
    const raw = await this.#call(this.#project + '/issues/' + id.parse(iid) + '/notes?per_page=100');
    return z.array(note).max(99).parse(raw);
  }

  async pollUntil(predicate: () => Promise<boolean>, { timeoutMs = 90_000, intervalMs = 1000 } = {}) {
    const end = performance.now() + timeoutMs;
    let wait = intervalMs;
    while (performance.now() < end) {
      if (await predicate()) return;
      const remaining = end - performance.now();
      if (remaining <= 0) break;
      const available = this.#limit - this.#count - this.#open.size - this.#opening;
      check(available > 0, 'GITLAB_QUERY_BUDGET_EXCEEDED');
      await delay(Math.min(remaining, Math.max(wait, remaining / (available + 1))));
      wait = Math.min(8000, wait * 1.5);
    }
    throw new E2eError('GITLAB_POLL_TIMEOUT');
  }
}
