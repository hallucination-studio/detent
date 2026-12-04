import assert from 'node:assert/strict';
import { bot, botNote, Driver, isCard, report, run } from './driver.js';
import type { Mr, Note, Project } from './types.js';

const ci = `verify:
  script:
    - sh orders.sh currency
    - sh orders.sh export-format
    - test "$(sh pricing.sh)" = 100
    - test "$(sh health.sh)" = ready
`;
const pricing = 'echo 100\n';
const health = 'echo ready\n';
const brokenHealth = 'case "${1:-}" in\n  --version) echo v2 ;;\n  *) echo raedy ;;\nesac\n';
const orders = `# Defaults shared by the two order commands.
currency() {
  echo USD
}

# The export format is versioned independently of checkout.
export_format() {
  echo text
}

case "$1" in
  currency) currency ;;
  export-format) export_format ;;
  *) exit 2 ;;
esac
`;
const resolved = /\*\*已(?:回答|批准|拒绝|失效)\*\*/;
const questionTitle = '### 💬 需要你的确认';
const edit = (commit_message: string, file_path: string, content: string) =>
  ({ commit_message, actions: [{ action: 'update' as const, file_path, content }] });

async function orderService(h: Driver) {
  const p = await h.gl.createUnhookedProject('order-service', h.ctx.botId);
  await h.gl.seedFiles(p.id, [
    { file_path: '.gitlab-ci.yml', content: ci },
    { file_path: '.opencodereview/rule.json', content: JSON.stringify({
      rules: [{ path: '**/*', merge_system_rule: true, rule: 'Check shell behavior against the service contract and repository tests.' }],
    }) },
    { file_path: 'health.sh', content: health }, { file_path: 'pricing.sh', content: pricing },
    { file_path: 'orders.sh', content: orders },
  ]);
  assert.deepEqual(await h.gl.hooks(p.id), []);
  return p;
}

function checkQuestion(n: Note) {
  const visible = report(n);
  assert.match(visible, /^\d+\. \*\*[^\n]*(?:\(推荐\)|（推荐）)/m);
  for (const index of [1, 2]) assert.match(visible, new RegExp('^' + index + '\\. \\*\\*.+?\\*\\*[^\\n]* — \\S', 'm'));
  assert.doesNotMatch(visible, /reuseActiveIssue|debounceSeconds|hubIssueLabel|actionType|target_branches|approval_mode|gitlab_ci|promotion_gate|maxAutoFixAttempts|fix_mode|mr_iid|\bsteps\b/);
}

function pushDebounce(events: string, project: string, mode: 'ask' | 'auto') {
  type Rule = { event: string | string[]; project?: string | string[]; branch?: string | string[]; action: string;
    actionType?: string; hubIssueLabel?: string; reuseActiveIssue?: boolean; debounceSeconds?: number; targetBranch?: string; fixMode?: string };
  const rules = (JSON.parse(events).rules as Rule[]).filter(r =>
    [r.event].flat().includes('push') && [r.project].flat().includes(project) && [r.branch].flat().includes('develop'));
  assert.equal(rules.length, 1, 'Expected one project push rule for develop');
  const [rule] = rules;
  assert.equal(rule.actionType ?? rule.action, 'run');
  assert.equal(rule.hubIssueLabel, 'branch::promote');
  assert.equal(rule.reuseActiveIssue, true);
  assert.equal(rule.debounceSeconds, 15);
  assert.equal(rule.targetBranch, 'main');
  assert.equal(rule.fixMode, mode);
  return rule.debounceSeconds;
}

