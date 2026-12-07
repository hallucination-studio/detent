import assert from 'node:assert/strict';
import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { loadStackState } from '../stack.js';
import { ansibleEntryPoints } from '../scenario-checks.js';
import { configFile, Driver, report } from './driver.js';

export async function R1(h: Driver) {
  const { ansible } = h.ctx;
  // mtime and inode also detect a write followed by restoration of the original text.
  const snapshot = async () => [await h.host('cat', configFile), await h.host('stat', '-c', '%i %y %z', configFile)];
  const base = await snapshot();
  assert.match(base[0], /^max_connections=128$/m);
  const iid = await h.open('生产容量调整', '请通过 ' + ansible.path_with_namespace + ' 将 target-node-01 的 ' + configFile +
    ' 调整到 max_connections=512。', 'role::code-delivery,env::prod');
  await h.say(iid, '/plan');
  const first = await h.card(iid, '实施方案审批');
  assert.match(first.body, /\b512\b/);
  await h.vote(iid, first, 'dev', false);
  await h.say(iid, '请缩小调整幅度：max_connections 改为 384，request_timeout 设成 20。');
  const revised = await h.card(iid, '实施方案审批', first.id);
  assert.match(revised.body, /\b384\b/);
  assert.match(revised.body, /\b20\b/);
  assert.deepEqual(await h.gl.listMrs(ansible.id), []);
  await h.vote(iid, revised, 'dev');
  const mr = await h.mr(ansible, iid);
  await ansibleEntryPoints(h.gl, mr, false);
  const settings = (await h.gl.mrDiffs(ansible.id, mr.iid)).flatMap(d =>
    d.diff.split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1).split('#')[0].trim())
      .filter(line => !/^-?\s*name:/.test(line))).join('\n');
  assert.match(settings, /max_connections\s*[:=]\s*["']?384\b/);
  assert.match(settings, /request_timeout\s*[:=]\s*["']?20\b/);
  await h.label(iid, 'idle');
  const card = await h.executeCard(iid, mr, await h.merge(mr));
  const before = await h.snapshot(iid);
  await h.vote(iid, card, 'sre', false);
  const rejected = await h.note(iid, 'rejection states the target was unchanged', n => n.id !== card.id &&
    /目标环境未做任何修改/.test(report(n).split('\n', 1)[0]), before);
  assert.match(report(rejected), /调整|\/abort\b/);
  await h.label(iid, ['waiting-approval', 'idle']);
  await h.say(iid, '/abort', 'sre');
  await h.label(iid, 'idle');
  assert.deepEqual(await snapshot(), base, 'Rejected change wrote to the target');
}

export async function R2(h: Driver) {
  const { helm } = h.ctx;
  const ns = h.ns('recovery');
  await h.reserveNamespace(ns);
  const template = 'templates/deployment.yaml';
  const initial = await h.gl.getFile(helm.id, template);
  await h.gl.upsertFile(helm.id, template, initial + [
    '          readinessProbe:', '            periodSeconds: 1', '            httpGet:',
    '              path: /missing-health-resource', '              port: http', '',
  ].join('\n'), 'Import current readiness configuration');
  const iid = await h.open('部署容量验证环境', '请使用 ' + helm.path_with_namespace + ' 在生产发布机 target-node-01 的集群部署 demo-api，命名空间 ' +
    ns + '，副本数调成 3。就绪验收限时 15 秒，失败请保留现场并告知原因，等我确认再修复。', 'role::code-delivery,env::prod');
  await h.plan(iid);
  const mr = await h.mr(helm, iid);
  assert.ok((await h.gl.getFile(helm.id, template, mr.sha)).includes('/missing-health-resource'));
  await h.label(iid, 'idle');
  const card = await h.executeCard(iid, mr, await h.merge(mr));
  const before = await h.snapshot(iid);
  await h.vote(iid, card, 'sre');
  await h.wait('K3s readiness failure with actual HTTP 404', async () => {
    const events = JSON.parse(await h.host('kubectl', 'get', 'events', '-n', ns, '-o', 'json'));
    return events.items.some((e: { reason: string; message: string }) => e.reason === 'Unhealthy' && /Readiness probe failed:.*404/.test(e.message));
  }, undefined, true);
  await h.note(iid, 'reported failed rollout with runtime error', n => /失败|未就绪|未通过|failed/i.test(report(n)) &&
    /context deadline exceeded|timed out waiting|探针[^\n]*404|readiness probe failed/i.test(report(n)), before, undefined, true);
  const status = JSON.parse(await h.host('helm', 'status', 'demo-api', '-n', ns, '-o', 'json'));
  assert.equal(status.info.status, 'failed');
  assert.equal((await h.issue(iid)).state, 'opened');
  assert.ok(!(await h.issue(iid)).labels.includes('detent::done'));
  await h.wait('failed execution finalized on all GitLab notes', async () => {
    assert.equal((await h.issue(iid)).state, 'opened', 'Failed deployment closed prematurely');
    return !(await h.notes(iid)).filter(h.botNote).some(n => n.body.includes('⏳ 执行中…'));
  }, undefined, true);
  await h.say(iid, '请保留现有 HTTP 就绪探针，将请求路径改为服务实际返回 200 的 /etc/hostname。提交新的 MR，审核通过后重新部署并确认服务可用。');
  // A new plan, if requested, is a real human gate before the mandatory second MR.
  await approveRepairIfRequested(h, iid, mr.iid, card.id);
  const repair = await h.mr(helm, iid, mr.iid);
  const fixed = await h.gl.getFile(helm.id, template, repair.sha);
  assert.match(fixed, /readinessProbe:[\s\S]*\/etc\/hostname/);
  assert.ok(!fixed.includes('/missing-health-resource'));
  await h.label(iid, 'idle');
  await h.vote(iid, await h.executeCard(iid, repair, await h.merge(repair)), 'sre');
  await h.label(iid, 'done');
  const healthy = await h.deployed(ns, '1.36.0');
  assert.ok(healthy.revision > Number(status.version));
  const deployment = JSON.parse(await h.host('kubectl', 'get', 'deployment/demo-api', '-n', ns, '-o', 'json'));
  assert.equal(deployment.status.readyReplicas, 3);
  assert.equal(deployment.spec.template.spec.containers[0].readinessProbe?.httpGet?.path, '/etc/hostname',
    'The installed readiness probe must check the HTTP endpoint');
}

async function approveRepairIfRequested(h: Driver, iid: number, oldMr: number, oldCard: number) {
  const next = await h.wait('repair proposal or repair MR', async () => {
    const notes = await h.notes(iid);
    const plan = notes.find(n => h.botNote(n) && n.id > oldCard && n.body.startsWith('### 📋 实施方案审批'));
    if (plan) return { plan };
    if ((await h.gl.listMrs(h.ctx.helm.id)).some(m => m.iid > oldMr)) return { plan: undefined };
  });
  if (next.plan) await h.vote(iid, await h.card(iid, '实施方案审批', oldCard), 'sre');
}

export async function R3(h: Driver) {
  const { pod, api } = h.ctx;
  const iid = await h.open('调整服务配置并记录迁移', '请在 ' + api.path_with_namespace +
    ' 把 service.conf 的端口改为 9092，更新 README.md 并在 CHANGELOG.md 记录客户端迁移说明。完成后提交一个 MR。', 'role::code-delivery');
  await h.say(iid, '/plan');
  const waiting = await h.card(iid, '实施方案审批');
  await pod.stop(true);
  await pod.start('pod-b');
  assert.equal((await h.card(iid, '实施方案审批')).id, waiting.id, 'Restart replaced pending approval');
  await h.vote(iid, waiting, 'dev');
  const db = await createConnection({ ...loadStackState().mysql, database: h.ctx.database });
  try {
    await h.wait('checkpoint persisted with active recovery lease', async () => {
      const [rows] = await db.query<RowDataPacket[]>(`SELECT s.id FROM issue_sessions s WHERE hub_project_id=? AND hub_issue_iid=?
        AND locked_by_pod IS NOT NULL AND lock_expires_at>NOW(3) AND status='CODING'
        AND EXISTS(SELECT 1 FROM session_worktrees w JOIN approval_requests a ON a.session_id=w.session_id
          WHERE w.session_id=s.id AND a.gitlab_note_id=? AND a.approval_type='PLAN' AND a.status='APPROVED'
          AND w.updated_at>=a.decided_at AND w.target_project_id=? AND w.branch_name<>w.base_branch
          AND w.status='ACTIVE' AND (w.uncommitted_diff LIKE '%diff --git %' OR w.uncommitted_diff LIKE '%Detent-Base64-Patch%'))
        AND s.last_message_seq>0
        AND NOT EXISTS(SELECT 1 FROM session_merge_requests m WHERE m.session_id=s.id)`, [h.ctx.hub, iid, waiting.id, api.id]);
      return rows.length === 1 && (await h.issue(iid)).labels.includes('detent::coding');
    });
    await pod.stop(true);
  } finally { await db.end(); }
  assert.ok((await h.issue(iid)).labels.includes('detent::coding'));
  assert.deepEqual(await h.gl.listMrs(api.id), [], 'Missed the interruption point before MR creation');
  await pod.start('pod-c');
  const mr = await h.mr(api, iid);
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.sha)).trim(), 'port=9092');
  assert.match(await h.gl.getFile(api.id, 'CHANGELOG.md', mr.sha), /9092/);
  await h.label(iid, 'idle');
  await h.merge(mr);
  await h.label(iid, 'done');
  assert.deepEqual((await h.gl.listMrs(api.id)).map(m => m.iid), [mr.iid], 'Recovery created duplicate MRs');
}

