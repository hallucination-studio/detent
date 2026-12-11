import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { runProtectedMrGate } from '../mr-gate.js';

it('reviews Git blobs at the pinned MR head with CI Lint, replay, native CE/EE review and commit status', async () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-gate-repo-'));
  function git(...args: string[]) {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }
  try {
    for (const dir of ['constitution', 'policy', 'sop']) cpSync(dir, join(root, dir), { recursive: true });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('add', '.');
    git('commit', '-m', 'protected policy');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'candidate');
    const file = join(root, 'sop/services/orders.sop.yml');
    const proposal = parse(readFileSync(file, 'utf8'));
    proposal.overrides = { prod_canary: { steps: [5, 30, 100] } };
    proposal.freeze_windows[0].cron = '0 19-23 * * *';
    writeFileSync(file, stringify(proposal));
    git('add', file);
    git('commit', '-m', 'candidate SOP');
    const head = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/merge-requests/4/head', head);
    git('checkout', 'main');
    git('remote', 'add', 'origin', root);

    for (const [key, value] of Object.entries({
      CI_COMMIT_REF_PROTECTED: 'true',
      CI_PIPELINE_SOURCE: 'trigger',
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
      DETENT_ORDERS_PROJECT_IDS: '23',
    }))
      vi.stubEnv(key, value);
    const mr = {
      sha: head,
      diff_refs: { base_sha: base },
      target_branch: 'main',
      source_branch: 'detent/sop-fixture',
      author: { id: 42 },
      state: 'opened',
      source_project_id: 14,
      description: 'https://gitlab.example/apps/orders/-/issues/322',
      web_url: 'https://gitlab.example/policy/-/merge_requests/4',
    };
    const maintainerOnly = { merge_access_levels: [{ access_level: 40 }], allow_force_push: false };
    let branch: object = maintainerOnly;
    let accessLevel = 30;
    let bot = false;
    let approvalsRequired = 0;
    let approvalReads = 0;
    const states: string[] = [];
    let lintValid = true;
    let failureStatusAvailable = true;
    const notes: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname.replace('/api/v4', '');
      const json = (value: unknown) => Response.json(value);
      if (path === '/projects/14/merge_requests/4') return json(mr);
      if (path === '/projects/14/statuses/' + head) {
        const status = JSON.parse(String(init.body));
        expect(init.method).toBe('POST');
        expect(status.name).toBe('detent/protected-mr-gate');
        expect(status.target_url).toBe(process.env.CI_JOB_URL);
        states.push(status.state);
        if (status.state === 'failed' && !failureStatusAvailable) return new Response(null, { status: 503 });
        return json({});
      }
      if (path === '/projects/14/ci/lint') {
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
      if (path === '/projects/apps%2Forders') return json({ id: 23 });
      if (path === '/user') return json({ id: 11 });
      if (path === '/projects/23/issues/322/notes') {
        if (init.method === 'GET') return json([]);
        expect(init.method).toBe('POST');
        notes.push(JSON.parse(String(init.body)).body);
        return json({ id: 5 });
      }
      throw Error('unexpected endpoint ' + path);
    });
    for (const unsafe of [
      { merge_access_levels: [{ access_level: 40 }] },
      { ...maintainerOnly, allow_force_push: true },
      { ...maintainerOnly, merge_access_levels: [] },
      { ...maintainerOnly, merge_access_levels: [{ access_level: 40 }, { access_level: 30 }] },
      { ...maintainerOnly, push_access_levels: [] },
      { ...maintainerOnly, push_access_levels: [{ access_level: 30 }] },
      { ...maintainerOnly, push_access_levels: [{ access_level: 40, user_id: 42 }] },
    ]) {
      branch = unsafe;
      await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
      expect(states.splice(0)).toEqual(['running', 'failed']);
    }
    branch = { ...maintainerOnly, code_owner_approval_required: false };
    accessLevel = 40;
    await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
    expect(states.splice(0)).toEqual(['running', 'failed']);
    bot = true;
    mr.source_branch = 'example';
    await expect(runProtectedMrGate(root)).rejects.toThrow('protected branch human merge required');
    expect(states.splice(0)).toEqual(['running', 'failed']);
    accessLevel = 30;
    mr.source_branch = 'detent/sop-fixture';
    branch = maintainerOnly;
    await runProtectedMrGate(root);
    expect(states.splice(0)).toEqual(['running', 'success']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('等待受保护分支 Maintainer 审批');
    expect(approvalReads).toBe(0);
    for (const level of [0, 40]) {
      branch = { ...maintainerOnly, push_access_levels: [{ access_level: level }] };
      await runProtectedMrGate(root);
      expect(states.splice(0)).toEqual(['running', 'success']);
      expect(notes.pop()).toContain('等待受保护分支 Maintainer 审批');
    }

    vi.stubEnv('CI_PIPELINE_SOURCE', 'pipeline');
    branch = { code_owner_approval_required: true };
    await expect(runProtectedMrGate(root)).rejects.toThrow('CODEOWNERS');
    expect(states.splice(0)).toEqual(['running', 'failed']);
    approvalsRequired = 1;
    lintValid = false;
    failureStatusAvailable = false;
    await expect(runProtectedMrGate(root)).rejects.toThrow('CI Lint');
    expect(states.splice(0)).toEqual(['running', 'failed']);
    expect(notes).toHaveLength(1);
    lintValid = true;
    await runProtectedMrGate(root);
    expect(states.splice(0)).toEqual(['running', 'success']);
    expect(notes).toHaveLength(2);
    for (const expected of ['等待 CODEOWNERS 审批', 'mermaid', '19-23', '30%', '历史回放通过 7/7', head])
      expect(notes[1]).toContain(expected);
    vi.stubEnv('DETENT_HEAD_SHA', base);
    await expect(runProtectedMrGate(root)).rejects.toThrow('MR head');
    expect(states).toEqual([]);
    expect(git('rev-parse', 'HEAD')).toBe(base);
    expect(readFileSync(file, 'utf8')).not.toContain('19-23');
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});