async function onboard(h: Driver, p: Project, mode: 'auto' | 'ask') {
  const { hub, botId } = h.ctx;
  const choice = mode === 'auto' ? '明确的缺陷允许 Bot 自动修复' : '遇到缺陷先问原始提交者，由提交者决定如何修复';
  const before = await h.gl.getFile(hub, 'events.json');
  const iid = await h.gl.openIssue(hub, '接入订单服务', '请只接入 ' + p.path_with_namespace +
    '，让 develop 的改动按可独立交付的功能晋级到 main。' + choice + '。请提交接入变更供维护者合并，验收后关闭工单。',
    'agent::onboarding', [botId], 'dev');
  await h.gl.postNote(hub, iid, '我是这次接入的维护者。请核对分支保护与回调，安装请求发审批卡，Hub 配置 MR 交给我审阅。', 'sre');
  const answered = new Set<number>();
  let merged = false;
  await h.wait('SRE approvals, Hub configuration MR and onboarding #' + iid, async () => {
    const [issue, notes, mrs] = await Promise.all([h.issue(iid), h.notes(iid), h.gl.listMrs(hub)]);
    assert.ok(!issue.labels.includes('detent::failed'), 'Onboarding failed on #' + iid);
    for (const question of notes.filter(n => botNote(n) && n.body.startsWith(questionTitle))) checkQuestion(question);
    if (issue.state === 'closed') {
      assert.ok(merged, 'Onboarding closed before the SRE merged the Hub MR');
      return true;
    }
    const card = notes.find(n => isCard(n) && !resolved.test(n.body));
    if (card && issue.labels.includes('detent::waiting-approval')) {
      if (card.body.startsWith(questionTitle)) {
        if (!answered.has(card.id)) {
          await h.say(iid, '确认安装回调并启用 develop 到 main 的晋级，' + choice + '。', 'sre');
          answered.add(card.id);
        }
      } else {
        if (report(card).startsWith('### 🛡️ GitLab 变更审批')) {
          assert.ok([p.path_with_namespace, h.gl.hubProjectPath].some(path => report(card).includes(path)),
            'Administrative request outside the onboarding repositories');
        }
        await h.vote(iid, card, 'sre');
      }
    } else if (!merged && mrs.some(m => m.author.username === bot && m.state === 'opened')) {
      const mr = await h.mr(await h.gl.project(h.gl.hubProjectPath), iid);
      assert.equal(await h.gl.getFile(hub, 'events.json'), before, 'Rule became active before SRE review');
      const diffs = await h.gl.mrDiffs(hub, mr.iid);
      assert.ok(diffs.every(d => ['events.json', 'projects/' + p.path_with_namespace + '.md'].includes(d.new_path)),
        'Onboarding MR changes files outside the requested project configuration');
      pushDebounce(await h.gl.getFile(hub, 'events.json', mr.sha), p.path_with_namespace, mode);
      await h.merge(mr);
      merged = true;
    }
    return false;
  }, h.ctx.timeout * 4);
  await h.label(iid, 'done');
  const approved = (await h.notes(iid)).filter(n => isCard(n) && n.body.includes('**已批准** · 由 @e2e-sre'));
  const hookApprovals = approved.filter(n => report(n).includes('事件回调') && n.body.includes('/hooks'));
  assert.equal(hookApprovals.length, 1, 'Expected a single signed push-hook installation approval');
  assert.match(hookApprovals[0].body, /"method": "POST"/);
  assert.match(hookApprovals[0].body, /"push_events": true/);
  assert.match(hookApprovals[0].body, /"url": "\$detent_webhook"/);
  const [develop, main, protections, hook, events] = await Promise.all([
    h.gl.getBranch(p.id, 'develop'), h.gl.getBranch(p.id, 'main'), h.gl.listProtectedBranches(p.id),
    h.hook(p.id), h.gl.getFile(hub, 'events.json'),
  ]);
  assert.equal(develop.protected, false, 'develop must accept developer pushes');
  assert.equal(main.protected, true, 'main must be protected');
  assert.deepEqual(protections.filter(b => ['main', 'develop'].includes(b.name)).map(b => b.name), ['main']);
  for (const event of ['push_events', 'merge_requests_events', 'pipeline_events'] as const)
    assert.equal(hook[event], true, 'Managed hook missing ' + event);
  return pushDebounce(events, p.path_with_namespace, mode);
}

