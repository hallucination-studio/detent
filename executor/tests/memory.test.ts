import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Experiences } from '../../colleague/engineering/learning.ts';
import { buildLinuxContainerArgs, MacosSeatbeltIsolationDriver, type IsolationSpec } from '../../runtime/src/index.ts';
import { memoryPartition } from '../lab/memory.ts';
import { stageSkills } from '../lab/skills.ts';
import { openLab } from '../index.ts';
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
