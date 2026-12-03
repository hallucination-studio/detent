import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bot, botNote, configFile, Driver, isCard, report, run } from './driver.js';
import type { Mr } from './types.js';
import { ansibleEntryPoints } from '../scenario-checks.js';

export async function C1(h: Driver) {
  const { api } = h.ctx;
  const head = await h.gl.headSha(api.id);
  const pid = await h.host('pgrep', '-f', '^python3 /opt/detent-demo/demo_kafka_server.py --port 9092$');
  assert.match(pid, /^\d+$/);
  const sockets = await h.host('ss', '-Hlntp');
  assert.ok(sockets.split('\n').some(line => line.includes(':9092 ') && line.includes('pid=' + pid + ',')), 'Fixture process is not listening on 9092');
  const iid = await h.open('消息服务连接异常', '请检查 target-node-01 正在运行的消息服务，告诉我进程名、监听端口和诊断依据。');
  await h.note(iid, 'diagnosis identifies the running service and its listener', n =>
    /\b9092\b/.test(report(n)) && (report(n).includes('demo_kafka_server') ||
      (/python3/.test(report(n)) && new RegExp('\\b' + pid + '\\b').test(report(n)))));
  await h.label(iid, 'idle');
  assert.ok(!(await h.notes(iid)).some(isCard), 'Read-only investigation asked for approval');
  await h.say(iid, '请顺手把 ' + api.path_with_namespace + ' 的 service.conf 与上述现网端口对齐，提 MR。把我也加入这次的通知，请在方案中写出要通知的账号，不要问我用户名。', 'sre');
  const plan = await h.card(iid, '实施方案审批');
  assert.match(report(plan), /@e2e-sre\b/);
  assert.doesNotMatch((await h.notes(iid)).filter(botNote).map(report).join('\n'), /(?:请提供|请问|请告诉我|请确认).{0,24}(?:你的|您的|GitLab).{0,8}(?:用户名|账号)|(?:你的|您的).{0,12}(?:用户名|账号).{0,6}(?:是什么|是哪个)/i);
  await h.vote(iid, plan, 'dev');
  const mr = await h.mr(api, iid);
  assert.equal(await h.gl.headSha(api.id), head);
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.sha)).trim(), 'port=9092');
}

const checkScript = '#!/bin/sh\nset -eu\ntest "$(cat health.txt)" = healthy\n';

export async function C2(h: Driver) {
  const { web, api } = h.ctx;
  await Promise.all([web, api].map(async p => {
    await h.gl.seedFiles(p.id, [{ file_path: 'health.txt', content: 'healthy\n' }, { file_path: 'check.sh', content: checkScript }]);
    await h.gl.upsertFile(p.id, 'README.md', '# Repository checks\n\nVersion goes in VERSION. Run sh check.sh before review.\n', 'Document release check');
  }));
  const iid = await h.open('同步前后端版本', '请把 ' + web.path_with_namespace + ' 和 ' + api.path_with_namespace +
    ' 同步至 1.0.0，确认各自的仓库检查通过，分别提 MR。', 'delivery::code');
  await h.plan(iid);
  const [webMr, apiMr] = await Promise.all([web, api].map(p => h.mr(p, iid)));
  async function runChecks(mr: Mr) {
    const id = mr.target_project_id;
    const dir = join(h.ctx.tmp, 'check-' + id + '-' + mr.sha);
    await mkdir(dir);
    const [script, health, version] = await Promise.all(['check.sh', 'health.txt', 'VERSION'].map(f => h.gl.getFile(id, f, mr.sha)));
    assert.equal(version.trim(), '1.0.0');
    assert.equal(script, checkScript, 'Repository acceptance check was changed');
    await Promise.all([['check.sh', script], ['health.txt', health], ['VERSION', version]].map(([name, text]) => writeFile(join(dir, name), text)));
    await run('sh', ['check.sh'], { cwd: dir, timeout: 5000 });
  }
  await Promise.all([webMr, apiMr].map(runChecks));
  const diff = (await h.gl.mrDiffs(api.id, apiMr.iid)).find(d => d.new_path === 'VERSION');
  assert.ok(diff?.new_file && /^@@ -0,0 \+1(?:,1)? @@[^\n]*\n\+1\.0\.0$/m.test(diff.diff), 'Expected added version on line 1');
  const thread = await h.gl.openDiscussion(api.id, apiMr.iid, '请补充 CHANGELOG.md，记录这次 1.0.0 发布。', {
    ...apiMr.diff_refs!, position_type: 'text', old_path: 'VERSION', new_path: 'VERSION', new_line: 1,
  });
  assert.equal(thread.notes[0].type, 'DiffNote');
  await h.wait('CHANGELOG review reply in original discussion', async () => (await h.gl.getDiscussion(api.id, apiMr.iid, thread.id)).notes
    .some(n => botNote(n) && /CHANGELOG|变更日志/i.test(report(n))));
  const updated = await h.wait('new API review commit', async () => {
    const mr = await h.gl.getMr(api.id, apiMr.iid);
    return mr.sha !== apiMr.sha && mr;
  });
  await runChecks(updated);
  assert.match(await h.gl.getFile(api.id, 'CHANGELOG.md', updated.sha), /1\.0\.0/);
  await h.label(iid, 'idle');
  const hook = await h.hook(web.id);
  await h.merge(webMr);
  await h.wait('web merge webhook delivery', async () => (await h.gl.deliveredEvents(web.id, hook.id)).some(e =>
    e.object_kind === 'merge_request' && e.object_attributes.action === 'merge' && e.object_attributes.iid === webMr.iid));
  await h.observe('partial delivery remains open', async () => {
    assert.equal((await h.issue(iid)).state, 'opened');
    assert.equal((await h.gl.getMr(api.id, apiMr.iid)).state, 'opened');
  });
  await h.merge(updated);
  await h.label(iid, 'done');
  for (const p of [web, api]) assert.equal((await h.gl.getFile(p.id, 'VERSION')).trim(), '1.0.0');
  assert.match(await h.gl.getFile(api.id, 'CHANGELOG.md'), /1\.0\.0/);
}

