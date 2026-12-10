import { GitLab, sha256, type Note } from '../src/gitlab.js';
export const url = 'https://gitlab.example/team/orders';
export const sha = 'a'.repeat(40);
const initial = 'b'.repeat(40);
export const digest = 'sha256:' + 'c'.repeat(64);
export class Fixture {
  baseline = initial;
  notes = new Map<number, Note[]>();
  labels = new Map<number, string[]>();
  denied = new Set<string>();
  requests: string[] = [];
  proposals: {
    source_branch: string;
    target_branch: string;
    web_url: string;
    description: string;
    state: string;
  }[] = [];
  pipelines: { id: number; web_url: string; inputs: unknown }[] = [];
  files = new Map<string, string>();
  next = 30;
  candidatePath = '';
  candidateData = '';
  candidateSha = '9'.repeat(40);
  finished = new Date().toISOString();
  transport: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const path = decodeURIComponent(u.pathname).replace(/^\/api\/v4/, '');
    const method = init?.method ?? 'GET';
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    const json = (val: unknown, status = 200) =>
      Response.json(val, { status, headers: { 'x-next-page': '' } });
    this.requests.push(method + ' ' + path);
    const match = (p: RegExp) => p.exec(path);
    let m;
    if (path === '/user') return json({ id: 98 });
    if (path.endsWith('/repository/compare')) return json({ compare_timeout: false, diffs: [] });
    if (path.includes('/repository/commits/') && path.endsWith('/merge_requests')) return json([]);
    if ((m = match(/^\/users\/(\d+)$/)))
      return json({
        id: +m[1],
        state: 'active',
        username: m[1] === '2' ? 'orders-lead' : 'user' + m[1],
        bot: m[1] === '99',
      });
    if ((m = match(/^\/projects\/(\d+)\/members\/all\/(\d+)$/)))
      return this.denied.has(m[1] + ':' + m[2])
        ? json({}, 403)
        : json({ id: +m[2], state: 'active', access_level: 30 });
    if (match(/^\/projects\/\d+$/))
      return json({ id: 1, web_url: url, default_branch: 'main', path_with_namespace: 'team/orders' });
    if ((m = match(/^\/projects\/\d+\/issues\/(\d+)$/))) {
      if (method === 'PUT') {
        this.labels.set(+m[1], [data.add_labels]);
        return json({});
      }
      const n = +m[1];
      return json({
        iid: n,
        title: n === 320 ? 'orders 发布' : n === 321 ? '再发一次' : '调整流程',
        description: n === 320 ? '带上 #301 和 #306' : '',
        web_url: url + '/-/issues/' + n,
        labels: this.labels.get(n) ?? [],
        author: { id: n === 320 ? 1 : 2 },
        assignees: [],
      });
    }
    if ((m = match(/^\/projects\/\d+\/issues\/(\d+)\/related_merge_requests$/)))
      return json([301, 306].includes(+m[1]) ? [{ project_id: 1, iid: +m[1] - 300 }] : []);
    if ((m = match(/^\/projects\/\d+\/merge_requests\/(\d+)$/)))
      return json({
        iid: +m[1],
        project_id: 1,
        web_url: url + '/-/merge_requests/' + m[1],
        state: 'merged',
        merge_commit_sha: sha,
        head_pipeline: { status: 'success' },
      });
    if (path.endsWith('/award_emoji')) return json({});
    if ((m = match(/^\/projects\/\d+\/issues\/(\d+)\/notes(?:\/(\d+))?$/))) {
      const n = +m[1];
      const notes = this.notes.get(n) ?? [];
      if (method === 'POST')
        return json(
          this.note(n, new Headers(init?.headers).get('private-token') === 'ci' ? 98 : 99, data.body),
        );
      if (m[2]) {
        const note = notes.find((x) => x.id === +m![2]);
        if (!note) return json({}, 404);
        if (method === 'PUT') note.body = data.body;
        return json(note);
      }
      return json([...notes].reverse());
    }
    if (path.endsWith('/repository/branches/main')) return json({ protected: true, commit: { id: sha } });
    if (path.endsWith('/repository/merge_base')) return json({ id: sha });
    if (path.includes('/repository/branches/detent/'))
      return json({ commit: { id: this.candidateSha, parent_ids: [sha] } });
    if (path.endsWith('/repository/tree') && u.searchParams.get('ref') === this.candidateSha)
      return json([
        { type: 'blob', id: sha, mode: '100644', path: 'src/orders.ts' },
        { type: 'blob', id: this.candidateSha, mode: '100644', path: this.candidatePath },
      ]);
    if (path.endsWith('/repository/tree'))
      return json([{ type: 'blob', id: u.searchParams.get('ref'), mode: '100644', path: 'src/orders.ts' }]);
    if (path.endsWith('/pipelines')) return json([{ id: 12, sha, ref: 'main', source: 'push' }]);
    if (path.endsWith('/pipelines/12/jobs'))
      return json(
        [7, 8].map((id) => ({
          id,
          name: id === 7 ? 'build_and_attest' : 'staging_verify',
          ref: 'main',
          status: 'success',
          web_url: url + '/-/jobs/' + id,
          finished_at: this.finished,
          commit: { id: sha },
          pipeline: { id: 12 },
        })),
      );
    if (path.includes('/artifacts/detent/'))
      return json({
        service: 'orders',
        git_sha: sha,
        image_digest: digest,
        green: true,
        environment: 'staging',
      });
    if (path.endsWith('/jobs/42'))
      return json({
        id: 42,
        name: 'detent_' + process.env.DETENT_STAGE,
        ref: 'main',
        user: { id: 2 },
        pipeline: { id: 100, sha },
        status: 'success',
        web_url: url + '/-/jobs/42',
      });
    if ((m = match(/\/jobs\/(\d+)$/)))
      return +m[1] === 999
        ? json({}, 404)
        : json({ id: +m[1], web_url: url + '/-/jobs/' + m[1], status: 'success', user: { id: 1 } });
    if (path.endsWith('/freeze_periods')) return json([]);
    if (path.endsWith('/deployments'))
      return json([
        { id: 1, sha: this.baseline, ref: 'main', environment: { name: 'orders/prod' }, status: 'success' },
      ]);
    if (path.endsWith('/trigger/pipeline') && method === 'POST') {
      if (data.token !== 'trigger-fixture') return json({}, 403);
      const p = { id: 100 + this.pipelines.length, web_url: url + '/-/pipelines/100', inputs: data.inputs };
      this.pipelines.push(p);
      return json(p);
    }
    if ((m = match(/\/repository\/files\/(.+)$/))) {
      const ref = u.searchParams.get('ref')!;
      if (ref === this.candidateSha) return json({ content_sha256: sha256(this.candidateData) });
      if (ref === 'main' || this.files.has(ref))
        return json({ content_sha256: sha256(this.files.get(ref) ?? 'previous') });
      return json({}, 404);
    }
    if (path.endsWith('/repository/commits') && method === 'POST') {
      this.candidatePath = data.actions[0].file_path;
      this.candidateData = data.actions[0].content;
      this.files.set(data.branch, this.candidateData);
      return json({ id: sha });
    }
    if (path.endsWith('/merge_requests')) {
      if (method === 'GET')
        return json(this.proposals.filter((mr) => mr.source_branch === u.searchParams.get('source_branch')));
      const mr = {
        ...data,
        web_url: url + '/-/merge_requests/' + (40 + this.proposals.length),
        state: 'opened',
      };
      this.proposals.push(mr);
      return json(mr);
    }
    throw Error('unexpected GitLab API call ' + method + ' ' + path);
  };
  gl = new GitLab(
    new URL('https://gitlab.example'),
    'fixture',
    99,
    'mr-fixture',
    this.transport,
    'read-fixture',
    'trigger-fixture',
  );
  note(iid: number, id: number, body: string) {
    const note = { id: this.next++, author: { id }, body, system: false };
    const notes = this.notes.get(iid) ?? [];
    notes.push(note);
    this.notes.set(iid, notes);
    return note;
  }
}
