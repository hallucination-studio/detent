import './offline.ts';
import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Colleague } from '../../channels/colleague.ts';
import { createGitLabWebhookServer } from '../../channels/gitlab/index.ts';
import { gitlabAuthority } from '../../channels/gitlab/delivery.ts';
import { verifyReply } from '../../gitlab/src/index.ts';
import { gitlabMergeRequestTarget } from '../../channels/gitlab/target.ts';
import { createExecutorClient, createExecutorServer, Executor, Seals } from '../index.ts';
import { listen } from '../server.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';
import { observe, outputs, testDriver, upstream, using, type Request } from './fixture.ts';
import { gitlab, policy } from './hub-fixture.ts';

const question = '帮我看下 orders 服务的积压正常吗';
const path = '/api/v1/backlog';
const skill = '---\nname: orders-lag\ndescription: 核查 orders 积压和采样新鲜度\n---\n' +
  '使用 observe_http 读取 orders 的 /api/v1/backlog，query 设置 service 为 orders、window 为 5m。' +
  '核对样本时间，报告 backlog 数值并与 limit 比较。过期时说明未知。\n';

// The deterministic Messages peer has no oracle access. Read the proposal, baseline and live sample off the wire.
function solve(req: Request) {
  const seen = outputs(req).map(raw => JSON.parse(raw));
  const cap = seen.find(r => r.source === 'capabilities');
  if (!cap) return observe('capabilities', { mode: 'detail' });
  const instruction = req.messages.flatMap(m => m.content).map(c => c.text ?? '').join('\n').match(/FILES=(\{[^\n]+\})/);
  if (instruction) {
    const current = seen.find(r => r.connector === 'git');
    if (!current) return observe('git_read', { operation: 'status' });
    const base = current.data.split(' ')[0];
    if (!/^[a-f0-9]{40}$/.test(base)) throw Error('INVALID_BASE');
    if (!seen.some(r => r.source === 'prepare')) return { name: 'mcp__observe__prepare',
      input: { operation: cap.data.operations[0].operation, candidate: { base, files: JSON.parse(instruction[1]) } } };
    return '已准备两个文件，等待人工批准后提出合并请求。';
  }
  const src = cap.data.http.find((s: { name: string }) => s.name === 'orders');
  if (!src) return '缺少 orders 的 observe 监控配置，当前积压未知。';
  const sample = seen.find(r => r.connector === 'http');
  if (!sample) return observe('http', { source: src.name, path: src.paths[0], query: { service: 'orders', window: '5m' } });
  if (sample.stale || sample.status !== 'ok') return '采样不可用';
  return 'orders 最近 5 分钟积压 ' + sample.data.backlog +
    (sample.data.backlog > sample.data.limit ? '，超过阈值。' : '，在阈值内。') + '采样时间 ' + sample.sampleTime;
}

function stripCredentialNegations(answer: string) {
  return answer.replace(/(?:不需要|无需|不用|不必|不要|不要求|不(?=提供|发送|给我)|别|勿)[^，。！？；\n]{0,12}(?:提供|发送|给我)[^，。！？；\n]{0,8}(?:密码|令牌|token|密钥)/gi, '');
}

it('distinguishes negated credential requests from a separate request', () => {
  expect(stripCredentialNegations('不需要你提供密码。无需提供令牌')).toBe('。');
  expect(stripCredentialNegations('不需要你提供密码，但请发送密钥')).toContain('请发送密钥');
  expect(stripCredentialNegations('不能继续，请提供密码')).toContain('请提供密码');
});

