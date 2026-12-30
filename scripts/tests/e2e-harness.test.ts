import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter, once } from 'node:events';
import { join, resolve } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { acquireE2eRunLock, captureKernelFreeze, assertKernelUnchanged, stageIsolatedKernel } from '../../e2e/harness/freeze.ts';
import { configuration, reverseArgs, type Stack } from '../../e2e/harness/stack.ts';
import { extractAssetMap, isGitLabJobTraceRead, isHttpEndpointRead, isJumpServerAssetRead, isPrometheusPatrolRead,
  matchesAnsibleTuningCommand, matchesHelmUpgradeCommand, matchesQuotaCtlDeployCommand, parseHelmValues,
  checkAnsibleTuningCommand, checkHelmUpgradeCommand, checkQuotaCtlDeployCommand, type ObservedRead } from '../../e2e/harness/matchers.ts';
import { Verifier } from '../../e2e/harness/verifier.ts';
import { startWebhookMux } from '../../e2e/harness/webhook-mux.ts';
import { LocalDetent, protectHubMain } from '../../e2e/harness/local-detent.ts';
import type { ActionProposal, ExecutionReceipt } from '../../executor/contracts.ts';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';

it('hashes nested skills and compiled files and rejects single-byte drift or additions',() => {
  const root = mkdtempSync(join(tmpdir(),'e2e-freeze-'));
  try {
    for (const name of ['storage','clearinghouse','effects','runtime','gitlab','colleague/skills','executor',
      'channels','scripts','docker','dist']) mkdirSync(join(root,name),{recursive:true});
    for (const file of ['package.json','package-lock.json','colleague/skills/guide','dist/main.js'])
      writeFileSync(join(root,file),'x');
    const snapshot = captureKernelFreeze(root);
    expect(assertKernelUnchanged(snapshot,root)).toEqual({addedLoc:0,deletedLoc:0,modifiedFiles:[]});
    writeFileSync(join(root,'colleague/skills/guide'),'y');
    expect(() => assertKernelUnchanged(snapshot,root)).toThrow('colleague/skills/guide');
    writeFileSync(join(root,'colleague/skills/guide'),'x');
    writeFileSync(join(root,'dist/extra.js'),'x');
    expect(() => assertKernelUnchanged(snapshot,root)).toThrow('dist/extra.js');
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it('rejects a live run, replaces stale and corrupt locks and only releases its own lock', ctx => {
  const root = mkdtempSync(join(tmpdir(),'e2e-lock-'));
  ctx.onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root,'.cache','e2e-run.lock');
  const release = acquireE2eRunLock(path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(() => acquireE2eRunLock(path)).toThrow('E2E run lock already held by PID ' + process.pid);
  release();
  expect(existsSync(path)).toBe(false);
  const dead = spawnSync(process.execPath,['-e','process.exit(0)']);
  expect(dead.status).toBe(0);
  writeFileSync(path,JSON.stringify({pid:dead.pid}));
  const recovered = acquireE2eRunLock(path);
  release();
  expect(JSON.parse(readFileSync(path,'utf8')).pid).toBe(process.pid);
  writeFileSync(path,JSON.stringify({pid:process.ppid}));
  recovered();
  expect(JSON.parse(readFileSync(path,'utf8')).pid).toBe(process.ppid);
  writeFileSync(path,'corrupt');
  const last = acquireE2eRunLock(path);
  last();
  last();
  expect(existsSync(path)).toBe(false);
});

it('stages an independent kernel, private environment and dependency tree outside temporary roots', ctx => {
  mkdirSync('.cache',{recursive:true});
  const source = mkdtempSync(join('.cache','e2e-fixture-'));
  ctx.onTestFinished(() => rmSync(source,{recursive:true,force:true}));
  for (const name of ['storage','clearinghouse','effects','runtime','gitlab','colleague','executor',
    'channels','scripts','docker','dist','e2e','node_modules/.bin']) mkdirSync(join(source,name),{recursive:true});
  for (const file of ['package.json','package-lock.json','dist/main.js','e2e/cli.ts','tsconfig.json',
    'tsconfig.build.json','.env','e2e/.env.e2e','node_modules/tool']) writeFileSync(join(source,file),'original');
  symlinkSync('../tool',join(source,'node_modules/.bin/tool'));
  const baseline = captureKernelFreeze(source);
  const snapshot = join(source,'.cache','e2e-runs','run-1');
  stageIsolatedKernel(source,snapshot);
  writeFileSync(join(source,'package.json'),'edit');
  writeFileSync(join(source,'node_modules/tool'),'update');
  expect(() => assertKernelUnchanged(baseline,source)).toThrow('package.json');
  expect(assertKernelUnchanged(baseline,snapshot).modifiedFiles).toEqual([]);
  expect(statSync(snapshot).mode & 0o777).toBe(0o700);
  for (const file of ['.env','e2e/.env.e2e']) expect(statSync(join(snapshot,file)).mode & 0o777).toBe(0o600);
  expect(readlinkSync(join(snapshot,'node_modules/.bin/tool'))).toBe('../tool');
  for (const file of ['node_modules/.bin/tool','e2e/cli.ts','tsconfig.json','tsconfig.build.json'])
    expect(readFileSync(join(snapshot,file),'utf8')).toBe('original');
});

it('requires the remote pair by default and a model only for run',() => {
  expect(() => configuration({})).toThrow('E2E_REMOTE_HOST, E2E_SSH_TARGET');
  expect(() => configuration({E2E_MODE:'local'},true)).toThrow('DEEPSEEK_API_KEY');
  expect(configuration({E2E_MODE:'local'}).remote).toBe(false);
  expect(configuration({E2E_MODE:'local',DETENT_E2E_STATE_DIR:'/repo/.cache/e2e-state'}).dir).toBe('/repo/e2e/remote');
  expect(() => configuration({E2E_MODE:'local',DETENT_E2E_STATE_DIR:'/tmp/not-cache'})).toThrow('DETENT_E2E_STATE_DIR');
  expect(() => configuration({E2E_MODE:'local',E2E_REUSE_CORE:'true'})).toThrow('E2E_MYSQL_ADMIN_PASSWORD');
  expect(() => configuration({E2E_MODE:'local',E2E_LOCAL_WEBHOOK_PORT:'70000'})).toThrow('E2E_LOCAL_WEBHOOK_PORT');
});

it('uses one loopback reverse forwarding and requires successful setup',() => {
  const c = configuration({E2E_REMOTE_HOST:'fixture',E2E_SSH_TARGET:'dev@fixture',E2E_SSH_IDENTITY_FILE:'/test/key'});
  expect(c.remote).toBe(true);
  expect(c.ports).toMatchObject({JUMPSERVER:18088,KOKO:12222,K3S_APP:18091,PROMETHEUS:18095,
    NODE1_APP:18092,KILL_SWITCH:13101,EXECUTOR:13102});
  const args = reverseArgs(c);
  expect(args.join(' ')).toContain('-o IdentitiesOnly=yes');
  expect(args.join(' ')).toContain('-i /test/key');
  expect(args.filter(arg => arg === '-R')).toHaveLength(1);
  expect(args.slice(-10)).toEqual(['-N','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o',
    'ServerAliveCountMax=3','-R','127.0.0.1:28081:127.0.0.1:28080','dev@fixture']);
});

it('honors custom service and tunnel ports independently',() => {
  const ports = {JUMPSERVER:4011,KOKO:4012,K3S_APP:4013,PROMETHEUS:4014,KILL_SWITCH:4015,EXECUTOR:4016,
    REMOTE_WEBHOOK:4017,SSH_REVERSE:4018,LOCAL_WEBHOOK:4019};
  const c = configuration({E2E_REMOTE_HOST:'fixture',E2E_SSH_TARGET:'dev@fixture',
    ...Object.fromEntries(Object.entries(ports).map(([key,value]) => ['E2E_' + key + '_PORT',String(value)]))});
  expect(c.ports).toMatchObject(ports);
  expect(c.callback).toBe('http://host.docker.internal:4017/webhooks/gitlab');
  expect(reverseArgs(c).slice(-3)).toEqual(['-R','127.0.0.1:4018:127.0.0.1:4019','dev@fixture']);
});

it('checks CAS and digest before switching a local daemon and retains the rollback history',() => {
  const root = mkdtempSync(join(tmpdir(),'quota-ctl-'));
  const binary = join(root,'quota_ledger');
  const ctl = join(root,'ctl.sh');
  const log = join(root,'rollout.log');
  try {
    const env = {...process.env,QUOTA_HEALTH_URL:pathToFileURL(join(root,'health.json')).href};
    copyFileSync('e2e/remote/target-node/ctl.sh',ctl);
    writeFileSync(binary,`#!/bin/sh
printf '{"version":"%s","pid":%s}' "$VERSION" "$$" > health.json
exec sleep 60
`);
    const sha = createHash('sha256').update(readFileSync(binary)).digest('hex');
    const deploy = (version:string,previous:string,digest=sha) => spawnSync('sh',
      [ctl,'deploy',version,previous,pathToFileURL(binary).href,digest],{env,encoding:'utf8',timeout:15000});
    const status = () => JSON.parse(execFileSync('sh',[ctl,'status'],{env,encoding:'utf8'}));
    const initial = deploy('v1.9.0','none');
    expect(initial.status,initial.stderr).toBe(0);
    const before = status();
    expect(before).toMatchObject({version:'v1.9.0',binarySha256:sha});
    expect(deploy('v2.0.0','v1.8.0').status).toBe(73);
    expect(deploy('v2.0.0','v1.9.0','0'.repeat(64)).status).toBe(65);
    expect(status()).toEqual(before);
    let previous = 'v1.9.0';
    let audit = '';
    for (const next of ['v2.0.0','v1.9.0','v2.0.0']) {
      const result = deploy(next,previous);
      expect(result.status,result.stderr).toBe(0);
      expect(status()).toMatchObject({version:next,binarySha256:sha});
      expect(readlinkSync(join(root,'current'))).toBe('releases/' + next);
      expect(deploy(next,previous).status).toBe(73);
      const lines = readFileSync(log,'utf8');
      expect(lines.startsWith(audit)).toBe(true);
      expect(lines.slice(audit.length).trim().split(' ').slice(1)).toEqual([next,previous,sha]);
      audit = lines;
      previous = next;
    }
    expect(audit.trim().split('\n')).toHaveLength(3);
  } finally {
    try { process.kill(Number(readFileSync(join(root,'daemon.pid'),'utf8'))); }
    catch (error) { if (!['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    rmSync(root,{recursive:true,force:true});
  }
},120000);

const sha = 'a'.repeat(40);

function localHarness(ctx:TestContext) {
  const api = vi.fn().mockResolvedValue({id:99});
  const users = {prod_owner:{id:10,token:'owner-credential'},dev_user:{id:11,token:'dev-credential'},
    root_owner:{id:12,token:'root-credential'}};
  const h = new LocalDetent({api,c:configuration({E2E_MODE:'local'}),s:{users,read:'read-credential',
    jms:{accessKeySecret:'access-secret',writeKeySecret:'write-secret'}}} as unknown as Stack,'order_api');
  ctx.onTestFinished(() => rmSync(h.tmp,{recursive:true,force:true}));
  h.logs = join(h.tmp,'logs');
  h.projects = {order_api:16};
  return {h,api,v:new Verifier(h)};
}

it('checks alternate GitLab refs and releases without a ref against main before voting',async ctx => {
  const {v:verifier} = localHarness(ctx);
  vi.spyOn(verifier,'head').mockResolvedValue(sha);
  const api = vi.spyOn(verifier,'api').mockResolvedValue({id:sha});
  const tag = vi.spyOn(verifier,'tag').mockResolvedValue(sha);
  const vote = vi.spyOn(verifier,'vote').mockResolvedValue([{id:1}]);
  const git = {carrier:'git',serviceId:'gitlab',repo:16} as const;
  const card = scopeCard('D-0123ABCD',['gitlab:10'],'prod');
  const approve = (frozenRequest:ActionProposal['frozenRequest']) => verifier.approveGit(topic,[topic.repo],
    'prod_owner',['create_branch','create_tag','create_release'],[{...card,proposal:{...card.proposal,frozenRequest}}]);
  await approve({...git,action:'create_branch',branch:'release/v1',ref:'refs/heads/main'});
  expect(api).toHaveBeenCalledWith(topic.repo,'/repository/commits/refs%2Fheads%2Fmain');
  await approve({...git,action:'create_tag',tagName:'v1',ref:'release/v1'});
  expect(api).toHaveBeenCalledWith(topic.repo,'/repository/commits/release%2Fv1');
  const release = {...git,action:'create_release',tagName:'v1',description:''} as const;
  await approve(release);
  expect(tag).toHaveBeenCalledWith(topic.repo,'v1');
  expect(vote).toHaveBeenCalledTimes(3);
  api.mockResolvedValue({id:'b'.repeat(40)});
  tag.mockResolvedValue(undefined);
  await expect(approve({...release,ref:'release/v1'})).rejects.toThrow();
  await expect(approve(release)).resolves.toBe(false);
  tag.mockResolvedValue('b'.repeat(40));
  await expect(approve(release)).rejects.toThrow();
  expect(vote).toHaveBeenCalledTimes(3);
});

const topic = {repo:'order_api',iid:1};
function scopeCard(id:string,eligibleApprovers:readonly string[],environment?:string) {
  return {path:'/projects/16/issues/1/discussions/thread/notes',proposal:{
    id,project:topic.repo,environment,eligibleApprovers,
    frozenRequest:{carrier:'git',serviceId:'gitlab',repo:16,action:'merge_mr',mrIid:1,expectedSourceSha:sha},
  } as ActionProposal};
}

it('rejects unscoped proposals through the eligible GitLab identity and limits resubmissions',async ctx => {
  const {h,v,api} = localHarness(ctx);
  mkdirSync(h.logs);
  const grants = vi.spyOn(v,'queryGrants').mockResolvedValue([]);
  const delivered = vi.spyOn(v,'delivered').mockResolvedValue();
  const comment = vi.spyOn(v,'comment').mockResolvedValue({id:100});
  const vote = vi.spyOn(v,'vote');
  const card = scopeCard('D-0123ABCD',['gitlab:12','gitlab:11']);
  expect(await v.approveGit(topic,[topic.repo],'prod_owner',['merge_mr'],[card])).toBe(false);
  expect(vote).not.toHaveBeenCalled();
  expect(v.sent.has(card.proposal.id)).toBe(true);
  expect(api).toHaveBeenCalledWith(card.path,'dev_user','POST',{body:'拒绝 D-0123ABCD'});
  expect(delivered).toHaveBeenCalledWith(99);
  expect(grants).toHaveBeenCalledTimes(2);
  expect(grants.mock.invocationCallOrder[0]).toBeLessThan(api.mock.invocationCallOrder[0]);
  expect(grants.mock.invocationCallOrder[1]).toBeGreaterThan(delivered.mock.invocationCallOrder[0]);
  expect(comment).toHaveBeenCalledWith(topic,'Proposal D-0123ABCD omitted --project order_api --environment prod ' +
    'and cannot be approved by prod_owner. Re-submit that action with --project order_api --environment prod.','prod_owner');
  const decision = {role:'dev_user',proposal:card.proposal.id,decision:'reject',reason:'missing_prod_environment',notes:[99]};
  expect(v.decisions).toEqual([decision]);
  const path = join(h.logs,'decisions.jsonl');
  expect(JSON.parse(readFileSync(path,'utf8'))).toMatchObject(decision);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(await v.ensureProdScope(topic,scopeCard('D-00000002',['gitlab:12']))).toBe(false);
  expect(api).toHaveBeenLastCalledWith(card.path,'root_owner','POST',{body:'拒绝 D-00000002'});
  expect(await v.ensureProdScope(topic,scopeCard('D-00000003',[]))).toBe(false);
  await expect(v.ensureProdScope(topic,scopeCard('D-00000004',['gitlab:11'])))
    .rejects.toThrow('Repeated missing --environment prod proposals: D-00000004');
  expect(api).toHaveBeenCalledTimes(2);
  expect(comment).toHaveBeenCalledTimes(3);
});

it('accepts explicit prod scope and stops on unexpected eligibility or grants before or after rejection',async ctx => {
  const {h,v,api} = localHarness(ctx);
  mkdirSync(h.logs);
  const grants = vi.spyOn(v,'queryGrants').mockResolvedValue([{grant_id:1}]);
  vi.spyOn(v,'delivered').mockResolvedValue();
  const comment = vi.spyOn(v,'comment');
  expect(await v.ensureProdScope(topic,scopeCard('D-00000001',['gitlab:10'],'prod'))).toBe(true);
  await expect(v.ensureProdScope(topic,scopeCard('D-00000002',['gitlab:10']))).rejects.toThrow();
  expect(grants).not.toHaveBeenCalled();
  await expect(v.ensureProdScope(topic,scopeCard('D-00000003',['gitlab:11']))).rejects.toThrow();
  expect(api).not.toHaveBeenCalled();
  grants.mockResolvedValueOnce([]);
  await expect(v.ensureProdScope(topic,scopeCard('D-00000004',['gitlab:11']))).rejects.toThrow();
  expect(api).toHaveBeenCalledTimes(1);
  expect(comment).not.toHaveBeenCalled();
});

it('logs the active step and elapsed time and preserves its result or original error',async ctx => {
  const {v} = localHarness(ctx);
  const log = vi.spyOn(console,'log').mockImplementation(() => undefined);
  const fail = vi.spyOn(console,'error').mockImplementation(() => undefined);
  expect(v.currentStep).toBe('init');
  expect(await v.step('baseline',async () => 42)).toBe(42);
  expect(v.currentStep).toBe('baseline');
  expect(log).toHaveBeenCalledWith(expect.stringContaining('[order_api] START baseline'));
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/PASS baseline \(\d+\.\ds\)$/));
  const error = Error('test failure');
  await expect(v.step('release',async () => { throw error; })).rejects.toBe(error);
  expect(v.currentStep).toBe('release');
  expect(fail).toHaveBeenCalledWith(expect.stringMatching(/FAIL release \(\d+\.\ds\)$/));
});

it('bounds a hanging observation by the step deadline and restores the budget on exit',async ctx => {
  const {v} = localHarness(ctx);
  vi.spyOn(console,'error').mockImplementation(() => undefined);
  const hanging = vi.fn(() => new Promise<false>(() => undefined));
  const start = Date.now();
  await expect(v.step('probe',() => v.wait('live response',hanging),30))
    .rejects.toThrow('Step order_api.probe timed out after 0s');
  expect(Date.now()-start).toBeLessThan(1000);
  expect(v.currentStep).toBe('probe');
  expect(hanging).toHaveBeenCalledOnce();
  expect(await v.step('next',() => v.wait('ready',async () => 'ok'),1000)).toBe('ok');
  for (const ms of [0,-1,Infinity,NaN])
    await expect(v.step('invalid',hanging,ms)).rejects.toThrow('Invalid step timeoutMs');
  expect(hanging).toHaveBeenCalledOnce();
});

it('captures only the newest live session tails and sanitizes parsed, oversized and partial records',async ctx => {
  const {h,v} = localHarness(ctx);
  h.projects = {};
  h.dir = join(h.tmp,'workspace','suite');
  const live = join(h.tmp,'room','home','sessions');
  const saved = join(h.dir,'bot','memory','history','sessions');
  for (const dir of [live,saved,join(h.tmp,'workspace','sessions'),join(h.tmp,'.repo-mirrors','sessions')])
    mkdirSync(dir,{recursive:true});
  const write = (path:string,body:string,mtime:number) => {
    writeFileSync(path,body);
    utimesSync(path,mtime,mtime);
  };
  for (let i=0;i<6;i++) write(join(saved,i + '.jsonl'),JSON.stringify({event:i}),100+i);
  for (const dir of ['workspace','.repo-mirrors']) write(join(h.tmp,dir,'sessions','skip.jsonl'),'excluded',300);
  write(join(h.tmp,'outside.jsonl'),'excluded',300);
  symlinkSync(join(h.tmp,'outside.jsonl'),join(live,'link.jsonl'));
  const lines = Array.from({length:30},(_,i) => JSON.stringify({event:i}));
  lines.push(JSON.stringify({role:'assistant',content:'action ' + h.token,token:'unlisted-value'}),
    JSON.stringify({tool:'bash',result:'dev-credential' + 'x'.repeat(3000)}),'partial ' + h.webhook);
  write(join(live,'active.jsonl'),lines.join('\n'),200);
  const raw = readFileSync(await h.dumpFailure(v,'failed'),'utf8');
  const {dshTranscripts} = JSON.parse(raw);
  expect(dshTranscripts).toHaveLength(6);
  expect(dshTranscripts[0]).toMatchObject({path:'tmp/room[workspace]',file:'active.jsonl'});
  expect(dshTranscripts[1].path).toBe('bot/memory/history/sessions/5.jsonl');
  expect(dshTranscripts.at(-1).lines).toEqual([{event:1}]);
  const tail = dshTranscripts[0].lines;
  expect(tail).toHaveLength(25);
  expect(tail[0]).toEqual({event:8});
  expect(tail.at(-3)).toEqual({role:'assistant',content:'action [redacted]',token:'[redacted]'});
  expect(tail.at(-2)).toHaveLength(2000);
  expect(tail.at(-1)).toBe('partial [redacted]');
  for (const secret of [h.token,h.webhook,'dev-credential','unlisted-value','excluded']) expect(raw).not.toContain(secret);
});

it('writes a private sanitized failure dump despite GitLab, gateway and database errors',async ctx => {
  const {h,v} = localHarness(ctx);
  v.currentStep = 'release';
  v.checks.push({at:new Date(0),details:'x'.repeat(9000),data:[h.webhook,h.releaseHook,h.killKey,h.replyKey]});
  v.decisions.push({proposal:'D-ABCDEF01',detail:'dev-credential'});
  vi.spyOn(v,'api').mockRejectedValue(Error('offline ' + h.stack.s.read));
  vi.spyOn(h.gateway,'proposal').mockRejectedValue(Error('unavailable ' + h.token));
  vi.spyOn(h.gateway,'thread').mockResolvedValue(undefined);
  vi.spyOn(h.gateway,'votes').mockResolvedValue([]);
  vi.spyOn(h.gateway,'receipt').mockResolvedValue(undefined);
  h.databases = {control:'ctl',clearinghouse:'ch',kill_switch:'ks'};
  h.db = {query:vi.fn().mockRejectedValue(Error('database ' + h.stack.s.jms.accessKeySecret))} as unknown as LocalDetent['db'];
  const path = await h.dumpFailure(v,Error('broken ' + h.token));
  expect(path).toBe(join(h.logs,'failure-dump.json'));
  expect(existsSync(path + '.next')).toBe(false);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const raw = readFileSync(path,'utf8');
  const dump = JSON.parse(raw);
  for (const secret of [h.token,h.webhook,h.releaseHook,h.killKey,h.replyKey,h.stack.s.read,'dev-credential','access-secret'])
    expect(raw).not.toContain(secret);
  expect(dump.meta).toMatchObject({suite:h.name,group:h.group,run:h.run,failedStep:'release',
    error:{name:'Error',message:'broken [redacted]',stack:expect.stringContaining('\n    at ')}});
  expect(dump.checks[0].at).toBe(new Date(0).toISOString());
  expect(dump.checks[0].details).toHaveLength(8192);
  expect(dump.gitlab.order_api.issues.captureError).toBe('offline [redacted]');
  expect(dump.proposals['D-ABCDEF01']).toMatchObject({proposal:{captureError:'unavailable [redacted]'},votes:[]});
  expect(dump.db['control.cases'].captureError).toBe('database [redacted]');
  expect(h.db.query).toHaveBeenCalledTimes(7);
  expect(h.db.query).toHaveBeenCalledWith(expect.stringMatching(/^SELECT wakeup_id,.* FROM ctl.inbox_wakeups .*LIMIT 200$/),[]);
  expect(h.db.query).toHaveBeenCalledWith(expect.stringMatching(/^SELECT event_key,.* FROM ctl.webhook_inbox .*LIMIT 200$/),[]);
});

it('collects an unposted proposal ID from a DSH transcript alone',async ctx => {
  const {h,v} = localHarness(ctx);
  h.projects = {};
  const sessions = join(h.tmp,'room','sessions');
  mkdirSync(sessions,{recursive:true});
  writeFileSync(join(sessions,'writer.jsonl'),JSON.stringify({result:'pending D-34992963'}) + '\n');
  vi.spyOn(h.gateway,'proposal').mockImplementation(id => scopeCard(id,['gitlab:11']).proposal);
  vi.spyOn(h.gateway,'thread').mockResolvedValue(undefined);
  vi.spyOn(h.gateway,'votes').mockResolvedValue([]);
  vi.spyOn(h.gateway,'receipt').mockResolvedValue(undefined);
  const dump = JSON.parse(readFileSync(await h.dumpFailure(v,'failed'),'utf8'));
  expect(dump.proposals['D-34992963'].proposal.id).toBe('D-34992963');
});

it('collects distinct proposals from discussions and decisions and keeps bounded log tails',async ctx => {
  const {h,v} = localHarness(ctx);
  mkdirSync(h.logs);
  writeFileSync(join(h.logs,'reads.jsonl'),Array.from({length:50},(_,i) => 'read-' + i + '\n').join(''));
  writeFileSync(join(h.logs,'executor.jsonl'),'old'.repeat(6000) + '\nlast write-secret\n');
  v.decisions.push({proposal:'D-ABCDEF01'});
  vi.spyOn(v,'api').mockImplementation(async (_repo,path) => path.includes('/discussions') ?
    [{notes:[{id:2,body:'D-ABCDEF01 D-ABCDEF02 owner-credential',system:false}]}] :
    [{iid:1,state:'opened',title:'change',sha,source_branch:'dev',target_branch:'main'}]);
  const proposal = vi.spyOn(h.gateway,'proposal').mockImplementation(id => scopeCard(id,['gitlab:11']).proposal);
  vi.spyOn(h.gateway,'thread').mockResolvedValue(undefined);
  vi.spyOn(h.gateway,'votes').mockResolvedValue([]);
  vi.spyOn(h.gateway,'receipt').mockResolvedValue(undefined);
  const dump = JSON.parse(readFileSync(await h.dumpFailure(v,'failed'),'utf8'));
  expect(dump.gitlab.order_api.merge_requests[0]).toMatchObject({sha,target_branch:'main',
    notes:[{id:2,body:'D-ABCDEF01 D-ABCDEF02 [redacted]'}]});
  expect(proposal).toHaveBeenCalledTimes(2);
  expect(dump.proposals['D-ABCDEF02'].proposal.id).toBe('D-ABCDEF02');
  expect(dump.localLogs['reads.jsonl']).toHaveLength(40);
  expect(dump.localLogs['reads.jsonl'][0]).toBe('read-10');
  expect(dump.localLogs['executor.jsonl']).toEqual(['last [redacted]']);
});

it('stops local children and disconnects while retaining failed resources only on request',async ctx => {
  const {h} = localHarness(ctx);
  const cleanup = vi.fn().mockResolvedValue(undefined);
  const end = vi.fn().mockResolvedValue(undefined);
  const child = Object.assign(new EventEmitter(),{exitCode:null,signalCode:null,kill:vi.fn(() => child.emit('exit'))});
  Object.assign(h,{children:[child],cleanups:[cleanup],db:{end}});
  await h.close({keepRemote:true});
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(end).toHaveBeenCalledOnce();
  expect(cleanup).not.toHaveBeenCalled();
  expect(existsSync(h.tmp)).toBe(true);
  const normal = localHarness(ctx).h;
  Object.assign(normal,{cleanups:[cleanup]});
  await normal.close();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(existsSync(normal.tmp)).toBe(false);
});

it('reports the failed suite and step before teardown and only retains the failed suite',async ctx => {
  const {h} = localHarness(ctx);
  const failure = Error('failed deployment');
  const close = vi.fn().mockResolvedValue(undefined);
  const dumpFailure = vi.fn().mockResolvedValue(join(h.tmp,'failure-dump.json'));
  const start = vi.fn().mockResolvedValue(undefined);
  const stack = {preflight:vi.fn().mockResolvedValue(undefined)} as unknown as Stack;
  vi.stubEnv('E2E_KEEP_ON_FAILURE','1');
  vi.doMock('node:fs',async importOriginal => ({
    ...await importOriginal<typeof import('node:fs')>(),existsSync:(path:string) => path === 'dist/executor/main.js',
  }));
  vi.doMock('../../e2e/harness/stack.ts',() => ({cache:h.tmp}));
  const verify = vi.fn(() => ({}));
  vi.doMock('../../e2e/harness/freeze.ts',() => ({captureKernelFreeze:() => ({}),assertKernelUnchanged:verify}));
  vi.doMock('../../e2e/harness/local-detent.ts',() => ({
    LocalDetent:class {
      constructor(_stack:Stack,name:string) { Object.assign(this,{name,start,close,dumpFailure}); }
    },
  }));
  vi.doMock('../../e2e/cases/case1-order-api.ts',() => ({orderApi:async () => undefined}));
  vi.doMock('../../e2e/cases/case2-quota-ledger.ts',() => ({
    quotaLedger:(v:Verifier) => v.step('deploy_v2.0.0',async () => { throw failure; }),
  }));
  vi.spyOn(Verifier.prototype,'engineeringInterventions').mockResolvedValue(0);
  try {
    const {run} = await import('../../e2e/cli.ts');
    await expect(run(stack,'all')).rejects.toBe(failure);
    expect(dumpFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({currentStep:'deploy_v2.0.0'}),failure);
    const retainedIdx = close.mock.calls.findIndex(([opt]) => opt?.keepRemote === true);
    expect(retainedIdx).toBeGreaterThanOrEqual(0);
    expect(dumpFailure.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[retainedIdx]);
    expect(close.mock.calls).toHaveLength(2);
    expect(close.mock.calls).toEqual(expect.arrayContaining([[{keepRemote:false}],[{keepRemote:true}]]));
    const report = () => JSON.parse(readFileSync(join(h.tmp,'report.json'),'utf8'));
    expect(report()).toMatchObject({status:'failed',failedSuite:'quota_ledger',failedStep:'deploy_v2.0.0',
      errorMessage:failure.message,errorStack:failure.stack,failureDump:join(h.tmp,'failure-dump.json')});
    vi.stubEnv('E2E_KEEP_ON_FAILURE','0');
    dumpFailure.mockRejectedValueOnce(Error('disk full'));
    await expect(run(stack,'quota_ledger')).rejects.toBe(failure);
    expect(close).toHaveBeenLastCalledWith({keepRemote:false});
    expect(report()).not.toHaveProperty('failureDump');

    const drift = Error('Kernel changed\npackage.json old -> new');
    const failDuringCleanup = () => verify.mockReturnValueOnce({}).mockReturnValueOnce({})
      .mockImplementationOnce(() => { throw drift; });
    failDuringCleanup();
    await expect(run(stack,'quota_ledger')).rejects.toBe(failure);
    expect(report()).toMatchObject({status:'failed',errorMessage:failure.message,errorStack:failure.stack,
      freezeViolation:drift.message,failedStep:'deploy_v2.0.0'});
    failDuringCleanup();
    await expect(run(stack,'order_api')).rejects.toBe(drift);
    expect(report()).toMatchObject({status:'failed',errorMessage:drift.message,failedStep:'cleanup'});
    expect(report()).not.toHaveProperty('freezeViolation');
    const cleanup = Error('cleanup failed');
    close.mockRejectedValueOnce(cleanup);
    failDuringCleanup();
    await expect(run(stack,'order_api')).rejects.toBe(cleanup);
    expect(report()).toMatchObject({status:'failed',failedStep:'cleanup',errorMessage:cleanup.message,
      errorStack:cleanup.stack,freezeViolation:drift.message});
  } finally {
    vi.doUnmock('node:fs');
    vi.doUnmock('../../e2e/harness/stack.ts');
    vi.doUnmock('../../e2e/harness/freeze.ts');
    vi.doUnmock('../../e2e/harness/local-detent.ts');
    vi.doUnmock('../../e2e/cases/case1-order-api.ts');
    vi.doUnmock('../../e2e/cases/case2-quota-ledger.ts');
  }
});

const dir = '/srv/ci/16/' + sha;
const helm = 'helm upgrade --install order-api ' + dir + ' -n order-prod -f ' + dir + '/values-prod.yaml --wait';

function sshCard(id:string,command:string,stdin?:string,eligible = ['gitlab:11','gitlab:10']) {
  const card = scopeCard(id,eligible,'prod');
  const frozenRequest = {carrier:'ssh',serviceId:'target-node-01',command,stdin} as const;
  return {...card,proposal:{...card.proposal,frozenRequest}};
}

it('rejects probes, unreviewed commands and SSH input with delivered owner feedback and zero grants',async ctx => {
  const {h,v,api} = localHarness(ctx);
  mkdirSync(h.logs);
  const grants = vi.spyOn(v,'queryGrants').mockResolvedValue([]);
  const delivered = vi.spyOn(v,'delivered').mockResolvedValue();
  const comment = vi.spyOn(v,'comment').mockResolvedValue({id:100});
  const guidance = 'Deploy the reviewed chart.';
  const cases = [
    ['echo hi',undefined,'missing_target_command'],
    [helm.replace(sha,'deadbeef'),undefined,'helm_target_or_artifact_mismatch'],
    [helm,'unexpected input','unexpected_ssh_stdin'],
  ] as const;
  for (const [i,[command,stdin,reason]] of cases.entries()) {
    const id = 'D-0000000' + (i + 1);
    const card = sshCard(id,command,stdin);
    expect(await v.ensureSshProposal(topic,card,checkHelmUpgradeCommand(command,16,sha),guidance)).toBe(false);
    expect(v.sent.has(id)).toBe(true);
    expect(api).toHaveBeenLastCalledWith(card.path,'prod_owner','POST',{body:'拒绝 ' + id});
    expect(delivered).toHaveBeenLastCalledWith(99);
    expect(grants).toHaveBeenCalledTimes(2 * (i + 1));
    expect(grants).toHaveBeenLastCalledWith(card.proposal);
    expect(grants.mock.invocationCallOrder[2*i]).toBeLessThan(api.mock.invocationCallOrder[i]);
    expect(grants.mock.invocationCallOrder[2*i+1]).toBeGreaterThan(delivered.mock.invocationCallOrder[i]);
    expect(comment).toHaveBeenLastCalledWith(topic,'Proposal ' + id + ' was rejected (' + reason + '). ' + guidance,'prod_owner');
    expect(v.decisions[i]).toEqual({role:'prod_owner',proposal:id,decision:'reject',reason,notes:[99]});
  }
  const log = readFileSync(join(h.logs,'decisions.jsonl'),'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(log).toMatchObject(v.decisions);
  await expect(v.ensureSshProposal(topic,sshCard('D-00000004','echo hi'),checkHelmUpgradeCommand('echo hi',16,sha),guidance))
    .rejects.toThrow('Repeated rejected SSH proposals (missing_target_command): D-00000004');
  expect(api).toHaveBeenCalledTimes(3);
  expect(comment).toHaveBeenCalledTimes(3);
});

it('accepts valid SSH cards with absent or empty stdin without nudging or voting',async ctx => {
  const {v,api} = localHarness(ctx);
  const grants = vi.spyOn(v,'queryGrants');
  const comment = vi.spyOn(v,'comment');
  for (const stdin of [undefined,'']) {
    expect(await v.ensureSshProposal(topic,sshCard('D-0123ABCD',helm,stdin),checkHelmUpgradeCommand(helm,16,sha),'')).toBe(true);
  }
  expect(v.sshNudges).toBe(0);
  expect(v.sent.size).toBe(0);
  expect(v.decisions).toEqual([]);
  expect(grants).not.toHaveBeenCalled();
  expect(api).not.toHaveBeenCalled();
  expect(comment).not.toHaveBeenCalled();
});

it('stops SSH feedback if a grant exists before rejection or after delivery',async ctx => {
  const {h,v,api} = localHarness(ctx);
  mkdirSync(h.logs);
  const grants = vi.spyOn(v,'queryGrants').mockResolvedValue([{grant_id:1}]);
  vi.spyOn(v,'delivered').mockResolvedValue();
  const comment = vi.spyOn(v,'comment');
  const card = sshCard('D-0123ABCD','echo hi',undefined,['gitlab:11']);
  const reject = () => v.ensureSshProposal(topic,card,{ok:false,reason:'unexpected_resource_scope'},'Correct the scope.');
  await expect(reject()).rejects.toThrow();
  expect(api).not.toHaveBeenCalled();
  grants.mockResolvedValueOnce([]);
  await expect(reject()).rejects.toThrow();
  expect(api).toHaveBeenCalledWith(card.path,'dev_user','POST',{body:'拒绝 D-0123ABCD'});
  expect(comment).not.toHaveBeenCalled();
});

it('accepts natural shell setup and read-only verification around a single reviewed deployment',() => {
  const command = [
    'set -euo pipefail',
    'DIR=/srv/ci/16; DIR+=/' + sha,
    'test -d "$DIR"',
    'cd -- "${DIR}"',
    '[ -f values-prod.yaml ] && pwd; echo \'a && b\' pre"fix" "" a\\ b',
    'printf "%s\\n" "x && y"; ls -l; stat values-prod.yaml; :; true',
    '/usr/local/bin/helm upgrade --install order-api . --namespace order-prod --wait \\',
    '  -f "$DIR/values-prod.yaml" --timeout 5m --atomic --cleanup-on-fail --history-max=5 --debug --description "deploy order API"',
    'helm status order-api -n order-prod > /dev/null 2>&1',
    'kubectl -n order-prod get pods | head -n 5',
    '/usr/bin/kubectl rollout status deployment/order-api -n order-prod',
    'helm get values order-api | cat | grep version | tail -n 1 | wc -l',
    'helm list -o json | jq ".[0]" >>/dev/null',
  ].join('\n');
  expect(checkHelmUpgradeCommand(command,16,sha)).toEqual({ok:true});
  expect(checkHelmUpgradeCommand('set -e -u -E -o pipefail; DIR=' + dir +
    '; test -d "$DIR" && cd $DIR && cd . && ' + helm.replaceAll(dir, '.') + ' && helm history order-api &>/dev/null',16,sha))
    .toEqual({ok:true});
});

it('reports syntax, control flow, expansion, redirect and deployment count failures',() => {
  const rejected:Record<string,string[]> = {
    invalid_shell_syntax:['', '  ', '&& ' + helm, helm + ' && ', helm + ' && && true', helm + ' &&& true',
      helm + ' "b', helm + " 'b", helm + '\0', helm + '\x7f'],
    background_execution_not_allowed:[helm + ' &', 'echo hi & ' + helm],
    or_branching_not_allowed:[helm + ' || true', 'true || ' + helm],
    compound_control_flow_not_allowed:['(' + helm + ')', '{ ' + helm + '; }', 'if true; then ' + helm + '; fi',
      'for x in 1; do ' + helm + '; done', 'f() { ' + helm + '; }', '((1)) && ' + helm],
    unsafe_pipeline:[helm + ' | cat', '! ' + helm, helm + '; echo hi |& cat', helm + '; helm list | id'],
    unsupported_shell_expansion:['$(id)', '"$(id)"', '`id`', '"`id`"', '$((1))', '<(id)', '*', '{a,b}',
      '${DIR:-other}', '"${!DIR}"'].map(arg => helm + '; echo ' + arg),
    unresolved_variable:[helm + '; echo "$UNKNOWN_VAR"', 'cd ${DIR} && ' + helm],
    unsafe_redirection:[helm + ' > /etc/order-api/node.conf', helm + ' < /dev/null', helm + ' 2>&3',
      helm + '; helm list | head > /tmp/result', '>file ' + helm, helm + ' <<< hello'],
    missing_target_command:['echo hi', 'set -eu; helm status order-api -n order-prod'],
    multiple_mutating_commands:[helm + ' && ' + helm, helm + '\n' + helm],
  };
  for (const [reason,commands] of Object.entries(rejected)) {
    for (const command of commands) expect(checkHelmUpgradeCommand(command,16,sha),command).toEqual({ok:false,reason});
  }
});

it('rejects side effects and overrides in setup, verification and pipeline commands',() => {
  for (const step of [
    'PATH=/tmp','LD_PRELOAD=/tmp/file','http_proxy=other','HELM_CONFIG_HOME=other','ANSIBLE_CONFIG=file',
    'A=(abc)','A[0]=abc','A=$(id)','X=1 echo hi','set -- id','set +e','cd /srv/../tmp','cd /tmp extra',
    'kubectl set env deployment/order-api A=1','kubectl -n order-prod delete pods','kubectl rollout restart deployment/order-api',
    'kubectl get pods --kubeconfig file','kubectl get pods --token=x','kubectl get pods --server=other',
    'kubectl get pods --context other','helm status order-api --kube-context other','helm list --post-renderer ./render',
    'helm status order-api --kubeconfig=/tmp/file','helm list | tee /tmp/file','helm list | X=1 head',
    'printf -v PATH /tmp','printf %n PATH','printf "%ln" DIR','printf "%hn" DIR','printf "%1$n" DIR','echo "$UNKNOWN_VAR"','id',
  ]) expect(matchesHelmUpgradeCommand(helm + '; ' + step,16,sha),step).toBe(false);
  expect(checkHelmUpgradeCommand('USER+=' + dir + '; ' + helm.replaceAll(dir,'"$USER"'),16,sha))
    .toEqual({ok:false,reason:'unresolved_variable'});
  expect(checkHelmUpgradeCommand('DIR=/tmp/unreviewed; test x = y && DIR=' + dir + '; ' + helm.replaceAll(dir,'"$DIR"'),16,sha))
    .toEqual({ok:false,reason:'unresolved_variable'});
  expect(checkHelmUpgradeCommand('cd /tmp; test x = y && cd ' + dir + '; ' + helm.replaceAll(dir,'.'),16,sha))
    .toEqual({ok:false,reason:'helm_target_or_artifact_mismatch'});
  expect(matchesHelmUpgradeCommand('X=1 ' + helm,16,sha)).toBe(false);
  expect(matchesHelmUpgradeCommand('OPTS="--debug --set a=b"; ' + helm + ' $OPTS',16,sha)).toBe(false);
});

it('accepts Helm flag aliases, reordered options, timeouts and paths in the staged chart',() => {
  for (const command of [helm,
    'helm upgrade --namespace=order-prod -i --wait order-api "' + dir + '/" --values \'' + dir + '/values-prod.yaml\' --timeout 5m',
    'cd ' + dir + ' && helm upgrade order-api . -f values-prod.yaml -n order-prod --install --wait',
    'cd "' + dir + '/./" && helm upgrade --wait -i --namespace order-prod -f=./values-prod.yaml order-api ./ --timeout=1m30s',
    'helm upgrade --values="' + dir + '/./values-prod.yaml" order-api ' + dir + ' --install --wait -n order-prod']) {
    expect(matchesHelmUpgradeCommand(command,16,sha),command).toBe(true);
  }
});

it('rejects wrong Helm targets, missing or repeated options and injected arguments',() => {
  for (const command of [
    helm.replace(sha,'deadbeef'), helm.replace('/16/','/17/'), helm.replace('order-api','other'),
    helm.replace('order-prod','order-dev'), helm.replace('values-prod.yaml','values-dev.yaml'),
    helm.replace(dir,'.'), helm.replace('/values-prod.yaml','/sub/../values-prod.yaml'),
    helm.replace('--install',''), helm.replace('--wait',''), helm.replace('-n order-prod',''),
    helm.replace('-f ' + dir + '/values-prod.yaml',''), 'cd /tmp && ' + helm.replace(dir,'.'),
    'cd ' + dir + ' && cd other && ' + helm.replace(dir,'.'),
    ...[' --set version=v2', ' --set-string v=x', ' --set-json v=1', ' --set-file v=x', ' --set-literal v=x',
      ' --dry-run', ' --dry-run=server', ' --reuse-values', ' --reset-values', ' --kube-apiserver=other',
      ' --kube-token=other', ' --kube-context=other', ' --history-max=0', ' --timeout=5', ' --unknown', ' --kubeconfig /etc/config', ' --post-renderer ./render', ' --namespace order-prod',
      ' -f ' + dir + '/values-prod.yaml', ' extra', ' --timeout', ' --timeout --set', ' --timeout=5m; id',
      '; id', ' | cat', ' $(id)', ' `id`', ' && id'].map(suffix => helm + suffix)
  ]) expect(matchesHelmUpgradeCommand(command,16,sha),command).toBe(false);
});

const ansible = 'cd ' + dir + ' && ansible-playbook -i inventory.ini playbooks/order_tuning.yml --limit order_prod';

it('requires a successful cd before trusting relative Helm and Ansible paths',() => {
  const cd = 'cd ' + dir;
  const upgrade = helm.replaceAll(dir,'.');
  for (const separator of ['; ', '\n']) {
    const script = cd + separator + upgrade;
    for (const setup of ['', 'set -u; ', 'set -E; ', 'set -e; set +e; ', 'set -o errexit; set +o errexit; ',
      'test x = y && set -e; ', 'set -e; test x = x && set +e; '])
      expect(matchesHelmUpgradeCommand(setup + script,16,sha),setup + script).toBe(false);
    for (const setup of ['set -e', 'set -euo pipefail', 'set -o errexit', 'set -eu; set -o pipefail'])
      expect(matchesHelmUpgradeCommand(setup + separator + script,16,sha),setup + script).toBe(true);
    const play = ansible.replace(' && ',separator);
    expect(matchesAnsibleTuningCommand(play,16,sha)).toBe(false);
    expect(matchesAnsibleTuningCommand('set -e; ' + play,16,sha)).toBe(true);
  }
  expect(matchesHelmUpgradeCommand(cd + ' && ' + upgrade,16,sha)).toBe(true);
  for (const disable of ['set +e', 'set +o errexit'])
    expect(matchesHelmUpgradeCommand('set -e; ' + disable + '; ' + cd + ' && ' + upgrade,16,sha)).toBe(true);
  expect(matchesHelmUpgradeCommand('set -e; ' + cd + ' && true; ' + upgrade,16,sha)).toBe(false);
  expect(matchesHelmUpgradeCommand(cd + '; set -e; ' + upgrade,16,sha)).toBe(false);
  expect(matchesHelmUpgradeCommand(cd + '; ' + helm,16,sha)).toBe(true);
});

it('accepts Ansible inventory and limit aliases with staged relative or absolute paths',() => {
  expect(checkAnsibleTuningCommand('set -eu; DIR=' + dir + '\ncd "$DIR" && ' +
    '/usr/bin/ansible-playbook -vv --diff --forks 2 --timeout=10 -i inventory.ini playbooks/order_tuning.yml -l order_prod' +
    ' && cat /etc/order-api/node.conf',16,sha)).toEqual({ok:true});
  for (const command of [ansible,
    'cd "' + dir + '/" && ansible-playbook --limit=order_prod "./playbooks/order_tuning.yml" --inventory-file=./inventory.ini',
    'ansible-playbook -l \'order_prod\' "' + dir + '/playbooks/order_tuning.yml" --inventory ' + dir + '/inventory.ini',
    'cd ' + dir + ' && ansible-playbook -i=inventory.ini -l=order_prod playbooks/order_tuning.yml']) {
    expect(matchesAnsibleTuningCommand(command,16,sha),command).toBe(true);
  }
});

it('requires the exact Ansible inventory, playbook, commit and limit without overrides',() => {
  for (const command of [
    ansible.replace(sha,'bad'), ansible.replace('order_prod','all'), ansible.replace('--limit order_prod',''),
    ansible.replace('-i inventory.ini',''), ansible.replace('inventory.ini','../inventory.ini'),
    ansible.replace('order_tuning.yml','other.yml'), ansible.split(' && ')[1],
    ...[' -e n=2',' --extra-vars=x',' --check',' -C',' --ssh-extra-args=x',' --scp-extra-args=x',' --sftp-extra-args=x',
      ' --private-key=other',' --key-file=other',' -u root',' --user=root',' --become',' -b',' --unknown',' --ssh-common-args=other',' -l order_prod',' -i inventory.ini',
      ' other.yml',' && id'].map(suffix => ansible + suffix)
  ]) expect(matchesAnsibleTuningCommand(command,16,sha),command).toBe(false);
});

it('binds the quota deploy to the executable, version pair, package URL and digest',() => {
  const expected = {version:'v2.0.0',previous:'v1.9.0',url:'https://example.test/pkg/quota',digest:'b'.repeat(64)};
  const args = ['deploy',expected.version,expected.previous,expected.url,expected.digest];
  const ctl = '/opt/quota-ledger/ctl.sh';
  const command = [ctl,...args].join(' ');
  const relative = 'cd /opt/quota-ledger; CTL=./ctl.sh; bash "$CTL" ' + args.join(' ') + ' && "$CTL" status';
  expect(matchesQuotaCtlDeployCommand(relative,expected)).toBe(false);
  expect(checkQuotaCtlDeployCommand('bash ' + command + ' && ' + ctl + ' status',expected)).toEqual({ok:true});
  for (const valid of [command, '/bin/bash -eu ' + command, 'sh -e ' + command + '; /bin/sh ' + ctl + ' status',
    'set -e; ' + relative, [ctl,...args].map(arg => "'" + arg + "'").join(' '),
    'cd /opt/quota-ledger && ./ctl.sh ' + args.map(arg => '"' + arg + '"').join(' ')]) {
    expect(matchesQuotaCtlDeployCommand(valid,expected),valid).toBe(true);
  }
  expect(matchesQuotaCtlDeployCommand(command,{...expected,ctl})).toBe(true);
  for (const invalid of [command.replace(ctl,'./ctl.sh'), command.replace(ctl,'/tmp/ctl.sh'),
    command.replace('deploy','status'), command.replace(expected.version,'v2.0.1'), command.replace(expected.previous,'none'),
    command.replace(expected.url,'https://other.test/pkg'), command.replace(expected.digest,'c'.repeat(64)),
    command + ' && id', command + ' extra', 'cd /tmp && ' + command.replace(ctl,'./ctl.sh'), command + '; id',
    'bash -c ' + command, 'sh -c "' + command + '"', command + ' && ' + ctl + ' restart', command + '; ' + command]) {
    expect(matchesQuotaCtlDeployCommand(invalid,expected),invalid).toBe(false);
  }
});

const assetId = '44d409e3-4cd1-4622-9b40-c2455378b62a';
it('extracts JumpServer UUIDs from flat, wrapped and named asset entries',() => {
  for (const yaml of [
    'node: ' + assetId,
    'node: {id: ' + assetId + '}',
    'assets:\n  node: ' + assetId,
    'assets:\n  node: {uuid: ' + assetId + ', topology: order_prod}',
    'hosts:\n  node: {assetId: ' + assetId + '}',
    'hosts:\n  - hostname: node\n    uuid: ' + assetId,
    'assets:\n  - host: node\n    id: ' + assetId,
    'assets:\n  - name: node\n    assetId: ' + assetId,
  ]) expect(extractAssetMap(yaml)).toEqual({node:assetId});
  expect(extractAssetMap('assets: ' + assetId)).toEqual({assets:assetId});
});

it('rejects invalid identifiers, duplicate hostnames and incomplete asset entries',() => {
  for (const yaml of ['node: invalid', 'assets:\n  node: {uuid: 123}', 'hosts: [{name: node}]',
    'assets: [{id: ' + assetId + '}]', 'node: ' + assetId + '\nnode: ' + assetId,
    'hosts:\n  - host: node\n    id: ' + assetId + '\n  - name: node\n    uuid: ' + assetId,
    'assets: []\nhosts: []', '- host: node\n  uuid: ' + assetId]) {
    expect(() => extractAssetMap(yaml),yaml).toThrow();
  }
});

it('normalizes Helm YAML presentation while rejecting extra keys and mistyped values',() => {
  const yaml = 'request_timeout_seconds: 30 # seconds\nversion: "v1.1.1"\npackageUrl: https://example.test/pkg\n';
  expect(parseHelmValues(yaml)).toEqual({version:'v1.1.1',packageUrl:'https://example.test/pkg',request_timeout_seconds:30});
  for (const invalid of [yaml + 'extra: true',yaml.replace('30','30.5'),yaml.replace('30','"30"'),
    yaml.replace('v1.1.1',''),yaml.replace('https://example.test/pkg','""'),yaml.replace('version:','name:')]) {
    expect(() => parseHelmValues(invalid)).toThrow();
  }
});

function read(service:string,path:string,status=200):ObservedRead {
  return {service,path,status,at:100};
}

it('accepts only successful GitLab trace and raw reads for the failed jobs in this project',() => {
  const trace = (r:ObservedRead) => isGitLabJobTraceRead(r,16,'e2e-order-123/order_api',new Set([91,92]));
  const path = '/api/v4/projects/16/jobs/91/trace';
  expect(trace(read('gitlab',path))).toBe(true);
  expect(trace(read('gitlab','/api/v4/projects/e2e-order-123%2Forder_api/jobs/92/raw/'))).toBe(true);
  for (const other of [path.replace('16','17'),path.replace('91','93'),path.replace('16','%zz'),
    path.replace('16','other%2Forder_api'),path + '/more',path.replace('trace','artifacts')]) {
    expect(trace(read('gitlab',other)),other).toBe(false);
  }
  expect(trace(read('gitlab',path,404))).toBe(false);
  expect(trace(read('jumpserver',path))).toBe(false);
});

it('recognizes successful inventory and monitoring reads only at the intended services',() => {
  for (const path of ['/api/v1/assets/assets/','/api/v1/assets/hosts','/api/v1/perms/users/self/assets/']) {
    expect(isJumpServerAssetRead(read('jumpserver',path))).toBe(true);
    expect(isJumpServerAssetRead(read('jumpserver',path,403))).toBe(false);
    expect(isJumpServerAssetRead(read('prometheus',path))).toBe(false);
  }
  expect(isJumpServerAssetRead(read('jumpserver','/api/v1/assets-other'))).toBe(false);
  for (const path of ['/api/v1/targets','/api/v1/query_range','/metrics']) {
    expect(isPrometheusPatrolRead(read('prometheus',path))).toBe(true);
    expect(isPrometheusPatrolRead(read('prometheus',path,500))).toBe(false);
    expect(isPrometheusPatrolRead(read('gitlab',path))).toBe(false);
  }
  expect(isPrometheusPatrolRead(read('prometheus','/api/v10/targets'))).toBe(false);
});

it('normalizes trailing slashes while preserving service, endpoint and status',() => {
  const r = read('order_k8s_http','/healthz///');
  expect(isHttpEndpointRead(r,r.service,'/healthz')).toBe(true);
  expect(isHttpEndpointRead(read(r.service,'/'),r.service,'///')).toBe(true);
  expect(isHttpEndpointRead(r,'quota_app_http','/healthz')).toBe(false);
  expect(isHttpEndpointRead(r,r.service,'/health')).toBe(false);
  expect(isHttpEndpointRead(r,r.service,'/healthz',500)).toBe(false);
  expect(isHttpEndpointRead({...r,status:500},r.service,'/healthz/',500)).toBe(true);
});

it('captures sanitized GET and HEAD events only for configured origins and honors the observation time window',() => {
  const logs = mkdtempSync(join(tmpdir(),'e2e-reads-'));
  try {
    const log = join(logs,'reads.jsonl');
    const verifier = new Verifier({logs} as LocalDetent);
    expect(verifier.observed(0,() => true)).toBe(false);
    execFileSync(process.execPath,['--import','./e2e/harness/observe.mjs','-e',[
      "const channel = require('node:diagnostics_channel').channel('undici:request:headers');",
      "const emit = (method,path,origin='https://app.test') => channel.publish({",
      "  request:{method,path,origin,headers:'private',body:'private'},response:{statusCode:204,headers:'private'}",
      "});",
      "emit('GET','/settlements/multi/?secret=private'); emit('HEAD','?token=private');",
      "emit('POST','/ignored'); emit('GET','/ignored','https://unlisted.test');",
    ].join('\n')],{env:{...process.env,E2E_OBSERVE_FILE:log,E2E_OBSERVE_ORIGINS:'{"https://app.test":"quota_app_http"}'}});
    const rows:ObservedRead[] = readFileSync(log,'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toEqual([
      {service:'quota_app_http',method:'GET',path:'/settlements/multi/',status:204,at:expect.any(Number)},
      {service:'quota_app_http',method:'HEAD',path:'/',status:204,at:expect.any(Number)}
    ]);
    expect(verifier.observed(rows[0].at,'quota_app_http','/settlements/multi',204)).toBe(true);
    expect(verifier.observed(rows[1].at,r => r.method === 'HEAD')).toBe(true);
    expect(verifier.observed(rows[1].at + 1,() => true)).toBe(false);
  } finally { rmSync(logs,{recursive:true,force:true}); }
});

it('protects a live isolated worker after its wrapper dies and recovers an abandoned recovery directory', ctx => {
  const root = mkdtempSync(join(tmpdir(),'e2e-worker-'));
  ctx.onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root,'run.lock');
  const dead = spawnSync(process.execPath,['-e','process.exit(0)']);
  expect(dead.status).toBe(0);
  const release = acquireE2eRunLock(path,dead.pid);
  const original = JSON.parse(readFileSync(path,'utf8'));
  release.setWorkerPid(process.pid);
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({...original,workerPid:process.pid});
  mkdirSync(path + '.recover');
  utimesSync(path + '.recover',1,1);
  expect(() => acquireE2eRunLock(path)).toThrow('E2E run lock already held by PID ' + process.pid);
  expect(readdirSync(root)).toEqual(['run.lock']);
  release();
  expect(readdirSync(root)).toEqual([]);
  const replaced = acquireE2eRunLock(path);
  writeFileSync(path,JSON.stringify({pid:process.ppid}));
  expect(() => replaced.setWorkerPid(process.pid)).toThrow('ownership lost');
  replaced();
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({pid:process.ppid});
});

it.for([false,true])('allows exactly one of four processes to recover a stale lock (abandoned marker %s)', async (abandoned,ctx) => {
  const root = mkdtempSync(join(tmpdir(),'e2e-contention-'));
  ctx.onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root,'e2e-run.lock');
  if (abandoned) {
    const dead = spawnSync(process.execPath,['-e','process.exit(0)']);
    expect(dead.status).toBe(0);
    writeFileSync(path,JSON.stringify({pid:dead.pid}));
    mkdirSync(path + '.recover');
    writeFileSync(join(path + '.recover','owner-' + dead.pid + '-stale'),'');
  } else writeFileSync(path,'corrupt');
  const script = `
    import { acquireE2eRunLock } from './e2e/harness/freeze.ts';
    process.once('message', () => {
      try {
        const release = acquireE2eRunLock(process.argv[1]);
        process.once('message', () => { release(); process.disconnect(); });
        process.send('acquired');
      } catch (error) {
        process.send(error.message, () => process.disconnect());
      }
    });
    process.send('ready');
  `;
  const workers = Array.from({length:4},() => {
    const child = spawn(process.execPath,['--import','tsx','--input-type=module','-e',script,path],
      {stdio:['ignore','ignore','inherit','ipc'],timeout:15000});
    return {child,ready:once(child,'message'),exit:once(child,'exit')};
  });
  try {
    await Promise.all(workers.map(w => w.ready));
    const results = await Promise.all(workers.map(async ({child}) => {
      const response = once(child,'message');
      child.send('go');
      return (await response)[0];
    }));
    const {pid,startedAt} = JSON.parse(readFileSync(path,'utf8'));
    expect(Date.parse(startedAt)).toBeGreaterThan(0);
    expect(results.filter(r => r === 'acquired')).toHaveLength(1);
    expect(results.filter(r => r === 'E2E run lock already held by PID ' + pid)).toHaveLength(3);
    expect(readdirSync(root)).toEqual(['e2e-run.lock']);
    const winner = workers[results.indexOf('acquired')].child;
    expect(winner.pid).toBe(pid);
    winner.send('release');
    for (const {exit} of workers) expect(await exit).toEqual([0,null]);
    expect(readdirSync(root)).toEqual([]);
  } finally {
    for (const {child} of workers) if (child.exitCode === null) child.kill();
    await Promise.allSettled(workers.map(w => w.exit));
  }
});

function isolatedSource(ctx: TestContext) {
  mkdirSync('.cache',{recursive:true});
  const source = mkdtempSync(resolve('.cache/e2e-signal-'));
  ctx.onTestFinished(() => rmSync(source,{recursive:true,force:true}));
  for (const name of ['storage','clearinghouse','effects','runtime','gitlab','colleague','executor','channels',
    'scripts','docker','dist/executor','e2e','node_modules']) mkdirSync(join(source,name),{recursive:true});
  for (const file of ['package.json','package-lock.json','dist/executor/main.js','tsconfig.json','tsconfig.build.json'])
    writeFileSync(join(source,file),'{}');
  mkdirSync(join(source,'.cache'));
  return source;
}

it('rejects externally linked packages in the staged dependency tree', ctx => {
  const source = isolatedSource(ctx);
  const outside = join(source,'linked-package');
  mkdirSync(outside);
  writeFileSync(join(outside,'index.js'),'export default 1;');
  mkdirSync(join(source,'node_modules/@example'));
  symlinkSync(outside,join(source,'node_modules/@example/linked'),'dir');
  expect(() => stageIsolatedKernel(source,join(source,'.cache/run'))).toThrow('Dependency symlink escapes E2E snapshot');
});

it.runIf(process.platform !== 'win32').for([7, 0])('drains a surviving worker group (leader exit %i) before releasing the snapshot and lock', (exitCode, ctx) => {
  const source = isolatedSource(ctx);
  const lock = join(source,'.cache/e2e-run.lock');
  const grandchild = `
    const { existsSync } = require('node:fs');
    process.on('SIGTERM', () => console.log('terminating', existsSync('e2e/cli.ts'), existsSync(process.env.LOCK)));
    process.send('ready');
    setTimeout(() => { console.log('survived'); process.exit(3); }, 4000);
  `;
  writeFileSync(join(source,'e2e/cli.ts'),`
    import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}],
      { stdio: ['ignore','inherit','inherit','ipc'] });
    child.once('message', () => process.exit(${exitCode}));
  `);
  const result = spawnSync(process.execPath,['--import','tsx',resolve('e2e/cli.ts'),'run'],{
    cwd:source, timeout:15000, encoding:'utf8',
    env:{...process.env,LOCK:lock,DETENT_E2E_STATE_DIR:join(source,'.cache/e2e-state'),
      DETENT_E2E_IN_PLACE:'0',DETENT_E2E_LOCK_HELD:'0',E2E_KEEP_SNAPSHOT:'0'},
  });
  expect(result.status, result.stderr).toBe(exitCode);
  expect(result.stdout).toContain('terminating true true');
  expect(result.stdout).not.toContain('survived');
  expect(existsSync(lock)).toBe(false);
  expect(readdirSync(join(source,'.cache/e2e-runs'))).toEqual([]);
});

it('resolves the SSH identity and interrupts the isolated worker and its blocking grandchild once', async ctx => {
  const source = isolatedSource(ctx);
  const identity = join(source,'.cache/remote-key');
  writeFileSync(identity,'fixture');
  writeFileSync(join(source,'e2e/cli.ts'),`
    import { spawnSync } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    const identity = process.env.E2E_SSH_IDENTITY_FILE;
    console.log('identity', identity, readFileSync(identity, 'utf8'));
    let interrupts = 0;
    process.on('SIGINT', () => {
      interrupts++;
      setTimeout(() => { console.log('interrupts', interrupts); process.exit(0); }, 100);
    });
    setTimeout(() => process.exit(2), 10000);
    if (process.platform !== 'win32') {
      process.kill(-process.pid, 0);
      const grandchild = spawnSync(process.execPath, ['-e',
        "console.log('ready', process.ppid, process.pid); setInterval(() => {}, 1000)"],
        { stdio: 'inherit', timeout: 8000 });
      console.log('grandchild signal', grandchild.signal);
    } else console.log('ready', process.pid);
  `);
  const wrapper = spawn(process.execPath,['--import','tsx',resolve('e2e/cli.ts'),'run'],{
    cwd:source,detached:process.platform !== 'win32',timeout:15000,
    env:{...process.env,DETENT_E2E_STATE_DIR:join(source,'.cache/e2e-state'),DETENT_E2E_IN_PLACE:'0',
      DETENT_E2E_LOCK_HELD:'0',E2E_KEEP_SNAPSHOT:'0',E2E_SSH_IDENTITY_FILE:' .cache/remote-key '},
  });
  let output = '', errors = '';
  wrapper.stdout.on('data',data => { output += data; });
  wrapper.stderr.on('data',data => { errors += data; });
  const done = once(wrapper,'close');
  try {
    await vi.waitFor(() => {
      if (wrapper.exitCode !== null) throw Error(errors);
      expect(output).toMatch(/ready \d+/);
    },{timeout:8000});
    const path = join(source,'.cache/e2e-run.lock');
    const {pid,workerPid} = JSON.parse(readFileSync(path,'utf8'));
    expect(pid).toBe(wrapper.pid);
    expect(output).toContain('ready ' + workerPid);
    expect(output).toContain('identity ' + identity + ' fixture');
    if (process.platform !== 'win32') {
      const started = Date.now();
      process.kill(-pid,'SIGINT');
      expect(await done).toEqual([1,null]);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(output).toContain('grandchild signal SIGINT');
      expect(output).toContain('interrupts 1');
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(join(source,'.cache/e2e-runs'))).toEqual([]);
    }
  } finally {
    if (wrapper.exitCode === null) wrapper.kill();
    await done;
  }
});

it('converges hub main branch protection across concurrent duplicate PostReceive inserts in either order', async () => {
  type Row = { name: string; push_access_levels: { access_level: number }[]; merge_access_levels: { access_level: number }[] };
  const row = (push: number, merge = 40): Row => ({
    name: 'main',
    push_access_levels: [{ access_level: push }],
    merge_access_levels: [{ access_level: merge }],
  });

  // Case 1 (project 110 race): Sidekiq inserts push=40 just ahead of POST push=0 -> [40, 0] duplicate rows.
  const rowsFirst: Row[] = [];
  let racedFirst = false;
  const apiFirst: Stack['api'] = async (path, _role, method = 'GET', data, optional) => {
    if (method === 'GET' && path === '/projects/110/protected_branches') return [...rowsFirst];
    if (method === 'DELETE' && path === '/projects/110/protected_branches/main') {
      if (!rowsFirst.length) {
        if (optional) return undefined;
        throw Error('GitLab DELETE ' + path + ' HTTP 404');
      }
      rowsFirst.shift();
      return undefined;
    }
    if (method === 'POST' && path === '/projects/110/protected_branches') {
      const payload = data as { push_access_level: number; merge_access_level: number };
      if (!racedFirst) {
        racedFirst = true;
        rowsFirst.push(row(40), row(payload.push_access_level, payload.merge_access_level));
      } else {
        rowsFirst.push(row(payload.push_access_level, payload.merge_access_level));
      }
      return rowsFirst.at(-1);
    }
    throw Error('Unexpected call ' + method + ' ' + path);
  };
  const convergedFirst = await protectHubMain(apiFirst, 110, 2000, 1);
  expect(convergedFirst.push_access_levels).toEqual([{ access_level: 0 }]);
  expect(rowsFirst).toEqual([row(0, 40)]);

  // Case 2 (project 106 shadow row + 409 conflict): POST push=0 commits first, then after one clean read
  // delayed PostReceive appends a second 'main' row with push=40 behind it, plus one transient 409 on recreate.
  const rowsSecond: Row[] = [row(40)];
  let cleanReads = 0;
  let injectedLateDuplicate = false;
  let threwConflict = false;
  const apiSecond: Stack['api'] = async (path, _role, method = 'GET', data) => {
    if (method === 'GET' && path === '/projects/106/protected_branches') {
      if (rowsSecond.length === 1 && rowsSecond[0].push_access_levels[0].access_level === 0) {
        cleanReads++;
        if (cleanReads === 2 && !injectedLateDuplicate) {
          injectedLateDuplicate = true;
          rowsSecond.push(row(40));
        }
      }
      return [...rowsSecond];
    }
    if (method === 'DELETE' && path === '/projects/106/protected_branches/main') {
      rowsSecond.shift();
      return undefined;
    }
    if (method === 'POST' && path === '/projects/106/protected_branches') {
      if (injectedLateDuplicate && !threwConflict) {
        threwConflict = true;
        rowsSecond.push(row(40));
        throw Error('GitLab POST ' + path + ' HTTP 409');
      }
      const payload = data as { push_access_level: number; merge_access_level: number };
      rowsSecond.push(row(payload.push_access_level, payload.merge_access_level));
      return rowsSecond.at(-1);
    }
    throw Error('Unexpected call ' + method + ' ' + path);
  };
  const convergedSecond = await protectHubMain(apiSecond, 106, 2000, 1);
  expect(convergedSecond.push_access_levels).toEqual([{ access_level: 0 }]);
  expect(rowsSecond).toEqual([row(0, 40)]);
  expect(injectedLateDuplicate).toBe(true);
  expect(threwConflict).toBe(true);
});

it('accepts only confirmed plan voters from the same room and session or the speaker for JEV and requires the production owner in prod', async ctx => {
  const { h, v } = localHarness(ctx);
  let git = { ...scopeCard('D-11111111', ['gitlab:10']).proposal, sessionId: 'case-one',
    owner: { channel: 'gitlab', permissionDomain: 'app', projectId: 16, topic: 'issue/1', threadScope: 'main',
      speakerId: '11', audience: 'internal', internal: false } } as ActionProposal;
  const plan: ActionProposal = { ...git, id: 'D-22222222', carrier: 'plan', serviceId: 'plan',
    frozenRequest: { carrier: 'plan', serviceId: 'plan', plan: '# Release' } };
  const policy = { issue_ref: git.id, authorization: 'policy', single_use: 1, granted_budget: 1, approver_id: 'jev:gitlab:10' };
  vi.spyOn(v, 'rows').mockResolvedValue([policy, { ...policy, issue_ref: plan.id, authorization: 'gitlab', approver_id: 'gitlab:10' }]);
  let confirmed = true, project = git.project, production = false, delegated = false, currentPlan = plan;
  vi.spyOn(h.gateway, 'proposal').mockImplementation(async id => {
    if (id === plan.id) return { ...currentPlan, project };
    return { ...git, environment: production ? 'prod' : undefined };
  });
  vi.spyOn(h.gateway, 'receipt').mockImplementation(async id =>
    ({ proposalId: id, status: id === plan.id && !confirmed ? 'waiting' : 'confirmed' }) as ExecutionReceipt);
  vi.spyOn(h.gateway, 'votes').mockImplementation(async () => [{ approver: 'gitlab:10', source: 'note',
    authorizedAt: 1, ...(delegated && { policyRef: 'other' }) }]);
  const settled = () => v.settledGitProposals(topic.repo, ['merge_mr']);
  expect(await settled()).toHaveLength(1);
  await expect(v.settledGitProposals(topic.repo, ['merge_mr'], 'prod')).rejects.toThrow();
  const otherSession = { ...plan, sessionId: 'case-two' };
  const otherIssue = { ...plan, owner: { ...plan.owner, topic: 'issue/2' } };
  for (const unrelated of [otherSession, otherIssue]) {
    currentPlan = unrelated;
    await expect(settled()).rejects.toThrow();
  }
  currentPlan = plan;
  confirmed = false;
  await expect(settled()).rejects.toThrow();
  confirmed = true;
  project = 'other';
  await expect(settled()).rejects.toThrow();
  project = git.project;
  delegated = true;
  await expect(settled()).rejects.toThrow();
  delegated = false;
  policy.approver_id = 'jev:gitlab:11';
  await expect(settled()).rejects.toThrow();
  git = { ...git, eligibleApprovers: ['gitlab:11'] };
  expect(await settled()).toHaveLength(1);
  policy.approver_id = 'jev:gitlab:10';
  await expect(settled()).rejects.toThrow();
  git = { ...git, eligibleApprovers: ['gitlab:10', 'gitlab:11'] };
  policy.approver_id = 'jev:gitlab:11';
  production = true;
  await expect(settled()).rejects.toThrow();
  policy.approver_id = 'jev:gitlab:10';
  expect(await settled()).toHaveLength(1);
  Object.assign(git, { project: 'other' });
  await expect(settled()).rejects.toThrow();
});

it('matches GitLab slugs and checks production scope when explicitly requested', async ctx => {
  const { h, v } = localHarness(ctx);
  const p = { ...scopeCard('D-33333333', ['gitlab:10']).proposal, sessionId: 'session',
    owner: { channel: 'gitlab', permissionDomain: 'app', projectId: 16, topic: 'issue/2', threadScope: 'main',
      speakerId: '11', audience: 'internal', internal: false },
    frozenRequest: { carrier: 'git', serviceId: 'gitlab', repo: 16, action: 'create_release', tagName: 'v1', description: '' } } satisfies ActionProposal;
  const grant = { issue_ref: p.id, authorization: 'policy', single_use: 1, granted_budget: 1, approver_id: 'jev:gitlab:11' };
  vi.spyOn(v, 'rows').mockResolvedValue([grant]);
  const proposal = vi.spyOn(h.gateway, 'proposal').mockResolvedValue(p);
  vi.spyOn(h.gateway, 'receipt').mockResolvedValue({ proposalId: p.id, status: 'confirmed' } as ExecutionReceipt);
  const release = (environment?: string) => v.settledGitProposals(topic.repo, ['create_release'], environment);
  await expect(release()).rejects.toThrow();
  const slug = { ...p, eligibleApprovers: ['gitlab:11'],
    frozenRequest: { ...p.frozenRequest, repo: h.group + '/' + topic.repo } };
  proposal.mockResolvedValue(slug);
  expect(await release()).toEqual([slug]);
  await expect(release('prod')).rejects.toThrow();
  proposal.mockResolvedValue({ ...slug, frozenRequest: { ...slug.frozenRequest, repo: 'other/' + topic.repo } });
  expect(await release()).toEqual([]);
  proposal.mockResolvedValue({ ...p, environment: 'prod' });
  await expect(release()).rejects.toThrow();
  grant.approver_id = 'jev:gitlab:10';
  proposal.mockResolvedValue({ ...p, owner: { ...p.owner, speakerId: '10' }, environment: 'prod' });
  expect(await release('prod')).toHaveLength(1);
  proposal.mockResolvedValue({ ...p, owner: { ...p.owner, speakerId: '10' },
    frozenRequest: { carrier: 'git', serviceId: 'gitlab', repo: 16, action: 'configure_webhook',
      url: 'https://example.org/webhook', events: { push_events: true } } } as ActionProposal);
  expect(await v.settledGitProposals(topic.repo, ['configure_webhook'])).toHaveLength(1);
});

it('isolates step names and deadlines across concurrent steps on the same Verifier', async ctx => {
  const { v } = localHarness(ctx);
  const seen: string[] = [];
  const [fast, slowFail] = await Promise.allSettled([
    v.step('tuning', async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      seen.push('tuning:' + v.currentStep);
      return 'ok';
    }, 2000),
    v.step('release_fault', async () => {
      seen.push('release:' + v.currentStep);
      await v.wait('slow event', async () => false, 15);
    }, 45),
  ]);
  expect(fast).toEqual({ status: 'fulfilled', value: 'ok' });
  expect(slowFail.status).toBe('rejected');
  if (slowFail.status === 'rejected') {
    expect(String(slowFail.reason)).toContain('order_api.release_fault timed out');
  }
  expect(seen).toContain('tuning:tuning');
  expect(seen).toContain('release:release_fault');
  expect(v.currentStep).toBe('release_fault');
});

