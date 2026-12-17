import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { buildZipArchive, extractZipArchive, JumpServer, jumpserverV4Target, signJumpServerRequest,
  type JumpServerConfig, type Policy } from '../index.ts';
import { bounds } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { native } from './native-fixture.ts';

const json = (data: unknown) => Response.json(data);
const archive = () => buildZipArchive(new Map([['git-sha/site.yml', Buffer.from('- hosts: all')],
  ['git-sha/roles/site/vars.yml', Buffer.alloc(5000, 65)]]));
const limits = bounds.parse({});
const base: JumpServerConfig = { apiVersion: 'v4', baseUrl: 'https://jms.example', readToken: 'bearer-key',
  orgId: 'org', allowedAssets: ['a', 'b'], blockedAssets: ['b'], allowPrefixes: ['uptime', 'cat /proc/status'] };

it('round-trips stored and deflated entries with limits, root stripping, traversal and checksum checks', () => {
  const zip = archive();
  const unpacked = extractZipArchive(zip, 5012, true);
  expect([...unpacked.keys()]).toEqual(['site.yml', 'roles/site/vars.yml']);
  expect(Buffer.from(unpacked.get('roles/site/vars.yml')!)).toEqual(Buffer.alloc(5000, 65));
  expect(() => extractZipArchive(zip, 4096)).toThrow('ZIP_EXPANSION_LIMIT');
  for (const path of ['../escape', 'dir/../../a', '/etc/file', 'C:/file', 'dir\\a', 'dir\0x'])
    expect(() => buildZipArchive(new Map([[path, Buffer.alloc(1)]]))).toThrow();
  const unsafe = Buffer.from(zip);
  for (let i = unsafe.indexOf('git-sha'); i >= 0; i = unsafe.indexOf('git-sha')) unsafe.write('../path', i);
  expect(() => extractZipArchive(unsafe)).toThrow();
  const broken = Buffer.from(zip);
  broken[broken.indexOf('- hosts')] ^= 1;
  expect(() => extractZipArchive(broken)).toThrow();
});

it('signs exactly request-target, accept, and date, and filters permissioned assets without an allowlist', async () => {
  const path = '/api/v1/perms/users/self/assets/?limit=100', date = 'Fri, 06 Mar 2026 01:02:03 GMT';
  const credentials = { accessKeyId: 'test-key', accessKeySecret: 'test-secret', orgId: 'org' };
  const signature = createHmac('sha256', 'test-secret').update('(request-target): get ' + path +
    '\naccept: application/json\ndate: ' + date).digest('base64');
  expect(signJumpServerRequest({ ...credentials, date, method: 'GET', pathWithQuery: path })).toEqual({
    'X-JMS-ORG': 'org', Date: date, Accept: 'application/json',
    Authorization: 'Signature keyId="test-key",algorithm="hmac-sha256",headers="(request-target) accept date",signature="' + signature + '"',
  });
  const jump = new JumpServer({ ...base, ...credentials, readToken: undefined, allowedAssets: undefined, fetch: async (url, init) => {
    expect(String(url)).toBe(base.baseUrl + path);
    expect(new Headers(init?.headers).get('Authorization')).toContain('Signature keyId="test-key"');
    return json({ results: [{ id: 'a', name: 'app', token: 'secret' }, { id: 'b' }, { id: 'off', is_active: false }] });
  } }, limits);
  expect((await jump.listAssets()).data).toEqual({ assets: [{ id: 'a', name: 'app' }], commands: ['uptime', 'cat [workspace]'] });
});