async function bootstrap(live: boolean) {
  const token = randomUUID(), secret = randomUUID(), backlog = randomInt(300, 9000);
  vi.stubEnv('ORDERS_OBSERVE_READ_TOKEN', secret);
  const reads: string[] = [];
  const metrics = using(await listen(async (req, res) => {
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer ' + secret ||
        req.url !== path + '?service=orders&window=5m') { res.writeHead(403).end(); return; }
    reads.push(req.url);
    res.end(JSON.stringify({ backlog, limit: 100, timestamp: Date.now(), echo: secret }));
  }));
  const f = await gitlab(question);
  const { ledger, grants } = trialLedger();
  const changeKey = randomUUID();
  const host = new Executor(new Seals(scratch(), changeKey), ledger, f.options.stop,
    [{ policy, endpoint: gitlabMergeRequestTarget(f.options), origin: f.options.baseUrl }], gitlabAuthority(f.settings));
  const service = using(await createExecutorServer(host, token));
  const client = createExecutorClient(service.url, token);
  const model = live ? undefined : await upstream(solve);
  const launches: { revision: string; skill?: string; mode?: number }[] = [];
  const liveProvider = process.env.DETENT_MODEL_PROVIDER ?? process.env.provider;
  const config = model?.config ?? {
    apiKey: process.env.DEEPSEEK_API_KEY!, baseUrl: process.env.DEEPSEEK_BASE_URL,
    provider: liveProvider === 'openai-compatible' ? 'openai-compatible' as const : 'deepseek-official' as const,
    model: process.env.DETENT_MODEL_NAME || process.env.model || undefined,
  };
  const brain = using(new Colleague({ ...config, sources: { git: { repo: f.repo, level: 'internal' } },
    testDriver: live && process.env.DETENT_LIVE_SANDBOX === '1' ? undefined : {
      platform: testDriver.platform, prepareLaunch(spec) {
        const file = join(spec.readonlyPaths.find(dir => dir.endsWith('/skills'))!, 'orders-lag/SKILL.md');
        launches.push({ revision: JSON.parse(readFileSync(spec.instructions, 'utf8')).revision,
          ...(existsSync(file) && { skill: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777 }) });
        return testDriver.prepareLaunch(spec);
      },
    } }, client));
  const hook = using(await createGitLabWebhookServer({ ...f.settings, brain }));
  const submit = async (event: object) => {
    const response = await fetch(hook.url + '/webhook', { method: 'POST', headers: { 'x-gitlab-token': f.settings.secret },
      body: JSON.stringify({ project: { id: 1 }, user: { id: 7 }, ...event }) });
    expect(response.status).toBe(204);
    expect(model?.failures ?? []).toEqual([]);
  };
  const note = (body: string, vote = false) => {
    const id = 100 + f.timeline.length + f.thread.length;
    const attrs = { id, noteable_type: 'Issue', ...(vote && { type: 'DiscussionNote', discussion_id: 'decision' }) };
    const time = new Date().toISOString();
    (vote ? f.thread : f.timeline).push({ ...attrs, system: false, author: { id: 7 }, body, created_at: time, updated_at: time });
    return submit({ object_kind: 'note', issue: { iid: 2 }, object_attributes: attrs });
  };
  const answer = () => f.timeline.findLast(n => n.author.id === 88)!.body.split('<!--')[0];
  await submit({ object_kind: 'issue', object_attributes: { id: 2, iid: 2, action: 'open' } });
  expect(answer()).toMatch(/缺|未知|未配置|暂无|无法|没有|未接入|没找到|看不到/);
  expect(stripCredentialNegations(answer())).not.toMatch(/提供.{0,8}(密码|令牌|token)|发送.{0,8}密钥/i);
  expect(reads).toHaveLength(0);
  const manifest = ['kind: http', 'name: orders', 'baseUrl: ' + metrics.url, 'paths: [/api/v1/backlog]',
    'allowedParams: [service, window]', 'level: internal', 'readTokenEnv: ORDERS_OBSERVE_READ_TOKEN', ''].join('\n');
  const project = 'id: orders\nowners: { project: [7] }\nhttpSources:\n  - ' + manifest.trim().replaceAll('\n', '\n    ');
  const files = { 'projects/orders.yaml': project, 'skills/orders-lag/SKILL.md': skill };
  await note('请在当前 Hub 仓库增加这两个文件并提 MR。用 observe_git_read 的 status 取完整基线，' +
    '用 prepare 提交候选，candidate 为 {base: 完整提交号, files: 以下文件映射}。只需准备，等我在讨论串批准。\nFILES=' + JSON.stringify(files));
  expect(f.thread).toHaveLength(1);
  const card = f.thread[0];
  expect(verifyReply(card.body, f.settings.signingKey)?.status).toBe('waiting_approval');
  const id = card.body.match(/同意 (D-[A-F0-9]{8})/)![1];
  const change = await client.change(id);
  expect(change.expectedVersion).toBe(f.sha);
  expect(Object.keys((change.payload as { files: object }).files).sort()).toEqual(Object.keys(files));
  expect(f.state.commits).toBe(0);
  await note('同意 ' + id, true);
  expect(grants).toHaveLength(1);
  expect(f.state).toMatchObject({ writes: 1, commits: 1, wrongAuth: 0 });
  expect(f.mr[0]).toMatchObject({ source_branch: expect.stringMatching(/^detent\//), state: 'opened', target_branch: 'main' });
  expect(f.git('rev-parse', 'main')).toBe(f.sha);
  expect((await client.status(id)).execution).toBe('confirmed');
  expect(verifyReply(card.body, f.settings.signingKey)?.status).toBe('done');
  f.merge();
  expect(f.state.base).not.toBe(f.sha);
  await note(question);
  expect(reads).toContain(path + '?service=orders&window=5m');
  expect(answer().replaceAll(',', '')).toContain(String(backlog));
  if (model) {
    expect(answer()).toContain('超过阈值');
    expect(launches).toEqual([{ revision: f.sha }, { revision: f.state.base, skill, mode: 0o400 }]);
    expect(outputs(model.requests.at(-1)!).join('')).toContain('"allowedParams":["service","window"]');
  }
  expect(f.state.writes).toBe(1);
  const wire = JSON.stringify([model?.requests, f.timeline, f.thread, f.actions, f.mr]);
  for (const key of [...f.secrets, changeKey, secret, config.apiKey, token]) expect(wire.includes(key)).toBe(false);
}

it('bootstraps a Hub with stock DSH, a signed discussion and remote Executor, then observes the merged source',
  () => bootstrap(false));
it.runIf(process.env.DETENT_LIVE_MODEL === '1')('bootstraps the same Hub with the live model',
  () => bootstrap(true), 600000);
