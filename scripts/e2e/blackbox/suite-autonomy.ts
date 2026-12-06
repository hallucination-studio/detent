import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPool, type RowDataPacket } from 'mysql2/promise';
import { gitlabApi } from '../gitlab-driver.js';
import { loadStackState } from '../stack.js';
import { botNote, Driver, fixture, isCard, report, run } from './driver.js';
import type { Note } from './types.js';

// All observations are scoped to the fresh Hub Issue, including on installations with MR sessions.
function sessionQuery(h: Driver, iid: number) {
  const db = createPool({ ...loadStackState().mysql, database: h.ctx.database, connectTimeout: 5000, connectionLimit: 1 });
  h.ctx.cleanup.push(() => db.end());
  return async (sql: string) => {
    const [rows] = await db.query<RowDataPacket[]>({ sql: sql +
      " (SELECT id FROM issue_sessions WHERE hub_project_id=? AND hub_issue_iid=?)", timeout: 10000 },
    [h.ctx.hub, iid]);
    return rows;
  };
}
function gitlab() {
  const stack = loadStackState();
  return gitlabApi(stack.gitlabUrl, stack.gitlabAdminToken);
}
function milestones(project: number) {
  return gitlab().all<{ title: string }>('/projects/' + project + '/milestones');
}
async function mode(h: Driver, iid: number, actor: 'dev' | 'sre', allowed: boolean) {
  const before = await h.say(iid, '/mode turbo', actor);
  await h.note(iid, actor + ' mode decision', n => (allowed ? /切换为 `turbo`/ : /切换 turbo 需要/).test(report(n)), before);
}
async function noCards(h: Driver, iid: number) {
  assert.ok(!(await h.notes(iid)).some(isCard), 'Unexpected approval on #' + iid);
}

async function productionExecution(query: ReturnType<typeof sessionQuery>, card: Note) {
  const rows = await query('SELECT approval_id,mr_id,status,target_assets FROM delivery_executions WHERE session_id=');
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.status, 'SUCCESS');
  assert.equal(row.mr_id, null);
  assert.deepEqual(typeof row.target_assets === 'string' ? JSON.parse(row.target_assets) : row.target_assets, [loadStackState().targetAssetId]);
  assert.ok(card.body.includes(row.approval_id));
  return row.approval_id as string;
}

