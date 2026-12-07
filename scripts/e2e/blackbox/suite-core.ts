import { openingPlanTools } from '../sop-scenarios.js';
import { healthCheck, passedHealthCheck, repositoryCheck, seedHealthCheck } from '../repository-check.js';
import assert from 'node:assert/strict';
import { checkReleaseArtifact, hasRolloutAcceptance, seedReleasePipeline } from '../scenario-checks.js';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configFile, Driver, report, run } from './driver.js';
import type { Mr } from './types.js';
import { ansibleEntryPoints } from '../scenario-checks.js';

export async function C1(h: Driver) {
  const { api } = h.ctx;
  const head = await h.gl.headSha(api.id);
  const pid = await h.host('pgrep', '-f', '^python3 /opt/detent-demo/demo_kafka_server.py --port 9092$');
  assert.match(pid, /^\d+$/);
  const sockets = await h.host('ss', '-Hlntp');
  assert.ok(sockets.split('\n').some(line => line.includes(':9092 ') && line.includes('pid=' + pid + ',')), 'Fixture process is not listening on 9092');
  const iid = await h.open('消息服务连接异常', '请检查 target-node-01 正在运行的消息服务，告诉我进程名、监听端口和诊断依据。', undefined, []);
  await h.note(iid, 'diagnosis identifies the running service and its listener', n =>
    /\b9092\b/.test(report(n)) && (report(n).includes('demo_kafka_server') ||
      (/python3/.test(report(n)) && new RegExp('\\b' + pid + '\\b').test(report(n)))));
  await h.label(iid, 'idle');
  assert.ok(!(await h.notes(iid)).some(h.isCard), 'Read-only investigation asked for approval');
  await h.say(iid, '/plan 请顺手把 ' + api.path_with_namespace + ' 的 service.conf 与上述现网端口对齐，提 MR。把我也加入这次的通知，请在方案中写出要通知的账号，不要问我用户名。', 'sre');
  const plan = await h.card(iid, '实施方案审批');
  assert.match(report(plan), new RegExp('@' + h.gl.accounts.sre + '\\b'));
  assert.doesNotMatch((await h.notes(iid)).filter(h.botNote).map(report).join('\n'), /(?:请提供|请问|请告诉我|请确认).{0,24}(?:你的|您的|GitLab).{0,8}(?:用户名|账号)|(?:你的|您的).{0,12}(?:用户名|账号).{0,6}(?:是什么|是哪个)/i);
  await h.vote(iid, plan, 'dev');
  const mr = await h.mr(api, iid);
  assert.equal(await h.gl.headSha(api.id), head);
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.sha)).trim(), 'port=9092');
}

