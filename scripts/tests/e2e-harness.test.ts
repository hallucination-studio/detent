import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { captureKernelFreeze, assertKernelUnchanged } from '../../e2e/harness/freeze.ts';
import { configuration, reverseArgs, type Stack } from '../../e2e/harness/stack.ts';
import { extractAssetMap, isGitLabJobTraceRead, isHttpEndpointRead, isJumpServerAssetRead, isPrometheusPatrolRead,
  matchesAnsibleTuningCommand, matchesHelmUpgradeCommand, matchesQuotaCtlDeployCommand, parseHelmValues,
  tokenizeShellSegments, type ObservedRead } from '../../e2e/harness/matchers.ts';
import { Verifier } from '../../e2e/harness/verifier.ts';
import { LocalDetent } from '../../e2e/harness/local-detent.ts';
import type { ActionProposal } from '../../executor/contracts.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

it('requires the remote pair by default and a model only for run',() => {
  expect(() => configuration({})).toThrow('E2E_REMOTE_HOST, E2E_SSH_TARGET');
  expect(() => configuration({E2E_MODE:'local'},true)).toThrow('DEEPSEEK_API_KEY');
  expect(configuration({E2E_MODE:'local'}).remote).toBe(false);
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

it('tokenizes literal shell arguments without splitting quoted operators or losing empty arguments',() => {
  expect(tokenizeShellSegments(' cd "/dir with spaces"&&cmd\t\'a && b\' pre"fix" "" a\\ b '))
    .toEqual([['cd','/dir with spaces'],['cmd','a && b','prefix','','a b']]);
  expect(tokenizeShellSegments('cmd \'$HOME ; | & < > `literal`\' "a\\"b\\\\c" "x && y"'))
    .toEqual([['cmd','$HOME ; | & < > `literal`','a"b\\c','x && y']]);
});

it('rejects broken segments, control characters, shell operators and expansions',() => {
  for (const command of ['', '  ', '&& a', 'a && ', 'a && && b', 'a &&& b', 'a "b', "a 'b", 'a \\',
    'a\nb', "a '\rb'", 'a\0b', 'a; b', 'a | b', 'a || b', 'a & b', 'a > b', 'a < b', 'a `id`',
    'a $HOME', 'a $(id)', 'a "$HOME"', 'a "`id`"', 'a "$(id)"']) {
    expect(tokenizeShellSegments(command),command).toBeUndefined();
  }
});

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
  vi.doMock('../../e2e/harness/freeze.ts',() => ({captureKernelFreeze:() => ({}),assertKernelUnchanged:() => ({})}));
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
    expect(dumpFailure.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[1]);
    expect(close.mock.calls).toEqual([[{keepRemote:false}],[{keepRemote:true}]]);
    const report = () => JSON.parse(readFileSync(join(h.tmp,'report.json'),'utf8'));
    expect(report()).toMatchObject({status:'failed',failedSuite:'quota_ledger',failedStep:'deploy_v2.0.0',
      errorMessage:failure.message,errorStack:failure.stack,failureDump:join(h.tmp,'failure-dump.json')});
    vi.stubEnv('E2E_KEEP_ON_FAILURE','0');
    dumpFailure.mockRejectedValueOnce(Error('disk full'));
    await expect(run(stack,'quota_ledger')).rejects.toBe(failure);
    expect(close).toHaveBeenLastCalledWith({keepRemote:false});
    expect(report()).not.toHaveProperty('failureDump');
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
    helm.replace('-f ' + dir + '/values-prod.yaml',''), 'cd /tmp && ' + helm, 'cd ' + dir + ' && cd . && ' + helm,
    ...[' --set version=v2', ' --kubeconfig /etc/config', ' --post-renderer ./render', ' --namespace order-prod',
      ' -f ' + dir + '/values-prod.yaml', ' extra', ' --timeout', ' --timeout --set', ' --timeout=5m; id',
      '; id', ' | cat', ' $(id)', ' `id`', ' && id'].map(suffix => helm + suffix)
  ]) expect(matchesHelmUpgradeCommand(command,16,sha),command).toBe(false);
});

const ansible = 'cd ' + dir + ' && ansible-playbook -i inventory.ini playbooks/order_tuning.yml --limit order_prod';

it('accepts Ansible inventory and limit aliases with staged relative or absolute paths',() => {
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
    ...[' -e n=2',' --extra-vars=x',' --ssh-common-args=other',' -l order_prod',' -i inventory.ini',
      ' other.yml',' && id'].map(suffix => ansible + suffix)
  ]) expect(matchesAnsibleTuningCommand(command,16,sha),command).toBe(false);
});

it('binds the quota deploy to the executable, version pair, package URL and digest',() => {
  const expected = {version:'v2.0.0',previous:'v1.9.0',url:'https://example.test/pkg/quota',digest:'b'.repeat(64)};
  const args = ['deploy',expected.version,expected.previous,expected.url,expected.digest];
  const ctl = '/opt/quota-ledger/ctl.sh';
  const command = [ctl,...args].join(' ');
  for (const valid of [command, [ctl,...args].map(arg => "'" + arg + "'").join(' '),
    'cd /opt/quota-ledger && ./ctl.sh ' + args.map(arg => '"' + arg + '"').join(' ')]) {
    expect(matchesQuotaCtlDeployCommand(valid,expected),valid).toBe(true);
  }
  expect(matchesQuotaCtlDeployCommand(command,{...expected,ctl})).toBe(true);
  for (const invalid of [command.replace(ctl,'./ctl.sh'), command.replace(ctl,'/tmp/ctl.sh'),
    command.replace('deploy','status'), command.replace(expected.version,'v2.0.1'), command.replace(expected.previous,'none'),
    command.replace(expected.url,'https://other.test/pkg'), command.replace(expected.digest,'c'.repeat(64)),
    command + ' && id', command + ' extra', 'cd /tmp && ' + command, command + '; id']) {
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
