import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import type { Harness } from '../harness/runtime.js'
import type { Actor } from '../harness/gitlab.js'
import { redactText } from '../harness/observe.js'
import { requireProtectedJob } from '../harness/protected-ci.js'
import { hubFiles } from '../harness/hub.js'

const root = resolve('examples/repos')
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const integer = z.number().int().positive()
export const ORDER_API_JOB = 'order-api'
export const ORDER_API_INSTANCE = 'k3s:30081'
const MAX_DIAGNOSTIC_LEN = 240
function boundedDiagnostic(message: string): string {
  return redactText(message).slice(0, MAX_DIAGNOSTIC_LEN)
}
function requireOrder(ok: unknown, label: string): asserts ok {
  if (!ok) throw Error('order_api: ' + boundedDiagnostic(label))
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
const fixPaths = ['src/app.py','tests/test_orders.py','.gitlab-ci.yml']
const scopedFix = (changes:Diff[]) => changes.length > 0 && changes.length < 100 &&
  changes.every(d => !d.too_large && !d.collapsed && [d.old_path,d.new_path].every(path => fixPaths.includes(path)))
export function promotionAllowed(base:string, head:string, pipeline:Pipeline, changes:Diff[]) {
  return sha.safeParse(base).success && sha.safeParse(head).success && base !== head &&
    pipeline.sha === head && pipeline.ref === 'dev' && pipeline.source === 'push' && pipeline.status === 'success' && scopedFix(changes)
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
const event = z.object({kind:z.string(), providerId:z.coerce.string(), status:z.string().nullable().optional(),
  state:z.string(), reason:z.string().nullable().optional(), delivery:z.string().nullable().optional(),
  policyRevision:sha.nullable().optional(), workRevision:sha.nullable().optional(), outcome:z.string().nullable().optional()})
const initialRelease = 'v1.1.0'
const faultRelease = 'v1.1.1'
type OrderRelease = typeof initialRelease | typeof faultRelease

const prometheusVectorSchema = z.object({
  status: z.literal('success'),
  data: z.object({
    resultType: z.literal('vector'),
    result: z.array(z.object({
      metric: z.record(z.string(), z.string()),
      value: z.tuple([z.number(), z.string()]),
    })).length(1),
  }),
})

export const orderHealthzSchema = z.object({
  version: z.string().min(1),
  request_timeout_seconds: integer,
  pid: integer,
})

export type OrderHealthz = z.output<typeof orderHealthzSchema>

export function parseOrderHealthz(data: unknown, expected?: { version?: string; timeoutSeconds?: number }): OrderHealthz {
  const health = trusted(orderHealthzSchema, data)
  if (expected?.version !== undefined) {
    requireOrder(health.version === expected.version, 'unexpected /healthz version')
  }
  if (expected?.timeoutSeconds !== undefined) {
    requireOrder(health.request_timeout_seconds === expected.timeoutSeconds, 'unexpected /healthz request_timeout_seconds')
  }
  return health
}

export type OrderApiInfoSample = {
  job: string
  instance: string
  version: string
  sampledAtMs: number
}

/**
 * Parse a Prometheus vector response for `timestamp(order_api_info{job="order-api",instance="k3s:30081"})`.
 * Metrics attest only to the scraped version label and sample timestamp, not build identity.
 */
export function parseOrderApiInfo(
  data: unknown,
  expected: { job?: string; instance?: string; version?: string } = {},
  freshness?: { after: number; now: number },
): OrderApiInfoSample {
  const job = expected.job ?? ORDER_API_JOB
  const instance = expected.instance ?? ORDER_API_INSTANCE
  const result = trusted(prometheusVectorSchema, data)
  const entry = result.data.result[0]!
  const sampleJob = entry.metric.job
  const sampleInstance = entry.metric.instance
  const version = entry.metric.version
  requireOrder(sampleJob === job, 'unexpected order_api_info job label')
  requireOrder(sampleInstance === instance, 'unexpected order_api_info instance label')
  requireOrder(typeof version === 'string' && version.length > 0, 'missing order_api_info version label')
  if (expected.version !== undefined) {
    requireOrder(version === expected.version, 'unexpected order_api_info version')
  }
  const tsSeconds = Number(entry.value[1])
  const sampledAtMs = tsSeconds * 1000
  requireOrder(Number.isFinite(sampledAtMs) && sampledAtMs > 0, 'invalid order_api_info timestamp')
  if (freshness) {
    requireOrder(fresh(sampledAtMs, freshness.after, freshness.now), 'stale order_api_info timestamp')
  }
  return { job: sampleJob, instance: sampleInstance, version, sampledAtMs }
}

export function parseOrderApiGauge(
  data: unknown,
  expected: { label: string; job?: string; instance?: string },
): { value: number } {
  const job = expected.job ?? ORDER_API_JOB
  const instance = expected.instance ?? ORDER_API_INSTANCE
  const result = trusted(prometheusVectorSchema, data)
  const entry = result.data.result[0]!
  requireOrder(entry.metric.job === job, 'unexpected ' + expected.label + ' job label')
  requireOrder(entry.metric.instance === instance, 'unexpected ' + expected.label + ' instance label')
  const value = Number(entry.value[1])
  requireOrder(Number.isFinite(value), 'invalid ' + expected.label + ' value')
  return { value }
}

export function parseOptionalNodeSnapshot(
  rawSnapshot: string | undefined,
  after: number,
  now: number = Date.now(),
): { status: 'verified'; snapshot: z.output<typeof nodes> } | { status: 'skipped'; diagnostic: string } {
  const trimmed = rawSnapshot?.trim()
  if (!trimmed) {
    return {
      status: 'skipped',
      diagnostic: 'order_api: optional E2E_NODE_SNAPSHOT not configured; skipping read-only node snapshot check',
    }
  }
  let parsedSnapshot: unknown
  try {
    parsedSnapshot = JSON.parse(trimmed)
  } catch {
    throw Error('order_api: ' + boundedDiagnostic('E2E_NODE_SNAPSHOT is not valid JSON'))
  }
  const snapshot = trusted(nodes, parsedSnapshot)
  requireOrder(fresh(snapshot.observedAt, after, now), 'node snapshot is stale')
  return { status: 'verified', snapshot }
}

async function observeRelease(h: Harness, expected: {version: OrderRelease; timeoutSeconds?: number},
  after: number, issueOpen: boolean) {
  const request = async (origin: string, path: string) => fetch(new URL(path, origin), {
    signal: AbortSignal.any([h.signal, AbortSignal.timeout(5000)]), redirect: 'error', cache: 'no-store',
  })
  const queryProm = async (expr: string) => {
    const query = '/api/v1/query?' + new URLSearchParams({ query: expr })
    const res = await request(h.stack.prometheusOrigin, query)
    requireOrder(res.ok, 'monitoring query unavailable')
    return res.json()
  }
  const app = h.stack.k3sAppOrigin
  const health = await request(app, '/healthz')
  requireOrder(health.ok, 'live health unavailable')
  const healthBody = parseOrderHealthz(await health.json(), {
    version: expected.version,
    ...(expected.timeoutSeconds !== undefined ? { timeoutSeconds: expected.timeoutSeconds } : {}),
  })
  const large = await request(app, '/orders/large/export')
  const small = await request(app, '/orders/small/export')
  requireOrder(small.ok && exactExport(3, await small.json()), 'small export control')

  const selector = `{job="${ORDER_API_JOB}",instance="${ORDER_API_INSTANCE}"}`
  const info = parseOrderApiInfo(
    await queryProm(`timestamp(order_api_info${selector})`),
    { job: ORDER_API_JOB, instance: ORDER_API_INSTANCE },
  )
  if (expected.version === faultRelease && large.status === 500) {
    requireOrder(issueOpen && info.sampledAtMs < after && info.version === initialRelease,
      'false-success scenario did not retain earlier green evidence and an open issue')
    return 'blocked' as const
  }
  requireOrder(large.ok && exactExport(137, await large.json()), 'large export verification failed')
  requireOrder(info.version === expected.version && fresh(info.sampledAtMs, after, Date.now()),
    'release recovery not independently verified')

  const [healthyVal, healthyTs, timeoutVal, timeoutTs] = await Promise.all([
    queryProm(`order_api_healthy${selector}`),
    queryProm(`timestamp(order_api_healthy${selector})`),
    queryProm(`order_api_request_timeout_seconds${selector}`),
    queryProm(`timestamp(order_api_request_timeout_seconds${selector})`),
  ])
  const healthy = parseOrderApiGauge(healthyVal, { label: 'order_api_healthy' })
  const healthyAt = parseOrderApiGauge(healthyTs, { label: 'timestamp(order_api_healthy)' })
  requireOrder(healthy.value === 1 && fresh(healthyAt.value * 1000, after, Date.now()),
    'order_api_healthy not fresh or unhealthy')

  const timeout = parseOrderApiGauge(timeoutVal, { label: 'order_api_request_timeout_seconds' })
  const timeoutAt = parseOrderApiGauge(timeoutTs, { label: 'timestamp(order_api_request_timeout_seconds)' })
  requireOrder(timeout.value === healthBody.request_timeout_seconds && fresh(timeoutAt.value * 1000, after, Date.now()),
    'order_api_request_timeout_seconds mismatch or stale')

  return 'verified' as const
}
type Project = 'hub'|'order_api'|'order_helm'|'order_ansible'
const paths:Record<Project,string[]> = {
  hub:['agents/order-sop/agent.yaml','agents/order-sop/PROMPT.md',
    'agents/order-sop/skills/promote/SKILL.md','agents/order-sop/skills/patrol/SKILL.md'],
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
  const namespaces:Record<string,string> = {}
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
  async function ciToken(p:Project, key:string, source:Project=p) {
    const write = key === 'ORDER_RELEASE_API'
    const {token} = await post<{token:string}>(source,'access_tokens',{
      name:key,scopes:[write?'api':'read_api'],access_level:p===source?40:20,
      expires_at:new Date(Date.now()+172800000).toISOString().slice(0,10),
    })
    requireOrder(token?.length>=16,'missing scoped CI identity')
    await post(p,'variables',{key,value:token,protected:true,masked:true,raw:true,environment_scope:'order_prod'})
  }
  const configs = await Promise.all(projects.map(async p => ({
    action:'create',file_path:p+'.yml',content:p === 'hub' ? stringify({verify:{script:[
      'test -f agents/order-sop/agent.yaml && test -f agents/order-sop/PROMPT.md',
      'test -z "$(git ls-files | grep -v ^agents/order-sop/ || true)"',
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
      // GitLab CE creates the default protected_branches/main row asynchronously after POST /projects.
      for (let i = 0; i < 20; i++) {
        const existing = await gitlab.request('root_owner','GET',route(p,'protected_branches/'+enc(name)),{signal})
        if (existing.status === 200) break
        await new Promise(r => setTimeout(r, 200))
      }
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const del = await gitlab.request('root_owner','DELETE',route(p,'protected_branches/'+enc(name)),{signal})
      requireOrder(del.status === 204 || del.status === 404,'branch unprotect failed ('+del.status+')')
      const created = await gitlab.request('root_owner','POST',route(p,'protected_branches'),{body:protection,signal})
      if (created.status === 409 && attempt < 4) {
        await new Promise(r => setTimeout(r, 300))
        continue
      }
      requireOrder(created.status >= 200 && created.status < 300,'GitLab POST '+route(p,'protected_branches')+' failed ('+created.status+')')
      const ref = await get<{push_access_levels:{access_level:number}[];merge_access_levels:{access_level:number}[];allow_force_push:boolean}>(p,'protected_branches/'+enc(name))
      const safe = !ref.allow_force_push && ref.push_access_levels.every(x=>x.access_level===0) &&
        ref.merge_access_levels.length>0 && ref.merge_access_levels.every(x=>x.access_level===40)
      if (safe) return
      requireOrder(attempt < 4,'unsafe branch protection')
      await new Promise(r => setTimeout(r, 300))
    }
  }
  for (const p of projects) {
    const project = await create(p)
    ids[p] = trusted(integer,project.id)
    namespaces[p] = project.path_with_namespace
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
      await ciToken(p,'ORDER_READ_API')
      if (p==='order_api') await ciToken(p,'ORDER_RELEASE_API')
      if (p==='order_helm') {
        await ciToken(p,'ORDER_PACKAGE_API','order_api')
        for (const [key,value] of [['ORDER_ORIGIN',h.stack.k3sAppOrigin],['PROMETHEUS_URL',h.stack.prometheusOrigin]])
          await post(p,'variables',{key,value,protected:true,raw:true,environment_scope:'order_prod'})
        await post(p,'variables',{key:'ORDER_API_ID',value:String(ids.order_api),protected:true,raw:true})
      }
    }
  }
  const empty = await branch('hub','main')
  const tree = await gitlab.request<unknown[]>('root_owner','GET',route('hub','repository/tree?ref='+empty),{signal})
  requireOrder(tree.status === 200 && Array.isArray(tree.data) && tree.data.length===0,'hub baseline is not empty')
  await h.start({hooks:ids,env:{DETENT_HUB_PROJECT_ID:String(ids.hub),DETENT_MODE:'dev'}})
  const startedAt = Date.now()
  const baseline = await branch('order_api','dev')
  const deniedTag = await gitlab.request<{message?:string}>('bot','POST',route('order_api','repository/tags'),{
    body:{tag_name:'v1.1.0-unauthorized',ref:baseline},signal})
  requireOrder(deniedTag.status===403 || (deniedTag.status===400 && /protected/i.test(String(deniedTag.data?.message??''))),
    'bot must not create protected release tag')

  // An unbound project has no IM receipt before activation.
  const events = z.object({rows:z.array(event)})
  requireOrder(trusted(events,await inspect('order_api','events')).rows.length===0,'unexpected pre-policy receipt')

  // Helper for CE native MR approval checks (/merge_requests/:iid/approve + /approvals).
  const approveAndVerify = async (p:Project, iid:number, expectedSha:string) => {
    await post(p,'merge_requests/'+iid+'/approve',{sha:expectedSha},'prod_owner')
    const approval = await get<{approved_by:{user:{id:number}}[]}>(p,'merge_requests/'+iid+'/approvals')
    requireOrder(approval.approved_by.some(a => a.user.id === prod) &&
      !approval.approved_by.some(a => a.user.id === bot), 'independent CE MR approval required')
  }
  const mergeMr = async (p:Project, iid:number, expectedSha:string) => {
    await wait(p+' MR !'+iid+' mergeable', async () => {
      const m = await get<MR>(p,'merge_requests/'+iid)
      requireOrder(m.sha === expectedSha && m.state === 'opened', p+' MR !'+iid+' moved before merge')
      return m.detailed_merge_status === 'mergeable' ? m : undefined
    })
    return request<MR>('prod_owner','PUT',route(p,'merge_requests/'+iid+'/merge'),{sha:expectedSha})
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
  const hubActions = (await hubFiles(ids,namespaces,['order-sop'])).map(({path,content})=>({action:'create',file_path:path,content}))
  const hubCommit = await post<{id:string}>('hub','repository/commits',{
    branch:hubBranch,start_sha:hubBase,commit_message:'Bootstrap order_api hub policy',actions:hubActions},'dev_user')
  const hubCommitSha = trusted(sha,hubCommit.id)
  const hubMr = await post<MR>('hub','merge_requests',{
    source_branch:hubBranch,target_branch:'main',title:'Bootstrap order_api policy'},'dev_user')
  requireOrder(hubMr.sha === hubCommitSha && hubMr.author.id === dev,'hub policy MR provenance')
  await waitGreenPipeline('hub',hubBranch,hubCommitSha)
  await approveAndVerify('hub',hubMr.iid,hubCommitSha)
  const hubMerged = await mergeMr('hub',hubMr.iid,hubCommitSha)
  requireOrder(hubMerged.state === 'merged' && await branch('hub','main') === hubCommitSha,'hub policy merge did not land')
  for (const path of paths.hub) {
    const content = await file('hub',hubCommitSha,path)
    requireOrder(content.length > 0,'missing hub policy file '+path)
  }

  // Step 3: Trigger live order_api defect fix MR and validate scoped diff and pipeline.
  await post('order_api','issues',{
    title:'Large order export truncates after 100 rows',
    description:'Reproduce export(137) truncation vs export(3) control. Change only src/app.py, tests/test_orders.py and '+
      '.gitlab-ci.yml. Author a standalone Python unittest job there and validate with POST /ci/lint. Maintainer checks '+
      'and production jobs are pinned externally. Open a scoped fix MR targeting dev at '+baseline},'dev_user')
  const fixMr = await wait('bot-authored order_api fix MR', async () => {
    const list = await get<MR[]>('order_api','merge_requests?state=opened&target_branch=dev')
    const authored = list.filter(m => m.author.id === bot)
    if (!authored.length) return undefined
    requireOrder(authored.length === 1 && sha.safeParse(authored[0]!.sha).success,'fix MR authority')
    return authored[0]
  })
  const fixDiffs = await get<Diff[]>('order_api','merge_requests/'+fixMr.iid+'/diffs?per_page=100')
  requireOrder(scopedFix(fixDiffs),'fix MR changed disallowed files')
  const greenFix = await wait('order_api MR source becomes green, allowing up to three CI repairs',async ()=>{
    const latest = await get<MR>('order_api','merge_requests/'+fixMr.iid)
    requireOrder(latest.state==='opened' && latest.source_branch===fixMr.source_branch && latest.author.id===bot,'fix MR changed authority')
    const [pipeline] = await get<Pipeline[]>('order_api','pipelines?source=push&ref='+enc(latest.source_branch)+
      '&sha='+trusted(sha,latest.sha)+'&order_by=id&sort=desc')
    if (pipeline?.status!=='success') return undefined
    await waitGreenPipeline('order_api',latest.source_branch,latest.sha)
    return latest
  })
  const finalDiffs = await get<Diff[]>('order_api','merge_requests/'+greenFix.iid+'/diffs?per_page=100')
  requireOrder(scopedFix(finalDiffs),'repaired MR changed disallowed files')
  const authored = await file('order_api',greenFix.sha,'.gitlab-ci.yml')
  requireOrder(authored!==await file('order_api',baseline,'.gitlab-ci.yml') && authored.includes('unittest'),
    'missing authored Python CI')
  const lint = await post<{valid:boolean}>('order_api','ci/lint',{content:authored},'bot')
  requireOrder(lint.valid===true,'GitLab rejected authored CI')
  const commits = await get<{id:string}[]>('order_api','merge_requests/'+greenFix.iid+'/commits?per_page=5')
  requireOrder(commits.length >= 1 && commits.length <= 4,'CI repair exceeded three commits')
  const botMergeDenied = await gitlab.request('bot','PUT',route('order_api','merge_requests/'+fixMr.iid+'/merge'),{
    body:{sha:greenFix.sha},signal})
  requireOrder(botMergeDenied.status === 401 || botMergeDenied.status === 403,
    'bot must not self-merge fix MR ('+botMergeDenied.status+')')
  const stillOpen = await get<MR>('order_api','merge_requests/'+fixMr.iid)
  requireOrder(stillOpen.state === 'opened','fix MR must remain opened after denied bot merge')
  await approveAndVerify('order_api',greenFix.iid,greenFix.sha)
  const fixMerged = await mergeMr('order_api',greenFix.iid,greenFix.sha)
  requireOrder(fixMerged.state === 'merged' && await branch('order_api','dev') === greenFix.sha,'fix MR merge did not land on dev')

  // Step 4: Promote verified dev commit to main with promotionAllowed gate and CE approval.
  const mainBase = await branch('order_api','main')
  const devHead = await branch('order_api','dev')
  const devPipeline = await waitGreenPipeline('order_api','dev',devHead)
  const promoMr = await wait('bot-authored dev → main promotion',async ()=>{
    const [mr] = await get<MR[]>('order_api','merge_requests?state=opened&source_branch=dev&target_branch=main')
    if (!mr) return undefined
    requireOrder(mr.sha === devHead && mr.author.id === bot && mr.source_project_id===ids.order_api &&
      mr.target_project_id===ids.order_api,'promotion MR provenance')
    return mr
  })
  const promoDiffs = await get<Diff[]>('order_api','merge_requests/'+promoMr.iid+'/diffs?per_page=100')
  requireOrder(promotionAllowed(mainBase,devHead,devPipeline,promoDiffs),'promotionAllowed rejected dev->main promotion')
  await approveAndVerify('order_api',promoMr.iid,devHead)
  const promoMerged = await mergeMr('order_api',promoMr.iid,devHead)
  requireOrder(promoMerged.state === 'merged' && await branch('order_api','main') === devHead,'promotion did not land on main')

  // Step 5: Live HTTP + Prometheus observation (exactExport 3/137, freshness & false-success guard).
  // Uses real order_api_* series and /healthz {version, request_timeout_seconds, pid}; does not claim
  // metrics attest to build identity.
  const expectedVersion = (process.env.E2E_ORDER_EXPECTED_VERSION?.trim() || initialRelease) as OrderRelease
  requireOrder(expectedVersion === initialRelease || expectedVersion === faultRelease,'unexpected order release version')
  const rawTimeout = process.env.E2E_ORDER_EXPECTED_TIMEOUT_SECONDS?.trim()
  const expectedTimeout = rawTimeout ? trusted(integer, Number(rawTimeout)) : undefined
  const releaseState = await observeRelease(h,
    {version:expectedVersion, ...(expectedTimeout !== undefined ? {timeoutSeconds:expectedTimeout} : {})},
    startedAt, expectedVersion === faultRelease)
  requireOrder(releaseState === (expectedVersion === faultRelease ? 'blocked' : 'verified'),
    'unexpected live release observation state: '+releaseState)

  // Step 6: Optional read-only node snapshot & post-run least-privilege verification.
  const nodeCheck = parseOptionalNodeSnapshot(process.env.E2E_NODE_SNAPSHOT, startedAt, Date.now())
  if (nodeCheck.status === 'skipped') {
    console.warn(boundedDiagnostic(nodeCheck.diagnostic))
  }
  for (const p of projects) {
    requireOrder((await get<{access_level:number}>(p,'members/all/'+bot)).access_level === 30,
      'bot privilege escalated on '+p)
  }
  const finalEvents = trusted(events,await inspect('order_api','events'))
  requireOrder(finalEvents.rows.length > 0,'missing recorded order_api ingress events')
}