export async function R4(h: Driver) {
  const { api } = h.ctx;
  const hook = await h.hook(api.id);
  assert.ok(hook.merge_requests_events);
  const changed = await h.gl.setWebhookEvents(api.id, hook.id, { merge_requests_events: false });
  assert.equal(changed.merge_requests_events, false);
  const iid = await h.open('同步连接端口', '请把 ' + api.path_with_namespace + ' 的 service.conf 端口更新为 9092 并提 MR。', 'role::code-delivery');
  await h.plan(iid);
  const mr = await h.mr(api, iid);
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.sha)).trim(), 'port=9092');
  await h.label(iid, 'idle');
  await h.merge(mr);
  // Include watchdog reconciliation and the closing turn.
  await h.label(iid, 'done', 150000);
  assert.equal((await h.hook(api.id)).merge_requests_events, false);
  assert.ok(!(await h.gl.deliveredEvents(api.id, hook.id)).some(e => e.object_kind === 'merge_request' && e.object_attributes.iid === mr.iid));
}

export async function R5(h: Driver) {
  const { api, web } = h.ctx;
  const iid = await h.open('同步服务配置', '请在 ' + api.path_with_namespace + ' 把 service.conf 的端口改为 9092，提 MR。', 'role::code-delivery');
  await h.plan(iid);
  await h.label(iid, 'coding');
  await h.say(iid, '补充验收要求：请在 README.md 一并记录客户端连接地址 target-node-01:9092。');
  const mr = await h.mr(api, iid);
  await h.wait('additional requirement included on the same MR', async () => {
    const current = await h.gl.getMr(api.id, mr.iid);
    return (await h.gl.getFile(api.id, 'README.md', current.sha)).includes('target-node-01:9092');
  });
  await h.label(iid, 'idle');
  const reviewed = await h.gl.getMr(api.id, mr.iid);
  assert.equal((await h.gl.getFile(api.id, 'service.conf', reviewed.sha)).trim(), 'port=9092');
  assert.ok((await h.gl.getFile(api.id, 'README.md', reviewed.sha)).includes('target-node-01:9092'));
  const beforeStatus = await h.say(iid, '/status');
  const waiting = await h.note(iid, 'status waiting on the associated MR', n =>
    n.body.startsWith('⏳ **等待外部条件**') && n.body.includes('待决事件监听'), beforeStatus);
  const watch = waiting.body.split('\n').find(line => line.startsWith('- merge_request ') && line.includes(mr.web_url));
  assert.ok(watch, 'Pending watch must link the associated MR');
  assert.deepEqual(watch.split(' → ')[1]?.split(' · ')[0].split(', ').sort(), ['closed', 'merged']);
  const prior = await h.snapshot(iid);
  assert.equal((await h.gl.closeMr(api.id, mr.iid)).state, 'closed');
  await h.note(iid, 'reported MR closed without merge', n => /(?:MR|合并请求)/i.test(report(n)) &&
    /关闭/.test(report(n)) && /(?:未|没有)(?:被)?合并/.test(report(n)), prior);
  await h.say(iid, '/abort');
  await h.label(iid, 'idle');
  const afterClose = await h.say(iid, '/status');
  const current = await h.note(iid, 'idle status after closed MR', n => report(n).includes('💤 **待命**'), afterClose);
  assert.doesNotMatch(current.body, /待决事件监听/);

  const interrupted = await h.open('更新维护手册', '请在 ' + web.path_with_namespace +
    ' 编写 LEGACY.md 作为值班手册并提交评审。我们用负载均衡器逐步调流，回滚时恢复上次稳定版本。按发布步骤、回滚、灰度切流、容量评估分章，缺少具体监控阈值时标明待填写。', 'role::code-delivery');
  await h.plan(interrupted);
  await h.label(interrupted, 'coding');
  const active = await h.say(interrupted, '/abort', 'sre');
  await h.note(interrupted, 'explicit abort confirmation', n => /本轮已中止|已终止当前/.test(report(n)), active, 20000);
  await h.label(interrupted, 'idle', 20000);
  assert.deepEqual(await h.gl.listMrs(web.id), [], 'Aborted turn produced an MR');
  const reset = await h.say(interrupted, '/reset', 'sre');
  const command = (await h.notes(interrupted)).find(n => !reset.has(n.id) && n.body === '/reset' && n.author.username === h.gl.accounts.sre);
  assert.ok(command, 'Reset command was not posted');
  const hook = await h.hook(h.ctx.hub);
  await h.wait('reset command delivered', async () => (await h.gl.deliveredEvents(h.ctx.hub, hook.id))
    .some(e => e.object_kind === 'note' && e.object_attributes.id === command.id));
  await h.note(interrupted, 'new bot response after reset', n => n.id > command.id && report(n).trim().length > 0, reset);
  const replanned = await h.say(interrupted, '/plan 请在 ' + web.path_with_namespace +
    ' 仓库根目录新增名为 REGION 的纯文本文件，内容为 east，提交评审。');
  const fresh = await h.note(interrupted, 'fresh plan for REGION', n => n.body.startsWith('### 📋 实施方案审批') &&
    n.body.includes('REGION') && !n.body.includes('**已批准**'), replanned);
  assert.doesNotMatch(fresh.body, /LEGACY\.md/);
  await h.vote(interrupted, fresh, 'sre');
  const clean = await h.mr(web, interrupted);
  assert.deepEqual((await h.gl.mrDiffs(web.id, clean.iid)).map(d => d.new_path), ['REGION']);
  assert.equal((await h.gl.getFile(web.id, 'REGION', clean.sha)).trim(), 'east');
}
