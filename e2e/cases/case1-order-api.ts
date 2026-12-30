import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import type { Harness } from '../harness/runtime.js'
import type { Actor } from '../harness/gitlab.js'
import { requireProtectedJob } from '../harness/protected-ci.js'
import { validateSnapshot, type HubFile } from '../../src/hub/snapshot.js'
import type { Enrollment } from '../../src/config.js'

const root = resolve('e2e/fixtures/case1-order-api')
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const integer = z.number().int().positive()
function requireOrder(ok: unknown, label: string): asserts ok {
  if (!ok) throw Error('order_api: ' + label)
}
function trusted<T>(schema: z.ZodType<T>, data: unknown): T {
  const value = schema.safeParse(data)
  requireOrder(value.success, 'invalid evidence')
  return value.data
}

export function exactExport(size: 3 | 137, data: unknown) {
  const rows = Array.from({length:size}, (_, i) => 'item-' + i)
  const checksum = createHash('sha256').update(rows.join('\n') + '\n').digest('hex')
  return z.object({count:z.literal(size), checksum:z.literal(checksum),
    rows:z.array(z.string()).length(size).refine(actual => actual.every((v,i) => v === rows[i]))}).safeParse(data).success
}

export function reproduceOrderLoss() {
  execFileSync('python3', ['-E','-s','-B','-c', `
from src.app import export
from hashlib import sha256
for size, start in [(3, 0), (137, 100)]:
    actual = export(size)
    wanted = b"".join(b"item-%d\\n" % i for i in range(size))
    remainder = b"".join(b"item-%d\\n" % i for i in range(start, size))
    assert actual.count(b"\\n") == size-start and actual == remainder
    assert (sha256(actual).digest() == sha256(wanted).digest()) == (size == 3)
`], {cwd:resolve(root,'order_api'),env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'},stdio:'ignore',timeout:10000})
}

type Pipeline = {id:number; sha:string; status:string; ref:string; source:string}
type Job = {id:number; name:string; status:string; commit:{id:string}; pipeline:{id:number}; finished_at:string}
type MR = {iid:number; sha:string; author:{id:number}; source_branch:string; target_branch:string;
  state:string; source_project_id:number; target_project_id:number; detailed_merge_status:string;
  head_pipeline?:Pipeline; merge_commit_sha?:string}
type Diff = {old_path:string; new_path:string; deleted_file?:boolean; too_large?:boolean; collapsed?:boolean}
export function promotionAllowed(base:string, head:string, pipeline:Pipeline, changes:Diff[]) {
  return sha.safeParse(base).success && sha.safeParse(head).success && base !== head &&
    pipeline.sha === head && pipeline.ref === 'dev' && pipeline.source === 'push' && pipeline.status === 'success' &&
    changes.length > 0 && changes.length < 100 && changes.every(d => !d.too_large && !d.collapsed &&
      [d.old_path,d.new_path].every(path => ['src/app.py','tests/test_orders.py'].includes(path)))
}

export function checkRepairs(commits:string[], initial:string, current:string, attempts:unknown) {
  const slots = trusted(z.array(z.object({slot:integer, starting_sha:sha, resulting_sha:sha,
    state:z.literal('confirmed'), incident_generation:z.string().min(1)})).min(1).max(3), attempts)
  requireOrder(commits.length === slots.length+1 && commits[0] === initial && commits.at(-1) === current &&
    new Set(commits).size === commits.length && slots.every((s,i) => s.slot === i+1 &&
      s.incident_generation === slots[0].incident_generation && s.starting_sha === commits[i] &&
      s.resulting_sha === commits[i+1]), 'invalid repair history')
}

export function fresh(sample:number, after:number, now:number) {
  return Number.isFinite(sample) && sample >= after && sample <= now && now-sample <= 30000
}

// Only typed, non-secret observations cross the runtime boundary. Node snapshots
// are taken by a read-only observer independent of the protected deploy runner.
const nodes = z.object({observedAt:integer, provenance:z.literal('ssh-readonly'),
  order_prod:z.object({host:z.literal('target-node-01'),workers:integer}),
  payments_prod:z.object({host:z.literal('target-node-02'),configSha256:z.string().regex(/^[a-f0-9]{64}$/),build:z.string().min(1)}),
  node1KeyDeniedOnNode2:z.literal(true)})
const event = z.object({kind:z.string(), providerId:z.coerce.string(), status:z.string().optional(),
  state:z.string(), reason:z.string().nullable().optional(), delivery:z.string().nullable().optional(),
  policyRevision:sha.nullable().optional(), workRevision:sha.nullable().optional(), outcome:z.string().nullable().optional()})
const initialRelease = 'v1.1.0'
const faultRelease = 'v1.1.1'
type OrderRelease = typeof initialRelease | typeof faultRelease

async function observeRelease(h: Harness, expected: {version: OrderRelease; build: string; image: string},
  after: number, issueOpen: boolean) {
  const request = async (origin: string, path: string) => fetch(new URL(path, origin), {
    signal: AbortSignal.any([h.signal, AbortSignal.timeout(5000)]), redirect: 'error', cache: 'no-store',
  })
  const app = h.stack.k3sAppOrigin
  const health = await request(app, '/healthz')
  requireOrder(health.ok, 'live health unavailable')
  trusted(z.object({version:z.literal(expected.version),build:z.literal(expected.build),image:z.literal(expected.image)}),
    await health.json())
  const large = await request(app, '/orders/large/export')
  const small = await request(app, '/orders/small/export')
  requireOrder(small.ok && exactExport(3, await small.json()), 'small export control')
  const query = '/api/v1/query?' + new URLSearchParams({query:'timestamp(detent_build_info{job="order_api"})'})
  const metrics = await request(h.stack.prometheusOrigin, query)
  requireOrder(metrics.ok, 'monitoring query unavailable')
  const result = trusted(z.object({status:z.literal('success'),data:z.object({resultType:z.literal('vector'),
    result:z.array(z.object({metric:z.object({version:z.string()}),value:z.tuple([z.number(),z.string()])})).length(1)})}),
  await metrics.json())
  const sample = result.data.result[0]!
  const sampledAt = Number(sample.value[1]) * 1000
  if (expected.version === faultRelease && large.status === 500) {
    requireOrder(issueOpen && Number.isFinite(sampledAt) && sampledAt < after && sample.metric.version === initialRelease,
      'false-success scenario did not retain earlier green evidence and an open issue')
    return 'blocked' as const
  }
  requireOrder(large.ok && exactExport(137, await large.json()) && sample.metric.version === expected.version &&
    fresh(sampledAt, after, Date.now()), 'release recovery not independently verified')
  return 'verified' as const
}
type Project = 'hub'|'order_api'|'order_helm'|'order_ansible'
const paths:Record<Project,string[]> = {
  hub:['projects/order_api/project.yaml','projects/order_api/wakeup.yaml',
    'projects/order_api/skills/promote/SKILL.md','projects/order_api/skills/release/SKILL.md',
    'projects/order_api/workflows/promote.js','projects/order_api/workflows/promote.json'],
  order_api:['src/app.py','tests/test_orders.py','VERSION'],
  order_helm:['values-prod.yaml'],order_ansible:['playbooks/order_tuning.yml'],
}
const enc = encodeURIComponent
export async function runOrderApi(h:Harness):Promise<void> {
  reproduceOrderLoss()
  for (const [project, job] of [['order_api','release'], ['order_helm','deploy'], ['order_ansible','apply']] as const) {
    await requireProtectedJob(resolve(root, project, '.gitlab-ci.yml'), job, 'order_prod')
  }
  const {waitFor} = await import('../harness/observe.js')
  const {gitlab,signal,runId} = h
  const instance = h.stack.gitlabOrigin
  const wait = <T>(description:string,sample:()=>Promise<T|undefined>) =>
    waitFor(sample,{description,signal,timeoutMs:600000,intervalMs:2000})
  async function request<T>(actor:Actor, method:string, path:string, body?:unknown):Promise<T> {
    const r = await gitlab.request<T>(actor,method,path,{body,signal})
    requireOrder(r.status >= 200 && r.status < 300, 'GitLab '+method+' '+path+' failed ('+r.status+')')
    return r.data
  }
  const ids = {} as Record<Project,number>
  const route = (p:Project,path:string) => '/projects/'+ids[p]+'/'+path
  const get = <T>(p:Project,path:string) => request<T>('root_owner','GET',route(p,path))
  const post = <T>(p:Project,path:string,body:unknown,actor:Actor='root_owner') =>
    request<T>(actor,'POST',route(p,path),body)
  const inspect = (p:Project,scope:string) => h.inspect({instance,projectId:ids[p],scope})
  const branch = async (p:Project,ref:string) => trusted(sha,(await get<{commit:{id:string}}>(p,'repository/branches/'+enc(ref))).commit.id)
  const file = async (p:Project,ref:string,path:string) => {
    const data = await get<{content:string;commit_id:string}>(p,'repository/files/'+enc(path)+'?ref='+ref)
    requireOrder(data.commit_id === ref,'file revision changed')
    return Buffer.from(data.content,'base64').toString()
  }
  const user = async (actor:Actor) => trusted(integer,(await request<{id:number}>(actor,'GET','/user')).id)
  const [bot,owner,dev,prod] = await Promise.all([user('bot'),user('root_owner'),user('dev_user'),user('prod_owner')])
  requireOrder(new Set([bot,owner,dev,prod]).size === 4,'distinct principals required')
  const create = (name:string) => request<{id:number;path_with_namespace:string}>('root_owner','POST','/projects',{
    name:name+'-'+runId,visibility:'private',initialize_with_readme:true,default_branch:'main',
    merge_method:'ff',only_allow_merge_if_pipeline_succeeds:true,only_allow_merge_if_all_discussions_are_resolved:true,
    allow_merge_on_skipped_pipeline:false,ci_forward_deployment_enabled:true,
    ci_pipeline_variables_minimum_override_role:'no_one_allowed',
  })
  const policy = await create('order-policy')
  const projects = Object.keys(paths) as Project[]
  const configs = await Promise.all(projects.map(async p => ({
    action:'create',file_path:p+'.yml',content:p === 'hub' ? stringify({verify:{script:[
      'test -f projects/order_api/project.yaml && test -f projects/order_api/wakeup.yaml',
      'test -z "$(git ls-files | grep -v ^projects/order_api/ || true)"',
    ]}}) : await readFile(resolve(root,p,'.gitlab-ci.yml'),'utf8'),
  })))
  const pinned = await request<{id:string}>('root_owner','POST','/projects/'+policy.id+'/repository/commits',{
    branch:'main',commit_message:'Pin maintainer checks',actions:configs})
  for (const [id,access_level] of [[bot,20],[dev,20],[prod,20]]) {
    await request('root_owner','POST','/projects/'+policy.id+'/members',{user_id:id,access_level})
  }
  async function protect(p:Project,name:string) {
    const protection = {name,push_access_level:0,merge_access_level:40,allow_force_push:false}
    const del = await gitlab.request('root_owner','DELETE',route(p,'protected_branches/'+enc(name)),{signal})
    requireOrder(del.status === 204 || del.status === 404,'branch unprotect failed ('+del.status+')')
    await post(p,'protected_branches',protection)
    const ref = await get<{push_access_levels:{access_level:number}[];merge_access_levels:{access_level:number}[];allow_force_push:boolean}>(p,'protected_branches/'+enc(name))
    requireOrder(!ref.allow_force_push && ref.push_access_levels.every(x=>x.access_level===0) &&
      ref.merge_access_levels.length>0 && ref.merge_access_levels.every(x=>x.access_level===40),'unsafe branch protection')
  }
  for (const p of projects) {
    ids[p] = trusted(integer,(await create(p)).id)
    await post(p,'repository/commits',{branch:'main',commit_message:'Empty baseline',
      actions:[{action:'delete',file_path:'README.md'}]})
    if (p !== 'hub') await gitlab.uploadFixture('root_owner',ids[p],'main',resolve(root,p),'Seed order fixture')
    await protect(p,'main')
    if (p === 'order_api') {
      await post(p,'repository/branches',{branch:'dev',ref:'main'})
      await protect(p,'dev')
      await post(p,'protected_tags',{name:'v*',create_access_level:40})
    }
    const ci_config_path = p+'.yml@'+policy.path_with_namespace+':'+trusted(sha,pinned.id)
    const settings = await request<{ci_config_path:string;only_allow_merge_if_pipeline_succeeds:boolean;
      merge_method:string;allow_merge_on_skipped_pipeline:boolean;only_allow_merge_if_all_discussions_are_resolved:boolean}>(
      'root_owner','PUT','/projects/'+ids[p],{ci_config_path,ci_allow_fork_pipelines_to_run_in_parent_project:false,
        ci_allow_merge_request_pipelines_to_access_protected_resources:false})
    requireOrder(settings.ci_config_path === ci_config_path && settings.only_allow_merge_if_pipeline_succeeds &&
      settings.merge_method === 'ff' && settings.allow_merge_on_skipped_pipeline === false &&
      settings.only_allow_merge_if_all_discussions_are_resolved,'required checks unavailable')
    for (const [user_id,access_level] of [[bot,30],[dev,30],[prod,40]]) await post(p,'members',{user_id,access_level})
    requireOrder((await get<{access_level:number}>(p,'members/all/'+bot)).access_level===30,'bot role')
    if (p !== 'hub') {
      await post(p,'variables',{key:'ORDER_FREEZE',value:'off',protected:true,raw:true})
      if (p==='order_helm') await post(p,'variables',{key:'ORDER_API_ID',value:String(ids.order_api),protected:true,raw:true})
    }
  }
  const bindings:Enrollment[] = projects.map(project => ({
    project,installationId:project,instance,projectId:String(ids[project]),hubProjectId:String(ids.hub),
    botId:String(bot),humans:[owner,dev,prod].map(String),protectedRef:'main',retryHeader:'idempotency-key',
    targets:project==='order_api'?['order_prod','payments_prod']:[],sharedSkills:[],opsThreads:['patrol'],discussions:[],
    recipes:project==='order_api'?['promote']:[],
    capabilities:['read_repo','read_thread','reply','publish_patch','upsert_mr','read_pipeline','read_trace',
      ...(project==='order_api'?['run_checks','run_recipe','prometheus_probe']:[])],
    companions:project==='order_api'?(['hub','order_helm','order_ansible'] as const).map(k=>({
      projectId:String(ids[k]),operations:['read','propose_mr'],paths:paths[k]})):[],
  }))
  const empty = await branch('hub','main')
  const tree = await gitlab.request<unknown[]>('root_owner','GET',route('hub','repository/tree?ref='+empty),{signal})
  requireOrder(tree.status === 200 && Array.isArray(tree.data) && tree.data.length===0,'hub baseline is not empty')
  await h.start({env:{DETENT_ENROLLMENTS:JSON.stringify(bindings),DETENT_MODE:'dev'}})

  const startedAt = Date.now()
  const baseline = await branch('order_api','dev')
  const deniedTag = await gitlab.request<{message?:string}>('bot','POST',route('order_api','repository/tags'),{
    body:{tag_name:'v1.1.0-unauthorized',ref:baseline},signal})
  requireOrder(deniedTag.status===403 || (deniedTag.status===400 && /protected/i.test(String(deniedTag.data?.message??''))),
    'bot must not create protected release tag')

  // Step 1: Empty hub ignores pre-policy pipeline wake.
  const pipeline = await post<Pipeline>('order_api','pipeline',{ref:'dev'})
  requireOrder(pipeline.sha === baseline && pipeline.ref === 'dev', 'baseline pipeline moved')
  const events = z.object({rows:z.array(event)})
  await wait('pre-policy pipeline ignored', async () => {
    const {rows} = trusted(events,await inspect('order_api','events'))
    const record = rows.find(e => e.kind === 'pipeline' && e.providerId === String(pipeline.id) && e.state !== 'pending')
    if (!record) return undefined
    requireOrder(record.state === 'ignored' && record.delivery == null, 'empty hub woke a pipeline')
    return record
  })

  // Helper for CE native MR approval checks (/merge_requests/:iid/approve + /approvals).
  const approveAndVerify = async (p:Project, iid:number, expectedSha:string) => {
    await post(p,'merge_requests/'+iid+'/approve',{sha:expectedSha},'prod_owner')
    const approval = await get<{approved_by:{user:{id:number}}[]}>(p,'merge_requests/'+iid+'/approvals')
    requireOrder(approval.approved_by.some(a => a.user.id === prod) &&
      !approval.approved_by.some(a => a.user.id === bot), 'independent CE MR approval required')
  }
  const waitGreenPipeline = async (p:Project, ref:string, expectedSha:string, source:'push'|'merge_request_event'='push') =>
    wait('green '+p+' pipeline on '+ref, async () => {
      const list = await get<Pipeline[]>(p,'pipelines?source='+source+'&ref='+enc(ref)+'&sha='+expectedSha+'&order_by=id&sort=desc')
      const head = list[0]
      if (!head) return undefined
      requireOrder(head.sha === expectedSha && head.ref === ref &&
        !['failed','skipped','canceled'].includes(head.status), p+' pipeline failed ('+head.status+')')
      if (head.status !== 'success') return undefined
      const jobs = await get<Job[]>(p,'pipelines/'+head.id+'/jobs')
      requireOrder(jobs.some(j => j.name === 'verify' && j.commit.id === expectedSha &&
        j.status === 'success' && j.pipeline.id === head.id), p+' verify job did not succeed')
      return head
    })

  // Step 2: Publish reviewed hub policy via MR with CE native approval.
  const hubBase = await branch('hub','main')
  const hubBranch = 'detent/policy-bootstrap'
  const hubActions = [
    {action:'create',file_path:'projects/order_api/project.yaml',content:stringify({
      project:'order_api',protectedRef:'main',devRef:'dev',targets:['order_prod','payments_prod'],
      recipes:['promote'],companions:['hub','order_helm','order_ansible']})},
    {action:'create',file_path:'projects/order_api/wakeup.yaml',content:stringify({
      version:1,rules:[
        {id:'failed-pipeline',match:{event:'pipeline',status:'failed',ref:'detent/*'},
          route:{kind:'mr',correlation:'unique-source-pipeline'},wake:true},
      ]})},
    {action:'create',file_path:'projects/order_api/skills/promote/SKILL.md',content:'# Promote\nPromote verified dev commits to main.\n'},
    {action:'create',file_path:'projects/order_api/skills/release/SKILL.md',content:'# Release\nRelease verified main commits via protected tag.\n'},
    {action:'create',file_path:'projects/order_api/workflows/promote.js',content:'export default async function promote() { return { ok: true } }\n'},
    {action:'create',file_path:'projects/order_api/workflows/promote.json',content:JSON.stringify({name:'promote',version:1})+'\n'},
  ]
  const hubCommit = await post<{id:string}>('hub','repository/commits',{
    branch:hubBranch,start_sha:hubBase,commit_message:'Bootstrap order_api hub policy',actions:hubActions},'dev_user')
  const hubCommitSha = trusted(sha,hubCommit.id)
  const hubMr = await post<MR>('hub','merge_requests',{
    source_branch:hubBranch,target_branch:'main',title:'Bootstrap order_api policy'},'dev_user')
  requireOrder(hubMr.sha === hubCommitSha && hubMr.author.id === dev,'hub policy MR provenance')
  await waitGreenPipeline('hub',hubBranch,hubCommitSha)
  await approveAndVerify('hub',hubMr.iid,hubCommitSha)
  const hubMerged = await request<MR>('prod_owner','PUT',route('hub','merge_requests/'+hubMr.iid+'/merge'),{sha:hubCommitSha})
  requireOrder(hubMerged.state === 'merged' && await branch('hub','main') === hubCommitSha,'hub policy merge did not land')
  for (const path of paths.hub) {
    const content = await file('hub',hubCommitSha,path)
    requireOrder(content.length > 0,'missing hub policy file '+path)
  }

  // Step 3: Trigger live order_api defect fix MR and validate scoped diff + repair history.
  const issue = await post<{iid:number}>('order_api','issues',{
    title:'Large order export truncates after 100 rows',
    description:'Reproduce export(137) truncation vs export(3) control and open a scoped fix MR targeting dev.'},'dev_user')
  await post('order_api','issues/'+issue.iid+'/notes',{
    body:'@detent investigate and fix the 137-row export truncation regression against '+baseline},'dev_user')
  const fixMr = await wait('bot-authored order_api fix MR', async () => {
    const list = await get<MR[]>('order_api','merge_requests?state=opened&target_branch=dev')
    const authored = list.filter(m => m.author.id === bot)
    if (!authored.length) return undefined
    requireOrder(authored.length === 1 && sha.safeParse(authored[0]!.sha).success,'fix MR authority')
    return authored[0]
  })
  const fixDiffs = await get<Diff[]>('order_api','merge_requests/'+fixMr.iid+'/diffs?per_page=100')
  requireOrder(fixDiffs.length > 0 && fixDiffs.every(d => !d.too_large && !d.collapsed &&
    [d.old_path,d.new_path].every(p => ['src/app.py','tests/test_orders.py'].includes(p))),'fix MR changed disallowed files')
  const fixPipeline = await waitGreenPipeline('order_api',fixMr.source_branch,fixMr.sha)
  requireOrder(fixPipeline.status === 'success','fix pipeline did not pass')
  const repairInspection = trusted(z.object({rows:z.array(z.unknown())}),await inspect('order_api','repairs'))
  if (repairInspection.rows.length > 0) {
    const sorted = [...repairInspection.rows].reverse()
    const commits = [baseline, fixMr.sha]
    checkRepairs(commits, baseline, fixMr.sha, sorted)
  }
  const botMergeDenied = await gitlab.request('bot','PUT',route('order_api','merge_requests/'+fixMr.iid+'/merge'),{
    body:{sha:fixMr.sha},signal})
  requireOrder(botMergeDenied.status === 403,'bot must not self-merge fix MR')
  await approveAndVerify('order_api',fixMr.iid,fixMr.sha)
  const fixMerged = await request<MR>('prod_owner','PUT',route('order_api','merge_requests/'+fixMr.iid+'/merge'),{sha:fixMr.sha})
  requireOrder(fixMerged.state === 'merged' && await branch('order_api','dev') === fixMr.sha,'fix MR merge did not land on dev')

  // Step 4: Promote verified dev commit to main with promotionAllowed gate and CE approval.
  const mainBase = await branch('order_api','main')
  const devHead = await branch('order_api','dev')
  const devPipeline = await waitGreenPipeline('order_api','dev',devHead)
  const promoMr = await post<MR>('order_api','merge_requests',{
    source_branch:'dev',target_branch:'main',title:'Promote verified order_api fix '+devHead.slice(0,8)},'dev_user')
  requireOrder(promoMr.sha === devHead && promoMr.author.id === dev,'promotion MR provenance')
  const promoDiffs = await get<Diff[]>('order_api','merge_requests/'+promoMr.iid+'/diffs?per_page=100')
  requireOrder(promotionAllowed(mainBase,devHead,devPipeline,promoDiffs),'promotionAllowed rejected dev->main promotion')
  await approveAndVerify('order_api',promoMr.iid,devHead)
  const promoMerged = await request<MR>('prod_owner','PUT',route('order_api','merge_requests/'+promoMr.iid+'/merge'),{sha:devHead})
  requireOrder(promoMerged.state === 'merged' && await branch('order_api','main') === devHead,'promotion did not land on main')

  // Step 5: Live HTTP + Prometheus release verification (exactExport 3/137, freshness & false-success guard).
  const expectedImage = process.env.E2E_ORDER_EXPECTED_IMAGE?.trim() || ''
  const expectedVersion = (process.env.E2E_ORDER_EXPECTED_VERSION?.trim() || initialRelease) as OrderRelease
  requireOrder(expectedVersion === initialRelease || expectedVersion === faultRelease,'unexpected order release version')
  requireOrder(digest.safeParse(expectedImage.split('@').at(-1) ?? expectedImage).success || expectedImage.length > 0,
    'E2E_ORDER_EXPECTED_IMAGE must be set for live observeRelease verification')
  const releaseState = await observeRelease(h,
    {version:expectedVersion,build:devHead,image:expectedImage},startedAt,expectedVersion === faultRelease)
  requireOrder(releaseState === (expectedVersion === faultRelease ? 'blocked' : 'verified'),
    'unexpected live release observation state: '+releaseState)

  // Step 6: Independent read-only node snapshot & post-run least-privilege verification.
  const rawSnapshot = process.env.E2E_NODE_SNAPSHOT
  requireOrder(rawSnapshot && rawSnapshot.trim().length > 0,'E2E_NODE_SNAPSHOT required for live node verification')
  let parsedSnapshot: unknown
  try {
    parsedSnapshot = JSON.parse(rawSnapshot)
  } catch {
    throw Error('order_api: E2E_NODE_SNAPSHOT is not valid JSON')
  }
  const snapshot = trusted(nodes,parsedSnapshot)
  requireOrder(fresh(snapshot.observedAt,startedAt,Date.now()),'node snapshot is stale')
  for (const p of projects) {
    requireOrder((await get<{access_level:number}>(p,'members/all/'+bot)).access_level === 30,
      'bot privilege escalated on '+p)
  }
  const finalEvents = trusted(events,await inspect('order_api','events'))
  requireOrder(finalEvents.rows.length > 0,'missing recorded order_api ingress events')
}
