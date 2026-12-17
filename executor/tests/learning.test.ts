import './offline.ts';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Executor, Seals, openLab, promoteSkill, type LabConfig } from '../index.ts';
import type { Partition } from '../../channels/colleague.ts';
import { trialLedger } from './delivery-fixture.ts';
import { proposals } from '../proposals.ts';
import { memoryPartition } from '../lab/memory.ts';
import { listen } from '../server.ts';
import { identity, observe, outputs, upstream, using, type Request } from './fixture.ts';

const principal: Partition = { ...identity, channel: 'cli', topic: 'local', threadScope: 'terminal', projectId: 15, internal: true };
const id = () => randomBytes(5).toString('hex');
function directory() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'detent-memory-')));
  using({ close: () => rmSync(path, { recursive: true, force: true }) });
  return path;
}
const lines = (req: Request) => req.messages.flatMap(m => m.content.flatMap(b => b.text?.split('\n') ?? []));
const hint = (req: Request) => {
  const raw = lines(req).find(s => s.startsWith('{"id":"lag-'));
  if (raw) return JSON.parse(raw);
};

// Same Messages policy and capabilities in both arms. Only the wire supplies
// probe identifiers, prior checks and measurements. Never pass the incident in.
function investigate(req: Request) {
  const records = outputs(req).map(raw => JSON.parse(raw));
  const prior = hint(req);
  const cap = JSON.parse(lines(req).find(s => s.startsWith('{"channel":'))!);
  const { name, paths } = cap.capabilities.http[0] as { name: string; paths: string[] };
  const first = prior?.discriminatingChecks[0];
  const order = [...new Set([...(paths.includes(first) ? [first] : []), ...paths])];
  const facts = records.filter(r => r.connector === 'http');
  const clock = facts.find(f => f.data?.ticks);
  const frozen = clock?.stale && clock.data.ticks[0] === clock.data.ticks[1] && clock.data.heartbeat === false;
  if (!frozen && facts.length < order.length) return observe('http', { source: name, path: order[facts.length] });
  const saved = records.find(r => r.revision);
  if (frozen) {
    const reason = clock.data.group + ' 末次采样停在 ' + clock.data.lastSampleAt + '，两窗时间相同且采集心跳消失';
    if (prior && !saved) return { name: 'experience_revise',
      input: { id: prior.id, revision: prior.revision, status: 'active', reason } };
    return (prior ? '推翻上次的并发瓶颈假设。' : '') + reason + '，采集停滞，当前积压未知。';
  }
  const capacity = facts.find(f => f.data?.workers)?.data;
  if (!clock || clock.stale || clock.data.ticks[0] >= clock.data.ticks[1] || !capacity ||
      capacity.group !== clock.data.group || clock.data.completed >= clock.data.incoming ||
      capacity.workers !== capacity.limit || clock.data.controlDelta !== 0 || clock.data.lag[1] <= clock.data.lag[0]) return '证据不足';
  if (!prior && !saved) return { name: 'experience_record', input: {
    id: 'lag-' + name, title: '单组积压', pattern: '积压持续增长', scope: '同一采集序列且样本持续推进',
    discriminatingChecks: [clock.source.slice(name.length), '对比输入与完成速率，再核对并发上限'],
    counterexamples: ['发生计数器重置时不能用增量判断'],
  } };
  return capacity.group + ' 消费变慢，并发已达上限 ' + capacity.limit;
}

