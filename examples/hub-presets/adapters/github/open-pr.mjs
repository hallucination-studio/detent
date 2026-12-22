import { allowedDiff, blocked, branch, branchPrefix, common, compare, get, headers, matches, path,
  sameRepo, sha, trailers, unknown } from './adapter.mjs';

export const meta = {
  ...common, id: 'github.open-pr', effect: 'write',
  input: { head: 'git-ref', title: { type: 'string', maxLength: 255 }, expectedHeadSha: 'git-commit' },
  output: { prNumber: 'integer', headSha: 'git-commit' },
};

export function reconcileReads({ resource, input }) {
  return [get(resource, 'opened', 'pulls', '/pulls', {
    query: { state: 'open', head: resource.owner + ':' + input.head, base: resource.targetBranch, per_page: 100 },
    paginate: { mode: 'link' },
  })];
}

export function reads(ctx) {
  const { resource, input, reads } = ctx;
  if (!reads.base) return [branch(resource, 'head', input.head), branch(resource, 'base', resource.targetBranch),
    ...reconcileReads(ctx)];
  return [compare(resource, reads.base.commit.sha, input.expectedHeadSha)];
}

export function plan({ resource, input, reads }) {
  const headSha = reads.head?.commit?.sha, baseSha = reads.base?.commit?.sha;
  if (!sha(headSha) || headSha !== input.expectedHeadSha || !sha(baseSha) || !input.title.trim() ||
      !branchPrefix(resource, input.head) || reads.head.name !== input.head || reads.base.name !== resource.targetBranch ||
      !Array.isArray(reads.opened) || reads.opened.length || !allowedDiff(resource, reads.diff, baseSha)) return blocked;
  const state = { head: input.head, base: resource.targetBranch, title: input.title, headSha, baseSha };
  return { version: headSha + ':' + baseSha, state, payload: state, delegateReady: false };
}

export const render = ({ resource, state, meta }) => [{
  operation: 'open_pr', method: 'POST', path: path(resource) + '/pulls', headers,
  json: { title: state.title, head: state.head, base: state.base, body: trailers(meta) },
}];

export function reconcile({ resource, state, reads, meta }) {
  if (!Array.isArray(reads.opened)) return unknown;
  const found = reads.opened.filter(pr => pr.state === 'open' && sameRepo(resource, pr) &&
    pr.head.ref === state.head && pr.head.sha === state.headSha && pr.base.ref === state.base &&
    pr.base.sha === state.baseSha && pr.title === state.title && matches(pr.body, meta));
  const number = found[0]?.number;
  return found.length === 1 && Number.isSafeInteger(number) && number > 0
    ? { state: 'applied', output: { prNumber: number, headSha: state.headSha } } : unknown;
}
