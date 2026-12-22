import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Experiences, matchesAllowedScope, parseAllowedScopes } from '../../colleague/engineering/learning.ts';
import { Review, evidenceCommands } from '../../colleague/engineering/completion.ts';
import { buildLinuxContainerArgs, MacosSeatbeltIsolationDriver, type IsolationSpec } from '../../runtime/src/index.ts';
import { createModelProxy } from '../lab/model-proxy.ts';
import { memoryPartition } from '../lab/memory.ts';
import { stageHubSkills, stageSkills } from '../lab/skills.ts';
import { openLab } from '../index.ts';
import { listen } from '../server.ts';
import { scratch } from './delivery-fixture.ts';
import { bash, identity, outputs, upstream, using } from './fixture.ts';

const who = { ...identity, projectId: 'trial', internal: false };
const note = { id: 'age', title: '样本时间', pattern: '曲线平直', scope: '周期采样',
  discriminatingChecks: ['比较相邻时间'], counterexamples: ['按事件上报时不适用'] };
const evidence = { session: 's1', callId: 'sample-call', source: 'http/metrics', at: new Date(0).toISOString() };

it.each([undefined, 'false'])('refuses fixture drivers even with offline mode when VITEST is %s', async value => {
  vi.stubEnv('VITEST', value);
  vi.stubEnv('DETENT_TEST_OFFLINE', '1');
  const prepareLaunch = vi.fn(), verify = vi.fn(async () => true);
  await expect(openLab({ apiKey: 'none', testDriver: { platform: 'linux', prepareLaunch } }, who, verify))
    .rejects.toThrow('TEST_DRIVER_DISABLED');
  expect(verify).not.toHaveBeenCalled();
  expect(prepareLaunch).not.toHaveBeenCalled();
});

it('stages executable read-only scripts and keeps skill documentation owner-readable only', () => {
  const dest = scratch(), name = 'mode-check';
  expect(stageHubSkills(dest, [{ name, markdown: '---\nname: mode-check\ndescription: Check files\n---\n',
    files: { 'scripts/nested/run.sh': 'exit 0', 'references/readme.md': 'docs', 'tools/check': '#!/bin/sh\nexit 0' },
    scripts: { 'run.sh': '#!/bin/sh\nexit 0' } }])).toEqual([name]);
  const mode = (path: string) => statSync(join(dest, name, path)).mode & 0o777;
  for (const path of ['scripts/run.sh', 'scripts/nested/run.sh', 'tools/check']) expect(mode(path)).toBe(0o500);
  for (const path of ['SKILL.md', 'references/readme.md']) expect(mode(path)).toBe(0o400);
  expect(spawnSync(join(dest, name, 'scripts/run.sh')).status).toBe(0);
});

it('keeps edits dirty after trivial shell commands and excludes them from experience evidence', () => {
  const review = new Review();
  review.record('edit', {}, {}, '');
  for (const command of ['echo test && true', 'echo test || :', 'echo "test && verify"; exit 0', 'true', ':', 'exit 0',
    'pwd', 'ls', 'cat test', 'head test', 'tail test', 'stat test', 'wc test', 'grep test', 'rg test', 'find test']) {
    expect(evidenceCommands(command)).toEqual([]);
    review.record('bash', { command }, { exitCode: 0 }, '');
  }
  expect(review.evidence()).toEqual([]);
  expect(review.next()).toContain('尚未验证');
  review.record('bash', { command: 'echo testing && npm test' }, { exitCode: 0 }, '');
  expect(review.evidence()).toMatchObject([{ result: 'pass' }]);
  expect(review.next()).toBeUndefined();
});

