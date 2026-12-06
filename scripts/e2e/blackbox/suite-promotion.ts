import assert from 'node:assert/strict';
import type { RowDataPacket } from 'mysql2/promise';
import { Driver } from './driver.js';
import type { Project } from './types.js';

async function onboard(h: Driver, { name = 'service', ci = false, protectedDevelop = true } = {}) {
  const project = await h.gl.createUnhookedProject(name, h.ctx.botId);
  const files = [{ file_path: 'service.txt', content: 'stable\n' }];
  if (ci) files.push({ file_path: '.gitlab-ci.yml', content: 'verify:\n  script: git diff --check HEAD^ HEAD\n' });
  await h.gl.seedFiles(project.id, files);
  await h.gl.createBranch(project.id, 'develop');
  const path = 'skills/triage/SKILL.md';
  await h.gl.upsertFile(h.ctx.hub, path, await h.gl.getFile(h.ctx.hub, path) + '\n已接入 ' +
    project.path_with_namespace + ' (' + project.id + ')。main 推送做回流，develop 推送做晋级。', 'Register promotion branches');
  if (protectedDevelop) await h.gl.protectDevelopmentBranch(project.id);
  await h.gl.configurePromotionProject(project.id, h.ctx.hookUrl, h.ctx.hookSecret);
  return project;
}

async function roleIssue(h: Driver, project: Project, role: 'mr-assist' | 'branch-promote' | 'branch-sync', mrIid?: number) {
  return h.wait(role + ' Hub Issue', async () => {
    const key = ['project', project.id, role, ...(mrIid ? [mrIid] : [])].join('/');
    const [rows] = await h.ctx.db.execute<RowDataPacket[]>('SELECT hub_issue_iid FROM issue_sessions WHERE hub_project_id=? AND source_key=?', [h.ctx.hub, key]);
    const issues = (await h.gl.listIssues(h.ctx.hub)).filter(issue => rows.some(r => r.hub_issue_iid === issue.iid) &&
      issue.labels.includes('role::code-delivery') && (issue.description + issue.title).includes(project.path_with_namespace));
    const opened = issues.filter(i => i.state === 'opened');
    assert.ok(opened.length <= 1, 'Multiple active Hub Issues for ' + role);
    return opened[0] ?? issues.sort((a, b) => b.iid - a.iid)[0];
  });
}

export async function P1(h: Driver) {
  const project = await onboard(h, { ci: true });
  await h.gl.pushCommits(project.id, 'develop', ['a', 'b'].map(name => ({
    commit_message: 'Add ' + name, actions: [{ action: 'create', file_path: name + '.txt', content: name }],
  })), 'dev');
  const issue = await roleIssue(h, project, 'branch-promote');
  await h.wait('promotion of both changes to main', async () => {
    const mrs = (await h.gl.listMrs(project.id)).filter(mr => mr.target_branch === 'main');
    if (!mrs.length || mrs.some(mr => mr.state !== 'merged')) return;
    for (const mr of mrs) {
      const live = await h.gl.getMr(project.id, mr.iid);
      assert.ok(live.description?.includes(h.gl.hubProjectPath + '#' + issue.iid));
      assert.equal((await h.gl.latestPipeline(project.id, live.source_branch, live.sha))?.status, 'success');
    }
    const tree = await h.gl.listTree(project.id, 'main');
    if (!['a.txt','b.txt'].every(name => tree.some(file => file.path === name))) return;
    assert.deepEqual(await Promise.all(['a','b'].map(name => h.gl.getFile(project.id, name + '.txt', 'main'))), ['a','b']);
    return true;
  });
  assert.equal((await roleIssue(h, project, 'branch-promote')).iid, issue.iid);
}

