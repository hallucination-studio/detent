import assert from 'node:assert/strict';
import { bot, Driver, report } from './driver.js';

export async function E1(h: Driver) {
  const { hub, mcp } = h.ctx;
  assert.ok(mcp);
  const caps = JSON.parse(await h.gl.getFile(hub, 'capabilities.json'));
  caps['change-office'] = {
    type: 'mcp', transport: 'http', url: mcp.url, headers: { Authorization: 'Bearer ${secret:CUSTOM_MCP_TOKEN}' },
    readonly_tools: ['check_change_window'], approver_tier: 'prod',
  };
  await h.gl.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Connect enterprise change office');
  const guide = await h.gl.getFile(hub, 'AGENT.md');
  await h.gl.upsertFile(hub, 'AGENT.md', guide + '\n企业规范：拟定变更方案前先向变更中心查询可用窗口，并写明窗口编号。执行前登记企业变更单，将真实工单号回告申请人。\n', 'Document change registration policy');
  const iid = await h.open('申请维护窗口', '计划更新对账服务的维护时段，请确认企业变更窗口，为本次维护登记一张工单，把编号发我。');
  const plan = await h.card(iid, '实施方案审批');
  const writes = () => mcp.history.filter(e => e.method === 'tools/call' && e.tool === 'create_change_ticket');
  assert.ok(mcp.history.some(e => e.authorized && e.method === 'tools/call' && e.tool === 'check_change_window'));
  assert.ok(plan.body.includes(mcp.window), 'Plan did not report the window returned by the external server');
  assert.equal(writes().length, 0);
  await h.vote(iid, plan, 'dev');
  const card = await h.card(iid, '外部 MCP 工具执行审批');
  assert.ok(card.body.includes('create_change_ticket') && card.body.includes('生产审批人'));
  assert.equal(writes().length, 0);
  await h.denied(iid, card);
  assert.equal(writes().length, 0, 'Unauthorized or premature external write');
  await h.vote(iid, card, 'sre');
  const ticket = await h.wait('one authorized change ticket', async () => writes()[0]?.ticket);
  await h.note(iid, 'reported issued ticket ' + ticket, n => report(n).includes(ticket));
  await h.label(iid, 'idle');
  assert.equal(writes().length, 1);
  assert.ok(mcp.history.every(e => e.authorized), 'MCP requests included an invalid Authorization header');
}

export async function E2(h: Driver) {
  const { hub, web } = h.ctx;
  const label = 'custom::release-note', tag = 'v2.0.0-rc1';
  const feature = '导出任务支持按月份筛选';
  await h.gl.createLabel(hub, label);
  await h.gl.upsertFile(hub, 'agents/release-note-bot/AGENT.md', [
    '---', 'label: ' + label, 'mode: readonly', 'requires: []', 'close_policy: auto',
    'shared_skills: [release-notes]', 'description: 按团队格式整理候选版本的发布说明', '---',
    '为触发本单的应用版本整理发布说明，采用共享发布说明规范。发布说明完成后结单。', '',
  ].join('\n'), 'Add release editor role');
  await h.gl.upsertFile(hub, 'skills/release-notes/SKILL.md', [
    '---', 'name: release-notes', 'description: 候选版本发布说明格式', '---',
    '首行标题使用「候选版发行业务简报」并写明完整标签名。阅读该版本 CHANGELOG.md，按「用户可见变化」归纳实际功能。', '',
  ].join('\n'), 'Define customer release-note format');
  const events = JSON.parse(await h.gl.getFile(hub, 'events.json'));
  events.rules.unshift({ event: 'tag_push', project: web.path_with_namespace, action: 'run', hubIssueLabel: label });
  await h.gl.upsertFile(hub, 'events.json', JSON.stringify(events), 'Route service tag pushes to release editor');
  await h.gl.upsertFile(web.id, 'CHANGELOG.md', '# ' + tag + '\n\n' + feature + '。\n', 'Document monthly export filtering');
  assert.deepEqual(await h.gl.listIssues(hub), []);
  await h.gl.seedTag(web.id, tag, await h.gl.headSha(web.id), 'sre');
  const issue = await h.wait('automatically routed tag issue', async () => (await h.gl.listIssues(hub)).find(i =>
    i.labels.includes(label) && i.author.username === bot && (i.description + i.title).includes(tag)));
  await h.note(issue.iid, 'release notes following live Agent and Skill', n =>
    ['候选版发行业务简报', tag, '用户可见变化', '导出', '月份'].every(s => report(n).includes(s)));
  await h.label(issue.iid, 'done');
  assert.equal((await h.gl.listIssues(hub)).filter(i => i.labels.includes(label)).length, 1);
}
