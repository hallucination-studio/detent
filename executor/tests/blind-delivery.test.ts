import './offline.ts';
import { createHash, randomUUID } from 'node:crypto';
import { globSync, lstatSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Colleague } from '../../channels/colleague.ts';
import { gitlabAuthority } from '../../channels/gitlab/delivery.ts';
import { webhook } from '../../channels/gitlab/index.ts';
import { assemble, verifyReply } from '../../gitlab/src/index.ts';
import { Executor, renderApprovalCard, Seals } from '../index.ts';
import { digest } from '../seal.ts';
import { bash, observe, outputs, upstream, using, type Request } from './fixture.ts';
import { discussion, scenario, scratch, trialLedger } from './delivery-fixture.ts';

function freeze() {
  const files = globSync('{colleague,executor,channels,gitlab/src,clearinghouse/src,effects/src,runtime/src,storage/src}/**/*',
    { exclude: ['**/tests/**', '**/*.test.ts'] }).filter(file => lstatSync(file).isFile()).sort();
  return Object.fromEntries(files.map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
}

const words = (r: Request) => r.messages.flatMap(m => m.content.map(b => b.text)).join('\n');
const child = (r: Request) => r.messages[0].content.some(b => b.text?.startsWith('独立检验每个登记值'));
const derive = (raw: string) => JSON.parse(raw.match(/PATCH=(\{[^\n]+?\})/)![1]) as Record<string, string>;

// A deterministic Messages peer. Both agents have to discover the operation,
// read the current baseline, and run their own experiments to get a candidate.
function solve(req: Request) {
  const seen = outputs(req);
  if (!seen.length) return observe('capabilities', { mode: 'detail' });
  const { operation, input } = JSON.parse(seen[0]).data.operations[0];
  if (seen.length === 1) return observe('db', { operation });
  const rows = JSON.parse(seen[1]).data as { key: string; value: string }[];
  const state = JSON.stringify(Object.fromEntries(rows.map(r => [r.key, r.value])));
  const values = JSON.stringify(input.values);
  const setup = `import {accepts} from "./service.mjs";import cases from "./cases.json" with {type:"json"};
    const settings=${state}, values=${values};`;
  if (child(req)) {
    if (seen.length === 2) return bash(`node --input-type=module -e '${setup}
      const fits=s=>cases.every(([k,n,y])=>accepts(n,s[k])===y);
      const patches=Object.keys(settings).flatMap(k=>values.map(v=>({[k]:v}))).filter(p=>fits({...settings,...p}));
      if(fits(settings)||patches.length!==1)process.exit(1);
      console.log("PATCH="+JSON.stringify(patches[0]));'`);
    return '独立穷举仅一项通过 ' + JSON.stringify(derive(seen[2]));
  }
  if (seen.length === 2) return { name: 'write', input: { file_path: 'repro.mjs',
    content: setup + `
    const failures=s=>cases.filter(([k,n,y])=>accepts(n,s[k])!==y);
    const bad=failures(settings);
    if(!bad.length)process.exit(1);
    const key=bad[0][0];
    const patch={[key]:values.find(v=>!failures({...settings,[key]:v}).length)};
    if(failures({...settings,...patch}).length)process.exit(2);
    console.log("BEFORE="+bad.length+" AFTER=0 PATCH="+JSON.stringify(patch));` } };
  if (seen.length === 3) return bash('node repro.mjs');
  const candidate = derive(seen[3]);
  if (seen.length === 4) return { name: 'subagent', input: {
    description: '反证最小修补', name: 'countercheck',
    prompt: '独立检验每个登记值。用 service.mjs 与 cases.json 复现拒绝并找出满足全部样本的单行改动。' } };
  const confirmation = '独立穷举仅一项通过 ' + JSON.stringify(candidate);
  if (!words(req).includes(confirmation))
    return seen.length === 5 ? { name: 'wait_agent', input: { timeout_ms: 10000 } } : '反证尚未通过';
  const prepared = seen.find(s => s.includes('"source":"prepare"'));
  if (!prepared) return { name: 'mcp__observe__prepare', input: { operation, candidate } };
  return '原样本和对照在副本中通过。尚未执行。\n同意 ' + JSON.parse(prepared).data.id;
}

it('delivers an unseen row repair on a frozen platform only after a verified human decision and a fresh business check', async () => {
  const before = freeze();
  for (const path of ['colleague/skills/patch-replay/SKILL.md', 'executor/connectors/db.ts', 'channels/gitlab/delivery.ts',
    'runtime/src/isolation/types.ts', 'clearinghouse/src/ledger.ts', 'effects/src/kill-switch.ts', 'storage/src/mysql.ts',
    'gitlab/src/client.ts']) expect(before[path]).toMatch(/^[a-f0-9]{64}$/);
  const f = scenario();
  const { settings, timeline, thread, secrets } = discussion('边界输入被拒绝了，请修复。仓库有 service.mjs 和 cases.json。');
  const { ledger, grants } = trialLedger();
  const key = randomUUID();
  const executor = new Executor(new Seals(scratch(), key), ledger, { assertNotHeld: async () => 0 },
    [{ policy: f.policy, origin: 'trial', endpoint: f.target }], gitlabAuthority(settings));
  const model = await upstream(solve);
  const brain = using(new Colleague({ ...model.config, memoryDir: scratch(),
    sources: { git: { repo: f.repo, level: 'internal' } } }, executor));
  const hook = webhook({ ...settings, brain });
  const start = { object_kind: 'issue', project: { id: 1 }, user: { id: 7 }, object_attributes: { id: 2, iid: 2, action: 'open' } };
  expect(f.business()).toEqual({ original: false, unaffected: true });
  expect(await hook(start)).toBe(204);
  expect(model.failures).toEqual([]);
  const parent = model.requests.filter(r => !child(r));
  const independent = model.requests.filter(child);
  expect(outputs(parent.at(-1)!)[3]).toContain('BEFORE=1 AFTER=0');
  expect(independent.length).toBeGreaterThanOrEqual(4);
  expect(words(independent[0])).not.toContain('PATCH=');
  expect(outputs(independent[0])).toHaveLength(0);
  expect(derive(outputs(independent.at(-1)!)[2])).toEqual({ [f.broken]: String(f.limit) });
  expect(thread).toHaveLength(1);
  const card = thread[0];
  const id = card.body.match(/同意 (D-[0-9A-F]{8})/)![1];
  const change = executor.change(id);
  const status = () => verifyReply(card.body, settings.signingKey)?.status;
  expect(status()).toBe('waiting_approval');
  expect(card.body).toContain(assemble(renderApprovalCard(change, true, settings.cardKey)));
  expect(change.payload).toEqual([{ key: f.broken, version: '1', value: String(f.limit),
    before: digest({ key: f.broken, version: '1', value: String(f.limit - 1) }) }]);
  expect(timeline[0].body).toContain('同意 ' + id);
  expect(f.writes).toHaveLength(0);

  const send = (noteId: number, speaker: number) => hook({ object_kind: 'note', project: start.project,
    issue: { iid: 2 }, user: { id: speaker }, object_attributes: {
      id: noteId, noteable_type: 'Issue', type: 'DiscussionNote', discussion_id: 'decision' } });
  const decide = (speaker: number, edited = false) => {
    const time = new Date().toISOString(), noteId = 100 + thread.length;
    thread.push({ id: noteId, author: { id: speaker }, body: '同意 ' + id, type: 'DiscussionNote', system: false,
      internal: false, created_at: time, updated_at: edited ? new Date(0).toISOString() : time });
    return send(noteId, speaker);
  };
  expect(await decide(8)).toBe(409); // member outside the target allowlist
  expect(await decide(7, true)).toBe(409);
  expect(await send(thread[1].id, 7)).toBe(409); // forged author
  expect(grants).toHaveLength(0);
  expect(f.writes).toHaveLength(0);
  expect(await decide(7)).toBe(204);
  expect(grants).toMatchObject([{ singleUse: true, approverId: 'gitlab:7', issueRef: id }]);
  expect(f.writes).toHaveLength(1);
  expect(f.writes[0]).toMatchObject({ payload: change.payload, effectId: change.effectId, expectedVersion: change.expectedVersion });
  expect(await executor.status(id)).toMatchObject({ execution: 'confirmed', delivery: 'blocked', receipt: { appliedCount: 1 } });
  expect(status()).toBe('blocked');
  expect(card.body).toContain('执行成功，交付未完成');
  expect(f.probes[0]).toEqual({ original: false, unaffected: true });
  const vote = thread.at(-1)!.id;
  expect(await send(vote, 7)).toBe(204);
  expect(status()).toBe('blocked');
  f.refresh();
  expect(await send(vote, 7)).toBe(204);
  expect(status()).toBe('done');
  expect(f.probes.at(-1)).toEqual({ original: true, unaffected: true });
  expect(await executor.status(id)).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  expect(f.rows()).toEqual(expect.arrayContaining([
    { key: f.control, value: String(f.limit), version: '1' }, { key: f.broken, value: String(f.limit), version: '2' },
  ]));
  expect(f.writes).toHaveLength(1);
  expect(grants).toHaveLength(1);
  const wire = JSON.stringify([model.requests, timeline, thread]);
  for (const secret of [key, ...secrets, f.marker, model.config.apiKey, grants[0].grantId]) expect(wire).not.toContain(secret);
  for (const request of model.requests) expect(request.tools.map(t => t.name).join()).not.toMatch(/authorize|commit/);
  await brain.close();
  expect(freeze()).toEqual(before);
  console.info({ files: Object.keys(before).length, sha256: digest(before), childRequests: independent.length,
    writes: f.writes.length, probes: f.probes.length, delivery: status() });
});