it('pins KoKo account and host, rejects shell chaining before I/O, and scrubs the connection token', async () => {
  const send = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toContain('/authentication/connection-token/');
    expect(JSON.parse(String(init?.body))).toEqual({ asset: 'a', account: 'ops', protocol: 'ssh', connect_method: 'ssh_client' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer bearer-key');
    return json({ id: 'connection', value: 'never-echo' });
  });
  const sshRunner = vi.fn(async () => ({ exitCode: 0, output: 'ok never-echo' }));
  const jump = new JumpServer({ ...base, fetch: send, sshRunner, kokoHost: 'koko.example', kokoHostKey: 'key' }, limits);
  for (const cmd of ['uptimeX', 'uptime ; id', 'uptime `id`', 'uptime $HOME', 'uptime >file', 'uptime \nwhoami', 'uptime && id'])
    expect((await jump.inspectAsset('a', cmd)).status).toBe('unauthorized');
  expect((await jump.inspectAsset('b', 'uptime')).status).toBe('unauthorized');
  expect(send).not.toHaveBeenCalled();
  expect((await jump.inspectAsset('a', 'uptime -s')).data).toBe('ok [redacted]');
  expect(sshRunner).toHaveBeenCalledWith(expect.objectContaining({ username: 'JMS-connection', password: 'never-echo',
    command: 'uptime -s', host: 'koko.example', hostKey: 'key' }));
});

it('probes through adhoc when explicitly selected even with KoKo configured', async () => {
  let polls = 0;
  const jump = new JumpServer({ ...base, shellTransport: 'adhoc', kokoHost: 'koko.example', fetch: async (url, init) => {
    if (String(url).endsWith('/jobs/')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ type: 'adhoc', module: 'shell', args: 'uptime', is_periodic: false, instant: true });
      return json({ task_id: 'probe' });
    }
    if (String(url).endsWith('/task-detail/probe/')) return json({ status: ++polls === 1 ? 'running' : 'success' });
    if (String(url).endsWith('/result/probe/')) return json({ stdout: 'up 3 days' });
    throw Error('unexpected route');
  } }, limits);
  expect((await jump.inspectAsset('a', 'uptime')).data).toContain('up 3 days');
  expect(polls).toBe(2);
});

const action = { kind: 'jumpserver_v4', mode: 'template_job', channel: 'job_center',
  jobTemplateId: 'job123', account: 'ops', assetIds: ['a'], fields: { slot: ['one', 'two'] } } as const;
type Action = Extract<Policy['action'], { kind: 'jumpserver_v4' }>;
const template: Action = { ...action, assetIds: ['a'], fields: { slot: ['one', 'two'] } };

it('finds a template execution by external key after a lost response and never resends', async () => {
  let key = '', posts = 0, status = 'running';
  const f = native(template, async (url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ job: 'job123', parameters: { slot: 'one' } });
      key = body.parameters.jms_external_key;
      posts++;
      throw Error('connection reset');
    }
    if (String(url).includes('?job=job123&limit=50')) return json({ results: [{ id: 'task', parameters: { jms_external_key: key } }] });
    if (String(url).endsWith('/job-executions/task/')) return json({ id: 'task', status });
    return json({ status });
  });
  const t = jumpserverV4Target(f.options);
  const r = await f.request(t, { slot: 'one' });
  await expect(t.send(r)).rejects.toThrow();
  expect(key).toBe(r.effectId);
  const reboot = jumpserverV4Target(f.options);
  expect(await reboot.lookup(key)).toBeUndefined();
  status = 'success';
  await reboot.send(r);
  expect(await reboot.lookup(key)).toEqual({ effectId: key, requestDigest: digest(r), applied: 1, result: 'applied' });
  expect(posts).toBe(1);
});