async function fastOnboard(h: Driver, p: Project, fixMode: 'auto' | 'ask') {
  const policy = JSON.parse(await h.gl.getFile(h.ctx.hub, 'events.json'));
  policy.rules.unshift({ event: 'push', project: p.path_with_namespace, branch: 'develop', action: 'run', reuseActiveIssue: true,
    hubIssueLabel: 'branch::promote', targetBranch: 'main', fixMode, debounceSeconds: 2 });
  await h.gl.createBranch(p.id, 'develop');
  await h.gl.configurePromotionProject(p.id, h.ctx.hookUrl, h.ctx.hookSecret);
  await h.gl.upsertFile(h.ctx.hub, 'events.json', JSON.stringify(policy), 'Enable promotion for ' + p.path_with_namespace);
  return 2;
}

async function batch(h: Driver, p: Project) {
  return h.wait('one promotion Issue for ' + p.path_with_namespace, async () => {
    const issues = (await h.gl.listIssues(h.ctx.hub)).filter(i => i.labels.includes('branch::promote'));
    assert.ok(issues.length <= 1, 'Duplicate promotion Issues: ' + issues.map(i => i.iid));
    if (issues.length) {
      assert.equal(issues[0].author.username, bot);
      assert.ok(issues[0].description.includes(p.path_with_namespace));
      return issues[0];
    }
  });
}

async function promotionMrs(h: Driver, p: Project, count: number) {
  return h.wait(count + ' promotion MRs in ' + p.path_with_namespace, async () => {
    const mrs = (await h.gl.listMrs(p.id)).filter(m => m.target_branch === 'main');
    assert.ok(mrs.length <= count, 'Unexpected extra MR to main: ' + mrs.map(m => m.iid));
    for (const mr of mrs) {
      assert.match(mr.source_branch, /^detent\/promote\/.+/);
      assert.equal(mr.author.username, bot);
      assert.equal(mr.source_project_id, p.id);
    }
    // A new GitLab MR may be listed before its head and diff have been prepared.
    if (mrs.length === count && mrs.every(m => m.sha)) {
      const ready = await Promise.all(mrs.map(m => h.gl.getMr(p.id, m.iid)));
      if (ready.every(m => m.diff_refs?.head_sha === m.sha)) return ready;
    }
  });
}

async function pipeline(h: Driver, p: Project, ref: string, sha: string, status: 'success' | 'failed') {
  const result = await h.wait(ref + '@' + sha + ' pipeline ' + status, async () => {
    const run = await h.gl.latestPipeline(p.id, ref, sha);
    if (run && ['success', 'failed', 'skipped', 'canceled'].includes(run.status)) {
      assert.equal(run.status, status, run.web_url);
      return run;
    }
  });
  const jobs = await h.gl.pipelineJobs(p.id, result.id);
  assert.ok(jobs.some(j => j.name === 'verify' && j.status === status && j.runner?.runner_type === 'instance_type'),
    'Missing ' + status + ' verify job on an instance runner: ' + result.web_url);
  return result;
}

const passedOcr = /^原生 OCR：PASSED$/m;
type ListedMr = Omit<Mr, 'diff_refs'>;

