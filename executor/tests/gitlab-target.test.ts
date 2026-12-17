import { socketFree } from './offline.ts';
import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitlabMergeRequestTarget, type Dispatch, type Target } from '../index.ts';
import { plan } from '../connectors/registry.ts';
import { snapshot } from '../connectors/target.ts';
import { digest } from '../seal.ts';
import { gitlab, policy } from './hub-fixture.ts';

socketFree();

async function request(target: Target, epoch = 1, body = 'sample'): Promise<Dispatch> {
  const live = await target.read();
  const { target: name, resourceScope, operation } = policy;
  const { payload, units } = plan(policy, { base: live.version, files: { 'observe/x.yml': body } }, live);
  return { target: name, resourceScope, operation, payload, units, authorizedAt: Date.now(), fencingEpoch: epoch,
    protectionEpoch: 0, expiresAt: new Date(Date.now() + 60000).toISOString(), expectedVersion: live.version,
    baselineDigest: snapshot(live), effectId: digest([resourceScope, name, operation, live.version, digest(payload)]) };
}

it.each(['early', 'during', 'hold', 'tamper'])('persists zero-effect proof across restart on %s', async mode => {
  const f = await gitlab('scope');
  const t = gitlabMergeRequestTarget(f.options);
  const r = await request(t);
  if (mode === 'early') f.state.base = 'b'.repeat(40);
  if (mode === 'during') f.state.drift = true;
  if (mode === 'hold') {
    f.state.held = true;
    await expect(t.read()).rejects.toThrow('PROTECTION_HELD');
  }
  if (mode === 'tamper') Object.assign(r.payload!, { force: true });
  await t.send(r);
  const reboot = gitlabMergeRequestTarget(f.options);
  expect(await reboot.lookup(r.effectId)).toEqual({ effectId: r.effectId, requestDigest: digest(r), result: 'stale', applied: 0 });
  f.state.base = f.sha;
  f.state.held = false;
  await reboot.send(r);
  expect(f.git('branch', '--list', 'detent/*')).toBe('');
  expect(f.calls.some(c => c.startsWith('POST'))).toBe(false);
  expect(f.mr).toHaveLength(0);
});

it('serializes sends and persists a monotonic signed fence independently of visible MRs', async () => {
  const f = await gitlab('epoch');
  const t = gitlabMergeRequestTarget(f.options);
  const r = await request(t, 5);
  const old = await request(t, 4, 'stale');
  await Promise.all([t.send(r), gitlabMergeRequestTarget(f.options).send(r)]);
  expect(f.state).toMatchObject({ commits: 1, writes: 1, wrongAuth: 0 });
  expect(await t.healthy(r.effectId, Date.now() + 60000)).toBe(false);
  expect(await t.healthy(r.effectId)).toBe(true);
  f.mr.length = 0;
  expect(await t.healthy(r.effectId)).toBe(false);
  const restart = gitlabMergeRequestTarget(f.options);
  await restart.send(old);
  expect(await restart.lookup(old.effectId)).toMatchObject({ result: 'stale', applied: 0 });
  const file = join(f.options.stateDir, digest(policy.resourceScope) + '.fence');
  expect(readFileSync(file, 'utf8').endsWith('\n5')).toBe(true);
  chmodSync(file, 0o600);
  writeFileSync(file, 'invalid');
  await expect(restart.send(await request(t, 6, 'next'))).rejects.toThrow('SEAL_MISMATCH');
  expect(f.state.commits).toBe(1);
});

it('recovers only the MR for a proven commit and never writes from lookup, including after merge', async () => {
  const f = await gitlab('lost response');
  const target = gitlabMergeRequestTarget(f.options);
  const r = await request(target);
  f.state.drop = true;
  await expect(target.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  expect(f.state).toMatchObject({ commits: 1, writes: 0 });
  const restart = gitlabMergeRequestTarget(f.options);
  const start = f.calls.length;
  expect(await restart.lookup(r.effectId)).toBeUndefined();
  expect(f.calls.slice(start).every(c => c.startsWith('GET'))).toBe(true);
  await restart.send(r);
  await restart.send(r);
  expect(f.state).toMatchObject({ commits: 1, writes: 1, wrongAuth: 0 });
  expect(await restart.lookup(r.effectId)).toEqual({ applied: 1, result: 'applied', effectId: r.effectId, requestDigest: digest(r) });
  f.merge();
  expect(await restart.lookup(r.effectId)).toMatchObject({ applied: 1 });
  expect(await restart.healthy(r.effectId)).toBe(true);
  const contents = readdirSync(f.options.stateDir).map(file => readFileSync(join(f.options.stateDir, file), 'utf8'));
  const wire = JSON.stringify([contents, f.mr, f.actions, await restart.lookup(r.effectId)]);
  for (const secret of f.secrets) expect(wire).not.toContain(secret);
});

it('refuses a substituted branch after uncertain commit and protects target credentials and URLs', async () => {
  const f = await gitlab('conflict');
  const t = gitlabMergeRequestTarget(f.options);
  const r = await request(t);
  f.state.drop = true;
  await expect(t.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  f.git('branch', '-f', (r.payload as { createBranch: string }).createBranch, f.sha);
  await expect(t.send(r)).rejects.toThrow('BRANCH_CONFLICT');
  expect(f.mr).toHaveLength(0);
  for (const patch of [{ baseUrl: 'http://external.example' }, { projectId: 0 }, { signingKey: 'short' },
    { writeToken: f.options.readToken }, { baseUrl: 'https://user:pw@host' }, { baseUrl: 'https://host?x' }])
    expect(() => gitlabMergeRequestTarget({ ...f.options, ...patch })).toThrow();
  const unsafe = gitlabMergeRequestTarget({ ...f.options, fetch: async () => { throw Error(f.options.readToken); } });
  await expect(unsafe.read()).rejects.toThrow('GITLAB_READ_FAILED');
});

it('confirms both trailers, sorts the action list and pins updates to the frozen parent', async () => {
  const f = await gitlab('updates');
  const expanded = { ...policy, action: { kind: 'git' as const, base: 'main', paths: ['observe/', 'README.md'] } };
  const target = gitlabMergeRequestTarget({ ...f.options, policy: expanded });
  const live = await target.read();
  const r = await request(target);
  const { payload } = plan(expanded, { base: f.sha, files: { 'observe/x.yml': 'http: []', 'README.md': 'revised' } }, live);
  const effectId = digest([r.resourceScope, r.target, r.operation, f.sha, digest(payload)]);
  const change = { ...r, payload, effectId };
  await target.send(change);
  expect(f.actions.map(a => [a.action, a.file_path])).toEqual([['update', 'README.md'], ['create', 'observe/x.yml']]);
  expect(f.git('rev-parse', f.mr[0].source_branch + '^')).toBe(f.sha);
  expect(f.git('rev-parse', 'main')).toBe(f.sha);
  f.mr[0].description = f.mr[0].description.replace(digest(change), 'b'.repeat(64));
  expect(await target.healthy(effectId)).toBe(false);
  await expect(target.lookup(effectId)).rejects.toThrow('MR_CONFLICT');
});