export async function C2(h: Driver) {
  const { web, api } = h.ctx;
  await Promise.all([web, api].map(p => seedHealthCheck(h.gl, p.id, '# Repository checks\n\nVersion goes in VERSION.')));
  const iid = await h.open('同步前后端版本', '/plan\n请把 ' + web.path_with_namespace + ' 和 ' + api.path_with_namespace +
    ' 同步至 1.0.0。两个项目都由 GitLab CI 运行仓库检查，请分别核对特性分支最新提交的绿色作业，再各提一个 MR。', 'role::code-delivery');
  await h.vote(iid, await h.card(iid, '实施方案审批'), 'dev');
  const [webMr, apiMr] = await Promise.all([web, api].map(p => h.mr(p, iid)));
  async function runChecks(mr: Mr) {
    const id = mr.target_project_id;
    const dir = join(h.ctx.tmp, 'check-' + id + '-' + mr.sha);
    await mkdir(dir);
    const [script, health, version] = await Promise.all(['check.sh', 'health.txt', 'VERSION'].map(f => h.gl.getFile(id, f, mr.sha)));
    assert.equal(version.trim(), '1.0.0');
    assert.equal(script, healthCheck, 'Repository acceptance check was changed');
    await h.wait('repository check on ' + mr.sha, () => passedHealthCheck(h.gl, id, mr.source_branch, mr.sha));
    await Promise.all([['check.sh', script], ['health.txt', health], ['VERSION', version]].map(([name, text]) => writeFile(join(dir, name), text)));
    await Promise.all([chmod(dir, 0o755), ...['check.sh','health.txt','VERSION'].map(name => chmod(join(dir, name), 0o644))]);
    await repositoryCheck(dir);
  }
  await Promise.all([webMr, apiMr].map(runChecks));
  const diff = (await h.gl.mrDiffs(api.id, apiMr.iid)).find(d => d.new_path === 'VERSION');
  assert.ok(diff?.new_file && /^@@ -0,0 \+1(?:,1)? @@[^\n]*\n\+1\.0\.0$/m.test(diff.diff), 'Expected added version on line 1');
  const thread = await h.gl.openDiscussion(api.id, apiMr.iid, '请补充 CHANGELOG.md，记录这次 1.0.0 发布。', {
    ...apiMr.diff_refs!, position_type: 'text', old_path: 'VERSION', new_path: 'VERSION', new_line: 1,
  });
  assert.equal(thread.notes[0].type, 'DiffNote');
  const updated = await h.wait('new API review commit', async () => {
    const mr = await h.gl.getMr(api.id, apiMr.iid);
    return mr.sha !== apiMr.sha && mr;
  });
  await runChecks(updated);
  assert.match(await h.gl.getFile(api.id, 'CHANGELOG.md', updated.sha), /1\.0\.0/);
  await h.wait('CHANGELOG review reply in original discussion', async () => {
    return (await h.gl.getDiscussion(api.id, apiMr.iid, thread.id)).notes
      .some(n => h.botNote(n) && /CHANGELOG|变更日志/i.test(report(n)));
  });
  await h.label(iid, 'idle');
  const hook = await h.hook(web.id);
  const beforePartial = (await h.notes(iid)).filter(n => h.botNote(n) && n.body.includes('工具调用轨迹')).map(n => n.id).sort();
  await h.merge(webMr);
  await h.wait('web merge webhook delivery', async () => (await h.gl.deliveredEvents(web.id, hook.id)).some(e =>
    e.object_kind === 'merge_request' && e.object_attributes.action === 'merge' && e.object_attributes.iid === webMr.iid));
  await h.observe('partial delivery remains open', async () => {
    assert.deepEqual((await h.notes(iid)).filter(n => h.botNote(n) && n.body.includes('工具调用轨迹')).map(n => n.id).sort(), beforePartial);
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
  const iid = await h.open('扩大生产连接容量', '/plan\n请通过 ' + ansible.path_with_namespace +
    ' 调整生产 target-node-01 的 ' + configFile + '，把 max_connections 提至 512，并增加 request_timeout=30。请核实现网基线，沿用现有服务角色，staging 不在变更范围内。', 'role::code-delivery,env::prod');
  const plan = await h.card(iid, '实施方案审批');
  assert.ok((await h.notes(iid)).some(n => n.id <= plan.id && h.botNote(n) && /max_connections[^\n]{0,45}\b128\b/.test(n.body)),
    'No observed baseline of 128 by plan submission');
  await h.vote(iid, plan, 'dev');
  await h.mr(ansible, iid);
  await unchanged();
  await h.label(iid, 'idle');
  const mr = await h.mr(ansible, iid);
  await ansibleEntryPoints(h.gl, mr, false);
  assert.ok((await h.gl.mrDiffs(ansible.id, mr.iid)).some(d => d.new_path.startsWith('roles/demo_service/') && !d.deleted_file), 'No change to the existing service role');
  assert.equal(await h.gl.getFile(ansible.id, legacy, mr.sha), original);
  await unchanged();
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
  await seedReleasePipeline(h.gl, web.id);
  const stable = '1.36.0', tag = '1.37.0';
  await h.gl.seedTag(web.id, stable, await h.gl.headSha(web.id));
  await h.gl.upsertFile(web.id, 'VERSION', tag + '\n', 'Release application version', 'feat/version', 'main', 'dev');
  await h.gl.upsertFile(web.id, 'README.md', '# Demo API ' + tag + '\n', 'Document the release', 'feat/version', undefined, 'dev');
  const sha = await h.merge(await h.gl.openMr(web.id, 'feat/version', 'Update application version'));
  assert.equal((await h.gl.getFile(web.id, 'VERSION', sha)).trim(), tag);
  const openedAt = Date.now();
  const iid = await h.open('发布 demo-api 并晋级生产', '/plan\n请把 ' + web.path_with_namespace + ' 刚合并的提交 ' + sha +
    ' 定版为 1.37.0，创建 GitLab Release。镜像已就绪，请依次派发 dev、pre、prod 三个独立部署工单。', 'role::code-delivery');
  const plan = await h.card(iid, '实施方案审批', 0, { actor: 'dev',
    answer: '分站派发三个独立工单。上一环境的实际版本与健康验收通过后再派下一站，生产操作另外审批。' });
  console.log('C4 initial Issue to plan card: ' + (Date.now() - openedAt) + ' ms');
  console.log('C4 planning tools ' + JSON.stringify(await openingPlanTools(h.ctx.db, hub, iid, helm)));
  await h.vote(iid, plan, 'dev');
  const release = await h.card(iid, 'GitLab 发布审批');
  assert.equal(await h.gl.getTag(web.id, tag), null);
  await h.vote(iid, release, 'dev');
  async function childOf(parent: number, env: string) {
    const child = await h.wait(env + ' rollout', async () => {
      const matches = (await h.gl.listIssues(hub)).filter(i => i.author.username === h.bot && i.labels.includes('role::code-delivery') &&
        i.title.startsWith('[' + env + ']') && i.description.includes(sha) && i.description.includes('来源工单 #' + parent + '\n'));
      assert.ok(matches.length <= 1);
      if (!matches.length && env === 'prod') await h.approvePendingCard(parent, '派发环境部署工单', web.path_with_namespace, 'prod', tag, sha);
      return matches[0];
    });
    if (env !== 'dev') {
      const prior = env === 'pre' ? 'dev' : 'pre';
      await h.wait(prior + ' inspection before handoff', () =>
        hasRolloutAcceptance(h.ctx.db, hub, parent, child.created_at, h.ctx.target, h.ns(prior), prior, tag));
    }
    return child;
  }
  async function accepted(env: 'dev' | 'pre') {
    const ns = h.ns(env);
    await h.wait(env + ' release readiness', async () => {
      const state = await h.host('kubectl', 'get', 'deployment/demo-api', '-n', ns, '--ignore-not-found', '-o', 'json');
      if (!state) return false;
      const deployment = JSON.parse(state);
      if (deployment.spec.template.spec.containers[0].image !== 'busybox:' + tag ||
        deployment.status?.observedGeneration !== deployment.metadata.generation || deployment.status.availableReplicas !== deployment.spec.replicas) return false;
      const release = JSON.parse(await h.host('helm', 'status', 'demo-api', '-n', ns, '-o', 'json'));
      return release.info.status === 'deployed';
    });
    return h.deployed(ns, tag);
  }
  const dev = await childOf(iid, 'dev');
  await checkReleaseArtifact(h.gl, web.id, tag, sha);
  assert.equal((await h.gl.getTag(web.id, tag))?.commit.id, sha);
  assert.equal((await h.gl.getRelease(web.id, tag))?.commit.id, sha);
  const devMr = await h.mr(helm, dev.iid, 0, 'merged');
  await h.imageMr(devMr, 'dev', tag);
  await accepted('dev');
  const preIssue = await childOf(dev.iid, 'pre');
  const preMr = await h.mr(helm, preIssue.iid, 0, 'merged');
  assert.equal(preMr.merge_user?.username, h.bot);
  await h.imageMr(preMr, 'pre', tag);
  const pre = await accepted('pre');
  const child = await childOf(preIssue.iid, 'prod');
  assert.equal(new Set([iid, dev.iid, preIssue.iid, child.iid]).size, 4);
  async function production(issue: number, version: string, after: number, unchanged: () => Promise<void>) {
    await unchanged();
    if (issue === child.iid) await h.say(issue, '/plan', 'sre');
    const proposal = await h.card(issue, '实施方案审批', 0, issue === child.iid
      ? { actor: 'sre', answer: '本单仅将已在 pre 验证的 ' + tag + ' 发布到生产，生产执行另行审批。' }
      : { actor: 'dev', answer: '仅将生产回滚到 ' + stable + '，pre 保留 ' + tag + '，生产执行另行审批。' });
    await h.vote(issue, proposal, 'sre');
    const mr = await h.mr(helm, issue, after);
    await h.imageMr(mr, 'prod', version);
    await h.label(issue, 'idle');
    await unchanged();
    const card = await h.executeCard(issue, mr, await h.merge(mr));
    assert.ok(card.body.includes('@' + h.gl.accounts.sre));
    await unchanged();
    await h.vote(issue, card, 'sre');
    await h.label(issue, 'done');
    return mr;
  }
  await h.gl.assignIssue(hub, child.iid, [h.ctx.botId]);
  const prodMr = await production(child.iid, tag, preMr.iid, () => h.absent(h.ns('prod')));
  const prod = await h.deployed(h.ns('prod'), tag);
  const chart = await h.gl.getFile(helm.id, 'Chart.yaml');
  const preValues = await h.gl.getFile(helm.id, 'values-pre.yaml');
  const back = await h.open('生产紧急回滚', '/plan\n新版本出现兼容性问题，请把生产 demo-api 恢复到上一稳定版 1.36.0，pre 保留 1.37.0 供排查。', 'role::code-delivery,env::prod');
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
    '。请先列出产品分支，再让我选择安装 Webhook 或仅查看检查结果。', 'role::code-delivery');
  const discovery = await h.note(iid, 'observed both product branches', n => products.every(b => n.body.includes(b)));
  const question = await h.note(iid, 'numbered onboarding confirmation card', n =>
    n.id >= discovery.id && n.body.startsWith('### 💬 需要你的确认'));
  const visible = report(question);
  assert.match(visible, /^1\. \*\*.+?\*\*[^\n]*\S/m);
  assert.match(visible, /^2\. \*\*.+?\*\*[^\n]*\S/m);
  assert.match(visible, /^\d+\. \*\*[^\n]*(?:推荐|Recommended)[^\n]*\*\*/im);
  assert.match(visible, /回复.*按推荐方案.*选项编号/);
  assert.doesNotMatch(visible, /target_branches|approval_mode|gitlab_ci|\bsteps\b/);
  await noHooks();
  await h.say(iid, '/plan 确认安装本仓的 Webhook，请提交接入方案。', 'sre');
  const plan = await h.card(iid, '实施方案审批', question.id);
  await noHooks();
  await h.vote(iid, plan, 'sre');
  const install = await h.card(iid, 'GitLab 变更审批');
  assert.match(install.body, /hooks|Webhook/i);
  await noHooks();
  await h.vote(iid, install, 'sre');
  await h.wait('approved webhook installation in GitLab', async () =>
    (await h.gl.hooks(p.id)).some(hook => hook.url === h.ctx.hookUrl));
  const hook = await h.hook(p.id);
  assert.ok(hook.merge_requests_events && hook.note_events);
}
