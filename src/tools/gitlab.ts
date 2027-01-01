import { z } from 'zod'
import type { Config } from '../config.js'
import { providerIdSchema, refSchema, type ReplyTarget, type Envelope } from '../contracts/domain.js'
import { ensure, parse, safeError, sha } from './scope.js'
import type { Catalog } from '../hub/catalog.js'

const enc = encodeURIComponent
const id = z.coerce.string().pipe(providerIdSchema)
const branch = z.object({name:refSchema, protected:z.boolean(), commit:z.object({id:sha})})
const pipeline = z.object({id,project_id:id,sha,ref:refSchema,status:z.string(),source:z.string().optional()})
const tree = z.array(z.object({type:z.string(),path:z.string(),mode:z.string().optional()}))
const query = (args:Record<string,string>) => '?' + new URLSearchParams(args)
async function boundedBody(response:Response,limit:number){
 if (!response.body) return ''
 const reader=response.body.getReader(),chunks:Uint8Array[]=[]
 let size=0
 try{
 for(;;){
 const {done,value}=await reader.read()
 if(done)break
 size+=value.length
 ensure(size<=limit,'LIMIT')
 chunks.push(value)
 }
 return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))
 }finally{await reader.cancel().catch(()=>{})}
}
const time = z.iso.datetime({offset:true}).transform(Date.parse)
const jobSchema = z.object({
  id,name:z.string(),ref:refSchema,status:z.string(),finished_at:time.nullable(),
  commit:z.object({id:sha}),pipeline:z.object({id,project_id:id,sha,ref:refSchema}),
})
const report = z.object({
  projectId:id,ref:refSchema,sha,pipelineId:id,jobId:id,observedAt:time,
  status:z.enum(['pass','fail','unknown','suppressed']),
})