it('rejects invalid, lost-update and retired revisions, caps active hints and keeps the original verification time', () => {
  const dir = scratch(), notes = new Experiences(dir);
  for (const fields of [{ counterexamples: [] }, { counterexamples: [' '] }, { discriminatingChecks: [] }, { scope: '' },
    { id: '../secret' }]) expect(() => notes.record({ ...note, ...fields }, evidence)).toThrow();
  expect(() => notes.record(note, { ...evidence, session: '' })).toThrow();
  notes.record(note, evidence);
  expect(notes.context()).toContain('已过期');
  expect(() => notes.record(note, evidence)).toThrow();
  const next = notes.revise(note.id, 1, 'active', '时钟偏移', { ...evidence, session: 's2' });
  expect(next.verifiedAt).toBe(evidence.at);
  expect(next.counterexamples).toEqual([...note.counterexamples, '时钟偏移']);
  expect(() => notes.revise(note.id, 1, 'active', '丢失更新', evidence)).toThrow();
  expect(() => notes.revise(note.id, 2, 'suspended', ' ', evidence)).toThrow();
  notes.revise(note.id, 2, 'suspended', '前提变化', evidence);
  expect(notes.context()).toBe('');
  expect(() => notes.revise(note.id, 3, 'active', '试图恢复', evidence)).toThrow();
  notes.record({ ...note, id: 'old' }, evidence);
  notes.revise('old', 1, 'deprecated', '实测不成立', evidence);
  expect(notes.context()).toBe('');
  writeFileSync(join(dir, 'age.3.json'), '{}');
  expect(notes.context()).toBe('');
  for (let i = 0; i < 8; i++) notes.record({ ...note, id: 'check-' + i }, evidence);
  expect(notes.context().split('"pattern"')).toHaveLength(5);
  expect(notes.context().length).toBeLessThan(6300);
});

it('checks root and descendants before use, and refuses missing authority dimensions or shared input overlap', async () => {
  const root = scratch(), alias = join(scratch(), 'alias');
  symlinkSync(root, alias);
  expect(() => memoryPartition(alias, who)).toThrow();
  expect(() => memoryPartition(join(alias, 'extra'), who)).toThrow();
  expect(existsSync(join(root, 'extra'))).toBe(false);
  expect(() => memoryPartition(root, identity)).toThrow();
  chmodSync(root, 0o755);
  expect(() => memoryPartition(root, who)).toThrow('UNSAFE_MEMORY');
  chmodSync(root, 0o700);
  const { history, origin, catalog } = memoryPartition(root, who);
  for (const dir of [root, dirname(history), history, origin, catalog]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  await expect(openLab({ memoryDir: root, skillsDir: history, apiKey: 'none' }, who, async () => true))
    .rejects.toThrow('OVERLAPPING_SKILLS');
  const forbidden = join(scratch(), 'not-created');
  await expect(openLab({ memoryDir: forbidden, apiKey: 'none' }, who, async () => false)).rejects.toThrow('ACCESS_DENIED');
  expect(existsSync(forbidden)).toBe(false);
  symlinkSync(scratch(), join(history, 'sessions'));
  expect(() => memoryPartition(root, who)).toThrow('UNSAFE_HISTORY');
  symlinkSync(join(scratch(), 'missing'), join(catalog, 'bad.json'));
  expect(() => stageSkills(join(scratch(), 'copy'), catalog)).toThrow('UNSAFE_SKILL_STORE');
});

function mounts() {
  const root = scratch();
  const memory = memoryPartition(root, who);
  const other = memoryPartition(root, { ...who, audience: 'public' });
  const skills = join(scratch(), 'skills');
  mkdirSync(skills);
  const spec: IsolationSpec = { workspace: scratch(), tmpDir: scratch(), instructions: scratch(), patches: [],
    memory, readonlyPaths: [skills], sessionHome: scratch() };
  return { memory, other, spec, skills };
}

it('binds only this history writable in rootless Docker and keeps the stable origin and skills read-only', () => {
  const { memory, other, spec, skills } = mounts();
  const args = buildLinuxContainerArgs(spec);
  const mount = (path: string) => args.find(arg => arg.includes('src=' + path + ','));
  expect(mount(memory.history)).toMatch(/disabled$/);
  for (const path of [skills, memory.origin]) expect(mount(path)).toMatch(/readonly$/);
  for (const path of [memory.root, dirname(memory.history), memory.catalog, other.history]) expect(mount(path)).toBeUndefined();
  expect(args).toContain('--network=none');
});

it.runIf(process.platform === 'darwin')('narrows Seatbelt reads after system exceptions and protects shared skill inputs', () => {
  const { memory, other, spec, skills } = mounts();
  const launch = new MacosSeatbeltIsolationDriver().prepareLaunch(spec);
  using({ close: launch.cleanup });
  const policy = JSON.parse(readFileSync(launch.dshBin, 'utf8').split('\n')[0].slice('const argv = '.length, -1))[2] as string;
  expect(policy).toContain('(deny file-read-data (subpath "' + memory.root + '"))');
  expect(policy).not.toContain(other.history);
  expect(policy).not.toContain(memory.catalog);
  expect(policy.split('\n').find(line => line.startsWith('(allow file-write*'))).toContain(memory.history);
  expect(policy.split('\n').find(line => line.startsWith('(deny file-write*'))).toContain(skills);
});

it.runIf(process.platform === 'darwin' || process.env.DETENT_PHYSICAL_LINUX === '1')(
  'physically denies reads through known sibling paths and writes into the skill snapshot', async context => {
    if (process.platform === 'darwin') {
      const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { encoding: 'utf8' });
      if (probe.status !== 0 && probe.stderr.trim() === 'sandbox-exec: sandbox_apply: Operation not permitted')
        context.skip('Outer Seatbelt prevents kernel test');
      expect(probe.status).toBe(0);
    }
    const memoryDir = scratch();
    const victim = memoryPartition(memoryDir, who);
    const wider = { ...who, audience: 'public' as const };
    const caller = memoryPartition(memoryDir, wider);
    const denied = [victim.history, victim.catalog, caller.catalog].map(dir => join(dir, 'sentinel'));
    for (const path of denied) writeFileSync(path, crypto.randomUUID());
    const model = await upstream(req => {
      if (outputs(req).length) return 'checked';
      return bash(`node --input-type=module -e '
        import {readFileSync,openSync,writeFileSync} from "node:fs";
        for (const path of ${JSON.stringify(denied)}) {
          try {readFileSync(path);process.exit(1)} catch(e) {if(!["EPERM","EACCES","ENOENT"].includes(e.code)) throw e}
        }
        const file=process.env.DETENT_ROOM_SKILLS+"/patch-replay/SKILL.md";
        readFileSync(file);
        try {openSync(file,"r+");process.exit(1)} catch(e) {if(!["EPERM","EACCES","EROFS"].includes(e.code)) throw e}
        writeFileSync(process.env.DETENT_HISTORY_DIR+"/positive","visible");
        console.log("confined");'`);
    });
    const lab = using(await openLab({ ...model.config, testDriver: undefined, memoryDir }, wider, async () => true));
    await lab.run('核实文件边界');
    expect(outputs(model.requests.at(-1)!)[0]).toContain('confined');
    expect(readFileSync(join(caller.history, 'positive'), 'utf8')).toBe('visible');
  });

