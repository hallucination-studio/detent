import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { manifestSha256, type Manifest } from '../../policy/release.js';
import { runApprovedDev } from './protected-pipeline.js';
import { createBot } from '../src/server.js';
import { signTurn, type Binding } from '../src/auth.js';
import type { ToolAudit } from '../src/tools/index.js';
import { Fixture, sha, digest, url } from './gitlab-fixture.js';

const root = resolve(import.meta.dirname, '../..');
const proposal = {
  service: 'orders',
  target_env: 'dev' as const,
  git_sha: sha,
  linked_issues: ['#301', '#306'],
  analysis_summary: '核对就绪探针',
  rollback_plan: '恢复已锁定版本',
};
it('delivers #320, cites its verified retrospective in #321, and reviews both requests in #322', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-mvp-'));
  const fixture = new Fixture();
  const seen: Record<string, any> = {};
  const errors: string[] = [];
  const audit: ToolAudit[] = [];
  let origin = '';
  let clarificationReply: string | undefined;
  async function call(token: string, name: string, args: object) {
    const response = await fetch(origin + '/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    if (!response.ok) throw Error('MCP HTTP ' + response.status);
    const res = await response.json();
    if (res.error) throw Error(res.error.message);
    const text = res.result.content[0].text;
    if (res.result.isError) throw Error(text);
    return JSON.parse(text);
  }
  const bot = createBot(
    {
      dataRoot: dir,
      root,
      projectIds: [1, 2],
      repo: 1,
      turnKey: 'turn',
      callbackKey: 'callback',
      webhookKey: 'webhook',
      audit: (entry) => audit.push(entry),
    },
    fixture.gl,
    async (job, t) => {
      try {
        const a = job.actor;
        if (a.eventKind === 'pipeline_event') {
          (seen.wakeups ??= []).push([a.issueIid, job.event.status]);
          seen.failedJobs = job.event.failed_jobs;
          seen.pipeline = job.event;
          return '已检查流水线。';
        }
        if (a.issueIid === 323 && clarificationReply) return clarificationReply;
        if (a.eventKind === 'verification_result') {
          seen.callbacks = (seen.callbacks ?? 0) + 1;
          const lesson = {
            execution_id: job.event.executionId,
            service: 'orders',
            env: 'dev',
            task_type: 'release',
            conclusion: '连接池预热后探针稳定',
            applicability: '同一连接池配置',
            evidence_urls: job.event.evidence_urls,
            skill_proposal: {
              target_path: 'skills/orders/SKILL.md', title: '连接池预热', rationale: '探针验证',
              content: '---\nname: orders\ndescription: 预热约束\n---\n连接池预热后验证探针。',
            },
          };
          await expect(call(t, 'record_lesson', { ...lesson, evidence_urls: [] })).rejects.toThrow();
          await expect(
            call(t, 'record_lesson', { ...lesson, evidence_urls: [url + '/-/jobs/999'] }),
          ).rejects.toThrow();
          await expect(
            call(t, 'record_lesson', {
              ...lesson,
              skill_proposal: { target_path: 'policy/test.md', title: 'x', rationale: 'y', content: 'z' },
            }),
          ).rejects.toThrow();
          seen.lesson = await call(t, 'record_lesson', lesson);
          seen.repeat = await call(t, 'record_lesson', lesson);
        } else if (a.issueIid === 320) {
          const start = fixture.requests.length;
          seen.context = await call(t, 'read_issue_context', {
            speakerId: 999,
            projectId: 999,
            issueIid: 777,
          });
          expect(fixture.requests.slice(start).filter((path) => path.includes('/members/all/')))
            .toEqual(['GET /projects/1/members/all/' + a.speakerId]);
          seen.p320 = await call(t, 'propose_release', { ...proposal, speakerId: 99, admin: true });
          seen.duplicate = await call(t, 'propose_release', proposal);
        } else if (a.issueIid === 321) {
          const { lessons } = await call(t, 'find_lessons', { service: 'orders' });
          seen.recall = lessons;
          seen.p321 = await call(t, 'propose_release', {
            ...proposal,
            cited_lesson_ids: [lessons[0].lesson_id],
          });
        } else if (a.issueIid === 322) {
          const file = 'sop/services/orders.sop.yml';
          const { rules } = await call(t, 'read_issue_context', { include_rules: true });
          const candidate = parse(rules[file]);
          const base = parse(rules[candidate.extends]);
          const stages = structuredClone(base.stages);
          const canary = stages.find((s: { tier: string }) => s.tier === 'prod');
          canary.with.steps = [5, 30, 100];
          candidate.freeze_windows = [
            { cron: '0 19-23 * * *', tz: 'Asia/Shanghai', allow_break_glass: false },
          ];
          const input = {
            target_sop_path: file,
            rationale: '晚高峰冻结，灰度调整至 5%、30%、100%。'.repeat(16) + '\n仅对本服务生效。',
            rollout_mode: 'scoped',
          };
          const start = fixture.requests.length;
          await expect(
            call(t, 'propose_sop_change', {
              ...input,
              target_sop_path: 'sop/../policy/test.sop.yml',
              yaml_content: 'x',
            }),
          ).rejects.toThrow();
          const unsafe = {
            ...candidate,
            stages: stages.filter((s: { uses: string }) => s.uses !== 'block/human_approval_gate'),
          };
          seen.denial = await call(t, 'propose_sop_change', { ...input, yaml_content: stringify(unsafe) });
          const unknown = structuredClone(stages);
          unknown[0].uses = 'block/chaos_inject';
          seen.missing = await call(t, 'propose_sop_change', {
            ...input,
            yaml_content: stringify({ ...candidate, stages: unknown }),
          });
          const first = { ...input, yaml_content: stringify({ ...candidate, stages, mode: 'scoped' }) };
          seen.validation = await call(t, 'propose_sop_change', { ...first, dry_run: true });
          expect(fixture.requests.slice(start).filter((r) => !r.startsWith('GET '))).toEqual([]);
          expect(fixture.proposals.filter((mr) => mr.source_branch.startsWith('detent/sop-'))).toHaveLength(0);
          seen.change = await call(t, 'propose_sop_change', first);
          seen.same = await call(t, 'propose_sop_change', {
            ...input, yaml_content: stringify({ ...candidate, stages }),
          });
          canary.with.steps = [5, 35, 100];
          seen.replacement = await call(t, 'propose_sop_change', {
            ...input,
            yaml_content: stringify({ ...candidate, stages }),
          });
          const previous = fixture.proposals.find((mr) => mr.web_url === seen.change.sop_mr_url)!;
          fixture.files.delete(previous.source_branch);
          seen.historical = await call(t, 'propose_sop_change', first);
        }
        return '本轮实证已记录。';
      } catch (e) {
        errors.push(String(e));
        throw e;
      }
    },
  );
  const post = async (path: string, body: unknown, headers: Record<string, string>) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  let eventId = 0;
  async function webhook(payload: object) {
    const res = await post('/webhooks/gitlab', { project: { id: 1 }, ...payload }, {
      'x-gitlab-token': 'webhook', 'x-gitlab-event-uuid': 'hook-' + ++eventId,
    });
    expect(res.status).toBe(202);
    await bot.queue.idle();
  }
  const note = async (iid: number, author: number, body: string) => {
    const n = fixture.note(iid, author, body);
    const payload = {
      object_kind: 'note',
      user: { id: author },
      project: { id: 1 },
      issue: { iid },
      object_attributes: { id: n.id, note: body, noteable_type: 'Issue' },
    };
    expect(
      (
        await post('/webhooks/gitlab', payload, {
          'x-gitlab-token': 'webhook',
          'x-gitlab-event-uuid': 'event-' + n.id,
        })
      ).status,
    ).toBe(202);
    await bot.queue.idle();
    expect(errors).toEqual([]);
  };
  try {
    bot.http.listen(0, '127.0.0.1');
    await once(bot.http, 'listening');
    origin = 'http://127.0.0.1:' + (bot.http.address() as AddressInfo).port;
    expect((await fetch(origin + '/healthz')).status).toBe(200);
    expect((await post('/webhooks/gitlab', {}, {})).status).toBe(403);
    expect((await post('/mcp', {}, {})).status).toBe(403);
    await note(323, 1, '需要补充哪些信息？');
    expect(fixture.labels.get(323)).toEqual(['bot::waiting-approval']);
    const decision = JSON.stringify({ question: '哪个环境？', options: ['dev', 'staging'] });
    for (const reply of [decision, '```json\n' + decision + '\n```']) {
      clarificationReply = reply;
      await note(323, 1, '请列出选项');
    }
    expect(fixture.notes.get(323)?.filter((n) => n.body.includes('1. dev\n2. staging'))).toHaveLength(2);
    clarificationReply = JSON.stringify({ capability_gap: {
      kind: 'missing_environment', capability_id: 'qa', objective: '联调', observed_gap: '环境缺失',
    } });
    await note(323, 1, '需要联调环境');
    expect(fixture.labels.get(323)).toEqual(['bot::blocked']);
    const gapCard = fixture.notes.get(323)!.find((n) => n.body.startsWith('### 平台能力缺口 · missing_environment'))!;
    const gapId = /<!-- detent-capability-gap:v1:([a-f0-9]{24}) -->$/.exec(gapCard.body)![1];
    const published = { type: 'rules_published', revision: sha, sources: [{ projectId: 1, issueIid: 323, gapId }] };
    clarificationReply = '联调环境已登记。';
    expect((await post('/callbacks/verification', published, {
      'x-detent-signature': createHmac('sha256', 'callback').update(JSON.stringify(published)).digest('hex'),
    })).status).toBe(202);
    await bot.queue.idle();
    expect(fixture.labels.get(323)).toEqual(['bot::waiting-approval']);
    await note(320, 1, '把 orders 发到 dev，带上 #301 和 #306');
    expect(seen.context.issue.url).toBe(url + '/-/issues/320');
    expect(seen.context.service_context.protected_default_head).toEqual({ ref: 'main', sha });
    expect(
      seen.context.linked_items
        .filter((x: { kind: string }) => x.kind === 'mr')
        .map((x: { image_digest: string; included_in_default_head: boolean }) => [
          x.image_digest,
          x.included_in_default_head,
        ]),
    ).toEqual([
      [digest, true],
      [digest, true],
    ]);
    expect(seen.duplicate.status).toBe('already_exists');
    const card = bot.tools.active({ projectId: 1, issueIid: 320 })!;
    const manifest = JSON.parse(card.manifest) as Manifest;
    expect(manifest.speakerId).toBe(1);
    expect(card.body).toContain('机械实证');
    expect(card.body).toContain('AI 研判');
    expect(fixture.labels.get(320)).toEqual(['bot::waiting-approval']);
    await note(320, 2, 'approve ' + card.hash);
    expect(fixture.pipelines).toHaveLength(1);
    expect(fixture.pipelines[0].inputs).toMatchObject({
      project_id: 1,
      issue_iid: 320,
      proposal_note_id: card.note,
      manifest_sha256: card.hash,
      target_env: 'dev',
    });
    const noteCount = fixture.notes.get(320)!.length;
    for (const status of ['created', 'pending', 'running', 'waiting_for_resource', 'preparing', 'scheduled', 'skipped', 'success']) {
      await webhook({ object_kind: 'pipeline', object_attributes: { id: 100, status } });
      await webhook({ object_kind: 'build', pipeline_id: 100, build_status: status });
      await webhook({ object_kind: 'deployment', pipeline_id: 100, status });
    }
    expect(seen.wakeups).toBeUndefined();
    expect(fixture.notes.get(320)).toHaveLength(noteCount);
    await webhook({ object_kind: 'pipeline', object_attributes: { id: 100, status: 'failed' } });
    expect(seen.wakeups).toEqual([[320, 'failed']]);
    expect(seen.pipeline).toMatchObject({
      origin: 'delivery_parent', pipeline_url: url + '/-/pipelines/100', jobs_query_status: 'ok',
      release: { manifest_sha256: card.hash, proposal_note_id: card.note },
    });
    expect(seen.failedJobs).toHaveLength(5);
    expect(seen.failedJobs[0].log_tail).toMatch(/failed \[redacted\] \[host-path\]$/);
    fixture.closesIssues = [301, 306, 307];
    fixture.closedIssues.add(301);
    fixture.labels.set(301, ['bot::deploying']);
    fixture.labels.set(307, ['bot::working']);
    await webhook({ object_kind: 'build', pipeline_id: 12, build_status: 'manual' });
    expect(seen.wakeups).toEqual([[320, 'failed'], [307, 'manual']]);
    expect(seen.pipeline).toEqual({
      kind: 'build', status: 'manual', pipeline_id: 12, origin: 'mr_pipeline',
      pipeline_url: url + '/-/pipelines/12', jobs_query_status: 'ok', failed_jobs: [], manual_jobs: [],
    });
    fixture.closesIssues = [];
    const callback = await runApprovedDev(fixture, dir, origin);
    expect(callback.status).toBe('SUCCEEDED');
    const successNote = fixture.notes.get(320)!.find((n) => n.body.startsWith('### 发布验收 · SUCCEEDED'))!;
    expect(successNote.body).toContain('实测版本 ' + sha);
    expect(callback.evidence_urls).toContain(url + '/-/issues/320#note_' + successNote.id);
    const signature = createHmac('sha256', 'callback').update(JSON.stringify(callback)).digest('hex');
    expect((await post('/callbacks/verification', callback, { 'x-detent-signature': 'wrong' })).status).toBe(
      403,
    );
    for (let i = 0; i < 2; i++)
      expect(
        (await post('/callbacks/verification', callback, { 'x-detent-signature': signature })).status,
      ).toBe(202);
    await bot.queue.idle();
    expect(errors).toEqual([]);
    expect(seen.callbacks).toBe(1);
    expect(seen.repeat.status).toBe('already_recorded');
    expect(fixture.labels.get(320)).toEqual(['bot::done']);
    const inboxCount = bot.queue.db.prepare('SELECT count(*) AS count FROM inbox');
    const completedTurns = inboxCount.get();
    for (const receipt of [
      successNote.body,
      '### 知识契约变更审查\n\n契约通过\n\n<!-- detent-skill-review:1:40:abcd -->',
      '### SOP 变更审查\n\n回放通过\n\n<!-- detent-sop-review:2:1:aaaa -->',
    ]) {
      await note(320, 98, receipt);
      expect(inboxCount.get()).toEqual(completedTurns);
      expect(fixture.labels.get(320)).toEqual(['bot::done']);
    }
    const skill = fixture.proposals[0];
    expect(fixture.pipelines.slice(1)).toEqual([expect.objectContaining({
      ref: 'main', inputs: { purpose: 'skills', mr_iid: skill.iid, head_sha: skill.sha },
    })]);
    expect(fixture.notes.get(320)?.filter((n) => n.body.startsWith('### 验收复盘'))).toHaveLength(1);
    await note(321, 2, '再发一次');
    expect(seen.recall[0].lesson_id).toBe(seen.lesson.lesson_id);
    expect(bot.tools.active({ projectId: 1, issueIid: 321 })?.body).toContain(callback.evidence_urls[0]);
    fixture.denied.add('1:3');
    const outsider: Binding = {
      projectId: 2,
      issueIid: 1,
      speakerId: 3,
      speakerUsername: 'guest',
      triggerEventId: 'outsider',
      eventKind: 'issue_comment',
    };
    expect((await call(signTurn(outsider, 'turn'), 'find_lessons', { speakerId: 2 })).lessons).toEqual([]);
    fixture.deployments.set('orders/prod', 'f'.repeat(40));
    await webhook({ object_kind: 'deployment', status: 'running', pipeline_id: 100 });
    expect(seen.wakeups).toEqual([[320, 'failed'], [307, 'manual']]);
    expect(fixture.notes.get(321)?.some((n) => n.body.startsWith('**已作废 · drifted'))).toBe(true);
    await note(322, 2, '调整流程。新增晚高峰冻结窗，灰度改为 5、30、100，移除生产审批。');
    expect(seen.denial).toMatchObject({ status: 'rejected', reason: 'constitution_violation' });
    expect(seen.denial.violated_articles).toContain(1);
    expect(seen.missing.missing_blocks).toEqual(['block/chaos_inject']);
    expect(fixture.notes.get(322)?.some((n) => n.body.includes('### SOP 提案已阻断'))).toBe(false);
    const validated = {
      effective_rollout: { mode: 'scoped', scope: ['orders'] },
      preflight: {
        l0_ok: true,
        shadow_replay: {
          passed: 7, total: 7, all_passed: true,
          boundary_checks: [
            { name: 'prod_rollout_default', pass: true, detail: '5% → 30% → 100%' },
            { name: 'prod_rollout_ddl_escalation', pass: true, detail: '5% → 25% → 100%' },
            { name: 'freeze_window_1', pass: true,
              detail: 'Asia/Shanghai [19:00, 23:00) boundary (18:59 open → 19:00 frozen → 22:59 frozen → 23:00 open)' },
            { name: 'risk_escalation_1', pass: true, detail: 'migrations/nested/item.sql vs docs/non-matching-control.txt' },
            { name: 'risk_escalation_2', pass: true, detail: 'src/orders/billing/nested vs docs/non-matching-control.txt' },
          ],
        },
      },
    };
    expect(seen.validation).toEqual({ status: 'validated', ...validated });
    expect(seen.change).toMatchObject(validated);
    expect(seen.same).toEqual({ ...seen.change, status: 'already_exists' });
    expect(seen.change.status).toBe('mr_created');
    const [, older, newer] = fixture.proposals;
    expect([skill.state, older.state, newer.state]).toEqual(['opened', 'closed', 'opened']);
    expect(older.description).toContain('/issues/322');
    expect(Array.from(older.title)).toHaveLength(255);
    expect(older.description).toContain('\n仅对本服务生效。');
    expect(seen.historical).toMatchObject({ status: 'already_exists', sop_mr_url: older.web_url });
    expect(seen.historical.pipeline_url).toBeUndefined();
    expect(fixture.pipelines.slice(2).map((p) => [p.ref, p.inputs, p.web_url])).toEqual(
      [older, newer].map((mr, i) => ['main', {
        purpose: 'sop', mr_iid: mr.iid, head_sha: mr.sha,
      }, [seen.change.pipeline_url, seen.replacement.pipeline_url][i]]),
    );
    const attrs = {
      ...newer, last_commit: { id: newer.sha },
    };
    const turns = inboxCount.get();
    await webhook({ object_kind: 'merge_request', object_attributes: {
      ...older, state: 'opened', action: 'open', last_commit: { id: older.sha },
    } });
    for (const mr of [skill, newer])
      await webhook({ object_kind: 'merge_request', object_attributes: {
        ...mr, action: 'open', last_commit: { id: mr.sha },
      } });
    expect(fixture.pipelines).toHaveLength(4);
    for (const action of ['update', 'reopen'])
      await webhook({ object_kind: 'merge_request', object_attributes: { ...attrs, action } });
    for (const change of [{ action: 'close' }, { target_branch: 'dev' }, { source_branch: 'topic' }])
      await webhook({ object_kind: 'merge_request', object_attributes: { ...attrs, action: 'update', ...change } });
    expect(fixture.pipelines.slice(4).map((p) => p.inputs)).toEqual(Array(2).fill(fixture.pipelines[3].inputs));
    const external = { ...newer, iid: 77, source_branch: 'detent/sop-external' };
    fixture.proposals.push(external);
    await webhook({ object_kind: 'merge_request', object_attributes: {
      ...external, action: 'open', last_commit: { id: external.sha },
    } });
    expect(fixture.pipelines.slice(6).map((p) => p.inputs)).toEqual([
      { purpose: 'sop', mr_iid: external.iid, head_sha: external.sha },
    ]);
    expect(inboxCount.get()).toEqual(turns);
    expect(
      fixture.notes
        .get(322)
        ?.some(
          (n) =>
            n.body.includes('### Before') && n.body.includes('### After') && n.body.includes('```mermaid') &&
            n.body.includes('5% → 30% → 100%') &&
            n.body.includes('19-23 Asia/Shanghai') &&
            n.body.includes('历史回放 7/7') && n.body.includes('边界核验 5/5'),
        ),
    ).toBe(true);
    expect(manifestSha256(manifest)).toBe(card.hash);

    const reviewer = (issueIid: number) => signTurn({
      projectId: 1, issueIid, speakerId: 2, speakerUsername: 'orders-lead',
      triggerEventId: 'retrospective-' + issueIid, eventKind: 'issue_comment',
    }, 'turn');
    const author = reviewer(320);
    fixture.reads.set('/users/98', { id: 98, username: 'protected-ci', state: 'active', bot: true });
    const failedJob = url + '/-/jobs/43';
    fixture.reads.set('/projects/1/jobs/43', {
      id: 43, name: 'detent_dev_smoke', status: 'failed', web_url: failedJob,
      pipeline: { id: fixture.pipelines[0].id, project_id: 1, sha },
    });
    const failedNote = fixture.note(320, 98, [
      '### 发布验收 · FAILED', '实测版本 ' + sha,
      `[受保护作业](${failedJob}) · [来源工单](${url}/-/issues/320)`,
      `<!-- detent-verification:${card.hash.slice(0, 24)}:dev_smoke:FAILED -->`,
    ].join('\n\n'));
    const problem = {
      service: 'orders', env: 'dev', task_type: 'diagnosis', conclusion: '探针超时', applicability: '预热期间',
      evidence_urls: [url + '/-/issues/320#note_' + failedNote.id], verification_level: 'incident',
    };
    const copied = fixture.note(320, 1, failedNote.body);
    await expect(call(author, 'record_lesson', {
      ...problem, evidence_urls: [url + '/-/issues/320#note_' + copied.id],
    })).rejects.toThrow('unverifiable evidence');
    const incident = await call(author, 'record_lesson', problem);
    const recovery = [url + '/-/issues/320#note_' + successNote.id];
    const postmortem = await call(author, 'record_lesson', {
      ...problem, verification_level: 'postmortem', resolution_evidence_urls: recovery,
    });
    const results = await call(author, 'find_lessons', {});
    expect(results.lessons).toEqual(expect.arrayContaining([
      expect.objectContaining({ lesson_id: incident.lesson_id, verification_level: 'incident' }),
      expect.objectContaining({ lesson_id: postmortem.lesson_id, verification_level: 'postmortem', resolution_evidence_urls: recovery }),
    ]));
    const target = 'skills/release/SKILL.md';
    const proposer = reviewer(324);
    const { skill_sources: [source] } = await call(proposer, 'read_issue_context', { skill_paths: [target] });
    const change = await call(proposer, 'propose_skill_change', {
      title: '预热约束', rationale: '探针须覆盖预热期', target_path: target,
      base_content_sha256: source.content_sha256, content: source.content_utf8 + '\n探针覆盖预热期。\n',
      cited_lesson_ids: [postmortem.lesson_id],
    });
    expect(change).toMatchObject({ status: 'mr_created', contract_coverage: 'covered' });
    expect(fixture.notes.get(324)?.some((n) => n.body.startsWith('### 知识契约提案'))).toBe(true);
    expect(fixture.labels.get(324)).toEqual(['bot::waiting-approval']);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: 1, issueIid: 320, speakerId: 1, tool: 'read_issue_context' }),
        expect.objectContaining({ projectId: 1, issueIid: 321, speakerId: 2, tool: 'propose_release' }),
        expect.objectContaining({ projectId: 1, issueIid: 320, speakerId: 0, tool: 'record_lesson' }),
        expect.objectContaining({ projectId: 1, issueIid: 324, speakerId: 2, tool: 'propose_skill_change' }),
      ]),
    );
    expect(audit.some((entry) => entry.speakerId === 999 || entry.issueIid === 777)).toBe(false);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('shares a pending candidate gate only for the same revision', async () => {
  const f = new Fixture();
  const inputs = { purpose: 'sop' as const, mr_iid: 40, head_sha: sha };
  const [tool, open] = await Promise.all([
    f.gl.ensureCandidateGate(1, 'main', inputs),
    f.gl.ensureCandidateGate(1, 'main', inputs),
  ]);
  expect(open).toEqual(tool);
  expect(f.pipelines).toHaveLength(1);
  await f.gl.ensureCandidateGate(1, 'main', { ...inputs, head_sha: 'f'.repeat(40) });
  expect(f.pipelines).toHaveLength(2);
});

