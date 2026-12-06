import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bot, botNote, Driver, isCard, report } from './driver.js';

export async function L1(h: Driver) {
  const { hub, web, api, upgrade } = h.ctx;
  assert.ok(upgrade, 'Container bootstrap entry point unavailable');
  const issues = await h.gl.listIssues(hub);
  assert.equal(issues.length, 1, 'Fresh bootstrap must create exactly one welcome issue');
  const [welcome] = issues;
  assert.equal(welcome.author.username, bot);
  assert.match(welcome.title, /Detent 已就绪/);
  assert.ok(welcome.description.includes(web.path_with_namespace));
  assert.equal(JSON.parse(await h.gl.getFile(hub, 'capabilities.json')).jumpserver.base_url, '');

  const iid = await h.open('轻量环境交付服务端口', '请在 ' + api.path_with_namespace + ' 将 service.conf 的端口更新至 9092 并提交 MR。', 'role::code-delivery');
  await h.plan(iid);
  const mr = await h.mr(api, iid);
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.sha)).trim(), 'port=9092');
  await h.label(iid, 'idle');
  await h.merge(mr);
  await h.label(iid, 'done');
  assert.equal((await h.gl.getFile(api.id, 'service.conf')).trim(), 'port=9092');
  const tag = 'v1.0.0', sha = await h.gl.headSha(api.id);
  const release = await h.open('发布服务版本', '请将 ' + api.path_with_namespace + ' 刚合并的 main 定版，仅打 v1.0.0 Git Tag。本次交付只需版本标记，无需创建 GitLab Release、构建或部署。', 'role::code-delivery');
  await h.plan(release);
  const card = await h.card(release, 'GitLab 发布审批');
  assert.equal(await h.gl.getTag(api.id, tag), null);
  await h.vote(release, card, 'dev');
  await h.label(release, 'done');
  assert.equal((await h.gl.getTag(api.id, tag))?.commit.id, sha);
  assert.equal(await h.gl.getRelease(api.id, tag), null);

  const ops = await h.open('调整主机容量', '请将生产 target-node-01 的连接上限提高到 512。', 'role::code-delivery,env::prod');
  await h.note(ops, 'JumpServer unavailable guidance', n =>
    /jumpserver/i.test(report(n)) && /未启用|尚未开通|未配置|未开通/.test(report(n)));
  await h.label(ops, 'idle');
  const settled = (await h.notes(ops)).filter(botNote).map(n => [n.id, n.body]);
  await h.observe('unavailable capability settles once without retry loop', async () => {
    const notes = (await h.notes(ops)).filter(botNote);
    assert.deepEqual(notes.map(n => [n.id, n.body]), settled);
    assert.ok(!notes.some(isCard));
    assert.ok((await h.issue(ops)).labels.includes('detent::idle'));
    h.ctx.pod.check();
  });

  const agent = 'AGENTS.md', skill = 'skills/env-topology/SKILL.md';
  const template = new URL('../../../examples/hub-workspace/', import.meta.url);
  const [official, officialSkill] = await Promise.all([agent, skill].map(path => readFile(new URL(path, template), 'utf8')));
  const previous = await h.gl.getFile(hub, agent);
  assert.notEqual(previous, official, 'Installed AGENTS.md already current');
  assert.notEqual(await h.gl.getFile(hub, skill), officialSkill, 'Installed Skill already current');
  const custom = '企业规范：上线窗口须由当班运营记录交接编号。';
  const installed = previous + '\n' + custom + '\n';
  await h.gl.upsertFile(hub, agent, installed, 'Retain corporate handoff policy');
  const base = await h.gl.headSha(hub);
  assert.deepEqual(await h.gl.listMrs(hub), []);
  await upgrade();
  const upgradeMr = await h.wait('Detent upgrade MR containing official changes and customer policy after bootstrap',
    async () => {
      const ids = await h.gl.listMrs(hub);
      const mrs = await Promise.all(ids.map(m => h.gl.getMr(hub, m.iid)));
      const upgrades = mrs.filter(m => m.state === 'opened' && m.target_branch === 'main' && /升级|upgrade/i.test(m.title));
      assert.ok(upgrades.length <= 1, 'Duplicate upgrade MRs');
      return upgrades[0];
    }, 30000);
  assert.equal(await h.gl.headSha(hub), base, 'Upgrade wrote directly to Hub main');
  const proposed = await h.gl.getFile(hub, agent, upgradeMr.sha);
  assert.ok(proposed.includes(custom), 'Upgrade removed corporate policy');
  for (const line of official.split('\n').filter(Boolean)) assert.ok(proposed.includes(line), 'Official AGENTS.md content missing');
  assert.equal(await h.gl.getFile(hub, skill, upgradeMr.sha), officialSkill);
}
