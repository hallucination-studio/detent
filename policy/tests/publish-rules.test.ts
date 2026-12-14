import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import {
  chmodSync, cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { gitEnvironment } from '../mr-gate.js';
import { extractPublishedGaps, notifyRulesPublished, publish } from '../publish-rules.js';
import { loadPolicy } from '../release.js';

const serverOrigin = 'https://gitlab.example';
const a = 'a'.repeat(24), b = 'b'.repeat(24);
const link = serverOrigin + '/team/orders/-/issues/320';
const options = () => {
  const policy = loadPolicy();
  const { targets } = policy.environments.services.orders;
  policy.environments.services = {
    orders: { sources: [{ project: 'team/orders', project_id: 7 }], targets, deny_assets: [] },
    billing: { projects: ['team/billing'], project_ids: [8], targets, deny_assets: [] },
  };
  return { policy, serverOrigin };
};

it('normalizes uppercase hexadecimal IDs in trailers and both Issue URL marker formats', () => {
  expect(extractPublishedGaps([
    'Detent-Gap: 7#319:' + a.toUpperCase(),
    link + ' detent-capability-gap:v1:' + a.toUpperCase(),
    link + ' gap_id=' + b.toUpperCase(),
  ], options())).toEqual([
    { projectId: 7, issueIid: 319, gapId: a },
    { projectId: 7, issueIid: 320, gapId: a },
    { projectId: 7, issueIid: 320, gapId: b },
  ]);
});

it('pairs markers within a single commit and requires a unique same-origin project mapping', () => {
  const config = options();
  const messages = [
    'DeTeNt-GaP: 11#2:' + b, 'Detent-Gap:11#2:' + b, 'Detent-Gap: 11#1:' + a,
    link + '\n<!-- detent-capability-gap:v1:' + b + ' -->', link + ' gap_id: ' + a,
    link.replace('orders', 'billing') + ' gap_id=' + a,
    link.replace('gitlab.example', 'another.example') + ' gap_id=' + 'c'.repeat(24),
    link.replace('320', '321'), 'gap_id=' + b, 'Detent-Gap: 0#1:' + a,
  ];
  expect(extractPublishedGaps(messages, config)).toEqual([
    { projectId: 7, issueIid: 320, gapId: a }, { projectId: 7, issueIid: 320, gapId: b },
    { projectId: 8, issueIid: 320, gapId: a }, { projectId: 11, issueIid: 1, gapId: a },
    { projectId: 11, issueIid: 2, gapId: b },
  ]);
  config.policy.environments.services.orders.sources!.push({ project: 'Team/Orders', project_id: 99 });
  expect(extractPublishedGaps([link + ' gap_id=' + a], config)).toEqual([]);
  const many = extractPublishedGaps(Array.from({ length: 65 }, (_, i) => 'Detent-Gap: 1#' + (65 - i) + ':' + a));
  expect(many).toHaveLength(50);
  expect(many.at(-1)?.issueIid).toBe(50);
});

it('signs only newly published references after the atomic switch and retains a failed notification revision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'detent-publish-'));
  const current = join(dir, 'rules');
  const source = join(dir, 'source');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (const name of ['constitution', 'policy', 'sop', 'skills', 'dsh'])
      cpSync(name, join(source, name), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
      { cwd: source, env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    const tree = git('write-tree');
    const first = git('commit-tree', tree, '-m', 'Detent-Gap: 1#1:' + a);
    const middle = git('commit-tree', tree, '-p', first, '-m', 'Detent-Gap: 7#300:' + a);
    const second = git('commit-tree', tree, '-p', middle, '-m', link + '\ngap_id=' + b);
    const last = git('commit-tree', tree, '-p', second, '-m', 'Detent-Gap: 7#310:' + a);
    const config = { ...options(), callbackUrl: 'https://bot.example/callbacks/verification', callbackSecret: 'test' };
    const revision = () => readFileSync(join(current, '.revision'), 'utf8');
    const snapshots: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async () => {
      snapshots.push(revision());
      return new Response('', { status: snapshots.length === 3 ? 503 : 202 });
    });
    vi.stubGlobal('fetch', fetcher);
    await publish(source, current, first, config);
    expect(lstatSync(join(current, '.revision')).mode & 0o777).toBe(0o444);
    expect(revision()).toBe(first + '\n');
    vi.stubEnv('GIT_DIR', join(dir, 'another-checkout'));
    await publish(source, current, second, config);
    await publish(source, current, second, config);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1];
    expect(String(url)).toBe(config.callbackUrl);
    const raw = JSON.stringify({ type: 'rules_published', revision: second, sources: [
      { projectId: 7, issueIid: 300, gapId: a }, { projectId: 7, issueIid: 320, gapId: b },
    ] });
    expect(init?.body).toBe(raw);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Detent-Signature': createHmac('sha256', config.callbackSecret).update(raw).digest('hex'),
    });
    await publish(source, current, last, config);
    expect(warn).toHaveBeenCalledWith('rules_published_callback_failed');
    expect(snapshots).toEqual([first, second, last].map((sha) => sha + '\n'));
    expect(readlinkSync(current)).toBe(join(dir, '.detent-rules', last));
    expect(revision()).toBe(last + '\n');
    const unknown = 'f'.repeat(40);
    await notifyRulesPublished(source, unknown, second, config);
    expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body)).sources).toEqual([
      { projectId: 7, issueIid: 320, gapId: b },
    ]);
  } finally {
    warn.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
