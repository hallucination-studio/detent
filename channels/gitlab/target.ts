import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { isPermittedServiceOrigin } from '../../gitlab/src/index.ts';
import type { ShrinkOnlyKillSwitch } from '../../effects/src/kill-switch.ts';
import { digest, exclusive, Seals, type SealBackend, type SealLockLease } from '../../executor/seal.ts';
import type { ArtifactStore } from '../../executor/artifact-store.ts';
import { gitPlan, sanitizeMrText } from '../../executor/connectors/git.ts';
import { policy, type Policy } from '../../executor/connectors/registry.ts';
import { ancestorScopes } from '../../executor/connectors/types.ts';
import { evidence, permits, type Baseline, type Dispatch, type Evidence, type Target } from '../../executor/connectors/target.ts';

interface Options {
  baseUrl: string; projectId: number | string; readToken: string; writeToken: string; policy: Policy;
  stateDir: string; signingKey: string; stop?: Pick<ShrinkOnlyKillSwitch, 'assertNotHeld'>; fetch?: typeof fetch;
  sealBackend?: SealBackend; requireBackendLock?: boolean; artifactDomain?: string; artifactStore?: ArtifactStore;
}

const requests = z.array(z.object({
  source_branch: z.string(), target_branch: z.string(), state: z.string(),
  description: z.string().nullish(), title: z.string().optional(), source_project_id: z.number().nullish(),
}));
const branchHead = z.object({ commit: z.object({ id: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/) }) });
const headMessage = z.object({ commit: z.object({ message: z.string() }) });
const attemptRecord = z.strictObject({
  requestDigest: evidence.shape.requestDigest, branch: z.string(), previousFence: z.int().nonnegative(),
});
type FileMode = '100644' | '100755';
type BinaryFileEntry = { mode: FileMode; size: number; sha256: string } &
  ({ encoding: 'base64'; content: string } | { encoding: 'artifact'; artifactId: string });
interface GitPayload {
  base: string; files: Record<string, string>; deleteFiles?: string[]; createBranch: string; treeDigest: string;
  fileModes?: Record<string, FileMode>; binaryFiles?: Record<string, BinaryFileEntry>;
  title?: string; summary?: string;
}
function trailers(raw = '') {
  const match = /(?:^|\n)detent-effect: ([a-f0-9]{64})\ndetent-request: ([a-f0-9]{64})(?:\ndetent-fence: (\d+))?\s*$/.exec(raw);
  if (match) return { effectId: match[1], requestDigest: match[2], epoch: Number(match[3] ?? 0) };
}

