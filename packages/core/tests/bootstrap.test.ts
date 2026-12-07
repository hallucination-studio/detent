import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap, mergeTemplate } from '../../../scripts/bootstrap.js';
import { expect, it, vi } from 'vitest';
import { liveGitLab } from '../../../scripts/e2e/live-gitlab.js';
import { Driver } from '../../../scripts/e2e/blackbox/driver.js';
import type { Context } from '../../../scripts/e2e/blackbox/types.js';
import { DETENT_WEBHOOK_EVENTS } from '../src/gitlab/webhook.js';

const publicUrl = 'https://detent.example.com';
const url = publicUrl + '/webhooks/gitlab';
it('combines independent documentation additions and stops on overlapping configuration changes', async () => {
  const encoded = (text: string) => Buffer.from(text).toString('base64');
  const base = 'Original\n';
  expect(await mergeTemplate('guide.md', encoded(base + 'Local\n'), encoded(base), encoded(base + 'Vendor\n')))
    .toBe(encoded(base + 'Vendor\nLocal\n'));
  await expect(mergeTemplate('capabilities.json', encoded('{"a":2}'), encoded('{"a":1}'), encoded('{"a":3}')))
    .rejects.toThrow('Cannot safely combine');
});

it.each(['existing', 'fresh', 'empty', 'denied', 'missing'])('seeds the Hub and configures both webhook matrices (%s)', async installation => {
  const fresh = ['fresh', 'denied', 'missing'].includes(installation);
  const initialized = fresh || installation === 'empty';
  const head = 'a'.repeat(40);
  const dir = await mkdtemp(path.join(tmpdir(), 'detent-bootstrap-'));
  await writeFile(path.join(dir, 'AGENT.md'), 'team rules');
  if (initialized) await writeFile(path.join(dir, 'README.md'), 'hub readme');
  let attempts = 0;
  let readmeReads = 0;
  const probes: string[] = [];
  let seeded = '';
  const hooks = new Map<string, object>();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const endpoint = new URL(input).pathname.replace('/api/v4', '');
    if (endpoint === '/projects/apps%2Fhub') return new Response(null, { status: 404 });
    if (endpoint === '/namespaces/apps') return Response.json({ id: 7 });
    if (endpoint === '/projects' && init.method === 'POST')
      return Response.json({ id: 1, path_with_namespace: 'apps/hub', default_branch: 'main' });
    if (endpoint.endsWith('/repository/files/README.md') && init.method === 'POST') return Response.json({});
    if (endpoint.endsWith('/repository/files/README.md') && init.method === 'GET') {
      expect(new URL(input).searchParams.get('ref')).toBe(head);
      expect((init.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('example');
      if (installation === 'denied') return new Response(null, { status: 403 });
      if (installation === 'missing') {
        vi.spyOn(Date, 'now').mockReturnValueOnce(Date.now() + 16000);
        return new Response(null, { status: 404 });
      }
      if (++readmeReads === 1) return new Response(null, { status: 404 });
      return Response.json({ content: Buffer.from('initialized').toString('base64'), last_commit_id: head });
    }
    if (endpoint.includes('/repository/files/') && init.method === 'GET') probes.push(endpoint);
    if (endpoint === '/user') return Response.json({ id: 8, username: 'bot' });
    if (/^\/projects\/[12]$/.test(endpoint)) return Response.json({ id: Number(endpoint.at(-1)),
      path_with_namespace: 'apps/p' + endpoint.at(-1), default_branch: 'main', empty_repo: installation === 'empty' && endpoint === '/projects/1' });
    if (endpoint === '/projects/1/repository/branches/main') return Response.json({ name: 'main', commit: { id: head } });
    if (endpoint === '/projects/1/repository/commits' && init.method === 'GET') return Response.json([]);
    if (endpoint === '/projects/1/members/all/8') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/members' && init.method === 'POST') return Response.json({});
    if (endpoint === '/projects/1/repository/files/.detent-template-baseline.json' ||
        endpoint === '/projects/1/repository/files/AGENT.md') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/repository/files/AGENTS.md') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/repository/commits' && init.method === 'POST') {
      if (++attempts === 1) return new Response(null, { status: 404 });
      const { actions } = JSON.parse(String(init.body));
      expect(actions).toMatchObject([{ action: 'create', file_path: 'AGENTS.md' },
        ...(fresh ? [{ action: 'update', file_path: 'README.md', last_commit_id: head }] : []),
        { action: 'create', file_path: '.detent-template-baseline.json' }]);
      expect(JSON.parse(Buffer.from(actions.at(-1).content, 'base64').toString())).toEqual({ 'AGENTS.md': actions[0].content,
        ...(fresh && { 'README.md': Buffer.from('hub readme').toString('base64') }) });
      seeded = Buffer.from(actions[0].content, 'base64').toString();
      return Response.json({});
    }
    if (endpoint.endsWith('/members/all/8')) return Response.json({ access_level: 50 });
    if (endpoint.endsWith('/hooks') && init.method === 'POST') hooks.set(endpoint, JSON.parse(String(init.body)));
    if (endpoint.endsWith('/hooks') || endpoint.endsWith('/labels')) return Response.json(init.method === 'GET' ? [] : {});
    throw Error('Unexpected bootstrap request ' + endpoint);
  });
  try {
    const install = bootstrap({ GITLAB_BASE_URL: 'https://git.example', DETENT_PUBLIC_URL: publicUrl, GITLAB_TOKEN: 'example', GITLAB_ADMIN_TOKEN: 'admin', DETENT_BOT_USERNAME: 'bot',
      GITLAB_HUB_PROJECT_ID: fresh ? 'apps/hub' : '1', DETENT_TARGET_PROJECTS: '2', DETENT_HUB_TEMPLATE_DIR: dir }, ['--env-out', path.join(dir, '.env')]);
    if (installation === 'denied' || installation === 'missing') {
      await expect(install).rejects.toThrow('GitLab HTTP ' + (installation === 'denied' ? 403 : 404));
      expect(attempts).toBe(0);
      return;
    }
    await install;
    expect(readmeReads).toBe(initialized ? 2 : 0);
    expect(probes.length === 0).toBe(fresh);
    expect(seeded).toBe('team rules');
    expect(attempts).toBe(2);
    expect([...hooks.keys()].sort()).toEqual(['/projects/1/hooks', '/projects/2/hooks']);
    for (const hook of hooks.values()) expect(hook).toMatchObject({ url, ...DETENT_WEBHOOK_EVENTS });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports a failed Hub Issue on the first unsuccessful probe and accepts an expected failure receipt', async () => {
  const gl = { accounts: { bot: 'detent-bot' }, openIssue: async () => 42, getIssue: async () => ({ state: 'opened', labels: ['detent::failed'] }),
    listIssueNotes: async () => [{ id: 1, author: { username: 'detent-bot' }, body: '执行失败：runner disconnected' }] };
  const h = new Driver({ gl, hub: 9, pod: { check() {} }, timeout: 30 } as unknown as Context);
  await h.open('demo', 'demo');
  const probe = vi.fn(async () => false);
  await expect(h.wait('production MR', probe)).rejects.toThrow(/#42.*runner disconnected/s);
  expect(probe).toHaveBeenCalledTimes(1);
  await expect(h.label(42, 'failed')).resolves.toMatchObject({ state: 'opened' });
});

it('answers each live planning question once and waits for a separate approval card', async () => {
  const bot = { username: 'detent-bot' };
  const question = { id: 4, author: bot, body: '### 💬 需要你的确认\n派发节奏？' };
  const plan = { id: 5, author: bot, body: '### 实施方案审批\n| 项目 | 内容 |\n👍 /approve 👎 /reject\n<sub>审批单 plan</sub>' };
  const closed = { ...question, id: 2, body: question.body + '\n💬 **已回答**' };
  const foreign = { ...question, id: 3, author: { username: 'someone' } };
  const gl = { accounts: { bot: bot.username }, getIssue: async () => ({ state: 'opened', labels: ['detent::waiting-approval'] }),
    listIssueNotes: vi.fn().mockResolvedValueOnce([foreign, closed]).mockResolvedValueOnce([question]).mockResolvedValueOnce([question])
      .mockResolvedValue([plan, closed]), postNote: vi.fn(), awardThumbsUp: vi.fn() };
  const h = new Driver({ gl, hub: 9, pod: { check() {} }, timeout: 10000 } as unknown as Context);
  expect(await h.card(1, '实施方案审批', 0, { actor: 'dev', answer: '上一站验收通过后再派下一站。' })).toEqual(plan);
  expect(gl.postNote).toHaveBeenCalledExactlyOnceWith(9, 1, '上一站验收通过后再派下一站。', 'dev');
  expect(gl.awardThumbsUp).not.toHaveBeenCalled();
});

it.each(['clean', 'retained', 'foreign'])('revokes recovered case access before deferring group destruction (%s)', async outcome => {
  const gl = liveGitLab('https://git.example', 'admin');
  const member = { id: 7, username: 'e2e-dev', access_level: 30 };
  const root = { id: 1, username: 'root', access_level: 50 };
  let groupAccess = true, projectAccess = true, scheduled = false, tokenRevoked = false;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input), path = url.pathname.slice('/api/v4'.length);
    const method = init.method;
    if (path === '/groups/' + gl.groupPath) return Response.json({ id: 42 });
    if (path === '/users') return Response.json([member]);
    if (path === '/groups/42/members/7' && method === 'GET') return Response.json(member);
    if (path === '/users/7/personal_access_tokens') return new Response(null, { status: 503 });
    if (path === '/personal_access_tokens') return Response.json([{ id: 18, name: gl.groupPath }, { id: 19, name: 'another-run' }]);
    if (path === '/personal_access_tokens/18' && method === 'DELETE') { tokenRevoked = true; return new Response(null, { status: 204 }); }
    if (path === '/groups/42' && method === 'GET') return Response.json({ id: 42, parent_id: null,
      full_path: outcome === 'foreign' ? 'production' : gl.groupPath });
    if (path === '/groups/42' && method === 'DELETE') { scheduled = true; return new Response(null, { status: 202 }); }
    if (path === '/groups/42/projects') return Response.json([{ id: 80, path_with_namespace: gl.groupPath + '/api' }]);
    if (path === '/groups/42/members' || path === '/groups/42/members/all') return Response.json(groupAccess ? [member, root] : [root]);
    if (path === '/groups/42/members/7' && method === 'DELETE') { groupAccess = false; return new Response(null, { status: 204 }); }
    if (path === '/projects/80/members/all') return Response.json(projectAccess ? [member, root] : [root]);
    if (path === '/projects/80/members/7' && method === 'DELETE') {
      projectAccess = outcome === 'retained';
      return new Response(null, { status: 204 });
    }
    throw Error('Unexpected request ' + method + ' ' + path);
  });
  try {
    // A failed PAT response can conceal a committed token and a partial group setup.
    await expect(gl.ensureUsers()).rejects.toThrow('503');
    if (outcome === 'clean') await gl.close();
    else await expect(gl.close()).rejects.toThrow();
    expect(tokenRevoked).toBe(true);
    expect(scheduled).toBe(outcome !== 'foreign');
    expect(groupAccess).toBe(outcome === 'foreign');
    expect(projectAccess).toBe(outcome !== 'clean');
  } finally { vi.unstubAllGlobals(); }
});