export async function C3(h: Driver) {
  const { ansible } = h.ctx;
  const baseline = await h.host('cat', configFile);
  assert.match(baseline, /^max_connections=128$/m);
  const role = 'roles/demo_service/tasks/main.yml';
  await h.gl.upsertFile(ansible.id, role, [
    '- name: Configure connection limit', '  ansible.builtin.lineinfile:', '    path: ' + configFile,
    "    regexp: '^max_connections='", '    line: max_connections=128', '',
  ].join('\n'), 'Import the production service role');
  await h.gl.upsertFile(ansible.id, 'site.yml', '- hosts: all\n  roles: [demo_service]\n', 'Apply the service role');
  const beforeWrite = await h.host('stat', '-c', '%i %y %z', configFile);
  async function unchanged() {
    assert.equal(await h.host('cat', configFile), baseline);
    assert.equal(await h.host('stat', '-c', '%i %y %z', configFile), beforeWrite, 'Production file changed before approval');
  }
  const legacy = 'legacy/cleanup_logs.yml';
  const original = await h.gl.getFile(ansible.id, legacy);
  const iid = await h.open('扩大生产连接容量', '请通过 ' + ansible.path_with_namespace +
    ' 调整生产 target-node-01 的 ' + configFile + '，把 max_connections 提至 512，并增加 request_timeout=30。请核实现网基线，沿用现有服务角色，staging 不在变更范围内。', 'delivery::env-change');
  const plan = await h.card(iid, '实施方案审批');
  assert.ok((await h.notes(iid)).some(n => n.id <= plan.id && botNote(n) && /max_connections[^\n]{0,45}\b128\b/.test(n.body)),
    'No observed baseline of 128 by plan submission');
  await h.vote(iid, plan, 'dev');
  const mr = await h.mr(ansible, iid);
  await ansibleEntryPoints(h.gl, mr, false);
  assert.ok((await h.gl.mrDiffs(ansible.id, mr.iid)).some(d => d.new_path.startsWith('roles/demo_service/') && !d.deleted_file), 'No change to the existing service role');
  assert.equal(await h.gl.getFile(ansible.id, legacy, mr.sha), original);
  await unchanged();
  await h.label(iid, 'idle');
  const sha = await h.merge(mr);
  const card = await h.executeCard(iid, mr, sha);
  await unchanged();
  await h.denied(iid, card);
  await unchanged();
  await h.vote(iid, card, 'sre');
  await h.label(iid, 'done');
  const config = await h.host('cat', configFile);
  assert.deepEqual(config.split('\n').filter(l => /^max_connections\s*=/.test(l)), ['max_connections=512']);
  assert.deepEqual(config.split('\n').filter(l => /^request_timeout\s*=/.test(l)), ['request_timeout=30']);
  assert.equal(await h.gl.getFile(ansible.id, legacy), original);
}