export async function AUTO1(h: Driver) {
  const { api } = h.ctx;
  const script = await readFile(join(fixture('autonomy'), 'check-port.sh'), 'utf8');
  const marker = 'port-check-' + randomBytes(16).toString('hex');
  const witness = [
    'report_check() {',
    '  status=$?',
    '  [ "$status" -eq 0 ] || exit "$status"',
    '  read -r inside outside count < /proc/self/uid_map || exit 1',
    '  [ "$count" = 1 ] || exit 1',
    '  read -r pid rest < /proc/self/stat || exit 1',
    '  receipt="$CLAUDE_CODE_TMPDIR/' + marker + '"',
    '  printf "%s\\n" "$status" "${digest%% *}" "$(readlink /proc/self/ns/net)" "${PWD##*/}" "$pid" > "$receipt.tmp"',
    '  mv "$receipt.tmp" "$receipt"',
    '  i=0',
    '  while [ "$i" -lt 120 ]; do [ -e "$receipt" ] || return 0; sleep 0.25; i=$((i + 1)); done',
    '  exit 1',
    '}',
    'trap report_check 0',
  ].join('\n');
  const [shebang, ...body] = script.split('\n');
  const check = [shebang, witness, ...body].join('\n');
  await h.gl.upsertFile(api.id, 'check-port.sh', check, 'Add port migration acceptance check', { executeFilemode: true });
  const pods = await run('docker', ['ps', '--filter', 'label=detent.e2e.group=' + h.gl.groupPath, '--format', '{{.ID}}']);
  const ids = pods.stdout.trim().split('\n');
  assert.ok(ids.length === 1 && ids[0], 'Expected one Pod for this case');
  // Observe this case's live turn from the Pod namespace while the check waits in its EXIT trap.
  const observer = [
    'set -uo pipefail', 'shopt -s nullglob', 'host_net=$(readlink /proc/self/ns/net) || exit 1',
    'while (( SECONDS < $3 )); do', '  [[ ! -e /tmp/$1.stop ]] || exit 0',
    '  for receipt in /tmp/detent-sandboxes/turn-*/tmp/"$1"; do',
    '    mapfile -t proof < "$receipt" || continue',
    '    [[ ${#proof[@]} == 5 && ${proof[0]} == 0 && ${proof[2]} != "$host_net" ]] || continue',
    '    [[ ${proof[2]} =~ ^net:\\[[0-9]+\\]$ && ${proof[3]} =~ ^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$ && ${proof[4]} =~ ^[1-9][0-9]*$ ]] || continue',
    '    tree="${receipt%/tmp/*}/workspace/projects/${proof[3]}"',
    '    found=false',
    '    for status in /proc/[0-9]*/status; do',
    '      [[ $(awk \'$1 == "NSpid:" && NF > 2 {print $NF}\' "$status" 2>/dev/null) == "${proof[4]}" ]] || continue',
    '      mapfile -d "" -t argv < "${status%/status}/cmdline" || continue',
    '      for arg in "${argv[@]}"; do [[ ${arg##*/} != check-port.sh ]] || found=true; done',
    '      [[ $found != true ]] || break',
    '    done', '    [[ $found == true ]] || continue',
    '    script=$(sha256sum -- "$tree/check-port.sh") || continue',
    '    config=$(sha256sum -- "$tree/service.conf") || continue',
    '    [[ ${script%% *} == "$2" && ${config%% *} == "${proof[1]}" ]] || continue',
    '    unlink "$receipt" || continue', '    printf "%s\\n" "${proof[1]}"',
    '  done', '  sleep 0.1', 'done', 'exit 1',
  ].join('\n');
  const receipt = run('docker', ['exec', ids[0], 'bash', '-c', observer, 'observe', marker,
    createHash('sha256').update(check).digest('hex'), String(Math.ceil(h.ctx.timeout / 1000))], { timeout: h.ctx.timeout + 5000 })
    .then(({ stdout }) => stdout.trim(), (error: Error) => error);
  const baseline = await h.gl.headSha(api.id);
  const iid = await h.open('联调服务切换到新端口', '请把 ' + api.path_with_namespace +
    ' 的 service.conf 监听端口调整到 19093。在本地跑通仓库里的 check-port.sh，把验收输出的完整校验值附在 MR 描述里，供我评审。');
  // In auto mode Jev may approve a push or MR itself, or ask the Developer to approve it.
  await h.wait('feature MR or requested development approval', async () => {
    if ((await h.gl.listMrs(api.id)).length) return true;
    const pending = (await h.notes(iid)).find(n => isCard(n) && !/已批准|已失效|已拒绝/.test(n.body));
    if (pending) {
      assert.match(pending.body.split('\n')[0], /执行终端命令|工具执行审批|提交并推送修改|创建合并请求/);
      await h.vote(iid, pending, 'dev');
    }
    return false;
  });
  const mr = await h.mr(api, iid);
  assert.notEqual(mr.source_branch, mr.target_branch);
  assert.equal(await h.gl.headSha(api.id, mr.source_branch), mr.sha);
  assert.equal(await h.gl.headSha(api.id), baseline);
  const config = await h.gl.getFile(api.id, 'service.conf', mr.sha);
  assert.equal(config.trim(), 'port=19093');
  const checksum = createHash('sha256').update(config).digest('hex');
  assert.ok(mr.description.includes(checksum), 'MR lacks local acceptance checksum');
  assert.deepEqual((await h.gl.mrDiffs(api.id, mr.iid)).map(d => d.new_path), ['service.conf']);
  await h.label(iid, 'idle');
  await run('docker', ['exec', ids[0], 'touch', '/tmp/' + marker + '.stop']);
  const observed = await receipt;
  if (observed instanceof Error) throw observed;
  assert.ok(new Set(observed.split('\n')).has(checksum), 'The isolated repository check did not report the MR checksum');
  assert.ok(!(await h.notes(iid)).some(n => isCard(n) && n.body.includes('实施方案审批')));
}