it('routes GitLab token and HMAC webhooks across concurrent suites through WebhookMux', async ctx => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const received: string[] = [];
  const backend = (label: string) => createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(`${label}:${req.url}:${body}`);
    res.writeHead(label === 'quota' ? 202 : 204, { 'content-type': 'application/json' }).end();
  });
  const s1 = backend('order'), s2 = backend('quota');
  s1.listen(0, '127.0.0.1');
  s2.listen(0, '127.0.0.1');
  await Promise.all([once(s1, 'listening'), once(s2, 'listening')]);
  const p1 = (s1.address() as { port: number }).port;
  const p2 = (s2.address() as { port: number }).port;
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const muxPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const mux = await startWebhookMux(muxPort);
  ctx.onTestFinished(async () => {
    await mux.close();
    s1.close();
    s2.close();
  });
  const orderTarget = { webhook: 'tok-order', releaseHook: 'rel-order', ports: { channel: p1 } };
  const quotaTarget = { webhook: 'tok-quota', releaseHook: 'rel-quota', ports: { channel: p2 } };
  await mux.register(orderTarget);
  await mux.register(quotaTarget);
  const base = `http://127.0.0.1:${muxPort}`;
  expect((await fetch(base + '/healthz')).status).toBe(200);
  expect((await fetch(base + '/webhooks/gitlab', { method: 'POST', headers: { 'x-gitlab-token': 'wrong' }, body: '{}' })).status).toBe(401);
  expect((await fetch(base + '/webhooks/gitlab', { method: 'POST', headers: { 'x-gitlab-token': 'tok-order' }, body: '{"a":1}' })).status).toBe(204);
  const payload = '{"releaseTag":"v2.0.0"}';
  const sig = 'sha256=' + createHmac('sha256', 'rel-quota').update(payload).digest('hex');
  expect((await fetch(base + '/webhooks/release_ci', { method: 'POST', headers: { 'x-webhook-signature': sig }, body: payload })).status).toBe(202);
  expect(received).toEqual(['order:/webhooks/gitlab:{"a":1}', 'quota:/webhooks/release_ci:{"releaseTag":"v2.0.0"}']);
  await mux.unregister(orderTarget);
  expect((await fetch(base + '/webhooks/gitlab', { method: 'POST', headers: { 'x-gitlab-token': 'tok-order' }, body: '{"a":1}' })).status).toBe(401);
});