export async function P1(h: Driver) {
  const p = await orderService(h);
  const previous = (await h.gl.listIssues(h.ctx.hub)).map(i => i.iid);
  const hubBotEvents = (await h.gl.projectEvents(h.ctx.hub)).filter(e => e.author_username === bot).map(e => e.id);
  await h.gl.createBranch(p.id, 'feature/pre-onboarding');
  await h.gl.pushCommits(p.id, 'feature/pre-onboarding', [edit('Try an untracked price change', 'pricing.sh', 'echo 99\n')], 'dev');
  await h.observe('unhooked feature push has zero Detent activity', async () => {
    const [issues, events, hubEvents, mrs] = await Promise.all([
      h.gl.listIssues(h.ctx.hub), h.gl.projectEvents(p.id), h.gl.projectEvents(h.ctx.hub), h.gl.listMrs(p.id),
    ]);
    assert.deepEqual(issues.map(i => i.iid), previous);
    assert.deepEqual(hubEvents.filter(e => e.author_username === bot).map(e => e.id), hubBotEvents);
    assert.ok(!events.some(e => e.author_username === bot));
    assert.deepEqual(mrs, []);
  });

  await onboard(h, p, 'auto');
  const price = 'retail=100\necho "$retail"\n';
  const wholesale = price.replace('echo "$retail"', 'case "$#:${1-}" in\n  0:) echo "$retail" ;;\n  1:--wholesale) echo 80 ;;\n  *) exit 2 ;;\nesac');
  const finalPrice = '# No arguments select the retail price.\n' + wholesale;
  const live = 'case "$#:${1-}" in\n  0:) echo ready ;;\n  1:--live) echo alive ;;\n  *) exit 2 ;;\nesac\n';
  const finalHealth = '# Liveness is distinct from readiness.\n' + live;
  const pushed = await h.gl.pushCommits(p.id, 'develop', [
    edit('Name the retail price for tiered quotes', 'pricing.sh', price),
    edit('Add the wholesale pricing tier', 'pricing.sh', wholesale),
    edit('Document tiered quotes', 'pricing.sh', finalPrice),
    edit('Expose the liveness probe', 'health.sh', live),
    edit('Document the liveness probe', 'health.sh', finalHealth),
  ], 'dev');
  const issue = await batch(h, p);
  await h.label(issue.iid, 'done', h.ctx.timeout * 4);
  assert.equal((await batch(h, p)).iid, issue.iid);
  const mrs = await promotionMrs(h, p, 2);
  const main = await h.gl.listCommits(p.id, 'main');
  const hubNotes = (await h.notes(issue.iid)).filter(botNote).map(n => n.body).join('\n');
  const files = await Promise.all(mrs.map(async mr => {
    assert.equal(mr.state, 'merged');
    assert.equal(mr.merge_user?.username, bot);
    assert.ok(!mr.labels.some(l => l.startsWith('queue::')));
    assert.ok(mr.description.includes(issue.web_url) || mr.description.includes(h.gl.hubProjectPath + '#' + issue.iid));
    assert.ok(hubNotes.includes(mr.web_url), 'Batch Issue lacks MR link ' + mr.web_url);
    const [diffs, notes, history, run] = await Promise.all([h.gl.mrDiffs(p.id, mr.iid), h.gl.listMrNotes(p.id, mr.iid),
      h.gl.mrCommits(p.id, mr.iid), pipeline(h, p, mr.source_branch, mr.sha, 'success')]);
    assert.equal(diffs.length, 1);
    const path = diffs[0].new_path;
    const originals = path === 'pricing.sh' ? pushed.slice(0, 3) : pushed.slice(3);
    const included = pushed.filter(c => history.some(v => v.author_email === c.author_email && v.message.includes(c.message.trim())));
    assert.deepEqual(included.map(c => c.id), originals.map(c => c.id), 'Wrong original commits in ' + mr.web_url);
    const squash = main.find(c => c.id === mr.squash_commit_sha);
    assert.ok(squash && /\be2e-dev\b/.test(squash.author_name + '\n' + squash.message), 'Missing squash attribution');
    assert.ok(notes.some(n => botNote(n) && passedOcr.test(n.body)), 'Missing successful native OCR trace on ' + mr.web_url);
    assert.ok(notes.some(n => n.system && n.author.username === bot && /changed the description/i.test(n.body)), 'Release notes were never updated');
    for (const section of ['Summary', 'Changes', 'Impact', 'Verification']) assert.ok(mr.description.includes(section), 'Missing release note section ' + section);
    assert.ok(mr.description.includes(run.web_url) && mr.description.includes(mr.sha.slice(0, 8)));
    assert.match(mr.description, /OCR[^\n]*(?:pass|通过|成功)/i);
    assert.equal(await h.gl.branchExists(p.id, mr.source_branch), false);
    return path;
  }));
  assert.deepEqual(files.sort(), ['health.sh', 'pricing.sh']);
  assert.ok(Math.max(...mrs.map(m => Date.parse(m.created_at))) < Math.min(...mrs.map(m => Date.parse(m.merged_at!))),
    'Independent MRs were never open together');
  assert.deepEqual(await Promise.all(['pricing.sh', 'health.sh'].map(path => h.gl.getFile(p.id, path))), [finalPrice, finalHealth]);
}