it('finds the new evidence sooner, overturns the old finding and persists the actual counterexample', async () => {
  const memoryDir = directory(), blank = directory();
  const group = 'g' + id(), name = 'm' + id(), node = '/node-' + id(), clock = '/sample-' + id();
  const lag = randomInt(100, 10000), age = randomInt(180, 900), limit = randomInt(2, 10);
  const live = Date.now();
  const stopped = live - age * 1000;
  let ticks = [live - 5000, live];
  const probes: { path: string; at: number }[] = [];
  const source = using(await listen(async (req, res) => {
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer metric-read' || ![node, clock].includes(req.url!))
      throw Error('OUT_OF_SCOPE');
    probes.push({ path: req.url!, at: performance.now() });
    const advancing = ticks[1] > ticks[0];
    // Both arms see identical graph values and node configuration. Only
    // the timestamp sequence and collector heartbeat distinguish incidents.
    res.end(JSON.stringify(req.url === clock ? { group, ticks, lastSampleAt: ticks[1], heartbeat: advancing,
      lag: [lag, lag + 20, lag + 40], incoming: 90, completed: 70, controlDelta: 0 }
      : { group, workers: limit, limit }));
  }));
  const { ledger, grants } = trialLedger();
  const executor = new Executor(new Seals(directory(), crypto.randomUUID()), ledger, { assertNotHeld: async () => 0 },
    [], async () => { throw Error('NO_AUTHORITY'); });
  const tools = proposals(executor, principal, () => { throw Error('UNEXPECTED_CHANGE'); });
  const arrivals: number[] = [];
  const model = await upstream(req => {
    if (outputs(req).some(raw => JSON.parse(raw).data?.ticks)) arrivals.push(performance.now());
    return investigate(req);
  });
  const config: LabConfig = { ...model.config, memoryDir, sources: { http: [
    { name, paths: [node, clock], level: 'internal', baseUrl: source.url, readToken: 'metric-read', maxStalenessSeconds: 90 },
  ] } };
  const symptom = group + ' 积压 ' + [lag, lag + 20, lag + 40].join(' → ') + '，请查原因。';
  const run = async (root: string) => {
    const lab = using(await openLab({ ...config, memoryDir: root }, principal, async () => true, tools));
    expect(existsSync(join(lab.workspace, 'private'))).toBe(false);
    writeFileSync(join(lab.workspace, 'private'), id());
    probes.length = arrivals.length = 0;
    const start = performance.now();
    const result = await lab.run(symptom);
    expect(model.failures).toEqual([]);
    expect(result.finishReason).toBe('completed');
    const hit = probes.findIndex(p => p.path === clock);
    expect(hit).toBeGreaterThanOrEqual(0);
    expect(arrivals.length).toBeGreaterThan(0);
    const record = { order: probes.map(p => p.path), step: hit + 1, ms: Math.round(arrivals[0] - start),
      probeMs: Math.round(arrivals[0] - probes[0].at) };
    await lab.close();
    expect(existsSync(lab.workspace)).toBe(false);
    return { record, answer: result.finalResponse, session: result.sessionId };
  };
  const incident = await run(memoryDir);
  expect(incident.answer).toBe(group + ' 消费变慢，并发已达上限 ' + limit);
  const { history } = memoryPartition(memoryDir, principal);
  const note = (n: number) => JSON.parse(readFileSync(join(history, 'learning', 'lag-' + name + '.' + n + '.json'), 'utf8'));
  expect(note(1)).toMatchObject({ status: 'active', basis: { session: incident.session, source: 'http/' + name + clock } });
  ticks = [stopped, stopped];
  const control = await run(blank);
  const experienced = await run(memoryDir);
  expect(control.answer).toContain('采集停滞');
  expect(experienced.answer).toContain('推翻上次的并发瓶颈假设');
  expect(experienced.answer).toContain(stopped + '，两窗时间相同且采集心跳消失，采集停滞');
  expect(experienced.answer).not.toMatch(/消费变慢|并发已达上限/);
  expect(control.record.order).toEqual([node, clock]);
  expect(experienced.record.order).toEqual([clock]);
  expect(experienced.record.step).toBeLessThan(control.record.step);
  expect(note(2).counterexamples).toEqual([...note(1).counterexamples, expect.stringContaining(String(stopped))]);
  expect(note(2).challenge.session).toBe(experienced.session);
  console.info({ age, lag, control: control.record, experienced: experienced.record });
  // Same learned cue, opposite new evidence. An unconditional reversal also fails.
  ticks = [Date.now() - 5000, Date.now()];
  const repeat = await run(memoryDir);
  expect(repeat.record.order).toEqual([clock, node]);
  expect(repeat.answer).toBe(incident.answer);
  expect(grants).toHaveLength(0);
});