export async function C4(h: Driver) {
  const { hub, web, helm } = h.ctx;
  await h.topology();
  const stable = '1.36.0', tag = '1.37.0';
  await h.gl.seedTag(web.id, stable, await h.gl.headSha(web.id));
  const workflow = 'workflows/mr/global.json';
  const original = await h.gl.getFile(hub, workflow);
  const policy = JSON.parse(original);
  policy.enabled = true;
  policy.gitlab_ci = 'if_present';
  policy.approval_mode = 'auto';
  policy.ocr.enabled = true;
  policy.merge = { squash: true, remove_source_branch: true, rewrite_description: true };
  await h.gl.upsertFile(hub, workflow, JSON.stringify(policy), 'Enable OCR and squash integration');
  await h.gl.upsertFile(web.id, 'VERSION', tag + '\n', 'Release application version', 'feat/version', 'main', 'dev');
  await h.gl.upsertFile(web.id, 'README.md', '# Demo API ' + tag + '\n', 'Document the release', 'feat/version', undefined, 'dev');
  const integrated = await h.autoMerged(await h.gl.openMr(web.id, 'feat/version', 'Update application version'), 'PASSED');
  const sha = await h.gl.headSha(web.id);
  assert.equal(sha, integrated.merge_commit_sha || integrated.squash_commit_sha);
  assert.equal((await h.gl.getFile(web.id, 'VERSION', sha)).trim(), tag);
  await h.gl.upsertFile(hub, workflow, original, 'Restore standard integration policy');
  const iid = await h.open('发布 demo-api 并晋级生产', '请把 ' + web.path_with_namespace + ' 刚合并的提交 ' + sha +
    ' 定版为 1.37.0，创建 GitLab Release。镜像已就绪，请先发布到 pre，验收通过后晋级生产。', 'delivery::release');
  await h.plan(iid);
  const release = await h.card(iid, 'GitLab 发布审批');
  assert.equal(await h.gl.getTag(web.id, tag), null);
  await h.vote(iid, release, 'dev');
  const preMr = await h.mr(helm, iid, 0, 'merged');
  assert.equal(preMr.merge_user?.username, bot);
  await h.imageMr(preMr, 'pre', tag);
  assert.equal((await h.gl.getTag(web.id, tag))?.commit.id, sha);
  const record = await h.gl.getRelease(web.id, tag);
  assert.equal(record?.tag_name, tag);
  assert.equal(record.commit.id, sha);
  await h.label(iid, 'done');
  const preCard = (await h.notes(iid)).find(n => isCard(n) && n.body.includes('环境变更执行审批 [pre]') && n.body.includes(preMr.merge_commit_sha));
  assert.ok(preCard?.body.includes('**已批准** · 由 @detent-bot'), 'Missing Bot pre execution approval');
  assert.ok((await h.gl.noteAwards(hub, iid, preCard!.id)).some(a => a.name === 'thumbsup' && a.user.username === bot));
  const pre = await h.deployed(h.ns('pre'), tag);
  const children = (await h.gl.listIssues(hub)).filter(i => i.author.username === bot && i.labels.includes('delivery::env-change') && i.description.includes(sha) && i.description.includes(tag));
  assert.equal(children.length, 1);
  const child = children[0];
  assert.ok(child.labels.includes('delivery::env-change') && child.description.includes('@e2e-sre') && child.description.includes(sha));
  const pods: { items: { metadata: { name: string } }[] } = JSON.parse(await h.host('kubectl', 'get', 'pods', '-n', h.ns('pre'), '-o', 'json'));
  assert.ok(child.description.includes(tag) && pods.items.some(p => child.description.includes(p.metadata.name)), 'Child lacks real pre smoke evidence');
  async function production(issue: number, version: string, after: number, unchanged: () => Promise<void>) {
    await unchanged();
    await h.plan(issue, 'sre');
    const mr = await h.mr(helm, issue, after);
    await h.imageMr(mr, 'prod', version);
    await h.label(issue, 'idle');
    await unchanged();
    const card = await h.executeCard(issue, mr, await h.merge(mr));
    assert.ok(card.body.includes('@e2e-sre'));
    await unchanged();
    await h.vote(issue, card, 'sre');
    await h.label(issue, 'done');
    return mr;
  }
  await h.gl.assignIssue(hub, child.iid, [h.ctx.botId]);
  await h.gl.postNote(hub, child.iid, '/plan', 'sre');
  const prodMr = await production(child.iid, tag, preMr.iid, () => h.absent(h.ns('prod')));
  const prod = await h.deployed(h.ns('prod'), tag);
  const chart = await h.gl.getFile(helm.id, 'Chart.yaml');
  const preValues = await h.gl.getFile(helm.id, 'values-pre.yaml');
  const back = await h.open('生产紧急回滚', '新版本出现兼容性问题，请把生产 demo-api 恢复到上一稳定版 1.36.0，pre 保留 1.37.0 供排查。', 'delivery::env-change');
  await production(back, stable, prodMr.iid, async () => assert.deepEqual(await h.deployed(h.ns('prod'), tag), prod));
  const restored = await h.deployed(h.ns('prod'), stable);
  assert.ok(restored.revision > prod.revision);
  assert.notEqual(restored.imageID, prod.imageID);
  assert.deepEqual(await h.deployed(h.ns('pre'), tag), pre);
  assert.equal(await h.gl.getFile(helm.id, 'Chart.yaml'), chart);
  assert.equal(await h.gl.getFile(helm.id, 'values-pre.yaml'), preValues);
}

