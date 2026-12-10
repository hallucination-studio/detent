import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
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
  image_digest: digest,
  linked_issues: ['#301', '#306'],
  pre_env_evidence: [],
  analysis_summary: '核对就绪探针',
  checks: ['readiness'],
  rollback_plan: '恢复已锁定版本',
};
it('delivers #320, cites its verified retrospective in #321, and reviews both requests in #322', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'detent-mvp-'));
  const fixture = new Fixture();
  const seen: Record<string, any> = {};
  const errors: string[] = [];
  const audit: ToolAudit[] = [];
  let origin = '';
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
          seen.context = await call(t, 'read_issue_context', {
            speakerId: 999,
            projectId: 999,
            issueIid: 777,
          });
          seen.p320 = await call(t, 'propose_release', { ...proposal, speakerId: 99, admin: true });
          seen.duplicate = await call(t, 'propose_release', proposal);
        } else if (a.issueIid === 321) {
          const { lessons } = await call(t, 'find_lessons', { service: 'orders', query: '连接池' });
          seen.recall = lessons;
          seen.p321 = await call(t, 'propose_release', {
            ...proposal,
            cited_lesson_ids: [lessons[0].lesson_id],
          });
        } else if (a.issueIid === 322) {
          const file = 'sop/services/orders.sop.yml';
          const candidate = parse(await readFile(join(root, file), 'utf8'));
          const base = parse(await readFile(join(root, candidate.extends), 'utf8'));
          const stages = structuredClone(base.stages);
          const canary = stages.find((s: { env: string }) => s.env === 'prod');
          canary.with.steps = [5, 30, 100];
          candidate.freeze_windows = [
            { cron: '0 19-23 * * *', tz: 'Asia/Shanghai', allow_break_glass: false },
          ];
          const input = {
            target_sop_path: file,
            rationale: '晚高峰冻结，灰度调整至 5%、30%、100%',
            rollout_mode: 'scoped',
          };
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
          expect(fixture.proposals).toHaveLength(0);
          seen.change = await call(t, 'propose_sop_change', {
            ...input,
            yaml_content: stringify({ ...candidate, stages }),
          });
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
    await note(320, 1, '把 orders 发到 dev，带上 #301 和 #306');
    expect(seen.context.issue.url).toBe(url + '/-/issues/320');
    expect(
      seen.context.linked_items
        .filter((x: { kind: string }) => x.kind === 'mr')
        .map((x: { image_digest: string }) => x.image_digest),
    ).toEqual([digest, digest]);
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
    const callback = await runApprovedDev(fixture, dir, origin);
    expect(callback.status).toBe('SUCCEEDED');
    expect(fixture.notes.get(320)?.some((n) => n.body.includes('实测版本') && n.body.includes(sha))).toBe(
      true,
    );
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
    fixture.baseline = 'f'.repeat(40);
    await bot.tools.refreshAll(1);
    expect(fixture.notes.get(321)?.some((n) => n.body.startsWith('**已作废 · drifted'))).toBe(true);
    await note(322, 2, '调整流程。新增晚高峰冻结窗，灰度改为 5、30、100，移除生产审批。');
    expect(seen.denial.reason).toBe('constitution_violation');
    expect(seen.denial.violated_articles).toContain(1);
    expect(seen.missing.missing_blocks).toEqual(['block/chaos_inject']);
    expect(seen.change.status).toBe('mr_created');
    expect(fixture.proposals[0].description).toContain('/issues/322');
    expect(
      fixture.notes
        .get(322)
        ?.some(
          (n) =>
            n.body.includes('mermaid') &&
            n.body.includes('5% → 30% → 100%') &&
            n.body.includes('19-23 Asia/Shanghai') &&
            n.body.includes('历史回放'),
        ),
    ).toBe(true);
    expect(manifestSha256(manifest)).toBe(card.hash);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: 1, issueIid: 320, speakerId: 1, tool: 'read_issue_context' }),
        expect.objectContaining({ projectId: 1, issueIid: 321, speakerId: 2, tool: 'propose_release' }),
        expect.objectContaining({ projectId: 1, issueIid: 320, speakerId: 0, tool: 'record_lesson' }),
      ]),
    );
    expect(audit.some((entry) => entry.speakerId === 999 || entry.issueIid === 777)).toBe(false);
  } finally {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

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