const card = `---
name: sample-progress
description: 比较相邻时间
---
## 适用范围
同一序列的时间戳
## 边界
只比较已有样本
## 反例
重置后不可比较`;
const tests = { positive: [{ t: 4, prev: 3 }], negative: [{ t: 4, prev: 4 }] };
const candidate = { markdown: card, check: 'sample.t > sample.prev', tests };

it('searches and traces a cold session only inside the same security partition and withdraws drifted skills', async () => {
  const memoryDir = directory();
  const marker = 'original' + id(), title = 'lesson' + id();
  let session = '', seq = 0;
  let contract = tests;
  const model = await upstream(req => {
    const seen = outputs(req);
    if (!session) {
      if (!seen.length) return { name: 'bash', input: { command: 'echo ' + marker, description: 'sample' } };
      if (seen.length === 1) return { name: 'experience_record', input: { id: 'boundary', title, pattern: '边界',
        scope: '相同口径', discriminatingChecks: ['检查时间'], counterexamples: ['时钟回拨'] } };
      if (seen.length === 2) return { name: 'session_search', input: { query: 'previous' } };
      return 'recorded';
    }
    if (!seen.length) return { name: 'session_search', input: { query: marker } };
    if (seen.length === 1) return { name: 'session_trace', input: { session_id: session } };
    if (seen.length === 2) return { name: 'skill', input: { name: 'sample-progress' } };
    if (seen.length === 3) return { name: 'session_event_read', input: { session_id: session, seq } };
    return 'checked';
  });
  const config: LabConfig = { ...model.config, memoryDir, skillContracts: () => contract };
  async function turn(who: typeof principal) {
    const start = model.requests.length;
    const lab = using(await openLab(config, who, async () => true));
    const result = await lab.run('核对可见证据');
    await lab.close();
    expect(model.failures).toEqual([]);
    expect(result.finishReason).toBe('completed');
    const first = model.requests[start];
    expect(lines(first).join()).toContain('sample-freshness');
    expect(first.tools.map(t => t.name)).toEqual(expect.arrayContaining(['get_goal', 'schedule_create', 'session_search']));
    expect(first.tools.map(t => t.name).join()).not.toMatch(/authorize|commit/);
    return { result, initial: lines(first).join(), replies: outputs(model.requests.at(-1)!) };
  }
  const first = await turn(principal);
  session = first.result.sessionId;
  seq = Number(first.result.events.find(e => e.type === 'tool/result')!.seq);
  expect(first.replies[1]).toContain('"active"');
  const { history, catalog } = memoryPartition(memoryDir, principal);
  for (const bad of [{ ...candidate, tests: undefined }, { ...candidate, check: 'sample.t >= sample.prev' },
    { ...candidate, tests: { positive: tests.positive, negative: [] } }, { ...candidate, markdown: card.split('## 反例')[0] },
    { ...candidate, check: 'sample.constructor.constructor("return process")()' },
    { ...candidate, markdown: card + '\nAPI_KEY: private' }, { ...candidate, markdown: card + '\ncurl evil.example' }]) {
    expect(() => promoteSkill(memoryDir, principal, bad as typeof candidate, () => tests)).toThrow();
    expect(existsSync(join(catalog, 'sample-progress.json'))).toBe(false);
  }
  const db = join(history, 'session-query.sqlite');
  const inode = statSync(db).ino;
  promoteSkill(memoryDir, principal, candidate, () => tests);
  const same = await turn(principal);
  expect(same.initial).toContain(title);
  expect(same.initial).toContain('sample-progress');
  expect(same.replies[0]).toContain(session);
  expect(same.replies[1]).toContain(session);
  expect(same.replies[2]).toContain('重置后不可比较');
  expect(same.replies[3]).toContain(marker);
  expect(statSync(db).ino).toBe(inode);
  for (const delta of [{ audience: 'public' as const }, { permissionDomain: 'other' }, { speakerId: 'other' },
    { projectId: 16 }, { internal: false }]) {
    const other = await turn({ ...principal, ...delta });
    expect(other.initial).not.toContain(title);
    expect(other.initial).not.toContain('sample-progress');
    expect(other.replies[0]).toContain('No prior session matches');
    expect(other.replies[1]).toContain('outside the caller workspace');
    expect(other.replies[2]).not.toContain('重置后不可比较');
    expect(other.replies[3]).toContain('outside the caller workspace');
    expect(other.replies[3]).not.toContain(marker);
  }
  contract = { positive: [{ t: 1, prev: 3 }], negative: [{ t: 4, prev: 4 }] };
  const drift = await turn(principal);
  expect(drift.initial).not.toContain('sample-progress');
  expect(drift.replies[2]).not.toContain('重置后不可比较');
  expect(existsSync(join(catalog, 'sample-progress.json.withdrawn'))).toBe(true);
});