it.each([false, true])('reaps only reserved K3s namespaces in one cleanup (collision=%s)', async collision => {
  const cleanup: Context['cleanup'] = [];
  const h = new Driver({ cleanup } as Context);
  vi.spyOn(h, 'absent').mockImplementation(async ns => { if (collision && ns === 'pre-7') throw Error('already exists'); });
  const host = vi.spyOn(h, 'host').mockResolvedValue('');
  const reserve = h.reserveNamespace('dev-7', 'pre-7', 'prod-7');
  if (collision) await expect(reserve).rejects.toThrow('already exists');
  else await reserve;
  for (const finish of cleanup) await finish();
  expect(host).toHaveBeenCalledExactlyOnceWith('kubectl', 'delete', 'namespace',
    ...(collision ? ['dev-7'] : ['dev-7', 'pre-7', 'prod-7']), '--ignore-not-found', '--timeout=75s');
});

it('runs independent cases while serializing conflicting fixtures through cleanup', async () => {
  const { scheduleCases } = await import('../../../scripts/e2e/blackbox/scheduler.js');
  const active = new Set<string>();
  let peak = 0;
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await scheduleCases(['C3', 'R1', 'C2', 'S3'], 3, new AbortController().signal, async id => {
    expect([...active].some(key => ['C3', 'R1', 'S3'].includes(key)) && id !== 'C2').toBe(false);
    active.add(id);
    peak = Math.max(peak, active.size);
    order.push(id);
    if (id === 'C3') await gate;
    if (id === 'C2') release();
    active.delete(id);
  });
  expect(peak).toBe(2);
  expect(order).toEqual(['C3', 'C2', 'R1', 'S3']);
});

it('stops admitting work after cancellation and separates case namespaces and actor credentials', async () => {
  const { scheduleCases } = await import('../../../scripts/e2e/blackbox/scheduler.js');
  const stop = new AbortController();
  const seen: string[] = [];
  await scheduleCases(['C3', 'R1', 'S3'], 3, stop.signal, async id => { seen.push(id); stop.abort(); });
  expect(seen).toEqual(['C3']);
  const a = liveGitLab('https://git.example', 'admin', 'c4');
  const b = liveGitLab('https://git.example', 'admin', 's1');
  expect(Object.values(a.accounts).every(user => !Object.values(b.accounts).includes(user))).toBe(true);
  expect(new Driver({ caseId: 'C4', hub: 12 } as Context).ns('pre')).toBe('e2e-c4-12-pre');
});