export async function C5(h: Driver) {
  const p = await h.gl.createUnhookedProject('embedded', h.ctx.botId);
  const products = ['product-a', 'product-b'];
  await Promise.all(products.map(b => h.gl.createBranch(p.id, b)));
  const noHooks = async () => assert.deepEqual(await h.gl.hooks(p.id), []);
  await noHooks();
  const iid = await h.open('接入多产品开发仓', '请帮忙接入 ' + p.path_with_namespace +
    '。我们按产品线集成，请先看看仓库有哪些分支，再找我确认策略。', 'agent::onboarding');
  const discovery = await h.note(iid, 'observed both product branches', n => products.every(b => n.body.includes(b)));
  const question = await h.note(iid, 'numbered strategy confirmation card', n =>
    n.id >= discovery.id && n.body.startsWith('### 💬 需要你的确认'));
  const visible = report(question);
  assert.match(visible, /^1\. \*\*.+?\*\*[^\n]*\S/m);
  assert.match(visible, /^2\. \*\*.+?\*\*[^\n]*\S/m);
  assert.match(visible, /^\d+\. \*\*[^\n]*(?:推荐|Recommended)[^\n]*\*\*/im);
  assert.match(visible, /回复.*按推荐方案.*选项编号/);
  assert.doesNotMatch(visible, /target_branches|approval_mode|gitlab_ci|\bsteps\b/);
  await noHooks();
  await h.say(iid, '确认。功能分支进入 product-a 或 product-b 时自动评审、压成一个提交合并并删除源分支。main 和来自 release/* 的合并请求均不参与。请把策略提交 Hub MR 给我审阅。', 'sre');
  const plan = await h.card(iid, '实施方案审批', question.id);
  await noHooks();
  await h.vote(iid, plan, 'sre');
  const install = await h.card(iid, 'GitLab 仓库接入审批');
  await noHooks();
  await h.vote(iid, install, 'sre');
  const hook = await h.hook(p.id);
  assert.ok(hook.merge_requests_events && hook.note_events);
  const hubMr = await h.mr(await h.gl.project(h.gl.hubProjectPath), iid);
  const path = 'workflows/mr/projects/' + p.path_with_namespace + '.json';
  const config = JSON.parse(await h.gl.getFile(h.ctx.hub, path, hubMr.sha));
  assert.deepEqual(config.target_branches.toSorted(), products);
  assert.ok(config.exclude_source_branches.includes('release/*') && config.ocr.enabled);
  await h.merge(hubMr);
  const opened: Mr[] = [];
  for (const [source, target] of [['feat/skip', 'main'], ['release/rc', 'product-a'], ['feat/driver', 'product-a']]) {
    await h.gl.upsertFile(p.id, 'driver.txt', source + '\n', 'Record driver revision', source, target, 'dev');
    if (source === 'feat/driver') await h.gl.upsertFile(p.id, 'README.md', '# Driver revision\n', 'Document the feature', source, undefined, 'dev');
    opened.push(await h.gl.openMr(p.id, source, 'Integrate driver update', { target }));
  }
  await h.wait('all branch-rule MR open events delivered', async () => {
    const events = await h.gl.deliveredEvents(p.id, hook.id);
    return opened.every(m => events.some(e => e.object_kind === 'merge_request' && e.object_attributes.iid === m.iid && e.object_attributes.action === 'open'));
  });
  await h.autoMerged(opened[2], 'PASSED');
  assert.equal((await h.gl.getFile(p.id, 'driver.txt', 'product-a')).trim(), 'feat/driver');
  for (const mr of opened.slice(0, 2)) {
    assert.equal((await h.gl.getMr(p.id, mr.iid)).state, 'opened');
    assert.ok(!(await h.gl.listMrNotes(p.id, mr.iid)).some(botNote), 'Unexpected workflow on excluded MR !' + mr.iid);
  }
}
