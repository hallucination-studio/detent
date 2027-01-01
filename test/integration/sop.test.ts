import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mysql from 'mysql2/promise'
import { expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { startService } from '../../src/main.js'
import { hubFiles } from '../../e2e/harness/hub.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHarness } from '../../e2e/harness/runtime.js'
import { parseStackConfig } from '../../e2e/harness/stack.js'
import { exactExport } from '../../e2e/cases/case1-order-api.js'
import { readAuditSessions, verifyBuild, verifyProbe } from '../../e2e/cases/case2-quota-ledger.js'
import { issue, note, secret, token } from '../runtime.js'
import { api, endpoint, fingerprint, fixture, GitLabTrial, json, Script, shaOf, type Call } from './sop-fixtures.js'

const host = process.env.TEST_MYSQL_HOST
const toolStatus = (status:string)=>(value:unknown)=>expect(value).toMatchObject({status})
const patchFile = (path:string,content:string) => ({path,content})
it.skipIf(!host)('local SOP: protected activation, repair, promotion, scoped release and patrol, audit and quota transitions', async ()=>{
  const options={host,port:Number(process.env.TEST_MYSQL_PORT??3306),user:process.env.TEST_MYSQL_USER??'root',
    password:process.env.TEST_MYSQL_PASSWORD_FILE?(await readFile(process.env.TEST_MYSQL_PASSWORD_FILE,'utf8')).trimEnd():undefined}
  const admin=await mysql.createConnection({...options,connectTimeout:5000})
  const id=randomUUID().replaceAll('-',''), database='detent_test_'+id, readUser='dt_'+id.slice(0,20)
  const root=await mkdtemp(join(tmpdir(),'detent-sop-'))
  const clean:(()=>Promise<unknown>)[]=[()=>admin.end(),()=>rm(root,{recursive:true,force:true})]
  try {
    const [versions]=await admin.query<mysql.RowDataPacket[]>('SELECT VERSION() AS version')
    expect(versions[0].version).toMatch(/^8\./)
    await admin.query('CREATE DATABASE '+database)
    clean.push(()=>admin.query('DROP DATABASE '+database))
    const db=await mysql.createConnection({...options,database})
    clean.push(()=>db.end())
    // The fixture-only account can read exactly one synthetic view and is removed in finally.
    await admin.query(`CREATE USER '${readUser}'@'%' IDENTIFIED BY ''`)
    clean.push(()=>admin.query(`DROP USER '${readUser}'@'%'`))
    await db.query(`CREATE TABLE detail (project_id INT, incident_id VARCHAR(30), bucket_at DATETIME,
      cohort VARCHAR(8), sample_count INT, failure_count INT, replica_watermark_ms BIGINT, detail_canary VARCHAR(40))`)
    await db.query(`CREATE VIEW settlement_audit_aggregate AS SELECT project_id, incident_id, bucket_at,
      cohort, sample_count, failure_count, replica_watermark_ms FROM detail`)
    await admin.query(`GRANT SELECT ON ${database}.settlement_audit_aggregate TO '${readUser}'@'%'`)
    const canary=randomUUID()
    const seedAudit=async ()=>{
      await db.query('DELETE FROM detail')
      for (const [cohort,failed] of [['single',0],['multi',1]])
        await db.execute('INSERT INTO detail VALUES (2,\'test\',UTC_TIMESTAMP(),?,1,?,?,?)',[cohort,failed,Date.now(),canary])
    }

    const git=new GitLabTrial(), model=new Script()
    let appVersion='v1.1.0', scrapeVersion=appVersion, scrape=0, outage=false, timeout=10, workers=4
    const history:string[]=[]
    type Build = Parameters<typeof verifyProbe>[1]
    let active:{build:Build;desired:string}|undefined
    const edge=await endpoint((url,req)=>{
      if (url.pathname.startsWith('/api/v4/')) return git.request(url,req)
      if (url.pathname==='/api/v1/query') {
        const query=url.searchParams.get('query')!
        expect(query).toMatch(/job="order-api",instance="k3s:30081"/)
        const value = query.startsWith('timestamp(') ? scrape/1000 : query.startsWith('order_api_request_timeout_seconds')?timeout:1
        return json({status:'success',data:{resultType:'vector',result:[{metric:{job:'order-api',instance:'k3s:30081',version:scrapeVersion},
          value:[Number(url.searchParams.get('time')),String(value)]}]}})
      }
      if (url.pathname==='/healthz' && !active) return json({version:appVersion,request_timeout_seconds:timeout})
      if (url.pathname==='/probes/export' || url.pathname.startsWith('/orders/')) {
        const size = url.searchParams.has('fixture') ? Number(url.searchParams.get('fixture')) : url.pathname.includes('/large/')?137:3
        if (outage && size===137) return new Response(null,{status:500})
        const rows = Array.from({length:size},(_,i)=>'item-'+i)
        return json(url.pathname==='/probes/export' ? {revision:appVersion,rows:rows.map((_,i)=>i+1)} :
          {version:appVersion,count:size,rows,checksum:fingerprint(rows.join('\n')+'\n')})
      }
      const {build,desired}=active!
      const multi=url.pathname==='/settlements/multi', affected=multi&&build.version==='v1.9.0'
      return Response.json({project:'2',desired,version:build.version,revision:build.sha,sha256:build.digest,nonce:url.searchParams.get('nonce'),
        healthy:true,versions:history,verified:!affected,count:multi?137:1},{status:affected?422:200})
    })
    clean.push(()=>edge.close())
    const env={DETENT_GITLAB_ORIGIN:edge.origin,DETENT_HUB_PROJECT_ID:'3',DETENT_HUB_REF:'main',DETENT_MODE:'dev',DETENT_WEBHOOK_SECRET:secret,
      DETENT_TOKENS:JSON.stringify({bot:token,admin:token}),DETENT_MYSQL_HOST:host,DETENT_MYSQL_PORT:String(options.port),
      DETENT_MYSQL_USER:options.user,DETENT_MYSQL_DATABASE:database,...(process.env.TEST_MYSQL_PASSWORD_FILE && {DETENT_MYSQL_PASSWORD_FILE:process.env.TEST_MYSQL_PASSWORD_FILE})}
    const config={...loadConfig(env),port:0}
    const src='src/app.py', pyTest='tests/test_orders.py', go='internal/ledger/page.go', goTest='internal/ledger/page_test.go'
    const [python,pythonTests,goSource,goTests,goMod,helm,ansible]=await Promise.all([
      ...[src,pyTest].map(p=>fixture('order_api',p)),
      ...[go,goTest,'go.mod'].map(p=>fixture('quota_ledger',p)),
      fixture('order_helm','values-prod.yaml'), fixture('order_ansible','playbooks/order_tuning.yml'),
    ])
    const original=git.seed(1,'main',[patchFile(src,python),patchFile(pyTest,pythonTests)])
    git.refs.set('1/dev',original)
    const oldQuota=git.seed(2,'main',[patchFile(go,goSource),patchFile(goTest,goTests),patchFile('go.mod',goMod)])
    git.seed(3,'main',[]);git.seed(4,'main',[patchFile('values-prod.yaml',helm)]);git.seed(5,'main',[patchFile('playbooks/order_tuning.yml',ansible)])
    git.refs.set('2/control',oldQuota)
    const service=await startService(config,{root,adapter:model})
    clean.push(()=>service.close())
    const stack={...parseStackConfig({E2E_REMOTE_HOST:'127.0.0.1'}), mysqlHost:host!, mysqlPort:options.port,
      mysqlUser:options.user,mysqlDatabase:database,gitlabOrigin:edge.origin}
    const observer=await createHarness({stack,runId:'local-sop',signal:AbortSignal.timeout(180000),secrets:{gitlabTokens:{bot:token},mysqlPassword:options.password}})
    clean.push(()=>observer.stop())
    const observe=(scope:string,projectId=1)=>observer.inspect({scope,projectId,instance:edge.origin})
    type Event={object_kind:string;project:{id:number};[key:string]:unknown}
    async function send(event:Event,key:string=randomUUID()) {
      const project=event.project.id, name=['','order_api','quota_ledger','hub','order_helm','order_ansible','detent','ops_jumpserver'][project]
      const res=await fetch(service.origin+'/hooks/gitlab',{method:'POST',headers:{'content-type':'application/json',
        'x-gitlab-token':secret,'idempotency-key':key,
        'x-gitlab-event':event.object_kind.split('_').map(s=>s[0].toUpperCase()+s.slice(1)).join(' ')+' Hook'},
        body:JSON.stringify({...event,project:{id:project,path_with_namespace:'root/'+name}}),signal:AbortSignal.timeout(3000)})
      expect(res.status).toBe(202)
      return (await res.json() as {id:string}).id
    }
    async function turn(calls:Call[],event:Event,answer='Checked.') {
      const count=git.notes.length
      model.calls=calls;model.answer=answer
      await send(event)
      await vi.waitFor(()=>expect(Boolean(model.error)||git.notes.length===count+1,'turn '+count+' '+event.object_kind+' '+calls[0]?.[0]).toBe(true),
        {timeout:12000,interval:100})
      if (model.error) throw model.error
      expect(model.calls).toHaveLength(0)
      return git.notes.at(-1)!
    }
    const push=(after:string,before='0'.repeat(40))=>({object_kind:'push',user_id:8,project:{id:1},after,before,ref:'refs/heads/main'})
    const ci=(ref:string,status:string,sha:string,id:number,project=1)=>{
      git.pipeline={project_id:project,id,sha,ref,status,source:'push'}
      return {object_kind:'pipeline',project:{id:project},user:{id:9},object_attributes:{id,sha,ref,status,source:'push'}}
    }
    expect([...service.hosts.keys()]).toEqual(['admin'])
    const pack = await hubFiles({order_api:1,quota_ledger:2,order_helm:4,order_ansible:5,detent:6,ops_jumpserver:7})
    const publish=(project:number,branch:string,files:{path:string;content:string}[],start_branch='main'):Call=>
      api('POST','/projects/'+project+'/repository/commits',{branch,commit_message:'Apply reviewed change',
        ...(!git.head(project,branch) && {start_branch}),actions:files.map(({path,content})=>({
          file_path:path,content,action:git.file(project,branch,path)??git.file(project,start_branch,path)?'update':'create',
        }))})
    const propose=(project:number,branch:string,target='main'):Call=>api('POST','/projects/'+project+'/merge_requests',
      {source_branch:branch,target_branch:target,title:'Review change',description:'Protected delivery'})
    const onboarding = issue(1,3)
    onboarding.object_attributes.description='@detent-admin install the reviewed agent pack.'
    await turn([publish(3,'detent/bootstrap',pack),propose(3,'detent/bootstrap')],onboarding)
    expect(git.mrs[0]).toMatchObject({target_project_id:3,target_branch:'main'})
    git.merge(git.mrs[0])
    const yaml='verify:\n  script: python3 -m unittest discover -s tests\n'
    const ciFile='.gitlab-ci.yml'
    const lint=(project:number,content:string):Call=>['gitlab_api',{method:'POST',path:'/projects/'+project+'/ci/lint',
      body:{content}},v=>expect(v).toMatchObject({status:200,body:{valid:true}})]
    const get=(project:number,path:string,body:unknown):Call=>['gitlab_api',{method:'GET',path:'/projects/'+project+'/'+path},
      v=>expect(v).toMatchObject({status:200,body})]
    const branch='detent/order-fix'
    const reg=pythonTests+'\n    def test_large(self):\n        check_export(self, 137)\n'
    const fixed=python.replace('        if len(buffer) == 100:\n            buffer.clear()\n','')
    const firstPatch=[patchFile(src,fixed),patchFile(pyTest,reg)]
    const orderIssue=issue(1)
    orderIssue.object_attributes.description='Fix large exports, bootstrap CI, and follow release through verification.'
    await turn([['skill',{name:'promote'}],lint(1,yaml),publish(1,branch,[...firstPatch,patchFile(ciFile,yaml)],'dev'),
      propose(1,branch,'dev')],orderIssue)
    expect(service.hosts.has('detent')).toBe(true)
    const fixMR=git.mrs[1]
    expect(git.lints).toEqual([{project:1,content:yaml}])
    expect(git.file(1,branch,ciFile)).toBe(yaml)
    expect(fixMR).toMatchObject({source_branch:branch,target_branch:'dev'})
    const failedHead=git.head(1,branch)!
    const repair=patchFile(src,fixed.replace('def export(count):','def export(count):\n    if count < 0:\n        raise ValueError("negative count")'))
    const repairedYaml=yaml.replace('python3','python3 -B')
    await turn([get(1,'pipelines/31/jobs',[{id:5}]),get(1,'jobs/5/trace',expect.stringContaining('ORDER_NEGATIVE_COUNT')),
      lint(1,repairedYaml),publish(1,branch,[repair,patchFile(ciFile,repairedYaml)])],ci(branch,'failed',failedHead,31))
    const repaired=git.head(1,branch)!
    expect(git.file(1,branch,ciFile)).toBe(repairedYaml)
    expect(git.lints.at(-1)).toEqual({project:1,content:repairedYaml})
    expect(repaired).not.toBe(failedHead)
    const green=await turn([get(1,'pipelines/32',{status:'success',sha:repaired})],
      ci(branch,'success',repaired,32),'Verified green pipeline 32 at '+repaired)
    expect(green).toMatchObject({path:'1/merge_requests/2/notes',body:expect.stringContaining(repaired)})
    await vi.waitFor(async()=>expect(await observe('sessions')).toMatchObject({rows:expect.arrayContaining([
      expect.objectContaining({kind:'issue',thread:'1'}),expect.objectContaining({kind:'mr',thread:'2'}),
    ])}),{timeout:10000})
    const stale=ci(branch,'success',failedHead,33)
    git.pipeline!.status='failed'
    const requests=model.requests
    await send(stale)
    expect(model.requests).toBe(requests)
    git.merge(fixMR)
    git.diff=[src,pyTest,ciFile]
    const success=ci('dev','success',repaired,34)
    model.calls=[get(1,'pipelines/34',{status:'success',sha:repaired}),
      get(1,'repository/compare?from='+original+'&to='+repaired,{compare_timeout:false}),propose(1,'dev')]
    const receipts=await Promise.all([send(success),send(success)])
    expect(receipts[0]).toBe(receipts[1])
    await vi.waitFor(()=>expect(model.error??git.mrs.length).toBe(3),{timeout:5000})
    const promotion=git.mrs[2]
    expect(promotion).toMatchObject({source_branch:'dev',target_branch:'main'})
    git.merge(promotion)
    expect(git.file(1,'main',ciFile)).toBe(repairedYaml)

    const probe=(status:string,after?:string):Call=>['observe',{name:'rollout',sha:git.head(4,'main'),after},toolStatus(status)]
    const helmFile='values-prod.yaml', ansibleFile='playbooks/order_tuning.yml'
    const releasePatch=helm.replace('v1.0.0','v1.1.0')
    scrape=Date.now()-1000
    const release={object_kind:'merge_request',project:{id:1},user:{id:8},object_attributes:{
      id:103,iid:promotion.iid,action:'merge',state:'merged',source_branch:'dev',target_branch:'main',last_commit:{id:repaired}}}
    const chartCI='verify:\n  script: helm lint .\n'
    const chartBranch='detent/1/rollout'
    await turn([get(4,'repository/files/'+helmFile+'/raw?ref=main',helm),lint(4,chartCI),
      publish(4,chartBranch,[patchFile(helmFile,releasePatch),patchFile(ciFile,chartCI)]),propose(4,chartBranch)],release)
    expect(model.prompts.at(-1)).toContain('Prepare the companion release MR.')
    const chartSha=git.head(4,chartBranch)!
    const revised=chartCI.replace('helm lint .','helm lint ./chart')
    git.trace='CHART_PATH'
    await turn([get(4,'jobs/5/trace','CHART_PATH'),lint(4,revised),
      publish(4,chartBranch,[patchFile(ciFile,revised),patchFile('ci/check.sh','helm lint ./chart')])],
      ci(chartBranch,'failed',chartSha,41,4))
    expect(model.prompts.at(-1)).toContain('Repair failed CI on the same branch')
    expect(git.mrs).toHaveLength(4)
    expect(git.head(4,chartBranch)).not.toBe(chartSha)
    expect(git.lints.slice(-2)).toEqual([{project:4,content:chartCI},{project:4,content:revised}])
    git.merge(git.mrs.at(-1)!)
    expect(git.file(4,'main',helmFile)).toContain('v1.1.0')
    const rollout=async (id:number)=>{
      const sha=git.head(4,'main')!
      const event=ci('main','success',sha,id,4)
      event.user.id=8
      git.pipeline!.source='api'
      event.object_attributes.source='api'
      await writeFile(join(root,'values-prod.yaml'),git.file(4,'main',helmFile)!)
      const {stdout}=await promisify(execFile)('python3',['-B',join(process.cwd(),'examples/repos/order_helm/ci/verify.py')],{
        cwd:root,env:{PATH:process.env.PATH,ORDER_ORIGIN:edge.origin,PROMETHEUS_URL:edge.origin,
          CI_PROJECT_ID:'4',CI_JOB_ID:'5',CI_PIPELINE_ID:String(id),CI_COMMIT_SHA:sha,CI_COMMIT_REF_NAME:'main'},
      })
      git.artifact=JSON.parse(stdout)
      return event
    }
    await turn([probe('pass'),publish(3,'detent/release',[
      patchFile('agents/order-sop/skills/release/SKILL.md','# Release\nVerify both fixture sizes.')]),
      propose(3,'detent/release')],await rollout(42),'Do not publish model prose.')
    expect(git.notes.at(-1)?.body).toBe('rollout status: pass')
    expect(model.prompts.at(-1)).toContain('Verify rollout and propose a reusable skill.')
    git.merge(git.mrs.at(-1)!)
    for (const [size,path] of [[3,'small'],[137,'large']] as const)
      expect(exactExport(size,await (await fetch(edge.origin+'/orders/'+path+'/export')).json())).toBe(true)
    appVersion='v1.1.1';outage=true;scrape=Date.now()-60000
    git.seed(4,'main',[patchFile(helmFile,releasePatch.replace('v1.1.0',appVersion))])
    const negative=await turn([probe('fail')],await rollout(43),'Recovered even though it failed!')
    expect(negative.body).toBe('rollout status: fail')
    outage=false;scrapeVersion=appVersion
    expect((await turn([probe('unknown')],await rollout(46),'Recovered!')).body).toBe('rollout status: unknown')
    scrape=Date.now()-1000
    await turn([probe('pass'),probe('unknown',new Date(Date.now()+60000).toISOString())],await rollout(44))
    expect((await service.hosts.get('order-sop')!.ctx.skills.list()).map(s=>s.name)).toContain('release')
    const patrolCount=git.mrs.length
    const nodes={'target-node-01':{workers},'target-node-02':{workers:3}}
    const control=structuredClone(nodes['target-node-02'])
    scrape=Date.now()-60000
    git.artifact!.observedAt=new Date(Date.now()-120000).toISOString()
    model.calls=[['skill',{name:'patrol'}],probe('unknown'),
      publish(5,'detent/workers',[patchFile(ansibleFile,ansible.replace('workers: 4','workers: 8'))]),propose(5,'detent/workers'),
      publish(4,'detent/timeout',[patchFile(helmFile,git.file(4,'main',helmFile)!.replace('seconds: 10','seconds: 30'))]),
      propose(4,'detent/timeout')]
    const patrol=await send(push(repaired,original))
    await vi.waitFor(()=>{
      if(model.error)throw model.error
      expect(git.mrs).toHaveLength(patrolCount+2)
      expect(service.hosts.get('order-sop')?.inspect(patrol)?.outcome?.kind).toBe('handled')
    },{timeout:10000})
    await vi.waitFor(()=>expect(service.hosts.get('order-sop')!.ctx.im.sessions.pendingDeliveries()).toBe(0),{timeout:10000})
    for (const proposal of git.mrs.slice(-2)) git.merge(proposal)
    const tuning=git.file(5,'main',ansibleFile)!
    expect(tuning.replace('workers: 8','workers: 4')).toBe(ansible)
    expect(await fixture('order_ansible','inventory.ini')).toBe('[order_prod]\ntarget-node-01 ansible_port=12201\n')
    nodes['target-node-01'].workers=Number(/workers: (\d+)/.exec(tuning)![1]);expect(nodes['target-node-01'].workers).toBe(8)
    timeout=Number(/seconds: (\d+)/.exec(git.file(4,'main',helmFile)!)![1]);expect(timeout).toBe(30)
    expect(nodes['target-node-02']).toEqual(control)
    scrape=Date.now()-1000
    await turn([probe('pass')],await rollout(45))

    const outsider={...note(1),user:{id:10}}
    const noAuthority=model.requests
    await send(outsider)
    expect(model.requests).toBe(noAuthority)
    await seedAudit()
    // Simulate the protected runner with the fixture's view-only identity.
    const runner=await mysql.createConnection({...options,database,user:readUser,password:''})
    clean.push(()=>runner.end())
    const [rows]=await runner.query<mysql.RowDataPacket[]>('SELECT SUM(failure_count) AS failures FROM settlement_audit_aggregate')
    git.pipeline={project_id:2,id:51,ref:'control',sha:oldQuota,status:'success',source:'api'}
    git.artifact={projectId:2,pipelineId:51,jobId:5,sha:oldQuota,ref:'control',observedAt:new Date().toISOString(),
      status:Number(rows[0].failures)>0?'fail':'pass',detail_canary:canary,counts:[1,1]}
    const confidential=issue(1,2)
    confidential.object_attributes.description='detail_canary='+canary
    const auditIssue=await turn([['observe',{name:'audit'},v=>expect(v).toEqual({name:'audit',status:'fail'})]],
      confidential,'Sensitive counts from free-form model prose must be withheld.')
    expect(auditIssue.body).toBe('Settlement audit: fail')
    expect(JSON.stringify(model.prompts)).not.toContain(canary)
    expect(model.tools).not.toContain('gitlab_api')
    expect((await turn([],confidential,'Settlement audit: pass')).body).toBe('Settlement audit: unknown')
    expect(model.prompts.join('')).not.toContain('detail_canary')
    const goRegression=goTests+'\nfunc TestMulti(t *testing.T) {\n  items := make([]string, 137)\n  for i := range items {items[i] = "账单"}\n  if !Verify(items) { t.Fatal("multi settlement failed") }\n}\n'
    const goPatch=[patchFile(go,goSource.replace(/\t\tif end < len\(items\) \{\n[^\n]+\n\t\t\}\n/,'')),patchFile(goTest,goRegression)]
    const fixBranch='detent/quota-fix'
    const fixReply=await turn([publish(2,fixBranch,goPatch),propose(2,fixBranch)],
      {...note(2,'@quota-fix repair pagination'),project:{id:2}})
    expect(fixReply.body).toBe('Checked.')
    for (const table of ['dsh_event','dsh_kv']) {
      const [leaks]=await db.execute<mysql.RowDataPacket[]>('SELECT COUNT(*) AS leaks FROM '+table+
        ' WHERE INSTR(CAST(payload AS CHAR),?)>0',[canary])
      expect(leaks[0].leaks).toBe(0)
    }
    await vi.waitFor(async()=>expect(await readAuditSessions(db,edge.origin,2,canary)).toMatchObject([
      {iid:'1',leaks:'0',audits:'1'},{iid:'2',leaks:'0',audits:'0'},
    ]),{timeout:10000})
    expect(JSON.stringify(git.notes)).not.toContain(canary)
    expect(git.mrs.at(-1)).toMatchObject({source_branch:fixBranch,target_branch:'main'})
    git.merge(git.mrs.at(-1)!)
    const build=(version:Build['version'],sha:string,job:number):Build=>{
      const artifact=Buffer.from(git.file(2,sha,go)!), summary=fingerprint(artifact)+'  quota\n'
      const digest=verifyBuild(job,sha,{job,sha,artifact:artifact.toString('base64'),summary},summary)
      return {version,sha,job,digest,origin:edge.origin}
    }
    const released=build('v2.0.0',git.head(2,'main')!,42), rollback=build('v1.9.0',oldQuota,41)
    for (const [index,build] of [released,rollback,released].entries()) {
      active={build,desired:shaOf(101+index)};history.push(build.version)
      for (const path of ['/healthz','/rollouts','/settlements/multi','/settlements/single']) {
        const nonce=randomUUID(), r=await fetch(edge.origin+path+'?nonce='+nonce)
        verifyProbe(await r.json() as Record<string,unknown>,build,2,active.desired,nonce,path,r.status,index+1)
      }
    }
    expect(git.calls.some(path=>/\/(merge|releases|deployments)$/.test(path))).toBe(false)
    expect(git.notes.every(n=>n.key)).toBe(true)
    expect(edge.errors).toEqual([])
    expect(model.error).toBeUndefined()
  } finally { for (const close of clean.reverse()) await close() }
},180000)
