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
    requireOrder(r.status >= 200 && r.status < 300, 'GitLab '+method+' failed ('+r.status+')')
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
    if (name === 'main') {
      const old = await get<{push_access_levels:{id:number}[]}>(p,'protected_branches/main')
      await request('root_owner','PATCH',route(p,'protected_branches/main'),{
        allowed_to_push:[...old.push_access_levels.map(x=>({id:x.id,_destroy:true})),{access_level:0}],
        allow_force_push:false})
    } else await post(p,'protected_branches',protection)
    const ref = await get<{push_access_levels:{access_level:number}[];merge_access_levels:{access_level:number}[];allow_force_push:boolean}>(p,'protected_branches/'+name)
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
    await post(p,'approvals',{reset_approvals_on_push:true,merge_requests_author_approval:false,
      merge_requests_disable_committers_approval:true,disable_overriding_approvers_per_merge_request:true})
    await post(p,'approval_rules',{name:'Independent policy owner',approvals_required:1,user_ids:[prod]})
    if (p !== 'hub') {
      await post(p,'protected_environments',{name:'order_prod',deploy_access_levels:[{user_id:prod}]})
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

  const baseline = await branch('order_api','dev')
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

  // Do not treat provisioning and an ignored wake as a completed acceptance run.
  throw Error('order_api: live reviewed-workflow, production runner and monitoring controls are not wired to the case')
}
