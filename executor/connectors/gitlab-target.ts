import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ShrinkOnlyKillSwitch } from '../../effects/src/kill-switch.ts';
import { digest, Seals } from '../seal.ts';
import { equal } from '../server.ts';
import { gitPlan } from './git.ts';
import { policy, type Policy } from './registry.ts';
import { evidence, permits, type Baseline, type Dispatch, type Evidence, type Target } from './target.ts';

interface Options {
  baseUrl: string; projectId: number; readToken: string; writeToken: string; policy: Policy;
  stateDir: string; signingKey: string; stop?: Pick<ShrinkOnlyKillSwitch, 'assertNotHeld'>; fetch?: typeof fetch;
}

const requests = z.array(z.object({
  source_branch: z.string(), target_branch: z.string(), state: z.string(),
  description: z.string().nullish(), title: z.string().optional(), source_project_id: z.number().nullish(),
}));
const branchHead = z.object({ commit: z.object({ id: z.string().regex(/^[a-f0-9]{40}$/) }) });
const headMessage = z.object({ commit: z.object({ message: z.string() }) });
const attemptRecord = z.strictObject({
  requestDigest: evidence.shape.requestDigest, branch: z.string(), previousFence: z.int().nonnegative(),
});
function trailers(raw = '') {
  const match = /(?:^|\n)detent-effect: ([a-f0-9]{64})\ndetent-request: ([a-f0-9]{64})(?:\ndetent-fence: (\d+))?\s*$/.exec(raw);
  if (match) return { effectId: match[1], requestDigest: match[2], epoch: Number(match[3] ?? 0) };
}