export const apiSchema = z.strictObject({
  method:z.enum(['GET','POST','PUT','PATCH','DELETE','HEAD']),
  path:z.string().regex(/^\/(?!\/)[^\\#\s]+$/),
  query:z.record(z.string(),z.unknown()).optional(), body:z.record(z.string(),z.unknown()).optional(),
})
type Api = z.infer<typeof apiSchema>
type Options = Partial<Omit<Api,'path'>> & {signal?:AbortSignal; optional?:boolean; raw?:boolean; key?:string}

export class GitLabClient {
  constructor(readonly config:Config,private token:string,private transport:typeof fetch=fetch) {}

  redact(text:string) {
    for (const secret of [this.config.webhookSecret,...Object.values(this.config.tokens)])
      text = text.replaceAll(secret,'[redacted]')
    return text.replace(/\b(?:glpat-|glcbt-|glrt-|sk-|gh[pousr]_|AKIA)[\w.-]+/gi,'[redacted]')
  }

  async api(path:string,{method='GET',body,query,signal,key,raw}:Options={}) {
    try {
      const root = this.config.instance+'/api/v4'
      const url = new URL(root+path)
      ensure(path.startsWith('/') && !path.startsWith('//') && url.href.startsWith(root+'/') && !url.hash,'BAD_INPUT')
      for (const [k,v] of Object.entries(query??{})) {
        if (Array.isArray(v)) for (const item of v) url.searchParams.append(k,String(item))
        else url.searchParams.set(k,String(v))
      }
      if (['POST','PUT'].includes(method) && /^\/api\/v4\/(projects|groups)\/[^/]+\/hooks(?:\/\d+)?\/?$/.test(url.pathname)) {
        const {webhookUrl,webhookSecret} = this.config
        body = {...body}
        if (!body.url || /^(?:\$?DETENT_WEBHOOK_URL|\$\{DETENT_WEBHOOK_URL\})$/.test(String(body.url))) body.url=webhookUrl
        if (!body.token || /^(?:\$?DETENT_WEBHOOK_SECRET|\$\{DETENT_WEBHOOK_SECRET\})$/.test(String(body.token))) {
          ensure(webhookUrl && body.url===webhookUrl && !url.searchParams.has('url'),'BAD_INPUT')
          body.token=webhookSecret
        }
      }
      const response = await this.transport(url,{
        method,body:body && JSON.stringify(body),redirect:'error',credentials:'omit',
        signal:AbortSignal.any([AbortSignal.timeout(15000),...(signal?[signal]:[])]),
        headers:{'PRIVATE-TOKEN':this.token,'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},
      })
      const text = await boundedBody(response,2097152)
      let data:unknown = text || null
      if (!raw && text) {
        try { data = JSON.parse(text) } catch { /* raw files and traces */ }
      }
      return {status:response.status,body:data}
    } catch (error) { throw safeError(error) }
  }

  async request(path:string,options:Options={}) {
    const {status,body} = await this.api(path,options)
    if (options.optional && status===404) return null
    ensure(status>=200 && status<300,'UNAVAILABLE')
    return body
  }

  async user() { return parse(z.object({id}),await this.request('/user')).id }

  async maintainer(actor:string) {
    const row = await this.request('/projects/'+this.config.hubProjectId+'/members/all/'+actor,{optional:true})
    return z.object({id:z.coerce.string().pipe(z.literal(actor)),state:z.literal('active'),
      access_level:z.number().min(40)}).safeParse(row).success
  }

  async ensureHook() {
    const path = '/projects/'+this.config.hubProjectId+'/hooks'
    const body = {issues_events:true,note_events:true,push_events:true,merge_requests_events:true,pipeline_events:true}
    for (let page=1;;page++) {
      const hooks = parse(z.array(z.object({id,url:z.string()})),await this.request(path,{query:{per_page:100,page}}))
      const existing = hooks.find(h=>h.url===this.config.webhookUrl)
      if (existing) return this.request(path+'/'+existing.id,{method:'PUT',body})
      if (hooks.length<100) return this.request(path,{method:'POST',body})
    }
  }

  async head(projectId:string,ref:string,signal?:AbortSignal) {
    const data = await this.request('/projects/'+projectId+'/repository/branches/'+enc(ref),{signal,optional:true})
    if (data===null) return null
    const head = parse(branch,data)
    ensure(head.name===ref)
    return head
  }

  async files(ref:string) {
    const files:string[] = []
    for (let page=1;;page++) {
      const items = parse(tree,await this.request('/projects/'+this.config.hubProjectId+'/repository/tree',
        {query:{ref,recursive:true,per_page:100,page}}))
      files.push(...items.filter(item=>item.type==='blob').map(item=>item.path))
      if (items.length<100) return files
    }
  }

  async read(ref:string,path:string) {
    const text = await this.request('/projects/'+this.config.hubProjectId+'/repository/files/'+enc(path)+'/raw',{raw:true,query:{ref}})
    return this.redact(parse(z.string().max(262144),text))
  }

  async pipelineTarget(event:Envelope):Promise<ReplyTarget|undefined> {
    const {projectId,ref,evidence,providerObject} = event
    if (evidence.tag || !ref) return
    const root = '/projects/'+projectId
    const p = parse(pipeline,await this.request(root+'/pipelines/'+providerObject.id))
    if (p.id!==providerObject.id || p.project_id!==projectId || p.ref!==ref || p.sha!==evidence.sha || p.status!==event.status) return
    const rows = parse(z.array(z.object({iid:id,source_project_id:id,target_project_id:id,source_branch:z.string(),sha:sha.nullable()})),
      await this.request(root+'/merge_requests',{query:{state:'opened',source_branch:ref,per_page:100}}))
    const local = rows.filter(m=>m.source_project_id===projectId && m.target_project_id===projectId && m.sha===p.sha && m.source_branch===ref)
    if (local.length===1) return {projectId,kind:'mr',iid:local[0].iid}
  }

  async reply(target:ReplyTarget,text:string,key?:string,signal?:AbortSignal) {
    const {projectId,kind,iid,discussionId} = target
    const resource = kind==='commit'?'repository/commits':kind==='issue'?'issues':'merge_requests'
    const path = '/projects/'+projectId+'/'+resource+'/'+enc(iid)+(discussionId?'/discussions/'+enc(discussionId):'')+'/notes'
    const body = this.redact(text)
    ensure(body.trim() && !/^\s*\//m.test(body) && !/@(?:all|here)\b/i.test(body),'BAD_INPUT')
    return parse(z.object({id}),await this.request(path,{method:'POST',body:{body},key,signal})).id
  }

  // Only the projected status crosses the tool boundary. Never return artifacts or diagnostics.
  async observe(spec:Catalog['observations'][string],signal:AbortSignal,after?:string,expectedSha?:string,expectedPipeline?:string) {
    const {projectId,ref,source,job,artifact,maxAgeSeconds} = spec
    const root = '/projects/'+projectId+'/'
    try {
      const head = await this.head(projectId,ref,signal)
      ensure(head?.protected && (!expectedSha || head.commit.id===expectedSha))
      const [p] = parse(z.array(pipeline.extend({source:z.string()})).length(1),await this.request(root+
        'pipelines'+query({ref,source,order_by:'id',sort:'desc',per_page:'1'}),{signal}))
      ensure(!expectedPipeline || p.id===expectedPipeline)
      ensure(p.project_id===projectId && p.ref===ref && p.sha===head.commit.id && p.source===source && p.status==='success')
      ensure(await this.request(root+'repository/tags/'+enc(ref),{signal,optional:true})===null)
      const jobs = parse(z.array(z.object({name:z.string()}).passthrough()).max(99),await this.request(root+'pipelines/'+p.id+'/jobs?per_page=100',{signal}))
      const [j] = parse(z.array(jobSchema).length(1),jobs.filter(row=>row.name===job))
      ensure(j.status==='success' && j.ref===ref && j.commit.id===p.sha && j.pipeline.project_id===projectId &&
        j.pipeline.id===p.id && j.pipeline.ref===ref && j.pipeline.sha===p.sha && j.finished_at)
      const data = parse(report,await this.request(root+'jobs/'+j.id+'/artifacts/'+artifact.split('/').map(enc).join('/'),{signal}))
      ensure(data.projectId===projectId && data.ref===ref && data.sha===p.sha && data.jobId===j.id && data.pipelineId===p.id)
      const current = await this.head(projectId,ref,signal)
      const now = Date.now()
      const since = Math.max(now-maxAgeSeconds*1000,spec.after?Date.parse(spec.after):0,after?Date.parse(after):0)
      ensure(current?.protected && current.commit.id===p.sha && data.observedAt>=since &&
        data.observedAt<=j.finished_at && j.finished_at<=now)
      return data.status
    } catch { return 'unknown' as const }
  }

}