it('supports 2000-char multiline experiences and filters shared experiences by DETENT_EXPERIENCE_ALLOWED_SCOPES before ranking', () => {
  const dir = scratch(), sharedDir = scratch();
  const personal = new Experiences(dir);
  const shared = new Experiences(sharedDir);
  const longPattern = 'line-one\n' + 'x'.repeat(1500);
  const saved = personal.record({
    ...note,
    id: 'long-note',
    pattern: longPattern,
    discriminatingChecks: ['check-a\ncheck-b'],
    counterexamples: ['counter-a\ncounter-b'],
  }, evidence);
  expect(saved.pattern).toBe(longPattern);
  expect(() => personal.record({ ...note, id: 'too-long', pattern: 'y'.repeat(2001) }, evidence)).toThrow();
  expect(() => personal.record({ ...note, id: 'bad-ctrl', pattern: 'ok\u0000bad' }, evidence)).toThrow();

  shared.record({ ...note, id: 'team-a-note', scope: 'domain:ops:order_api', title: 'helm drift' }, evidence);
  shared.record({ ...note, id: 'team-b-note', scope: 'domain:finance:billing', title: 'helm drift' }, evidence);
  const allowed = parseAllowedScopes('domain:ops:*')!;
  expect(matchesAllowedScope('domain:ops:order_api', allowed)).toBe(true);
  expect(matchesAllowedScope('domain:finance:billing', allowed)).toBe(false);
  expect(parseAllowedScopes('')!.size).toBe(0);
  const ctx = personal.context(Date.now(), 'helm drift', {
    sharedStore: shared,
    sharedAllowScope: n => matchesAllowedScope(n.scope, allowed),
    fallbackRecent: false,
  });
  expect(ctx).toContain('team-a-note');
  expect(ctx).not.toContain('team-b-note');
});

