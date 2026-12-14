import { GitLab, sha256, type Note } from '../src/gitlab.js';
export const url = 'https://gitlab.example/team/orders';
export const sha = 'a'.repeat(40);
const initial = 'b'.repeat(40);
export const digest = 'sha256:' + 'c'.repeat(64);
export class Fixture {
  deployments = new Map([['orders/prod', initial]]);
  mrPipeline: { id?: number; status: string } = { status: 'success' };
  notes = new Map<number, Note[]>();
  closedIssues = new Set<number>();
  closesIssues: number[] = [];
  bridges = new Map<number, { downstream_pipeline: { id: number; project_id: number } }[]>();
  labels = new Map<number, string[]>();
  denied = new Set<string>();
  requests: string[] = [];
  reads = new Map<string, unknown>();
  proposals: {
    sha: string;
    iid: number;
    source_branch: string;
    target_branch: string;
    title: string;
    web_url: string;
    description: string;
    state: string;
  }[] = [];
  pipelines: { id: number; web_url: string; ref: string; inputs: Record<string, unknown> }[] = [];
  files = new Map<string, { revision: string; path: string; content: string }>();
  next = 30;
  finished = new Date().toISOString();
  transport: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const path = decodeURIComponent(u.pathname).replace(/^\/api\/v4/, '');
    const method = init?.method ?? 'GET';
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    const json = (val: unknown, status = 200) =>
      Response.json(val, { status, headers: { 'x-next-page': '' } });
    this.requests.push(method + ' ' + path);
    if (method === 'GET' && this.reads.has(path)) return json(this.reads.get(path));
    const match = (p: RegExp) => p.exec(path);
    let m;
    if (path === '/user') return json({ id: 98 });
    if (path.endsWith('/repository/compare')) {
      const entry = this.files.get(u.searchParams.get('to') ?? '');
      return json({ compare_timeout: false, diffs: entry ? [{
        old_path: entry.path, new_path: entry.path, new_file: false, deleted_file: false, b_mode: '100644',
      }] : [] });
    }
    if (path.includes('/repository/commits/') && path.endsWith('/merge_requests'))
      return json(this.closesIssues.length ? [{ iid: 1, project_id: 1 }] : []);
    if (path.endsWith('/closes_issues'))
      return json(this.closesIssues.map((iid) => ({ iid, project_id: 1 })));
    if ((m = match(/\/pipelines\/(\d+)\/bridges$/))) return json(this.bridges.get(+m[1]) ?? []);
    if (path.endsWith('/pipelines/12')) return json({ id: 12, sha });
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
        state: this.closedIssues.has(n) ? 'closed' : 'opened',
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
    if ((m = match(/^\/projects\/\d+\/merge_requests\/(\d+)$/))) {
      const candidate = this.proposals.find((mr) => mr.iid === Number(m![1]));
      if (candidate) {
        if (method === 'PUT') {
          if (new Headers(init?.headers).get('private-token') !== 'mr-fixture' || data.state_event !== 'close')
            return json({}, 403);
          candidate.state = 'closed';
        }
        return json({ ...candidate, project_id: Number(path.split('/')[2]) });
      }
      return json({
        iid: +m[1],
        project_id: 1,
        web_url: url + '/-/merge_requests/' + m[1],
        state: 'merged',
        merge_commit_sha: sha,
        head_pipeline: this.mrPipeline,
      });
    }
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
    if (path.includes('/repository/branches/detent/')) {
      const file = this.files.get(path.split('/repository/branches/')[1]);
      return file ? json({ commit: { id: file.revision, parent_ids: [sha] } }) : json({}, 404);
    }
    const file = this.files.get(u.searchParams.get('ref') ?? '');
    if (path.endsWith('/pipelines')) return json([{ id: 12, sha, ref: 'main', source: 'push' }]);
    if (path.endsWith('/pipelines/100/jobs') || path.endsWith('/pipelines/101/jobs')) {
      const statuses = ['success', 'failed', 'manual', 'canceled', 'manual', 'failed', 'failed'];
      return json(statuses.map((status, id) => ({
        id: 50 + id, status, name: 'verify-' + id, stage: 'verify', failure_reason: 'script_failure',
        web_url: url + '/-/jobs/' + (50 + id),
      })));
    }
    if (path.endsWith('/trace')) {
      if (new Headers(init?.headers).get('private-token') !== 'read-fixture') return json({}, 403);
      if (path.endsWith('/53/trace')) return json({}, 404);
      if (path.endsWith('/55/trace')) return new Response('old output glpat-' + 'secret'.repeat(700) + '\nprobe failed');
      return new Response('old output' + '.'.repeat(4500) + '\x1b[31mfailed\x1b[0m glpat-example /tmp/private');
    }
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
      return json([...this.deployments.entries()]
        .filter(([name]) => !u.searchParams.has('environment') || u.searchParams.get('environment') === name)
        .map(([name, sha]) => ({ id: 1, sha, ref: 'main', environment: { name }, status: 'success' })));
    if (path.endsWith('/pipeline') && method === 'POST') {
      if (new Headers(init?.headers).get('private-token') !== 'pipeline-fixture')
        return json({ message: '403 Forbidden' }, 403);
      if (data.variables !== undefined)
        return json({ message: { base: ['Insufficient permissions to set pipeline variables'] } }, 400);
      const id = 100 + this.pipelines.length;
      const p = { id, web_url: url + '/-/pipelines/' + id, ref: data.ref, inputs: data.inputs };
      this.pipelines.push(p);
      return json(p, 201);
    }
    if ((m = match(/\/repository\/files\/(.+)$/))) {
      const ref = u.searchParams.get('ref')!;
      if (ref === 'main' || file) return json({ content_sha256: sha256(file?.content ?? 'previous') });
      return json({}, 404);
    }
    if (path.endsWith('/repository/commits') && method === 'POST') {
      const revision = sha256(data.branch).slice(0, 40);
      const file = { revision, path: data.actions[0].file_path, content: data.actions[0].content };
      this.files.set(data.branch, file);
      this.files.set(revision, file);
      return json({ id: revision });
    }
    if (path.endsWith('/merge_requests')) {
      if (method === 'GET')
        return json(this.proposals.filter((mr) =>
          mr.target_branch === u.searchParams.get('target_branch') &&
          (!u.searchParams.has('state') || mr.state === u.searchParams.get('state')) &&
          (!u.searchParams.has('source_branch') || mr.source_branch === u.searchParams.get('source_branch'))
        ));
      const mr = {
        ...data,
        iid: 40 + this.proposals.length,
        sha: this.files.get(data.source_branch)!.revision,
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
    'pipeline-fixture',
  );
  note(iid: number, id: number, body: string) {
    const note = { id: this.next++, author: { id }, body, system: false };
    const notes = this.notes.get(iid) ?? [];
    notes.push(note);
    this.notes.set(iid, notes);
    return note;
  }
}