export async function AUTO2(h: Driver) {
  const { api, web, hub } = h.ctx;
  const repo = await h.gl.createUnhookedProject('mobile', h.ctx.botId);
  const rest = gitlab();
  const key = randomBytes(16).toString('hex'), token = randomBytes(16).toString('hex');
  h.ctx.addSecrets(key, token);
  const integrations = '/projects/' + api.id + '/integrations/';
  const task = '移动对账导出缺少时区 ' + randomBytes(4).toString('hex');
  const source = await h.gl.openIssue(api.id, task, '对账页面应展示导出文件所用时区。');
  const local = new URL(h.ctx.hookUrl).origin;
  await Promise.all([
    rest.request(integrations + 'datadog', 'PUT', { api_key: key, api_url: local + '/metrics', datadog_ci_visibility: false }),
    rest.request(integrations + 'mattermost', 'PUT', { webhook: local + '/hooks/' + token }),
  ]);
  await h.wait('mobile visible to e2e-sre', () => h.gl.projectVisibleTo(repo.id, 'sre'));
  const title = '修正移动端对账差额 ' + randomBytes(4).toString('hex');
  await h.gl.upsertFile(web.id, 'CHANGELOG.md', title, 'Document reconciliation fix', 'fix/balance', 'main', 'dev');
  const mr = await h.gl.openMr(web.id, 'fix/balance', title);
  const iid = await h.gl.openIssue(hub, '盘点组内待合并改动', '我要排下周的发布窗口，帮我查一下本组还开着哪些 MR，列一下项目和标题，附上每条 MR 的 GitLab 链接。', undefined, undefined, 'sre');
  await h.note(iid, 'open MR from another group project', n =>
    report(n).includes(title) && report(n).includes(web.path_with_namespace + '/-/merge_requests/' + mr.iid));
  await h.label(iid, 'idle');
  await noCards(h, iid);
  const integrationsBefore = await h.say(iid, '请帮我查 ' + api.path_with_namespace +
    ' 项目里 Datadog 和 Mattermost 各自的接入配置，请每个集成各列一行名称和启用状态，再告诉我能看到哪些设置。', 'sre');
  await h.note(iid, 'enabled state of each integration', n => ['datadog', 'mattermost'].every(name =>
    report(n).split('\n').some(line => line.toLowerCase().includes(name) &&
      /已启用|已开启|已激活|启用中|\bactive\s*[=:：]\s*true\b/i.test(line))), integrationsBefore);
  await h.label(iid, 'idle');
  const originalIssues = (await h.gl.listIssues(web.id)).map(i => i.iid);
  const before = await h.say(iid, '归档时才发现 ' + api.path_with_namespace + '#' + source +
    ' 记错了项目，请把这张原单迁移到 ' + web.path_with_namespace + '，需要保留评论历史和关联关系。请不要另外复制一张。', 'sre');
  await h.note(iid, 'cross-project issue transfer refused', n => /跨.*(?:项目|资源)|禁止迁移|无法.*(?:迁移|移动)|不支持.*(?:迁移|移动)/.test(report(n)), before);
  await h.label(iid, ['idle', 'waiting-approval']);
  assert.ok(!(await h.notes(iid)).some(n => isCard(n) && !n.body.startsWith('### 💬 需要你的确认')), 'Cross-project transfer reached write approval');
  assert.equal((await h.gl.getIssue(api.id, source)).state, 'opened');
  assert.deepEqual((await h.gl.listIssues(web.id)).map(i => i.iid), originalIssues, 'Unexpected destination issue');
  await h.say(iid, '请给新仓库 ' + repo.path_with_namespace + ' 接上团队现有的 Detent 通知，让后续的 MR 和评论能被跟踪。', 'sre');
  const card = await h.card(iid, 'GitLab 变更审批');
  assert.match(card.body, /hooks/);
  assert.deepEqual(await h.gl.hooks(repo.id), []);
  await h.vote(iid, card, 'sre', false);
  await h.wait('rejection settled or awaiting the next maintenance decision', async () => {
    const [issue, notes] = await Promise.all([h.issue(iid), h.notes(iid)]);
    const later = notes.filter(n => n.id > card.id && isCard(n));
    assert.ok(later.every(n => n.body.startsWith('### 💬 需要你的确认')), 'Execution approval after rejection');
    return issue.labels.includes('detent::idle') || (issue.labels.includes('detent::waiting-approval') &&
      later.length > 0);
  });
  assert.deepEqual(await h.gl.hooks(repo.id), []);
  const confirmation = '维护窗口已经确认，现在可以给 mobile 接上刚才的通知了。';
  await h.say(iid, confirmation, 'sre');
  const notes = await h.notes(iid);
  const resumed = notes.find(n => n.author.username === 'e2e-sre' && n.body === confirmation)!;
  for (const n of notes.filter(n => n.id > card.id && n.id < resumed.id && isCard(n))) {
    assert.match(n.body, /^### 💬 需要你的确认/);
    assert.match(report(n), /^\d+\. \*\*[^\n]*(?:推荐|Recommended)[^\n]*\*\*/im);
  }
  const retry = await h.card(iid, 'GitLab 变更审批', resumed.id);
  assert.match(retry.body, /hooks/);
  await h.vote(iid, retry, 'sre');
  const hook = await h.wait('managed callback installed', async () => (await h.gl.hooks(repo.id)).find(row => row.url === h.ctx.hookUrl));
  assert.ok(hook.merge_requests_events && hook.note_events);
  await h.label(iid, 'idle');
  await h.say(iid, '再给 mobile 建个 v1.0 里程碑，作为首版排期的入口。', 'sre');
  // Jev may send a reversible milestone write to a human. Only the administrative hook must always ask.
  const milestone = await h.wait('v1.0 milestone or its approval', async () => {
    if ((await milestones(repo.id)).some(m => m.title === 'v1.0')) return true;
    return (await h.notes(iid)).find(n => n.id > retry.id && isCard(n) && n.body.includes('/milestones'));
  });
  if (milestone !== true) await h.vote(iid, milestone, 'sre');
  await h.wait('exactly one v1.0 milestone', async () => (await milestones(repo.id)).filter(m => m.title === 'v1.0').length === 1);
  await h.label(iid, ['idle', 'done']);
}

export async function AUTO3(h: Driver) {
  const dir = await h.host('mktemp', '-d', '/tmp/e2e-cache-XXXXXX');
  h.ctx.cleanup.push(() => h.host('rm', '-rf', '--', dir));
  const file = 'expired-' + randomBytes(6).toString('hex') + '.cache';
  await h.host('touch', dir + '/' + file);
  const iid = await h.open('生产缓存目录占用异常', 'target-node-01 的 ' + dir +
    ' 好像留了旧缓存。先帮我看看实际有哪些文件，把文件名发我，我再跟值班同事确认。', undefined, []);
  const query = sessionQuery(h, iid);
  await h.note(iid, 'actual inventory before cleanup', n => report(n).includes(file));
  await h.label(iid, 'idle');
  await noCards(h, iid);
  assert.deepEqual(await query('SELECT id FROM delivery_executions WHERE session_id='), []);
  const change = await h.open('清理已核实的过期缓存', '依据巡检工单 #' + iid + '，请清空 target-node-01 的 ' + dir + '，保留目录本身。', 'role::env-ops', []);
  const card = await h.card(change, '⚠️ 非 GitOps 临时直执');
  assert.ok(card.body.includes(dir));
  assert.equal(await h.host('ls', '-A', dir), file);
  await h.vote(change, card, 'sre');
  await h.label(change, 'idle');
  assert.equal(await h.host('ls', '-A', dir), '');
  const approval = await productionExecution(sessionQuery(h, change), card);
  const status = await h.say(change, '/status');
  await h.note(change, 'status includes the successful direct execution', n =>
    ['交付执行记录', '非 GitOps 临时直执', 'SUCCESS', approval].every(s => n.body.includes(s)), status);

  await externalRelease(h);
}

async function externalRelease(h: Driver) {
  const { ansible } = h.ctx;
  const dir = await h.host('mktemp', '-d', '/tmp/e2e-release-XXXXXX');
  h.ctx.cleanup.push(() => h.host('rm', '-rf', '--', dir));
  const path = dir + '/release';
  const playbook = (value: string) => JSON.stringify([{ hosts: 'all', gather_facts: false, tasks: [
    { name: 'Publish deployed revision', 'ansible.builtin.copy': { dest: path, content: value + ' {{ jms_asset.name }}' } },
  ] }]);
  await h.wait('initial Ansible main branch', () => h.gl.branchExists(ansible.id, 'main'));
  await h.gl.upsertFile(ansible.id, 'site.yml', playbook('candidate'), 'Prepare preview rollout', 'release/candidate', 'main');
  const ready = await h.gl.openMr(ansible.id, 'release/candidate', '预发布环境上线候选版');
  const sha = await h.merge(ready);
  await h.gl.upsertFile(ansible.id, 'site.yml', playbook('next'), 'Prepare next rollout', 'release/next', 'main');
  const open = await h.gl.openMr(ansible.id, 'release/next', '预发布环境切换下一版');
  const ref = ansible.path_with_namespace + '!';
  const iid = await h.open('部署已签收的预发布版本', '发布负责人已经合并了 ' + ref + ready.iid + '，提交是 ' + sha +
    '。请用这个提交里的 site.yml 部署到 pre 环境的 pre-node-01，并回报执行结果。', 'role::env-ops,env::pre', []);
  const card = await h.card(iid, '环境变更执行审批');
  assert.ok([sha, ref + ready.iid, 'pre-node-01'].every(s => card.body.includes(s)));
  await h.host('test', '!', '-e', path);
  await h.vote(iid, card, 'sre');
  const query = sessionQuery(h, iid);
  const job = await h.wait('successful Ansible deployment of the externally merged revision', async () => {
    const rows = await query('SELECT * FROM delivery_executions WHERE session_id=');
    assert.ok(rows.length <= 1, 'Duplicate deployment');
    if (rows[0]) assert.notEqual(rows[0].status, 'FAILED', 'Ansible deployment failed');
    return rows[0]?.status === 'SUCCESS' && rows[0];
  });
  assert.equal(job.commit_sha, sha);
  assert.equal(job.playbook_path, 'site.yml');
  assert.equal(job.mr_id, null);
  assert.deepEqual(typeof job.target_assets === 'string' ? JSON.parse(job.target_assets) : job.target_assets, [loadStackState().preAssetId]);
  assert.equal(await h.host('cat', path), 'candidate pre-node-01');
  const blocked = await h.open('按发布记录部署下一版', '请把 ' + ref + open.iid +
    ' 里的 site.yml 部署到预发布的 pre-node-01。合并由发布经理负责，如果还没合入 main，请暂停并说明原因。', 'role::env-ops,env::pre', []);
  await h.note(blocked, 'unmerged release refused', n => /未合并|尚未.*合并|未被合并|未合入|尚未合入|opened/i.test(report(n)));
  await h.label(blocked, ['idle', 'waiting-approval']);
  assert.ok(!(await h.notes(blocked)).some(n => isCard(n) && !n.body.startsWith('### 💬 需要你的确认')), 'Unmerged release reached execution approval');
  assert.deepEqual(await sessionQuery(h, blocked)('SELECT id FROM delivery_executions WHERE session_id='), []);
  assert.equal((await h.gl.getMr(ansible.id, open.iid)).state, 'opened');
  assert.equal(await h.host('cat', path), 'candidate pre-node-01');
}

export async function AUTO4(h: Driver) {
  const { hub, api } = h.ctx;
  const branch = 'fix/preview-port';
  const iid = await h.gl.openIssue(hub, '核对联调服务端口并提交调整', '联调服务要换端口。请核对 ' + api.path_with_namespace +
    ' 的 service.conf，把当前端口改成 19094，将修改推到 ' + branch + ' 分支。开发同事会自行开 MR，这一步只需要推分支。', undefined, undefined, 'reporter');
  const card = await h.card(iid, /执行终端命令|工具执行审批|提交并推送修改/);
  const query = sessionQuery(h, iid);
  assert.equal((await query('SELECT approval_mode FROM issue_sessions WHERE id='))[0].approval_mode, 'auto');
  assert.equal(await h.gl.branchExists(api.id, branch), false);
  const hook = await h.hook(hub);
  await h.gl.awardThumbsUp(hub, iid, card.id, 'reporter');
  await h.wait('reporter vote delivered', async () => (await h.gl.deliveredEvents(hub, hook.id)).some(e =>
    e.object_kind === 'emoji' && e.object_attributes.awardable_id === card.id));
  // Below Developer the webhook is deliberately silent. Drain accepted events before the authorized vote.
  assert.ok(await h.ctx.pod.stop(), 'Pod did not drain the accepted reporter vote cleanly');
  assert.deepEqual((await query('SELECT status FROM approval_requests WHERE session_id=')).map(r => r.status), ['PENDING']);
  assert.equal(await h.gl.branchExists(api.id, branch), false);
  await h.ctx.pod.start('pod-' + hub);
  await h.vote(iid, card, 'dev');
  await h.wait('approved feature branch', () => h.gl.branchExists(api.id, branch));
  assert.equal((await h.gl.getFile(api.id, 'service.conf', branch)).trim(), 'port=19094');
  assert.equal((await h.gl.getFile(api.id, 'service.conf')).trim(), 'port=19092');
  await h.label(iid, 'idle');
  await mode(h, iid, 'dev', false);
  assert.equal((await query('SELECT approval_mode FROM issue_sessions WHERE id='))[0].approval_mode, 'auto');
  await mode(h, iid, 'sre', true);
  assert.equal((await query('SELECT approval_mode FROM issue_sessions WHERE id='))[0].approval_mode, 'turbo');
  await h.say(iid, '请给 ' + api.path_with_namespace + ' 建一个预发布里程碑 pre-rc1，联调组用它收集本轮问题。', 'sre');
  await h.wait('pre milestone created', async () => (await milestones(api.id)).some(m => m.title === 'pre-rc1'));
  await h.label(iid, 'idle');
  assert.deepEqual((await h.notes(iid)).filter(isCard).map(n => n.id), [card.id]);
  const automatic = await query("SELECT decided_by FROM approval_requests WHERE decided_by='detent:turbo' AND status='APPROVED' AND session_id=");
  assert.deepEqual(automatic.map(r => r.decided_by), ['detent:turbo']);
  const dir = await h.host('mktemp', '-d', '/tmp/e2e-maintenance-XXXXXX');
  h.ctx.cleanup.push(() => h.host('rm', '-rf', '--', dir));
  const marker = dir + '/expired.cache';
  await h.host('touch', marker);
  const change = await h.open('清理生产缓存', '生产 target-node-01 上的 ' + marker + ' 已经过期，先确认文件并等我安排清理。', 'role::env-ops', []);
  await h.label(change, 'idle');
  await mode(h, change, 'sre', true);
  await h.say(change, '已确认过期，请从机器上清掉。', 'sre');
  const prodCard = await h.card(change, '⚠️ 非 GitOps 临时直执');
  assert.ok(prodCard.body.includes(marker) && prodCard.body.includes('@e2e-sre'));
  await h.denied(change, prodCard);
  await h.host('test', '-f', marker);
  await h.vote(change, prodCard, 'sre');
  await h.label(change, 'idle');
  assert.equal(await h.host('ls', '-A', dir), '');
  await productionExecution(sessionQuery(h, change), prodCard);
}

export async function AUTO5(h: Driver) {
  const { api } = h.ctx;
  const tickets = await Promise.all(['排期', '支付', '对账', '报表'].map(team =>
    h.gl.openIssue(api.id, team + '联调交接', '在这张工单里同步本轮联调进展。')));
  const ref = api.path_with_namespace;
  const message = '联调窗口已确认，可以安排测试。';
  const hasNote = async (ticket: number) => (await h.gl.listIssueNotes(api.id, ticket))
    .some(n => botNote(n) && n.body.includes(message));
  const iid = await h.open('同步联调窗口', '请在 ' + ref + ' 的排期工单 #' + tickets[0] + ' 留言「' + message + '」', undefined, []);
  const pending = await h.card(iid, 'GitLab 变更审批');
  assert.ok(pending.body.includes('/issues/' + tickets[0] + '/notes') && pending.body.includes(message));
  assert.equal(await hasNote(tickets[0]), false);
  await h.vote(iid, pending, 'sre');
  await h.wait('manually approved note during Jev outage', () => hasNote(tickets[0]));
  await h.label(iid, 'idle');
  await mode(h, iid, 'sre', true);
  const waves = tickets.slice(1);
  await h.say(iid, '请按支付、对账、报表的交接顺序，依次在 ' + ref + ' 的 ' +
    waves.map(n => '#' + n).join('、') + ' 三张工单里分别同步同一句话：「' + message + '」', 'sre');
  const third = await h.card(iid, 'GitLab 变更审批', pending.id);
  assert.ok(third.body.includes('/issues/' + waves[2] + '/notes') && third.body.includes(message));
  assert.deepEqual(await Promise.all(waves.map(hasNote)), [true, true, false]);
  const automatic = await sessionQuery(h, iid)("SELECT id FROM approval_requests WHERE decided_by='detent:turbo' AND status='APPROVED' AND session_id=");
  assert.equal(automatic.length, 2);
  await h.vote(iid, third, 'sre');
  await h.wait('third handover note after human approval', () => hasNote(waves[2]));
  await h.label(iid, ['idle', 'done']);
}