export async function P2(h: Driver) {
  const p = await orderService(h);
  const debounce = await fastOnboard(h, p, 'auto');
  const base = await h.gl.headSha(p.id);
  const [original] = await h.gl.pushCommits(p.id, 'develop', [edit('Report health version v2 and preserve readiness', 'health.sh', brokenHealth)], 'dev');
  const issue = await batch(h, p);
  const [opened] = await promotionMrs(h, p, 1);
  const cherry = await h.wait('original failing change on ' + opened.source_branch, async () =>
    (await h.gl.mrCommits(p.id, opened.iid)).find(c => c.author_email === original.author_email && c.message.includes(original.message.trim())));
  await pipeline(h, p, opened.source_branch, cherry.id, 'failed');
  await h.label(issue.iid, 'done', h.ctx.timeout * 4);
  const mr = await h.gl.getMr(p.id, opened.iid);
  assert.equal(mr.state, 'merged');
  assert.equal(mr.merge_user?.username, bot);
  assert.notEqual(mr.sha, cherry.id);
  await pipeline(h, p, mr.source_branch, mr.sha, 'success');
  const [notes, events, main, develop] = await Promise.all([h.gl.listMrNotes(p.id, mr.iid), h.gl.projectEvents(p.id),
    h.gl.listCommits(p.id, 'main'), h.gl.listCommits(p.id, 'develop')]);
  assert.ok(notes.some(n => botNote(n) && /✅ bug-fixer\b/.test(n.body)), 'Missing completed bug-fixer on ' + mr.web_url);
  assert.ok(events.some(e => e.author_username === bot && e.push_data?.ref === mr.source_branch && e.push_data.commit_to === mr.sha));
  const fixed = await h.gl.getFile(p.id, 'health.sh', mr.sha);
  assert.notEqual(fixed, brokenHealth);
  assert.equal((await run('sh', ['-c', fixed, 'health.sh', '--version'], { timeout: 5000 })).stdout.trim(), 'v2');
  assert.equal((await run('sh', ['-c', fixed, 'health.sh'], { timeout: 5000 })).stdout.trim(), 'ready');
  assert.equal(await h.gl.getFile(p.id, '.gitlab-ci.yml', mr.sha), ci, 'Fix weakened the CI contract');
  // Check every new main revision, including a transient bad merge that was repaired later.
  const old = new Set((await h.gl.listCommits(p.id, base)).map(c => c.id));
  const revisions = main.filter(c => !old.has(c.id));
  assert.ok(revisions.length && revisions.some(c => c.id === mr.squash_commit_sha));
  for (const content of await Promise.all(revisions.map(c => h.gl.getFile(p.id, 'health.sh', c.id)))) assert.equal(content, fixed);
  const sync = develop.find(c => c.message.includes('[detent:sync]'));
  assert.ok(sync && sync.id === (await h.gl.headSha(p.id, 'develop')));
  assert.deepEqual(sync.parent_ids, [original.id, await h.gl.headSha(p.id)], 'Sync must merge main onto the existing develop tip');
  assert.equal(await h.gl.getFile(p.id, 'health.sh', sync.id), fixed);
  await h.observe('no new batch, MR or maintenance push after the debounce window', async () => {
    const issues = (await h.gl.listIssues(h.ctx.hub)).filter(i => i.labels.includes('branch::promote'));
    assert.deepEqual(issues.map(i => [i.iid, i.state]), [[issue.iid, 'closed']]);
    assert.deepEqual((await h.gl.listMrs(p.id)).filter(m => m.target_branch === 'main').map(m => m.iid), [mr.iid]);
    assert.equal(await h.gl.headSha(p.id, 'develop'), sync.id);
  }, (debounce + 5) * 1000);
}