const assets = Array.from({ length: 10 }, (_, i) => 'host-' + i);
function repoTarget(mode: 'playbook_job' | 'command_job', drop = false) {
  const sha = 'a'.repeat(40);
  const posts: string[] = [];
  const f = native({ kind: 'jumpserver_v4', mode, channel: 'job_center', assetIds: assets, account: 'admin',
    projectId: 15, commitSha: sha, ...(mode === 'playbook_job' ? { playbookPath: 'nested/site.yml' } :
      { command: 'hostname', extraVars: { region: 'test' } }) }, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/archive.zip')) {
      expect(String(url)).toBe('https://git.example/api/v4/projects/15/repository/archive.zip?sha=' + sha);
      expect(init).toMatchObject({ redirect: 'error', mode: 'same-origin', headers: { 'PRIVATE-TOKEN': 'git-reader' } });
      const files = extractZipArchive(archive());
      files.set('git-sha/nested/site.yml', Buffer.from('- hosts: all'));
      files.set('git-sha/host_vars/node.yml', Buffer.from('key: root'));
      files.set('git-sha/group_vars/all.yml', Buffer.from('key: common'));
      files.set('git-sha/nested/host_vars/node.yml', Buffer.from('key: local'));
      return new Response(Uint8Array.from(buildZipArchive(files)));
    }
    if (init?.method === 'POST') posts.push(path);
    if (path.endsWith('/playbooks/')) {
      const file = (init?.body as FormData).get('path') as File;
      expect(file.name).toBe('playbook.zip');
      const zip = extractZipArchive(new Uint8Array(await file.arrayBuffer()));
      expect((init?.body as FormData).get('scope')).toBe('private');
      const [entry] = JSON.parse(Buffer.from(zip.get('main.yml')!).toString());
      if (mode === 'command_job') {
        expect(zip.has('repo/site.yml')).toBe(true);
        expect(Buffer.from(zip.get('job.sh')!).toString()).toBe('#!/bin/sh\nset -eu\nhostname\n');
        const dir = '{{ detent_job_dir.path }}';
        expect(entry.tasks).toMatchObject([
          { 'ansible.builtin.tempfile': { state: 'directory' }, register: 'detent_job_dir' },
          { block: [{ 'ansible.builtin.copy': { src: 'repo/', dest: dir + '/repo/' } },
            { 'ansible.builtin.copy': { src: 'job.sh', dest: dir + '/job.sh' } },
            { 'ansible.builtin.command': { argv: ['/bin/sh', dir + '/job.sh'], chdir: dir + '/repo' } }],
          always: [{ 'ansible.builtin.file': { path: dir, state: 'absent' } }] },
        ]);
      } else {
        expect(zip.has('site.yml')).toBe(true);
        expect(zip.has('nested/site.yml')).toBe(true);
        expect(entry.import_playbook).toBe('nested/site.yml');
        expect(Buffer.from(zip.get('nested/roles/site/vars.yml')!)).toEqual(Buffer.alloc(5000, 65));
        expect(Buffer.from(zip.get('nested/group_vars/all.yml')!).toString()).toBe('key: common');
        expect(Buffer.from(zip.get('nested/host_vars/node.yml')!).toString()).toBe('key: local');
      }
      return json({ id: 'upload' });
    }
    if (path.endsWith('/jobs/')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ assets, is_periodic: false, type: 'playbook', playbook: 'upload', instant: mode === 'playbook_job' });
      if (drop) throw Error('lost task');
      return json({ task_id: 'task', id: 'job' });
    }
    if (path.endsWith('/job-executions/')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ job: 'job', parameters: { region: 'test' } });
      return json({ id: 'task' });
    }
    expect(path).toContain('/task-detail/task/');
    return json({ status: 'failed', summary: { ok: Object.fromEntries(assets.slice(0, 9).map(k => [k, 1])),
      failures: { 'host-9': 1 } } });
  });
  const options = { ...f.options, gitlabBaseUrl: 'https://git.example', gitlabReadToken: 'git-reader' };
  return { ...f, posts, create: () => jumpserverV4Target(options) };
}

it.each(['command_job', 'playbook_job'] as const)('packages %s and settles nine of ten after a restart', async mode => {
  const f = repoTarget(mode);
  const r = await f.request(f.create());
  expect(r.units).toBe(10);
  await f.create().send(r);
  const reboot = f.create();
  const proof = await reboot.lookup(r.effectId);
  expect(proof).toMatchObject({ applied: 9, detail: 'PARTIAL_HOSTS', result: 'applied', requestDigest: digest(r),
    perTarget: { 'host-9': 'failed', 'host-0': 'applied' } });
  await reboot.send(r);
  expect(await reboot.lookup(r.effectId)).toEqual(proof);
  expect(f.posts).toHaveLength(mode === 'command_job' ? 3 : 2);
});

it('stays uncertain without a task ID after instant playbook submission', async () => {
  const f = repoTarget('playbook_job', true);
  const r = await f.request(f.create());
  await expect(f.create().send(r)).rejects.toThrow();
  await f.create().send(r);
  expect(await f.create().lookup(r.effectId)).toBeUndefined();
  expect(f.posts).toHaveLength(2);
});