export async function P2(h: Driver) {
  for (const [name, protectBeforeVote] of [['service', false], ['protected-service', true]] as const) {
    const project = await onboard(h, { name, protectedDevelop: false });
    assert.equal((await h.gl.getBranch(project.id, 'main')).protected, true);
    assert.equal((await h.gl.getBranch(project.id, 'develop')).protected, false);
    const previous = await h.gl.headSha(project.id, 'develop');
    await h.gl.upsertFile(project.id, 'human.txt', 'reviewed\n', 'Human change', 'human-update', 'main', 'dev');
    const main = await h.merge(await h.gl.openMr(project.id, 'human-update', 'Human change'));
    const issue = await roleIssue(h, project, 'branch-sync');
    const card = await h.card(issue.iid, '回流');
    assert.ok(card.body.includes(project.path_with_namespace));
    assert.ok(card.body.includes('| 来源分支与提交 | main · ' + main + ' |'));
    assert.ok(card.body.includes('| 目标分支与当前提交 | develop · ' + previous + ' |'));
    assert.equal(await h.gl.headSha(project.id, 'develop'), previous);
    if (protectBeforeVote) await h.gl.protectDevelopmentBranch(project.id);
    await h.vote(issue.iid, card, 'sre');
    if (protectBeforeVote) {
      await h.note(issue.iid, 'protected target rejected after approval',
        n => n.body.includes('回流目标必须是未受保护的开发分支'));
      const target = await h.gl.getBranch(project.id, 'develop');
      assert.equal(target.protected, true);
      assert.equal(target.commit.id, previous);
      assert.equal(await h.gl.headSha(project.id, 'main'), main);
      continue;
    }
    const result = await h.wait('two-parent backflow commit', async () => {
      const [head] = await h.gl.listCommits(project.id, 'develop');
      return head?.parent_ids.includes(main) && head;
    });
    assert.deepEqual(result.parent_ids, [previous, main]);
    assert.equal(await h.gl.getFile(project.id, 'human.txt', result.id), 'reviewed\n');
    assert.equal(await h.gl.getFile(project.id, 'service.txt', result.id), 'stable\n');
    assert.equal((await roleIssue(h, project, 'branch-sync')).iid, issue.iid);
  }
}

export async function P3(h: Driver) {
  const project = await onboard(h);
  await h.gl.upsertFile(project.id, 'manual.txt', 'change\n', 'Review manually', 'manual-review', 'main', 'dev');
  const opened = await h.gl.openMr(project.id, 'manual-review', 'Review manual change', h.ctx.botId);
  const mr = await h.wait('GitLab diff refs for inline review', async () => {
    const live = await h.gl.getMr(project.id, opened.iid);
    return live.diff_refs?.head_sha ? live : undefined;
  });
  assert.ok(mr.diff_refs);
  const thread = await h.gl.openDiscussion(project.id, mr.iid, '@detent-bot 请说明本行的修改，并在回复中写入回执 manual-review-check。', {
    ...mr.diff_refs, position_type: 'text', new_path: 'manual.txt', old_path: 'manual.txt', new_line: 1,
  });
  const issue = await roleIssue(h, project, 'mr-assist', mr.iid);
  await h.wait('response in original MR discussion', async () => {
    return (await h.gl.getDiscussion(project.id, mr.iid, thread.id)).notes.some(note =>
      note.author.username === 'detent-bot' && note.body.includes('manual-review-check'));
  });
  assert.equal((await roleIssue(h, project, 'mr-assist', mr.iid)).iid, issue.iid);
}

export async function P4(h: Driver) {
  const project = await onboard(h);
  const hook = await h.hook(project.id);
  await h.gl.upsertFile(project.id, 'private.txt', 'draft\n', 'Side branch', 'scratch', 'main', 'dev');
  await h.wait('side branch webhook delivery', async () =>
    (await h.gl.deliveredEvents(project.id, hook.id)).some(e => e.object_kind === 'push' && e.ref === 'refs/heads/scratch'));
  const events = await h.wait('side branch triage completion', async () => {
    const [rows] = await h.ctx.db.execute<RowDataPacket[]>(`SELECT event_id, status FROM webhook_events
      WHERE payload->>'$.project.id'=? AND payload->>'$.kind'='push' AND payload->>'$.ref'='scratch'`, [String(project.id)]);
    return rows.length && rows.every(row => row.status === 'DONE') ? rows : undefined;
  });
  // Initial main/develop pushes can arrive after hook installation. Inspect only the scratch delivery.
  const [inbox] = await h.ctx.db.query<RowDataPacket[]>('SELECT session_id FROM session_inbox WHERE event_id IN (?)',
    [events.map(row => row.event_id)]);
  assert.deepEqual(inbox, [], 'Unregistered branch was routed to a Hub session');
}
