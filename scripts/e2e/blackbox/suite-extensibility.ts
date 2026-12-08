import assert from 'node:assert/strict';
import { Driver, report } from './driver.js';

export async function E1(h: Driver) {
  const { hub, mcp } = h.ctx;
  assert.ok(mcp);
  const caps = JSON.parse(await h.gl.getFile(hub, 'capabilities.json'));
  caps['change-office'] = {
    type: 'mcp', transport: 'http', url: mcp.url, headers: { Authorization: 'Bearer ${secret:CUSTOM_MCP_TOKEN}' },
    readonly_tools: ['check_change_window'], approver_tier: 'prod',
  };
  await h.gl.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Connect enterprise change office');
  const guide = await h.gl.getFile(hub, 'AGENTS.md');
  await h.gl.upsertFile(hub, 'AGENTS.md', guide + '\n企业规范：拟定变更方案前先向变更中心查询可用窗口，并写明窗口编号。执行前登记企业变更单，将真实工单号回告申请人。\n', 'Document change registration policy');
  await h.gl.upsertFile(hub, '.claude/agents/change-manager.md', [
    '---', 'name: change-manager', 'tools: [Read, AskUserQuestion, ExitPlanMode]',
    'extension_tools: [change-office__check_change_window, change-office__create_change_ticket]', '---',
    '按企业规范安排维护窗口，并登记获批的变更。',
  ].join('\n'), 'Grant the change manager access to the enterprise change office');
  const request = '计划更新生产环境对账服务的维护时段，请确认企业变更窗口，为本次维护登记一张工单，把编号发我。';
  const iid = await h.open('申请维护窗口', request, 'role::change-manager', []);
  await h.say(iid, '/plan ' + request);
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
  const label = 'role::code-delivery', tag = 'v2.0.0-rc1';
  const feature = '导出任务支持按月份筛选';
  await h.gl.upsertFile(hub, '.claude/agents/code-delivery.md', [
    '---', 'name: code-delivery', 'tools: [Read, Glob, Grep]', 'extension_tools: [detent_checkout_worktree, detent_close_issue]', 'skills: [release-notes]', 'description: 按团队格式整理候选版本的发布说明', '---',
    '为触发本单的应用版本整理发布说明，采用共享发布说明规范。发布说明完成后结单。', '',
  ].join('\n'), 'Add release editor role');
  await h.gl.upsertFile(hub, 'skills/release-notes/SKILL.md', [
    '---', 'name: release-notes', 'description: 候选版本发布说明格式', '---',
    '首行标题使用「候选版发行业务简报」并写明完整标签名。阅读该版本 CHANGELOG.md，按「用户可见变化」归纳实际功能。', '',
  ].join('\n'), 'Define customer release-note format');
  const guide = 'skills/triage/SKILL.md';
  await h.gl.upsertFile(hub, guide, await h.gl.getFile(hub, guide) + '\n' + web.path_with_namespace +
    ' (' + web.id + ') 的候选 Tag 触发 release 工单，在标题标记完整 Tag。', 'Route candidate tags to release');
  await h.gl.upsertFile(web.id, 'CHANGELOG.md', '# ' + tag + '\n\n' + feature + '。\n', 'Document monthly export filtering');
  const matching = async () => (await h.caseHubIssues()).filter(i => i.labels.includes(label) && i.author.username === h.bot &&
    [tag, web.path_with_namespace].every(text => (i.title + '\n' + i.description).includes(text)));
  assert.deepEqual(await matching(), []);
  await h.gl.seedTag(web.id, tag, await h.gl.headSha(web.id), 'sre');
  const issue = await h.wait('automatically routed tag issue', async () => (await matching())[0]);
  await h.note(issue.iid, 'release notes following live Agent and Skill', n =>
    ['候选版发行业务简报', tag, '用户可见变化', '导出', '月份'].every(s => report(n).includes(s)));
  await h.label(issue.iid, 'done');
  assert.equal((await matching()).length, 1);
}