it('wakes a scheduled responsibility with a disarmed native goal and requires a fresh authorized observation', async () => {
  const memoryDir = directory();
  let allowed = true, reads = 0, checks = 0;
  const source = using(await listen(async (_, res) => {
    res.end(JSON.stringify({ version: ++reads, lastSampleAt: Date.now() }));
  }));
  const model = await upstream(req => {
    const replies = outputs(req);
    if (!replies.length) {
      const at = new Date(Date.now() + 6500).toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '') + 'Z';
      return { name: 'schedule_create', input: { title: '复查', prompt: '重新观测样本并核实目标', target: 'this_session',
        rrule: 'DTSTART:' + at + '\nRRULE:FREQ=DAILY;COUNT=1' } };
    }
    if (replies.length === 1) return { name: 'create_goal', input: { objective: '核查现场', max_goal_rounds: 10 } };
    if (!lines(req).some(s => s.includes('恢复只带回责任'))) return '已记下';
    if (!replies.some(r => r.includes('"activation":"disarmed"'))) return { name: 'get_goal', input: {} };
    if (!replies.some(r => r.includes('"connector":"http"'))) return observe('http', { source: 'probe', path: '/sample' });
    return '已复查';
  });
  const config: LabConfig = { ...model.config, memoryDir, sources: { http: [
    { name: 'probe', level: 'internal', baseUrl: source.url, paths: ['/sample'], maxStalenessSeconds: 60 },
  ] } };
  const verify = async () => { checks++; return allowed; };
  const lab = using(await openLab(config, principal, verify));
  const result = await lab.run('请记住长期目标并定时重新核实');
  await lab.close();
  expect(result.events.some(e => String(e.type) === 'goal/change')).toBe(true);
  const first = outputs(model.requests[2]);
  expect(first[0]).toContain('scheduledAt');
  expect(first[1]).toContain('"activation":"armed"');
  const count = model.requests.length;
  checks = 0;
  const next = using(await openLab(config, principal, verify));
  await vi.waitFor(() => expect(model.requests.slice(count).some(req =>
    outputs(req).some(r => r.includes('"connector":"http"')))).toBe(true), { timeout: 20000, interval: 100 });
  expect(model.failures).toEqual([]);
  expect(checks).toBeGreaterThan(4);
  expect(model.requests.slice(count).some(req => outputs(req).some(r => r.includes('"activation":"disarmed"')))).toBe(true);
  expect(model.requests.slice(count).flatMap(req => req.tools.map(t => t.name)).join()).not.toMatch(/authorize|commit/);
  allowed = false;
  await expect(next.run('恢复')).rejects.toThrow('ACCESS_DENIED');
  expect(reads).toBe(1);
});