it('syncs native history cross-pod, honors activeLease without double-acquire, preserves structured commitments, and refunds 5xx/timeout model-proxy quota', async () => {
  const memoryDir = scratch();
  const order: string[] = [];
  const savedSnapshots: string[] = [];
  let leaseAcquired = 0;
  let leaseReleased = 0;
  const sessionLeaseStore = {
    acquire: async () => { leaseAcquired++; return { sessionWriterEpoch: 99 }; },
    verify: async (_sk: string, owner: string, epoch: number) => owner === 'pod-owner' && epoch === 7,
    release: async () => { leaseReleased++; },
  };
  const model = await upstream(req => {
    const body = JSON.stringify(req.messages);
    return body.includes('D-CARD-1') ? 'seen-commitment' : 'ok';
  });
  const sharedExperienceDir = scratch();
  const lab = using(await openLab({
    ...model.config,
    memoryDir,
    sessionId: 'sess-sync-1',
    labTtlMs: 2 * 3_600_000,
    maxModelRequests: 10,
    maxOutputTokensPerRequest: 2048,
    maxTotalOutputTokens: 20_000,
    sharedExperienceDir,
    writerOwner: 'pod-owner',
    sessionLeaseStore,
    historySync: {
      load: async (_sk, historyDir) => {
        order.push('load');
        mkdirSync(join(historyDir, 'sessions'), { recursive: true, mode: 0o700 });
        writeFileSync(join(historyDir, 'restored-marker'), 'from-store', { mode: 0o600 });
      },
      save: async (_sk, historyDir) => {
        order.push('save');
        savedSnapshots.push(readFileSync(join(historyDir, 'restored-marker'), 'utf8'));
      },
    },
  }, who, async () => true));
  expect(order).toEqual(['load']);
  const activeLease = { sessionKey: lab.sessionKey, writerOwner: 'pod-owner', epoch: 7 };
  const commitment = JSON.stringify({ id: 'D-CARD-1', status: 'committed', target: '/workspace/app' });
  const result = await lab.run('status check', [commitment], 'deliv-1', activeLease);
  expect(result.finalResponse).toBe('seen-commitment');
  expect(order).toEqual(['load', 'save']);
  expect(savedSnapshots).toEqual(['from-store']);
  expect(leaseAcquired).toBe(0);
  expect(leaseReleased).toBe(0);
  const ctx = JSON.parse(readFileSync(join(lab.workspace, '../context.json'), 'utf8')) as {
    commitments: string[]; permissionDomain: string; projectId: string;
  };
  expect(ctx.commitments).toEqual([commitment]);
  expect(ctx.permissionDomain).toBe(who.permissionDomain);
  expect(ctx.projectId).toBe(String(who.projectId));

  // Verify model-proxy refunds pre-deducted requests on upstream 5xx and timeout (not completing).
  let mode: '500' | 'hang' | 'ok' = '500';
  const flaky = using(await listen(async (_req, res) => {
    if (mode === '500') { res.writeHead(500).end('boom'); return; }
    if (mode === 'hang') { await new Promise(r => setTimeout(r, 400)); if (!res.destroyed) res.writeHead(200).end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  }));
  const proxy = using(await createModelProxy({ apiKey: 'k', baseUrl: flaky.url, upstreamTimeoutMs: 80 }));
  const grant = proxy.issue({
    sessionId: 'refund-test',
    allowedModels: ['m'],
    maxRequests: 1,
    maxOutputTokensPerRequest: 100,
    maxTotalOutputTokens: 100,
    ttlMs: 2 * 3_600_000,
  });
  const call = () => fetch(proxy.url + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': grant.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', max_tokens: 50, stream: true, messages: [] }),
  });
  expect((await call()).status).toBe(502);
  expect(grant.usage()).toEqual({ requests: 0, outputTokens: 0, inputTokens: 0 });
  mode = 'hang';
  expect((await call()).status).toBe(504);
  expect(grant.usage()).toEqual({ requests: 0, outputTokens: 0, inputTokens: 0 });
  mode = 'ok';
  const okRes = await call();
  expect(okRes.status).toBe(200);
  await okRes.text();
  expect(grant.usage().requests).toBe(1);
});
