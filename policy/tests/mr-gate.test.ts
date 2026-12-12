import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, parseAllDocuments, stringify } from 'yaml';
import * as compiler from '../compile-sop.js';
import { gitEnvironment, runProtectedMrGate } from '../mr-gate.js';

describe('protected MR gate', () => {
  let root: string, base: string, head: string, scopedHead: string, blueprintHead: string, experimentHead: string, file: string;
  const skillHeads = new Map<number, string>();
  const skill = 'skills/release/SKILL.md';
  const skillHeader = '---\nname: release\ndescription: release criteria\n---\n';
  const covered = skillHeader + 'Protected evidence, rollback, permission and lesson.\n';
  const maintainerOnly = { merge_access_levels: [{ access_level: 40 }], allow_force_push: false };
  let mr: ReturnType<typeof candidate>, branch: object;
  let accessLevel: number, approvalsRequired: number, approvalReads: number, lintCalls: number;
  let bot: boolean, lintValid: boolean, failureStatusAvailable: boolean;
  let runningStatusAvailable: boolean;
  let notes: string[], states: string[];

  function candidate() {
    return {
      sha: head,
      diff_refs: { base_sha: base },
      target_branch: 'main',
      source_branch: 'detent/sop-fixture',
      author: { id: 42 },
      state: 'opened',
      source_project_id: 14,
      description: 'https://gitlab.example/team/orders/-/issues/322',
      web_url: 'https://gitlab.example/policy/-/merge_requests/4',
    };
  }

  function git(...args: string[]) {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      env: gitEnvironment(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'detent-gate-repo-'));
    for (const dir of ['constitution', 'policy', 'sop/blueprints']) cpSync(dir, join(root, dir), { recursive: true });
    mkdirSync(join(root, 'sop/services'));
    const policy = join(root, 'policy/environments.yml');
    const config = parse(readFileSync(policy, 'utf8'));
    config.services = {
      orders: config.services.orders,
      other: { ...structuredClone(config.services.orders), projects: ['team/other'] },
    };
    const { staging, prod } = config.services.orders.targets;
    config.services.orders.targets = { pre: { ...staging, requires: [] }, 'prod-cn': { ...prod, requires: ['pre'] } };
    writeFileSync(policy, stringify(config));
    file = join(root, 'sop/services/orders.sop.yml');
    writeFileSync(
      file,
      stringify({
        apiVersion: 'detent.sop/v1',
        service: 'orders',
        extends: 'sop/blueprints/standard-cd.sop.yml',
        freeze_windows: [{ cron: '0 20-22 * * *', tz: 'Asia/Shanghai', allow_break_glass: false }],
      }),
    );
    mkdirSync(join(root, 'skills/release'), { recursive: true });
    writeFileSync(join(root, skill), covered + 'old <constraint> & risk');
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('add', '.');
    git('commit', '-m', 'protected policy');
    base = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'candidate');
    const proposal = parse(readFileSync(file, 'utf8'));
    proposal.overrides = { prod_canary: { steps: [5, 30, 100] } };
    proposal.freeze_windows[0].cron = '0 19-23 * * *';
    writeFileSync(file, stringify(proposal));
    git('add', file);
    git('commit', '-m', 'candidate SOP');
    head = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/merge-requests/4/head', head);
    git('checkout', '-b', 'scoped', base);
    writeFileSync(join(root, 'sop/custom.sop.yml'), stringify({
      apiVersion: 'detent.sop/v1', extends: 'sop/blueprints/standard-cd.sop.yml',
      mode: 'scoped', scope: ['orders'],
    }));
    git('add', 'sop/custom.sop.yml');
    git('commit', '-m', 'scoped SOP');
    scopedHead = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/merge-requests/5/head', scopedHead);
    git('checkout', 'main');
    for (const [iid, path, body] of [
      [6, skill, covered + '```text\nnew <constraint>\n```'],
      [7, 'skills/unfrozen.md', skillHeader + 'Review needed'],
      [8, skill, covered.replace('rollback', 'fix')],
      [9, skill, covered + '1. Run command'],
      [10, skill, covered + 'glpat-sample'],
      [11, skill, covered + 'password=private'],
      [12, skill, covered + 'x'.repeat(32768)],
    ] as const) {
      writeFileSync(join(root, path), body);
      git('add', path);
      const revision = git('commit-tree', git('write-tree'), '-p', base, '-m', 'skill fixture');
      skillHeads.set(iid, revision);
      git('update-ref', 'refs/merge-requests/' + iid + '/head', revision);
      git('restore', '--staged', '--worktree', path);
    }
    const blueprint = 'sop/blueprints/standard-cd.sop.yml';
    const experiment = 'sop/experiments/scoped.sop.yml';
    mkdirSync(join(root, 'sop/experiments'));
    function sopCandidate(path: string, content: string, iid: number) {
      writeFileSync(join(root, path), content);
      git('add', path);
      const sha = git('commit-tree', git('write-tree'), '-p', base, '-m', 'candidate ' + path);
      git('update-ref', 'refs/merge-requests/' + iid + '/head', sha);
      git('restore', '--staged', '--worktree', path);
      return sha;
    }
    blueprintHead = sopCandidate(blueprint, readFileSync(join(root, blueprint), 'utf8') + '\n# reviewed\n', 13);
    experimentHead = sopCandidate(experiment, stringify({
      apiVersion: 'detent.sop/v1', extends: 'sop/services/orders.sop.yml', mode: 'shadow', scope: ['orders'],
      overrides: { prod_canary: { bake_minutes: 60 } },
    }), 14);
    git('remote', 'add', 'origin', root);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    for (const [key, value] of Object.entries({
      CI_COMMIT_REF_PROTECTED: 'true',
      CI_PIPELINE_SOURCE: 'api',
      CI_JOB_URL: 'https://gitlab.example/policy/-/jobs/7',
      CI_COMMIT_REF_NAME: 'main',
      CI_DEFAULT_BRANCH: 'main',
      CI_PROJECT_ID: '14',
      CI_SERVER_URL: 'https://gitlab.example',
      CI_API_V4_URL: 'https://gitlab.example/api/v4',
      DETENT_REVIEW_TOKEN: 'test-reviewer',
      DETENT_PURPOSE: 'sop',
      DETENT_MR_IID: '4',
      DETENT_HEAD_SHA: head,
      DETENT_PROJECT_IDS: '23',
    }))
      vi.stubEnv(key, value);
    mr = candidate();
    branch = maintainerOnly;
    accessLevel = 30;
    bot = false;
    approvalsRequired = 0;
    approvalReads = 0;
    states = [];
    lintValid = true;
    lintCalls = 0;
    runningStatusAvailable = true;
    failureStatusAvailable = true;
    notes = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname.replace('/api/v4', '');
      const json = (value: unknown) => Response.json(value);
      if (path === '/projects/14/merge_requests/' + process.env.DETENT_MR_IID) return json(mr);
      if (path === '/projects/14/statuses/' + mr.sha) {
        const status = JSON.parse(String(init.body));
        expect(init.method).toBe('POST');
        expect(status.name).toBe('detent/protected-mr-gate');
        expect(status.target_url).toBe(process.env.CI_JOB_URL);
        states.push(status.state);
        if (status.state === 'running' && !runningStatusAvailable) return new Response(null, { status: 400 });
        if (status.state === 'failed' && !failureStatusAvailable) return new Response(null, { status: 503 });
        return json({});
      }
      if (path === '/projects/14/ci/lint') {
        lintCalls++;
        const body = JSON.parse(String(init.body));
        expect(body.ref).toBe('main');
        expect(parse(body.content).detent_prod_gate).toMatchObject({ when: 'manual', allow_failure: false });
        return json({ valid: lintValid });
      }
      if (path === '/projects/14/protected_branches/main') return json(branch);
      if (path === '/users/42') return json({ id: 42, bot });
      if (path === '/projects/14/members/all/42') return json({ id: 42, access_level: accessLevel });
      if (path.endsWith('/approval_state')) {
        approvalReads++;
        return json({ rules: [{ rule_type: 'code_owner', approvals_required: approvalsRequired }] });
      }
      if (path === '/projects/team%2Fother') return json({ id: 24, path_with_namespace: 'team/other' });
      if (path === '/projects/team%2Forders') return json({ id: 23 });
      if (path === '/user') return json({ id: 11 });
      if (path === '/projects/23/issues/322/notes') {
        if (init.method === 'GET') return json(notes.map((body) => ({ id: 5, author: { id: 11 }, body })));
        expect(init.method).toBe('POST');
        notes.push(JSON.parse(String(init.body)).body);
        return json({ id: 5 });
      }
      if (path === '/projects/23/issues/322/notes/5') {
        expect(init.method).toBe('PUT');
        notes[0] = JSON.parse(String(init.body)).body;
        return json({ id: 5 });
      }
      throw Error('unexpected endpoint ' + path);
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('skills track', () => {
    function select(iid: number) {
      mr.sha = skillHeads.get(iid)!;
      mr.source_branch = 'detent/skills-fixture';
      mr.web_url = 'https://gitlab.example/policy/-/merge_requests/' + iid;
      vi.stubEnv('DETENT_HEAD_SHA', mr.sha);
      vi.stubEnv('DETENT_MR_IID', String(iid));
      vi.stubEnv('DETENT_PURPOSE', 'skills');
    }

    it.each(['CE', 'EE'])('posts one pinned %s review with coverage, deleted clauses and an escaped diff', async (edition) => {
      select(6);
      if (edition === 'EE') {
        branch = { code_owner_approval_required: true };
        approvalsRequired = 1;
      }
      await runProtectedMrGate(root);
      const first = notes[0];
      await runProtectedMrGate(root);
      expect(states).toEqual(['running', 'success', 'running', 'success']);
      expect(notes).toEqual([first]);
      expect(approvalReads).toBe(edition === 'EE' ? 2 : 0);
      for (const part of ['### 知识契约变更审查', '更新', skill, '冻结契约回归通过 5/5', 'covered',
        '删改的既有条款', 'old &lt;constraint&gt; &amp; risk', '<details><summary>知识契约 Diff</summary>',
        '<pre>--- before', 'new &lt;constraint&gt;', mr.web_url,
        edition === 'EE' ? '等待 CODEOWNERS 审批' : '等待受保护分支 Maintainer 审批'])
        expect(first).toContain(part);
      expect(first.endsWith('<!-- detent-skill-review:14:6:' + mr.sha + ' -->')).toBe(true);
      expect(first).not.toContain('<constraint>');
      expect(lintCalls).toBe(0);
    });

    it('admits a new skill without frozen contracts for explicit Maintainer review', async () => {
      select(7);
      await runProtectedMrGate(root);
      expect(notes[0]).toContain('新增');
      expect(notes[0]).toContain('无既有冻结契约（new_unfrozen），请人工 Maintainer 重点审核新增约束');
      expect(states).toEqual(['running', 'success']);
    });

    it.each([
      [8, 'knowledge contract regressed'], [9, 'anti-script or secret check failed'],
      [10, 'anti-script or secret check failed'], [11, 'anti-script or secret check failed'],
      [12, 'invalid skill document'],
    ] as const)('blocks unsafe skill MR %i before posting', async (iid, error) => {
      select(iid);
      await expect(runProtectedMrGate(root)).rejects.toThrow(error);
      expect(states).toEqual(['running', 'failed']);
      expect(notes).toEqual([]);
    });

    it.each(['Developer merge', 'force push', 'Maintainer bot'])('blocks CE %s', async (risk) => {
      select(7);
      if (risk === 'Developer merge') branch = { ...maintainerOnly, merge_access_levels: [{ access_level: 30 }] };
      if (risk === 'force push') branch = { ...maintainerOnly, allow_force_push: true };
      if (risk === 'Maintainer bot') {
        bot = true;
        accessLevel = 40;
      }
      await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
      expect(states).toEqual(['running', 'failed']);
      expect(notes).toEqual([]);
    });

    it('rejects missing owner rules and unrelated source projects', async () => {
      select(6);
      branch = { code_owner_approval_required: true };
      await expect(runProtectedMrGate(root)).rejects.toThrow('CODEOWNERS approval required');
      mr.description = 'https://gitlab.example/team/other/-/issues/322';
      await expect(runProtectedMrGate(root)).rejects.toThrow('unapproved source project');
      expect(notes).toEqual([]);
    });
  });

  it('isolates Git hook repository paths while preserving the parent environment and transport settings', () => {
    const pointers = [
      'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX',
    ];
    for (const name of pointers) vi.stubEnv(name, join(root, 'outer', name));
    vi.stubEnv('GIT_SSL_CAINFO', 'fixture-ca.pem');
    const env = gitEnvironment();
    for (const name of pointers) {
      expect(env[name]).toBeUndefined();
      expect(process.env[name]).toBe(join(root, 'outer', name));
    }
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.GIT_SSL_CAINFO).toBe('fixture-ca.pem');
    expect(git('rev-parse', 'HEAD')).toBe(base);
  });

  it('denies a project authorized for a different service before lint or review', async () => {
    vi.stubEnv('DETENT_PROJECT_IDS', '23,24');
    mr.description = 'https://gitlab.example/team/other/-/issues/322';
    await expect(runProtectedMrGate(root)).rejects.toThrow('service_project_denied');
    expect(states).toEqual(['running', 'failed']);
    expect(lintCalls).toBe(0);
    expect(notes).toHaveLength(0);
  });

  it('denies another tenant’s service in the scope of a shared SOP before lint or review', async () => {
    vi.stubEnv('DETENT_PROJECT_IDS', '23,24');
    vi.stubEnv('DETENT_MR_IID', '5');
    vi.stubEnv('DETENT_HEAD_SHA', scopedHead);
    mr.sha = scopedHead;
    mr.web_url = 'https://gitlab.example/policy/-/merge_requests/5';
    mr.description = 'https://gitlab.example/team/other/-/issues/322';
    await expect(runProtectedMrGate(root)).rejects.toThrow('service_project_denied');
    expect(states).toEqual(['running', 'failed']);
    expect(lintCalls).toBe(0);
    expect(notes).toHaveLength(0);
  });

  it('uses the scope-only service for shared SOP replay, CI lint and affected-file validation', async () => {
    vi.stubEnv('DETENT_MR_IID', '5');
    vi.stubEnv('DETENT_HEAD_SHA', scopedHead);
    mr.sha = scopedHead;
    const replay = vi.spyOn(compiler, 'runShadowReplay');
    const compile = vi.spyOn(compiler, 'compileSop');
    try {
      await runProtectedMrGate(root);
      const scoped = replay.mock.calls.filter(([sop]) => sop.mode === 'scoped');
      expect(scoped.map(([, , , options]) => options?.service)).toEqual(['orders', 'orders']);
      const compiled = compile.mock.calls.flatMap(([path], i) =>
        path === 'sop/custom.sop.yml' ? [parse(compile.mock.results[i].value).variables] : []);
      expect(compiled).toMatchObject(Array(2).fill({ TARGET_SERVICE: 'orders', TARGET_ENV: 'prod-cn' }));
      expect(states).toEqual(['running', 'success']);
    } finally {
      replay.mockRestore();
      compile.mockRestore();
    }
  });

  it('replays and compiles every registered service for a shared blueprint, including an implicit inheritor', async () => {
    const replay = vi.spyOn(compiler, 'runShadowReplay');
    const compile = vi.spyOn(compiler, 'compileSop');
    try {
      vi.stubEnv('DETENT_MR_IID', '13');
      vi.stubEnv('DETENT_HEAD_SHA', blueprintHead);
      mr.sha = blueprintHead;
      await runProtectedMrGate(root);
      expect(replay.mock.calls.slice(-2).map(([sop, , , options]) => [sop.service, options?.service]))
        .toEqual([['orders', 'orders'], ['other', 'other']]);
      expect(compile.mock.calls.slice(-2).map(([path, options]) => [path, options?.service]))
        .toEqual([['sop/services/orders.sop.yml', 'orders'], ['sop/blueprints/standard-cd.sop.yml', 'other']]);
      expect(states).toEqual(['running', 'success']);
    } finally {
      replay.mockRestore();
      compile.mockRestore();
    }
  });

  it('gates a scoped shadow candidate using its own parameters and target service', async () => {
    vi.stubEnv('DETENT_MR_IID', '14');
    vi.stubEnv('DETENT_HEAD_SHA', experimentHead);
    mr.sha = experimentHead;
    await runProtectedMrGate(root);
    expect(states).toEqual(['running', 'success']);
    expect(notes[0]).toContain('shadow · orders');
    expect(notes[0]).toContain('60 min');
    expect(lintCalls).toBe(1);
  });

  it('serializes protected gate jobs by candidate MR IID', () => {
    const documents = parseAllDocuments(readFileSync('.gitlab-ci.yml', 'utf8'));
    expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
    expect(documents).toHaveLength(2);
    expect(documents[1].getIn(['protected-mr-gate', 'resource_group'])).toBe('detent-mr-gate-$[[ inputs.mr_iid ]]');
  });

  it('preserves the active status when GitLab rejects a second running status', async () => {
    runningStatusAvailable = false;
    await expect(runProtectedMrGate(root)).rejects.toThrow('GitLab HTTP 400');
    expect(states).toEqual(['running']);
    expect(notes).toHaveLength(0);
  });

  it.each([
    ['missing force-push setting', { merge_access_levels: [{ access_level: 40 }] }],
    ['force pushes enabled', { ...maintainerOnly, allow_force_push: true }],
    ['empty merge levels', { ...maintainerOnly, merge_access_levels: [] }],
    ['Developer merge access', { ...maintainerOnly, merge_access_levels: [{ access_level: 40 }, { access_level: 30 }] }],
    ['empty push levels', { ...maintainerOnly, push_access_levels: [] }],
    ['Developer push access', { ...maintainerOnly, push_access_levels: [{ access_level: 30 }] }],
    ['author push grant', { ...maintainerOnly, push_access_levels: [{ access_level: 40, user_id: 42 }] }],
  ] as const)('rejects %s', async (_case, unsafe) => {
    branch = unsafe;
    await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
    expect(states).toEqual(['running', 'failed']);
  });

  it('rejects a Maintainer author on a detent branch', async () => {
    branch = { ...maintainerOnly, code_owner_approval_required: false };
    accessLevel = 40;
    await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
    expect(states).toEqual(['running', 'failed']);
  });

  it('rejects a Maintainer bot author on another branch', async () => {
    branch = { ...maintainerOnly, code_owner_approval_required: false };
    accessLevel = 40;
    bot = true;
    mr.source_branch = 'example';
    await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
    expect(states).toEqual(['running', 'failed']);
  });

  it.each([
    ['trigger', undefined], ['trigger', 0], ['trigger', 40], ['api', 0], ['api', 40],
  ] as const)('accepts CE %s source with push level %s', async (source, level) => {
    bot = true;
    vi.stubEnv('CI_PIPELINE_SOURCE', source);
    if (level !== undefined) branch = { ...maintainerOnly, push_access_levels: [{ access_level: level }] };
    await runProtectedMrGate(root);
    expect(states).toEqual(['running', 'success']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('等待受保护分支 Maintainer 审批');
    expect(approvalReads).toBe(0);
  });

  it('requires an EE CODEOWNERS approval rule for pipeline source', async () => {
    vi.stubEnv('CI_PIPELINE_SOURCE', 'pipeline');
    branch = { code_owner_approval_required: true };
    await expect(runProtectedMrGate(root)).rejects.toThrow('CODEOWNERS');
    expect(states).toEqual(['running', 'failed']);
    expect(approvalReads).toBe(1);
  });

  it('reports CI Lint failure even when the failed status cannot be posted', async () => {
    vi.stubEnv('CI_PIPELINE_SOURCE', 'pipeline');
    branch = { code_owner_approval_required: true };
    approvalsRequired = 1;
    lintValid = false;
    failureStatusAvailable = false;
    await expect(runProtectedMrGate(root)).rejects.toThrow('CI Lint');
    expect(states).toEqual(['running', 'failed']);
    expect(notes).toHaveLength(0);
  });

  it('publishes the EE CODEOWNERS review, Mermaid diff and replay at the pinned head', async () => {
    vi.stubEnv('CI_PIPELINE_SOURCE', 'pipeline');
    branch = { code_owner_approval_required: true };
    approvalsRequired = 1;
    await runProtectedMrGate(root);
    expect(states).toEqual(['running', 'success']);
    expect(notes).toHaveLength(1);
    for (const expected of ['等待 CODEOWNERS 审批', '### Before', '### After', '```mermaid', '19-23', '30%',
      '历史回放通过 7/7', '边界核验 4/4', head])
      expect(notes[0]).toContain(expected);
  });

  it('rejects MR head drift and preserves the main checkout', async () => {
    vi.stubEnv('DETENT_HEAD_SHA', base);
    await expect(runProtectedMrGate(root)).rejects.toThrow('MR head');
    expect(states).toEqual([]);
    expect(git('rev-parse', 'HEAD')).toBe(base);
    expect(git('diff', '--exit-code', base, '--', file)).toBe('');
    expect(readFileSync(file, 'utf8')).not.toContain('19-23');
  });
});
