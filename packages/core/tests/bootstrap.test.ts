import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap } from '../../../scripts/bootstrap.js';
import { expect, it, vi } from 'vitest';
import { DETENT_WEBHOOK_EVENTS } from '../src/gitlab/webhook.js';

const publicUrl = 'https://detent.example.com';
const url = publicUrl + '/webhooks/gitlab';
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
    if (endpoint === '/projects/1/members/all/8') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/members' && init.method === 'POST') return Response.json({});
    if (endpoint === '/projects/1/repository/files/AGENT.md') return new Response(null, { status: 404 });
    if (endpoint === '/projects/1/repository/files/AGENTS.md') {
      if (init.method === 'GET' || ++attempts === 1) return new Response(null, { status: 404 });
      seeded = Buffer.from(JSON.parse(String(init.body)).content, 'base64').toString();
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