it.each(['koko', 'adhoc'] as const)('selects governed shell through policy using %s and persists each host', async shellTransport => {
  let posts = 0;
  const f = native({ kind: 'jumpserver_v4', channel: 'shell', shellTransport, mode: 'shell_command', command: 'tool --slot={slot}',
    assetIds: ['a', 'b'], account: 'ops', fields: { slot: ['one', ';bad'] } }, async (url, init) => {
    if (init?.method === 'GET') return json({ status: 'success' });
    posts++;
    if (String(url).endsWith('/jobs/')) {
      expect(JSON.parse(String(init?.body)).args).toBe('tool --slot=one');
      return json({ task_id: 'task-' + posts });
    }
    return json({ id: 'test', value: 'token' });
  });
  const sshRunner = vi.fn(async () => ({ exitCode: 0, output: '' }));
  const create = () => jumpserverV4Target({ ...f.options, kokoHost: 'koko', sshRunner });
  await expect(f.request(create(), { slot: ';bad' })).rejects.toThrow();
  const r = await f.request(create(), { slot: 'one' });
  await create().send(r);
  await create().send(r);
  expect(await create().lookup(r.effectId)).toMatchObject({ result: 'applied', applied: 2 });
  expect(sshRunner).toHaveBeenCalledTimes(shellTransport === 'koko' ? 2 : 0);
  expect(posts).toBe(2);
});

it('charges exactly nine hosts as PARTIAL through Executor and uses only lookup after settlement', async () => {
  const { Executor, Seals } = await import('../index.ts');
  const { scratch } = await import('./delivery-fixture.ts');
  const f = repoTarget('playbook_job');
  const { policy } = f.options;
  let grant: import('../../clearinghouse/src/index.ts').Grant;
  let attempt: import('../../clearinghouse/src/index.ts').Attempt | undefined;
  let receipt: import('../../clearinghouse/src/index.ts').Receipt | undefined;
  const executor = new Executor(new Seals(scratch(), crypto.randomUUID()), {
    assertAvailable() {},
    async issueGrant(value) { grant = value; },
    async revokeGrant() { throw Error('unexpected revocation'); },
    async getGrant() { return { ...grant, revoked: false }; },
    async getAttempt() { return attempt; },
    async activeAttempt() { return attempt; },
    async reserveAndAcquireEpoch(r, a) {
      expect(r.requestedBudget).toBe(10);
      attempt = { ...r, ...a!, totalCount: 10, appliedCount: 0, fencingEpoch: 1, state: 'PREPARED' };
      return 1;
    },
    async markMayHaveApplied() { attempt!.state = 'MAY_HAVE_APPLIED'; },
    async markAborted() { throw Error('unexpected abort'); },
    async settleAttempt(s) {
      expect(attempt!.state).toBe('MAY_HAVE_APPLIED');
      attempt!.state = s.outcome;
      return receipt = { ...attempt!, ...s, seq: 1, changeDigest: grant.changeDigest,
        authorizedTargetsDigest: grant.authorizedTargetsDigest, signature: digest(s) };
    },
    async latestReceipt() { return receipt; },
  }, { assertNotHeld: async () => 0 }, [{ policy, endpoint: f.create(), origin: f.options.baseUrl }], async () => 'gitlab:7');
  const room = { channel: 'gitlab', permissionDomain: 'ops', projectId: 1, speakerId: '7',
    topic: 'issue/2', threadScope: 'timeline', internal: false, audience: 'internal' } as const;
  const c = await executor.prepare(room, policy.operation, {});
  executor.bind(c.id, room, 'thread', 7);
  const result = await executor.commit(c.id, await executor.authorize(c.id, 'vote'));
  expect(result).toMatchObject({ execution: 'partial', delivery: 'blocked', receipt: {
    outcome: 'PARTIAL', totalCount: 10, appliedCount: 9, evidenceSummary: 'PARTIAL_HOSTS' } });
  expect(await executor.reconcile(c.effectId)).toEqual(result);
  expect(f.posts).toHaveLength(2);
});