// A single trusted host owns this directory. Reap only a verifiably dead local owner.
// The second exclusive file prevents two waiters from unlinking a successor's lock.
async function exclusive(path: string, seals: Seals, run: () => Promise<void>) {
  const owner = hostname() + '\n' + process.pid;
  const create = (file: string) => {
    try {
      writeFileSync(file, owner + '\n' + seals.sign(file + '\n' + owner), { mode: 0o600, flag: 'wx', flush: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    }
  };
  const deadline = Date.now() + 30000;
  while (!create(path)) {
    if (Date.now() >= deadline) throw Error('SCOPE_BUSY');
    const guard = path + '.reap';
    if (create(guard)) {
      try {
        const [host, pid, mac] = readFileSync(path, 'utf8').split('\n');
        if (host === hostname() && Number(pid) > 0 && mac && equal(mac, seals.sign(path + '\n' + host + '\n' + pid))) {
          try { process.kill(Number(pid), 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') unlinkSync(path); }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      } finally { unlinkSync(guard); }
    }
    await delay(40);
  }
  try { await run(); } finally { unlinkSync(path); }
}

export function gitlabMergeRequestTarget(options: Options): Target {
  const { projectId, baseUrl, readToken, writeToken, stateDir, signingKey, stop, fetch: send = fetch } = options;
  const p = policy.parse(options.policy);
  const { action, resourceScope } = p;
  const root = URL.parse(baseUrl);
  if (action.kind !== 'git' || !root || root.username || root.password || /[?#]/.test(baseUrl) ||
      !(root.protocol === 'https:' || root.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(root.hostname)) ||
      !Number.isSafeInteger(projectId) || projectId <= 0 || !readToken?.trim() || !writeToken?.trim() ||
      readToken.trim() === writeToken.trim() || !stateDir || !signingKey || signingKey.length < 32 ||
      [readToken, writeToken].includes(signingKey)) throw Error('INVALID_GITLAB_TARGET');
  const api = root.href.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects/' + projectId;
  const seals = new Seals(stateDir, signingKey);
  const scope = digest(resourceScope);
  const title = 'detent(' + p.operation + '): ' + p.target;
  const { base, paths } = action;
  const branchPath = (name: string) => '/repository/branches/' + encodeURIComponent(name);
  const secrets = [readToken, writeToken, signingKey];

  async function apiCall(path: string, body?: object, optional = false): Promise<unknown> {
    try {
      const response = await send(api + path, { method: body ? 'POST' : 'GET', redirect: 'error',
        headers: { 'PRIVATE-TOKEN': body ? writeToken : readToken, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) });
      if (!body && optional && response.status === 404) { await response.body?.cancel(); return undefined; }
      if (body || response.status !== 200 || !response.body) {
        await response.body?.cancel();
        if (body && response.ok) return;
        throw Error('INVALID_RESPONSE');
      }
      const parts = [];
      let bytes = 0;
      for await (const part of response.body) {
        if ((bytes += part.length) > 2 * 1024 * 1024) throw Error('RESPONSE_LIMIT');
        parts.push(part);
      }
      const value = JSON.parse(Buffer.concat(parts).toString(), (_, item) => {
        if (typeof item === 'string' && secrets.some(token => item.includes(token))) throw Error('UNSAFE_RESPONSE');
        return item;
      });
      if (value === null || typeof value !== 'object') throw Error('INVALID_RESPONSE');
      return value;
    } catch { throw Error(body ? 'SEND_UNCERTAIN' : 'GITLAB_READ_FAILED'); }
  }
  async function baseline(): Promise<Baseline> {
    const head = branchHead.safeParse(await apiCall(branchPath(base)));
    if (!head.success) throw Error('INVALID_BRANCH');
    const sha = head.data.commit.id;
    return { contract: 'detent-cas-v1', version: sha, state: { branch: base, sha },
      stop: '关闭未合入的合并请求并删除候选分支', stopVerified: true };
  }
  const held = async () => {
    try { return await stop?.assertNotHeld(resourceScope) ?? 0; }
    catch { return 1; }
  };
  const list = async (query: string) => {
    const result = requests.safeParse(await apiCall('/merge_requests?' + query));
    if (!result.success) throw Error('INVALID_MR_LIST');
    return result.data;
  };
  const belongs = (mr: z.infer<typeof requests>[number]) => mr.target_branch === base &&
    (mr.source_project_id === undefined || mr.source_project_id === projectId) && /^detent\/[a-f0-9]{20}$/.test(mr.source_branch);
  async function find(effectId: string) {
    let fence = 0;
    for (let page = 1; page <= 100; page++) {
      const batch = await list('per_page=100' + (page === 1 ? '' : '&page=' + page));
      for (const mr of batch) {
        if (!belongs(mr)) continue;
        const record = trailers(mr.description ?? '');
        if (!record) continue;
        if (!mr.title || mr.title === title) fence = Math.max(fence, record.epoch);
        if (record.effectId === effectId) {
          const name = effectId + '.attempt';
          if (seals.has(name)) {
            const prior = attemptRecord.parse(seals.get(name));
            if (record.requestDigest !== prior.requestDigest || mr.source_branch !== prior.branch)
              throw Error('MR_CONFLICT');
          }
          return { fence, mr, record };
        }
      }
      if (batch.length < 100) return { fence };
    }
    throw Error('MR_LIST_LIMIT');
  }
  function negative(id: string) {
    const name = evidence.shape.effectId.parse(id) + '.negative';
    return seals.has(name) ? evidence.parse(seals.get(name)) : undefined;
  }
  function matches(r: Dispatch, live: Baseline) {
    try {
      if (r.resourceScope !== resourceScope || r.target !== p.target || r.operation !== p.operation || r.condition) return false;
      const data = r.payload as { base: string; files: Record<string, string> };
      const plan = gitPlan({ base, paths }, { base: data.base, files: data.files }, live);
      return plan.units === r.units && digest(plan.payload) === digest(r.payload) &&
        r.effectId === digest([resourceScope, p.target, p.operation, live.version, digest(plan.payload)]);
    } catch { return false; }
  }

  async function propose(r: Dispatch) {
    const { effectId, fencingEpoch: epoch } = r;
    const requestDigest = digest(r);
    const denied = negative(effectId);
    if (denied) {
      if (denied.requestDigest !== requestDigest) throw Error('EFFECT_CONFLICT');
      return;
    }
    const remote = await find(effectId);
    if (remote.record) {
      if (remote.record.requestDigest !== requestDigest) throw Error('EFFECT_CONFLICT');
      return;
    }
    const attempt = effectId + '.attempt';
    const recovering = seals.has(attempt) ? attemptRecord.parse(seals.get(attempt)) : undefined;
    const fenceId = scope + '.fence';
    const local = seals.has(fenceId) ? z.int().positive().parse(seals.get(fenceId)) : 0;
    const fence = Math.max(local, remote.fence);
    if (recovering && (recovering.requestDigest !== requestDigest || epoch !== fence || epoch !== local))
      throw Error('UNCERTAIN_PRIOR_SEND');
    const refuse = () => {
      if (recovering) throw Error('UNCERTAIN_PRIOR_SEND');
      seals.put(effectId + '.negative', { effectId, requestDigest, applied: 0, result: 'stale' } satisfies Evidence);
    };
    // Only the identical signed attempt may finish an existing commit. Never repeat the commit POST.
    const permitted = async () => {
      const live = await baseline();
      return permits(r, live, recovering?.previousFence ?? fence, await held()) && matches(r, live);
    };
    if (!await permitted()) return refuse();
    const { files, createBranch } = r.payload as { files: Record<string, string>; createBranch: string };
    if (Object.entries(files).some(([file, content]) =>
      secrets.some(key => file.includes(key) || content.includes(key)))) return refuse();
    const suffix = '\n\ndetent-effect: ' + effectId + '\ndetent-request: ' + requestDigest + '\ndetent-fence: ' + epoch;
    const actions = [];
    if (!recovering) for (const file_path of Object.keys(files).sort()) {
      const existing = await apiCall('/repository/files/' + encodeURIComponent(file_path) + '?ref=' + r.expectedVersion, undefined, true);
      actions.push({ action: existing ? 'update' : 'create', file_path, content: files[file_path] });
    }
    const head = await apiCall(branchPath(createBranch), undefined, true);
    if (head) {
      const parsed = headMessage.safeParse(head);
      const tag = parsed.success && trailers(parsed.data.commit.message);
      if (!tag || tag.effectId !== effectId || tag.requestDigest !== requestDigest) throw Error('BRANCH_CONFLICT');
    } else if (recovering) throw Error('UNCERTAIN_PRIOR_SEND');
    if (!await permitted()) return refuse();
    if (!recovering) {
      seals.advance(scope, epoch);
      seals.put(attempt, { requestDigest, branch: createBranch, previousFence: fence });
    }
    if (!head) await apiCall('/repository/commits', { branch: createBranch, start_sha: r.expectedVersion,
      commit_message: title + suffix, actions });
    const existing = await list('source_branch=' + encodeURIComponent(createBranch) + '&target_branch=' + encodeURIComponent(base));
    if (existing.length) {
      if (!existing.some(mr => belongs(mr) && mr.source_branch === createBranch &&
          trailers(mr.description ?? '')?.requestDigest === requestDigest &&
          trailers(mr.description ?? '')?.effectId === effectId)) throw Error('MR_CONFLICT');
      return;
    }
    if (await held() || Date.parse(r.expiresAt) <= Date.now()) throw Error('MR_BLOCKED');
    await apiCall('/merge_requests', { source_branch: createBranch, target_branch: base, title,
      description: 'Prepared change for ' + p.target + suffix, remove_source_branch: true });
  }

  return {
    async read() {
      if (await held()) throw Error('PROTECTION_HELD');
      return baseline();
    },
    async send(request) {
      const r = structuredClone(request);
      await exclusive(join(stateDir, scope + '.lock'), seals, () => propose(r));
    },
    async lookup(effectId) {
      const proof = negative(effectId);
      if (proof) return proof;
      const { mr, record } = await find(effectId);
      if (!mr || !record || mr.state !== 'merged' && !await apiCall(branchPath(mr.source_branch), undefined, true)) return;
      return { effectId, requestDigest: record.requestDigest, applied: 1, result: 'applied' };
    },
    async healthy(effectId, since = 0) {
      try {
        const { mr } = await find(effectId);
        return !!mr && (mr.state === 'opened' || mr.state === 'merged') && Date.now() >= since;
      } catch { return false; }
    },
  };
}
