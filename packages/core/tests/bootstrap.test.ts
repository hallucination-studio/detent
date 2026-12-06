import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap, mergeTemplate } from '../../../scripts/bootstrap.js';
import { expect, it, vi } from 'vitest';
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

it('bootstraps the full event matrix on both the Hub and a separate target', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'detent-bootstrap-'));
  await writeFile(path.join(dir, 'AGENT.md'), 'team rules');
  let attempts = 0;
  let seeded = '';
  const hooks = new Map<string, object>();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const endpoint = new URL(input).pathname.replace('/api/v4', '');
    if (endpoint === '/user') return Response.json({ id: 8, username: 'bot' });
    if (/^\/projects\/[12]$/.test(endpoint)) return Response.json({ id: Number(endpoint.at(-1)),
      path_with_namespace: 'apps/p' + endpoint.at(-1), default_branch: 'main' });
    if (endpoint === '/projects/1/repository/branches/main') return Response.json({ name: 'main' });
    if (endpoint === '/projects/1/members/all/8') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/members' && init.method === 'POST') return Response.json({});
    if (endpoint === '/projects/1/repository/files/.detent-template-baseline.json' ||
        endpoint === '/projects/1/repository/files/AGENT.md') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/repository/files/AGENTS.md') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/repository/commits' && init.method === 'POST') {
      if (++attempts === 1) return new Response(null, { status: 404 });
      const { actions } = JSON.parse(String(init.body));
      expect(actions).toMatchObject([{ action: 'create', file_path: 'AGENTS.md' },
        { action: 'create', file_path: '.detent-template-baseline.json' }]);
      expect(JSON.parse(Buffer.from(actions[1].content, 'base64').toString())).toEqual({ 'AGENTS.md': actions[0].content });
      seeded = Buffer.from(actions[0].content, 'base64').toString();
      return Response.json({});
    }
    if (endpoint.endsWith('/members/all/8')) return Response.json({ access_level: 50 });
    if (endpoint.endsWith('/hooks') && init.method === 'POST') hooks.set(endpoint, JSON.parse(String(init.body)));
    if (endpoint.endsWith('/hooks') || endpoint.endsWith('/labels')) return Response.json(init.method === 'GET' ? [] : {});
    throw Error('Unexpected bootstrap request ' + endpoint);
  });
  try {
    await bootstrap({ GITLAB_BASE_URL: 'https://git.example', DETENT_PUBLIC_URL: publicUrl, GITLAB_TOKEN: 'example', GITLAB_ADMIN_TOKEN: 'admin', DETENT_BOT_USERNAME: 'bot',
      GITLAB_HUB_PROJECT_ID: '1', DETENT_TARGET_PROJECTS: '2', DETENT_HUB_TEMPLATE_DIR: dir }, ['--env-out', path.join(dir, '.env')]);
    expect(seeded).toBe('team rules');
    expect(attempts).toBe(2);
    expect([...hooks.keys()]).toEqual(['/projects/1/hooks', '/projects/2/hooks']);
    for (const hook of hooks.values()) expect(hook).toMatchObject({ url, ...DETENT_WEBHOOK_EVENTS });
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