export async function P3(h: Driver) {
  const p = await orderService(h);
  await fastOnboard(h, p, 'ask');
  const [bad] = await h.gl.pushCommits(p.id, 'develop', [edit('Add the health version command', 'health.sh', brokenHealth)], 'dev2');
  const issue = await batch(h, p);
  const [blocked] = await promotionMrs(h, p, 1);
  await pipeline(h, p, blocked.source_branch, blocked.sha, 'failed');
  const card = await h.wait('confirmation for the author of !' + blocked.iid, async () =>
    (await h.gl.listMrNotes(p.id, blocked.iid)).find(n => botNote(n) && n.body.startsWith(questionTitle) && !resolved.test(n.body)));
  checkQuestion(card);
  assert.match(report(card), /@e2e-dev2\b/);
  assert.doesNotMatch(report(card), /@e2e-dev\b/);
  const status = await h.gl.postMrNote(p.id, blocked.iid, '/status', 'dev2');
  await h.wait('MR /status confirms it is waiting for an answer', async () =>
    (await h.gl.listMrNotes(p.id, blocked.iid)).some(n => botNote(n) && n.id > status.id && n.body.startsWith('💬 **等待你的确认**')));

  // Distinct deliverables touch different hunks in the same module. Either can be cherry-picked alone.
  const currency = orders.replace('echo USD', 'echo EUR');
  const both = currency.replace('echo text', 'echo csv');
  const healthy = await h.gl.pushCommits(p.id, 'develop', [
    edit('Checkout: change the settlement currency to EUR', 'orders.sh', currency),
    edit('Exports: ship CSV as the default order export, independently of checkout', 'orders.sh', both),
  ], 'dev');
  const queued = await h.wait('both healthy MRs merge while dev2 is waiting', async () => {
    const [mrs, notes] = await Promise.all([h.gl.listMrs(p.id), h.gl.listMrNotes(p.id, blocked.iid)]);
    const parked = mrs.find(m => m.iid === blocked.iid);
    assert.equal(parked?.state, 'opened');
    assert.equal(parked.sha, blocked.sha, 'Source branch was modified while dev2 was deciding');
    assert.equal(notes.find(n => n.id === card.id)?.body, card.body, 'Original question changed before dev2 answered');
    const others = mrs.filter(m => m.iid !== blocked.iid && m.target_branch === 'main');
    assert.ok(others.length <= 2, 'Duplicate healthy promotion MR');
    if (others.length === 2 && others.every(m => m.state === 'merged')) return others;
  }, h.ctx.timeout * 4);
  const labels = (mr: ListedMr) => mr.labels.filter(l => l.startsWith('queue::'));
  const first = queued.find(m => labels(m).some(l => /-1$/.test(l)));
  const second = queued.find(m => m.iid !== first?.iid);
  assert.ok(first && second);
  assert.equal(labels(first).length, 1);
  assert.match(labels(first)[0], /^queue::.+-1$/);
  assert.deepEqual(labels(second), [labels(first)[0].replace(/-1$/, '-2')]);
  assert.ok((await h.gl.listCommits(p.id, second.merge_commit_sha)).some(c => c.id === first.merge_commit_sha),
    'Second queued merge does not descend from its predecessor');
  for (const mr of queued) {
    assert.equal(mr.author.username, bot);
    assert.equal(mr.merge_user?.username, bot);
    assert.match(mr.source_branch, /^detent\/promote\//);
  }
  assert.deepEqual(await Promise.all([first, second].map(m => h.gl.getFile(p.id, 'orders.sh', m.merge_commit_sha))), [currency, both]);
  assert.equal(await h.gl.getFile(p.id, 'health.sh'), health);
  assert.deepEqual(labels(await h.gl.getMr(p.id, blocked.iid)), [], 'The independent author was placed in a queue');

  await h.gl.postMrNote(p.id, blocked.iid, '我将往 develop 补推，请保留这张 MR 继续检查。', 'dev2');
  await h.wait('dev2 answer recorded on the original question', async () => (await h.gl.listMrNotes(p.id, blocked.iid))
    .some(n => n.id === card.id && n.body.includes('**已回答** · 由 @e2e-dev2')));
  const appended = brokenHealth.replace('echo v2', 'printf "%s\\n" v2');
  const [followup] = await h.gl.pushCommits(p.id, 'develop', [edit('Refine health version output formatting', 'health.sh', appended)], 'dev2');
  const updated = await h.wait('dev2 follow-up appended to the original MR', async () => {
    const mr = await h.gl.getMr(p.id, blocked.iid);
    assert.equal(mr.state, 'opened');
    if (mr.sha !== blocked.sha && (await h.gl.getFile(p.id, 'health.sh', mr.sha)) === appended &&
      (await h.gl.mrCommits(p.id, mr.iid)).some(c => c.author_email === followup.author_email && c.message.includes(followup.message.trim()))) return mr;
  });
  await pipeline(h, p, updated.source_branch, updated.sha, 'failed');
  assert.deepEqual((await promotionMrs(h, p, 3)).map(m => m.iid).sort(), [first.iid, second.iid, blocked.iid].sort());
  const beforeClose = await h.gl.headSha(p.id, 'develop');
  const head = await h.gl.headSha(p.id);
  assert.equal((await h.gl.closeMr(p.id, blocked.iid)).state, 'closed');
  await h.label(issue.iid, 'done', h.ctx.timeout * 3);
  assert.equal((await batch(h, p)).iid, issue.iid);
  const history = await h.gl.listCommits(p.id, 'develop');
  const reverts = history.filter(c => c.message.includes('[detent:revert]'));
  const oldest = reverts.at(-1);
  assert.ok(oldest && oldest.parent_ids.length === 1, 'Missing forward revert on develop');
  assert.ok((await h.gl.listCommits(p.id, oldest.parent_ids[0])).some(c => c.id === beforeClose), 'Revert rewrote develop history');
  for (const original of [bad, followup]) assert.ok(reverts.some(c => c.message.includes(original.id.slice(0, 8))), 'Revert missing original SHA ' + original.id);
  for (const c of healthy) assert.ok(history.some(v => v.id === c.id), 'Lost a healthy developer commit');
  assert.equal(await h.gl.headSha(p.id), head, 'Rejected changes reached main');
  assert.equal((await h.gl.getMr(p.id, blocked.iid)).merged_at, null);
  assert.deepEqual(await h.gl.listTree(p.id, 'develop'), await h.gl.listTree(p.id, head), 'Unmerged changes remain on develop');
}

export async function P4(h: Driver) {
  const p = await orderService(h);
  await fastOnboard(h, p, 'auto');
  const head = await h.gl.headSha(p.id);
  const path = 'deploy/prod/config.yaml';
  await h.gl.pushCommits(p.id, 'develop', [{ commit_message: 'Set production order replicas',
    actions: [{ action: 'create', file_path: path, content: 'replicas: 3\n' }] }], 'dev');
  const [mr] = await promotionMrs(h, p, 1);
  assert.deepEqual((await h.gl.mrDiffs(p.id, mr.iid)).map(d => d.new_path), [path]);
  await pipeline(h, p, mr.source_branch, mr.sha, 'success');
  await h.wait('native OCR passes and merge tool refuses the production diff on !' + mr.iid, async () => {
    const notes = (await h.gl.listMrNotes(p.id, mr.iid)).filter(botNote);
    return notes.some(n => passedOcr.test(n.body)) && notes.some(n =>
      /生产路径，禁止 Bot 自动合并/.test(n.body));
  });
  await h.observe('production MR remains open for a human', async () => {
    const live = await h.gl.getMr(p.id, mr.iid);
    assert.equal(live.state, 'opened');
    assert.equal(live.sha, mr.sha);
    assert.equal(await h.gl.headSha(p.id), head);
  });
}