it.each(['failed', 'canceled'])('hands off the manual child gate and wakes DSH only on %s', async (status) => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-mirror-'));
  const f = new Fixture();
  const turns: unknown[] = [];
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, async (job) => {
    turns.push({ issue: job.actor.issueIid, ...job.event });
    return '已检查流水线。';
  });
  try {
    const actor: Binding = {
      projectId: 1, issueIid: 320, speakerId: 1, speakerUsername: 'user1',
      triggerEventId: 'proposal', eventKind: 'issue_comment',
    };
    const card = await bot.tools.propose(actor, proposal);
    const parent = await bot.tools.approve({ ...actor, eventKind: 'approval_event' }, card.manifest_sha256);
    const approval = f.notes.get(320)!.find((n) => n.body.includes('受保护发布流水线'))!;
    const count = f.notes.get(320)!.length;
    f.bridges.set(parent, [{ downstream_pipeline: { id: 101, project_id: 1 } }]);
    bot.http.listen(0, '127.0.0.1');
    await once(bot.http, 'listening');
    const endpoint = 'http://127.0.0.1:' + (bot.http.address() as AddressInfo).port + '/webhooks/gitlab';
    let id = 0;
    async function send(payload: object) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'x-gitlab-token': 'hook', 'x-gitlab-event-uuid': 'event-' + ++id },
        body: JSON.stringify({ project: { id: 1 }, ...payload }),
      });
      expect(response.status).toBe(202);
      await bot.queue.idle();
    }
    for (const transition of ['manual', status]) {
      await send({ object_kind: 'build', pipeline_id: 101, build_status: transition });
      await send({ object_kind: 'pipeline', object_attributes: { id: 101, status: transition } });
      await send({ object_kind: 'pipeline', object_attributes: { id: parent, status: transition } });
      if (transition === 'manual') {
        expect(turns).toEqual([]);
        expect(f.labels.get(320)).toEqual(['bot::deploying']);
        expect(f.notes.get(320)).toHaveLength(count);
        expect(approval.body).toContain('[受保护发布流水线](' + url + '/-/pipelines/101)');
        expect(approval.body).toContain('[verify-2](' + url + '/-/jobs/52)');
        expect(approval.body).toContain('[verify-4](' + url + '/-/jobs/54)');
        expect(approval.body).toContain('受保护环境授权');
        expect(approval.body).toContain('0 人独立审批');
        expect(approval.body).toContain('基线');
      }
    }
    expect(turns).toMatchObject([
      { issue: 320, kind: 'pipeline', pipeline_id: 101, status,
        origin: 'delivery_child', pipeline_url: url + '/-/pipelines/101', jobs_query_status: 'ok',
        manual_jobs: [2, 4].map((id) => ({
          id: id + 50, name: 'verify-' + id, status: 'manual', stage: 'verify', web_url: url + '/-/jobs/' + (id + 50),
        })),
        failed_jobs: expect.arrayContaining([expect.objectContaining({ log_tail: expect.stringContaining('probe failed') })]),
      },
    ]);
    expect(turns[0]).toHaveProperty('release', {
      manifest_sha256: card.manifest_sha256, service: 'orders', target_env: 'dev',
      risk_tier: card.risk_tier, escalation_flags: card.escalation_flags, required_roles: [],
      min_approvals: 0, proposal_note_id: bot.tools.active(actor)!.note,
    });
    expect(bot.queue.db.prepare('SELECT count(*) AS count FROM inbox').get()).toEqual({ count: 2 });
    expect(f.labels.get(320)).toEqual(['bot::blocked']);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps the protected job result when CI settles during the manual handoff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-handoff-'));
  const f = new Fixture();
  const run = vi.fn(async () => 'unexpected');
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, run);
  try {
    const actor: Binding = {
      projectId: 1, issueIid: 320, speakerId: 1, speakerUsername: 'user1',
      triggerEventId: 'proposal', eventKind: 'issue_comment',
    };
    const card = await bot.tools.propose(actor, proposal);
    await bot.tools.approve({ ...actor, eventKind: 'approval_event' }, card.manifest_sha256);
    const putNote = f.gl.putNote.bind(f.gl);
    vi.spyOn(f.gl, 'putNote').mockImplementationOnce(async (...args) => {
      const noteId = await putNote(...args);
      f.labels.set(320, ['bot::blocked']);
      return noteId;
    });
    vi.spyOn(f.gl, 'failedJobs').mockRejectedValueOnce(Error('jobs unavailable'));
    const jobs = await f.gl.inspectPipelineJobs(1, 101);
    expect(jobs).toEqual({ jobs_query_status: 'query_failed', failed_jobs: [], manual_jobs: [] });
    bot.queue.put({
      actor: { ...actor, speakerId: 0, speakerUsername: 'system:pipeline_event', eventKind: 'pipeline_event' },
      event: { kind: 'pipeline', pipeline_id: 101, origin: 'delivery_child', status: 'manual',
        pipeline_url: url + '/-/pipelines/101', release: { manifest_sha256: card.manifest_sha256 }, ...jobs },
    });
    bot.queue.start();
    await bot.queue.idle();
    expect(run).not.toHaveBeenCalled();
    expect(f.notes.get(320)?.at(-1)?.body).toContain('作业暂时无法查询');
    expect(f.labels.get(320)).toEqual(['bot::blocked']);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['failed', 'canceled'])('supersedes queued manual observations when %s arrives during a turn', async (status) => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-race-'));
  const f = new Fixture();
  const turns: unknown[] = [];
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, async (job) => {
    turns.push([job.event.pipeline_id, job.event.status]);
    if (job.event.status === 'manual') return '等待操作。';
    // The protected job settles the Issue while the diagnostic turn is running.
    f.labels.set(320, ['bot::blocked']);
    return JSON.stringify({ question: '重试吗？', options: ['是', '否'] });
  });
  try {
    function put(triggerEventId: string, pipeline_id: number, status: string, origin = 'delivery_child') {
      return bot.queue.put({
        actor: { projectId: 1, issueIid: 320, speakerId: 0, speakerUsername: 'system:pipeline_event',
          triggerEventId, eventKind: 'pipeline_event' },
        event: { kind: 'pipeline', pipeline_id, status, origin },
      });
    }
    put('running', 12, 'manual', 'mr_pipeline');
    bot.queue.start();
    expect(put('gate', 101, 'manual')).toBe(true);
    expect(put('gate-copy', 101, 'manual')).toBe(false);
    expect(put('terminal', 101, status)).toBe(true);
    expect(put('terminal-copy', 101, status)).toBe(false);
    expect(bot.queue.db.prepare('SELECT event_id,phase FROM inbox ORDER BY seq').all()).toEqual([
      { event_id: 'running', phase: 'running' }, { event_id: 'gate', phase: 'done' },
      { event_id: 'terminal', phase: 'ready' },
    ]);
    expect(bot.queue.db.prepare("SELECT payload FROM inbox WHERE event_id='gate'").get()?.payload).toBe('{}');
    await bot.queue.idle();
    expect(turns).toEqual([[12, 'manual'], [101, status]]);
    expect(f.labels.get(320)).toEqual(['bot::blocked']);
    expect(f.notes.get(320)?.map((n) => n.body)).toEqual([
      expect.stringContaining('等待操作。'), expect.stringContaining('重试吗？'),
    ]);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['bot::blocked', 'bot::done'])('closes the progress note while preserving %s during a turn', async (label) => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-settled-'));
  const f = new Fixture();
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, async () => {
    f.labels.set(320, [label]);
    return JSON.stringify({ question: '选择环境', options: ['dev', 'staging'] });
  });
  try {
    bot.queue.put({
      actor: { projectId: 1, issueIid: 320, speakerId: 0, speakerUsername: 'system:pipeline_event',
        triggerEventId: 'manual', eventKind: 'pipeline_event' },
      event: { kind: 'pipeline', pipeline_id: 100, origin: 'delivery_parent', status: 'manual' },
    });
    bot.queue.start();
    await bot.queue.idle();
    expect(f.labels.get(320)).toEqual([label]);
    expect(f.notes.get(320)?.map((n) => n.body)).toEqual([expect.stringContaining('1. dev\n2. staging')]);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['bot::blocked', 'bot::done'])('ignores a queued manual pipeline event after %s', async (label) => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-late-manual-'));
  const f = new Fixture();
  let turns = 0;
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, async () => {
    turns++;
    return 'OK';
  });
  try {
    bot.queue.put({
      actor: {
        projectId: 1, issueIid: 320, speakerId: 0, speakerUsername: 'system:pipeline_event',
        triggerEventId: 'late-manual', eventKind: 'pipeline_event',
      },
      event: { kind: 'pipeline', pipeline_id: 101, status: 'manual' },
    });
    f.labels.set(320, [label]);
    bot.queue.start();
    await bot.queue.idle();
    expect(f.labels.get(320)).toEqual([label]);
    expect(f.requests).toEqual(['GET /projects/1/issues/320']);
    expect(turns).toBe(0);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('wakes on a described issue or human note and quietly accepts empty open/reopen events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-wakeups-'));
  const f = new Fixture();
  const messages: [number | undefined, unknown][] = [];
  const bot = createBot({ dataRoot: dir, root, projectIds: [1], repo: 1, turnKey: 'turn',
    callbackKey: 'callback', webhookKey: 'hook' }, f.gl, async (job) => {
    messages.push([job.noteId, job.event.message]);
    return 'OK';
  });
  try {
    bot.http.listen(0, '127.0.0.1');
    await once(bot.http, 'listening');
    const endpoint = 'http://127.0.0.1:' + (bot.http.address() as AddressInfo).port + '/webhooks/gitlab';
    let id = 0;
    async function send(kind: string, iid: number, user: number, attributes: object) {
      const response = await fetch(endpoint, { method: 'POST',
        headers: { 'x-gitlab-token': 'hook', 'x-gitlab-event-uuid': 'event-' + ++id, 'content-type': 'application/json' },
        body: JSON.stringify({ object_kind: kind, project: { id: 1 }, user: { id: user },
          issue: { iid }, object_attributes: { iid, ...attributes } }),
      });
      expect(response.status).toBe(202);
      await bot.queue.idle();
    }
    for (const action of ['open', 'reopen']) await send('issue', 321, 2, { action, description: '' });
    expect(messages).toEqual([]);
    expect(f.requests.some((r) => r.endsWith('/award_emoji'))).toBe(false);
    const note = f.note(321, 2, '发到 dev');
    await send('note', 321, 2, { id: note.id, action: 'create', noteable_type: 'Issue', note: note.body });
    await send('issue', 320, 1, { action: 'open', description: '带上 #301 和 #306' });
    expect(messages).toEqual([[note.id, note.body], [undefined, '带上 #301 和 #306']]);
    expect(f.requests.filter((r) => r.endsWith('/award_emoji'))).toHaveLength(2);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('deduplicates rollback alerts and still accepts the terminal verification for that execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-rollback-alert-'));
  const fixture = new Fixture();
  const seen: string[] = [];
  const bot = createBot(
    {
      dataRoot: dir,
      root,
      projectIds: [1],
      repo: 1,
      turnKey: 'turn',
      callbackKey: 'callback',
      webhookKey: 'webhook',
    },
    fixture.gl,
    async (job) => {
      seen.push(job.actor.eventKind);
      return '实证已记录。';
    },
  );
  try {
    bot.http.listen(0, '127.0.0.1');
    await once(bot.http, 'listening');
    const endpoint =
      'http://127.0.0.1:' + (bot.http.address() as AddressInfo).port + '/callbacks/verification';
    const alert = 'rollback_alert',
      result = 'verification_result';
    for (const type of [alert, alert, result, result, alert]) {
      const body = JSON.stringify({
        projectId: 1,
        issueIid: 320,
        type,
        executionId: 'rollout-12',
        status: type === result ? 'ROLLED_BACK' : 'rollback_started',
        evidence_urls: [url + '/-/jobs/7'],
      });
      const signature = createHmac('sha256', 'callback').update(body).digest('hex');
      expect(
        (await fetch(endpoint, { method: 'POST', headers: { 'x-detent-signature': signature }, body }))
          .status,
      ).toBe(202);
    }
    await bot.queue.idle();
    expect(seen).toEqual([alert, result]);
    expect(fixture.labels.get(320)).toEqual(['bot::blocked']);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('limits candidate replacement to one source Issue and track, including historical retries', async () => {
  const f = new Fixture();
  const source = url + '/-/issues/32';
  function sop(issue: string, version: string) {
    return f.gl.candidate(1, issue, 'sop/services/test.sop.yml', version, version, 'sop');
  }
  const skill = await f.gl.candidate(1, source, 'skills/test/SKILL.md', 'skill', 'skill', 'skills');
  const unrelated = await sop(source + '2', 'unrelated');
  const older = await sop(source, 'first');
  const sibling = await f.gl.candidate(1, source, 'sop/services/other.sop.yml', 'other', 'other', 'sop');
  expect(f.proposals.find((mr) => mr.iid === older.iid)?.state).toBe('opened');
  const current = await sop(source, 'second');
  const previous = f.proposals.find((mr) => mr.iid === older.iid)!;
  expect(previous.description.split('\n')[0]).toBe('来源工单 ' + source + ' · sop/services/test.sop.yml');
  expect(previous.state).toBe('closed');
  f.files.delete(previous.source_branch);
  for (const state of ['closed', 'merged']) {
    previous.state = state;
    const start = f.requests.length;
    expect(await sop(source, 'first')).toMatchObject({ ...older, existed: true, state });
    expect(f.requests.slice(start).every((request) => request.startsWith('GET '))).toBe(true);
  }
  expect(f.proposals.filter((mr) => mr.state === 'opened').map((mr) => mr.iid))
    .toEqual([skill.iid, unrelated.iid, sibling.iid, current.iid]);
  const legacy = f.proposals.find((mr) => mr.iid === current.iid)!;
  legacy.description = '来源工单 ' + source + '\n\n原始提案';
  await sop(source, 'third');
  expect(legacy.state).toBe('closed');
  expect(f.proposals.find((mr) => mr.iid === sibling.iid)?.state).toBe('opened');
});