export function gitlabMergeRequestTarget(options: Options): Target {
  const { projectId, baseUrl, readToken, writeToken, stateDir, signingKey, stop, fetch: send = fetch } = options;
  const p = policy.parse(options.policy);
  const { action, resourceScope } = p;
  const root = URL.parse(baseUrl);
  const validProject = typeof projectId === 'number'
    ? Number.isSafeInteger(projectId) && projectId > 0
    : typeof projectId === 'string' && /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(projectId) &&
      !projectId.split('/').some(seg => seg === '.' || seg === '..');
  if (action.kind !== 'git' || !root || !isPermittedServiceOrigin(baseUrl) ||
      !validProject || !readToken?.trim() || !writeToken?.trim() ||
      readToken.trim() === writeToken.trim() || !stateDir || !signingKey || signingKey.length < 32 ||
      [readToken, writeToken].includes(signingKey)) throw Error('INVALID_GITLAB_TARGET');
  const encodedProject = encodeURIComponent(String(projectId));
  const api = root.href.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects/' + encodedProject;
  const seals = options.sealBackend
    ? new Seals(undefined, signingKey, { backend: options.sealBackend, artifactDomain: options.artifactDomain,
      artifactStore: options.artifactStore, requireBackendLock: options.requireBackendLock })
    : new Seals(stateDir, signingKey);
  const scope = digest(resourceScope);
  const title = 'detent(' + p.operation + '): ' + p.target;
  const { base, paths, allowedBranchPrefixes } = action;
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
  const parents = ancestorScopes(resourceScope);
  const held = async () => {
    try {
      for (const parent of parents) await stop?.assertNotHeld(parent);
      return await stop?.assertNotHeld(resourceScope) ?? 0;
    } catch { return 1; }
  };
  const list = async (query: string) => {
    const result = requests.safeParse(await apiCall('/merge_requests?' + query));
    if (!result.success) throw Error('INVALID_MR_LIST');
    return result.data;
  };
  const belongs = (mr: z.infer<typeof requests>[number]) => mr.target_branch === base &&
    (mr.source_project_id === undefined || typeof projectId !== 'number' || mr.source_project_id === projectId) &&
    (/^detent\/[a-f0-9]{20}$/.test(mr.source_branch) || allowedBranchPrefixes?.some(p => mr.source_branch.startsWith(p)));
  async function find(effectId: string) {
    let fence = 0;
    for (let page = 1; page <= 100; page++) {
      const batch = await list('per_page=100' + (page === 1 ? '' : '&page=' + page));
      for (const mr of batch) {
        if (!belongs(mr)) continue;
        const record = trailers(mr.description ?? '');
        if (!record) continue;
        fence = Math.max(fence, record.epoch);
        if (record.effectId === effectId) {
          const name = effectId + '.attempt';
          if (await seals.hasAsync(name)) {
            const prior = attemptRecord.parse(await seals.getAsync(name));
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
  async function negative(id: string) {
    const name = evidence.shape.effectId.parse(id) + '.negative';
    return await seals.hasAsync(name) ? evidence.parse(await seals.getAsync(name)) : undefined;
  }
  function matches(r: Dispatch, live: Baseline) {
    try {
      if (r.resourceScope !== resourceScope || r.target !== p.target || r.operation !== p.operation || r.condition) return false;
      const { base: sha, files, deleteFiles, fileModes, binaryFiles, createBranch, treeDigest, title, summary } = r.payload as GitPayload;
      const branchName = createBranch === 'detent/' + treeDigest.slice(0, 20) ? undefined : createBranch;
      const plan = gitPlan({ base, paths, allowedBranchPrefixes }, { base: sha, files, deleteFiles, fileModes, binaryFiles, branchName,
        ...(typeof title === 'string' && { title }), ...(typeof summary === 'string' && { summary }) }, live);
      return plan.units === r.units && digest(plan.payload) === digest(r.payload) &&
        r.effectId === digest([resourceScope, p.target, p.operation, live.version, digest(plan.payload)]);
    } catch { return false; }
  }

  async function propose(r: Dispatch, lease?: SealLockLease) {
    lease?.assertHeld();
    const { effectId, fencingEpoch: epoch } = r;
    const requestDigest = digest(r);
    const denied = await negative(effectId);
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
    const recovering = await seals.hasAsync(attempt) ? attemptRecord.parse(await seals.getAsync(attempt)) : undefined;
    const fenceId = scope + '.fence';
    const local = await seals.hasAsync(fenceId) ? z.int().positive().parse(await seals.getAsync(fenceId)) : 0;
    const fence = Math.max(local, remote.fence);
    if (recovering && (recovering.requestDigest !== requestDigest || epoch !== fence || epoch !== local))
      throw Error('UNCERTAIN_PRIOR_SEND');
    const refuse = async () => {
      if (recovering) throw Error('UNCERTAIN_PRIOR_SEND');
      lease?.assertHeld();
      await seals.putAsync(effectId + '.negative', { effectId, requestDigest, applied: 0, result: 'stale' } satisfies Evidence);
    };
    // Only the identical signed attempt may finish an existing commit. Never repeat the commit POST.
    const permitted = async () => {
      const live = await baseline();
      return permits(r, live, recovering?.previousFence ?? fence, await held()) && matches(r, live);
    };
    if (!await permitted()) return refuse();
    const payload = r.payload as GitPayload;
    const { files, deleteFiles = [], fileModes, binaryFiles = {}, createBranch } = payload;
    const text = JSON.stringify({ ...payload, binaryFiles: undefined });
    const paths = [...new Set([...Object.keys(files), ...Object.keys(binaryFiles), ...deleteFiles])].sort();
    if (secrets.some(key => text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1)) ||
        paths.some(path => path.includes(key)))) return refuse();
    const domain = options.artifactDomain ?? 'seals';
    const binaries = new Map<string, { content: string; execute_filemode: boolean }>();
    for (const [path, entry] of Object.entries(binaryFiles)) {
      let bytes: Buffer | undefined;
      try {
        bytes = entry.encoding === 'base64' ? Buffer.from(entry.content, 'base64') :
          options.artifactStore?.get({ sha256: entry.sha256, bytes: entry.size, permissionDomain: domain, binary: true }, domain);
      } catch { return refuse(); }
      if (!bytes || bytes.length !== entry.size || createHash('sha256').update(bytes).digest('hex') !== entry.sha256 ||
          secrets.some(key => bytes.includes(key))) return refuse();
      binaries.set(path, { content: bytes.toString('base64'), execute_filemode: entry.mode === '100755' });
    }
    const mrTitle = sanitizeMrText(payload.title || (paths.length ? 'chore(' + p.operation + '): update ' +
      paths.slice(0, 2).join(', ') + (paths.length > 2 ? ' (+' + (paths.length - 2) + ')' : '') : title), false).slice(0, 120);
    const mrBodyPrefix = sanitizeMrText(payload.summary || '变更操作：`' + p.operation + '`\n变更文件：' +
      (paths.map(f => '`' + f + '`').join('、') || '无'), true);
    const suffix = '\n\ndetent-effect: ' + effectId + '\ndetent-request: ' + requestDigest + '\ndetent-fence: ' + epoch;
    const actions = [];
    if (!recovering) for (const file_path of paths) {
      const existing = await apiCall('/repository/files/' + encodeURIComponent(file_path) + '?ref=' + r.expectedVersion, undefined, true);
      if (deleteFiles.includes(file_path)) {
        if (!existing) return refuse();
        actions.push({ action: 'delete', file_path });
        continue;
      }
      const action = existing ? 'update' : 'create';
      const binary = binaries.get(file_path);
      if (binary) actions.push({ action, file_path, encoding: 'base64', ...binary });
      else {
        const mode = fileModes?.[file_path];
        actions.push({ action, file_path, content: files[file_path],
          ...(mode === '100755' || existing && mode === '100644' ? { execute_filemode: mode === '100755' } : {}) });
      }
    }
    const head = await apiCall(branchPath(createBranch), undefined, true);
    if (head) {
      const parsed = headMessage.safeParse(head);
      const tag = parsed.success && trailers(parsed.data.commit.message);
      if (!tag || tag.effectId !== effectId || tag.requestDigest !== requestDigest) throw Error('BRANCH_CONFLICT');
    } else if (recovering) throw Error('UNCERTAIN_PRIOR_SEND');
    if (!await permitted()) return refuse();
    if (!recovering) {
      lease?.assertHeld();
      await seals.advanceAsync(scope, epoch);
      lease?.assertHeld();
      await seals.putAsync(attempt, { requestDigest, branch: createBranch, previousFence: fence });
    }
    lease?.assertHeld();
    if (!head) await apiCall('/repository/commits', { branch: createBranch, start_sha: r.expectedVersion,
      commit_message: mrTitle + suffix, actions });
    const existing = (await list('source_branch=' + encodeURIComponent(createBranch) + '&target_branch=' + encodeURIComponent(base)))
      .filter(mr => mr.state === 'opened' || trailers(mr.description ?? '')?.effectId === effectId);
    if (existing.length) {
      if (!existing.some(mr => belongs(mr) && mr.source_branch === createBranch &&
          trailers(mr.description ?? '')?.requestDigest === requestDigest &&
          trailers(mr.description ?? '')?.effectId === effectId)) throw Error('MR_CONFLICT');
      return;
    }
    if (await held() || Date.parse(r.expiresAt) <= Date.now()) throw Error('MR_BLOCKED');
    lease?.assertHeld();
    await apiCall('/merge_requests', { source_branch: createBranch, target_branch: base, title: mrTitle,
      description: mrBodyPrefix + suffix, remove_source_branch: true });
  }

  return {
    async read() {
      if (await held()) throw Error('PROTECTION_HELD');
      return baseline();
    },
    async send(request) {
      const r = structuredClone(request);
      if (options.sealBackend?.withLock) {
        await options.sealBackend.withLock(scope + '.lock', lease => propose(r, lease));
        return;
      }
      if (options.sealBackend && options.requireBackendLock) throw Error('LOCK_REQUIRED');
      await exclusive(join(stateDir, scope + '.lock'), seals, () => propose(r));
    },
    async lookup(effectId) {
      const proof = await negative(effectId);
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
