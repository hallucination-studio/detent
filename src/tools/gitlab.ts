import {createHash} from 'node:crypto'
import {z} from 'zod'
import {type ThreadKey} from '../contracts/domain.js'
import {decimal,ensure,label,parse,redact,safeError,safeText,same,sha,ToolError,type Binding,type Guard,type Invocation,type ReplyTarget} from './scope.js'
import {filePath,patch,validateFiles,type SourceFile} from './runner.js'

const enc=encodeURIComponent
const id=z.preprocess(v=>typeof v==='number'&&Number.isSafeInteger(v)?String(v):v,decimal)
const ref=z.string().max(180).regex(/^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/).refine(s=>!s.includes('..')&&s.split('/').every(p=>p&&!p.startsWith('.')&&!p.endsWith('.lock')&&!p.endsWith('.')))
const author=z.object({id,bot:z.boolean().optional()})
const mr=z.object({id,iid:id,project_id:id,source_project_id:id,target_project_id:id,source_branch:ref,target_branch:ref,sha,state:z.string(),author,title:z.string(),description:z.string().nullable()})
const pipeline=z.object({id,project_id:id,sha,ref,status:label})
const issue=z.object({id,iid:id,project_id:id,title:z.string(),description:z.string().nullable(),author,assignees:z.array(author).optional(),created_at:z.string(),updated_at:z.string()})
const note=z.object({id,author,body:z.string(),system:z.boolean(),created_at:z.string(),updated_at:z.string(),noteable_id:id,noteable_type:z.enum(['Issue','MergeRequest'])})
const branch=z.object({name:ref,protected:z.boolean(),commit:z.object({id:sha})})
const treeEntry=z.object({path:filePath,type:z.enum(['tree','blob']),mode:z.enum(['040000','100644','100755']),id:sha})
const query=(values:Record<string,string>)=>'?' + new URLSearchParams(values).toString()
const iidSchema=(v:string)=>parse(decimal,v)
function parent(t:ReplyTarget){
 ensure(t.kind==='issue'||t.kind==='mr')
 return (t.kind==='issue'?'issues/':'merge_requests/')+iidSchema(t.iid)
}
function notes(t:ReplyTarget){
 return parent(t)+(t.discussionId===undefined?'':'/discussions/'+parse(label,t.discussionId))+'/notes'
}
export async function boundedBody(response:Response,limit:number){
 ensure(response.ok&&!response.redirected&&response.body,'UNAVAILABLE')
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
export function httpsOrigin(origin:string){
 ensure(URL.canParse(origin),'BAD_INPUT')
 const u=new URL(origin)
 ensure(u.protocol==='https:'&&u.origin===origin,'BAD_INPUT')
 return origin
}
export function originForMode(origin:string,mode:'dev'|'production'='production'){
 if(mode!=='dev')return httpsOrigin(origin)
 ensure(URL.canParse(origin),'BAD_INPUT')
 const u=new URL(origin)
 ensure((u.protocol==='https:'||u.protocol==='http:')&&u.origin===origin,'BAD_INPUT')
 return origin
}
export interface GitLabConfig extends Binding {
 origin:string;token:string;botId:string
 hubBranch?:string
 mode?:'dev'|'production'
}
type Options={signal?:AbortSignal;guard?:Guard;method?:'POST'|'PUT';body?:Record<string,unknown>;trace?:boolean;page?:boolean}
export class GitLabClient {
 readonly binding:Binding
 #token:string
 #root:string
 readonly botId:string
 #hubBranch?:string
 #fetch:typeof fetch
 constructor(config:GitLabConfig,transport:typeof fetch=fetch){
 const {instance,project,projectId,token,origin}=config
 ensure(instance===origin&&project&&token&&token.trim()===token&&!/[\r\n]/.test(token))
 this.binding=Object.freeze({instance,project,projectId:parse(decimal,projectId)})
 this.#root=originForMode(origin,config.mode)+'/api/v4/projects/'+projectId+'/'
 this.#token=token
 this.botId=parse(decimal,config.botId)
 this.#hubBranch=config.hubBranch
 this.#fetch=transport
 }
 #clean(s:string){return redact(s.replaceAll(this.#token,'[redacted]'))}
 async #requestRaw(path:string,opts:Options={}){
 const signal=AbortSignal.any([AbortSignal.timeout(10000),...(opts.signal?[opts.signal]:[])])
 const url=this.#root+path
 ensure(new URL(url).href.startsWith(this.#root)&&!url.includes(this.#token))
 const body=opts.body===undefined?undefined:JSON.stringify(opts.body)
 ensure(!body?.includes(this.#token),'BAD_INPUT')
 await opts.guard?.()
 ensure(!signal.aborted,'CANCELLED')
 const response=await this.#fetch(url,{method:opts.method??'GET',headers:{'PRIVATE-TOKEN':this.#token,'Content-Type':'application/json'},body,signal,redirect:'error',credentials:'omit'})
 return {response,signal}
 }
 async #parseResponse(response:Response,signal:AbortSignal,opts:Options){
 const raw=await boundedBody(response,opts.trace?262144:2097152)
 ensure(!signal.aborted,'CANCELLED')
 if(opts.trace)return this.#clean(raw).slice(-8192)
 ensure(!raw.includes(this.#token),'UNAVAILABLE')
 if(opts.page)ensure(!response.headers.get('x-next-page')&&!/rel="?next/i.test(response.headers.get('link')??''),'LIMIT')
 // Preserve unquoted 64-bit GitLab IDs before any conversion to JS numbers.
 const data:unknown=JSON.parse(raw,(_k:string,v:unknown,ctx?:{source?:string})=>{
 if(typeof v==='number'&&!Number.isSafeInteger(v)){
 ensure(ctx?.source&&/^\d+$/.test(ctx.source),'BAD_INPUT')
 return ctx.source
 }
 return v
 })
 ensure(!JSON.stringify(data).includes(this.#token),'UNAVAILABLE')
 if(opts.page)ensure(Array.isArray(data)&&data.length<100,'LIMIT')
 return data
 }
 async #request(path:string,opts:Options={}){
 try{
 const {response,signal}=await this.#requestRaw(path,opts)
 return await this.#parseResponse(response,signal,opts)
 }catch(e){throw opts.method?new ToolError('EFFECT_UNKNOWN'):safeError(e)}
 }
 async membership(userId:string,opts:Pick<Options,'signal'|'guard'>={}){
 const m=parse(z.object({id,state:z.literal('active'),access_level:z.int().min(0).max(50),bot:z.boolean().optional(),expires_at:z.string().nullable().optional()}),await this.#request('members/all/'+iidSchema(userId),opts))
 ensure(m.id===userId&&m.id!==this.botId&&m.bot!==true&&(!m.expires_at||Date.parse(m.expires_at)>Date.now()))
 return {id:m.id,accessLevel:m.access_level}
 }
 async getNote(target:ReplyTarget,noteId:string,opts:Pick<Options,'signal'|'guard'>={}){
 const n=parse(note,await this.#request(parent(target)+'/notes/'+iidSchema(noteId),opts))
 ensure(n.id===noteId&&n.noteable_type===(target.kind==='issue'?'Issue':'MergeRequest'))
 const obj=await this.getObject(target,opts)
 ensure(obj.id===n.noteable_id)
 return {...n,body:this.#clean(n.body)}
 }
 async getObject(target:ReplyTarget,opts:Pick<Options,'signal'|'guard'>={}){
 const data=await this.#request(parent(target),opts)
 const obj=target.kind==='issue'?parse(issue,data):parse(mr,data)
 ensure(obj.project_id===this.binding.projectId&&obj.iid===target.iid)
 return {...obj,title:this.#clean(obj.title),description:this.#clean(obj.description??'')}
 }
 async getPipeline(pipelineId:string,expected:string,opts:Pick<Options,'signal'|'guard'>={}){
 const p=parse(pipeline,await this.#request('pipelines/'+iidSchema(pipelineId),opts))
 ensure(p.id===pipelineId&&p.project_id===this.binding.projectId&&p.sha===parse(sha,expected),'CONFLICT')
 return p
 }
 #local(m:z.infer<typeof mr>){
 const p=this.binding.projectId
 ensure(m.project_id===p&&m.source_project_id===p&&m.target_project_id===p&&m.state==='opened','CONFLICT')
 return m
 }
 async correlate(pipelineId:string,expected:string,source:string,opts:Pick<Options,'signal'|'guard'>={}){
 const p=await this.getPipeline(pipelineId,expected,opts)
 ensure(p.ref===parse(ref,source),'CONFLICT')
 const list=parse(z.array(mr),await this.#request('merge_requests'+query({state:'opened',source_branch:source,per_page:'100'}),{...opts,page:true}))
 ensure(list.length===1&&list[0],'CONFLICT')
 const m=this.#local(list[0])
 ensure(m.sha===expected&&m.source_branch===source,'CONFLICT')
 const linked=parse(z.array(z.object({id,sha,ref})),await this.#request('merge_requests/'+m.iid+'/pipelines?per_page=100',{...opts,page:true}))
 ensure(linked.some(v=>v.id===p.id&&v.sha===expected&&v.ref===source),'CONFLICT')
 return {iid:m.iid,id:m.id,sha:m.sha}
 }
 async correlatePipeline(pipelineId:string,opts:Pick<Options,'signal'|'guard'>={}){
 const p=parse(pipeline,await this.#request('pipelines/'+iidSchema(pipelineId),opts))
 ensure(p.id===pipelineId&&p.project_id===this.binding.projectId,'CONFLICT')
 const list=parse(z.array(mr),await this.#request('merge_requests'+query({state:'opened',source_branch:p.ref,per_page:'100'}),{...opts,page:true}))
 const matches=[]
 for(const m of list){
  if(m.project_id!==this.binding.projectId||m.source_project_id!==this.binding.projectId||m.target_project_id!==this.binding.projectId||m.state!=='opened')continue
  if(m.sha!==p.sha||m.source_branch!==p.ref)continue
  matches.push({projectId:this.binding.projectId,pipelineId:p.id,sha:p.sha,ref:p.ref,iid:m.iid,current:true,status:p.status})
 }
 return matches
 }
 async readHuman(request:{projectId:string;kind:'note'|'issue';id:string;thread:ThreadKey;authorId:string;updatedAt:string},opts:Pick<Options,'signal'|'guard'>={}){
 if(request.projectId!==this.binding.projectId||request.thread.instance!==this.binding.instance||request.thread.projectId!==this.binding.projectId)return null
 if(request.thread.kind!=='issue'&&request.thread.kind!=='mr')return null
 const member=await this.membership(request.authorId,opts)
 const target:ReplyTarget={kind:request.thread.kind,iid:request.thread.threadId}
 if(request.kind==='note'){
  const n=await this.getNote(target,request.id,opts)
  if(n.author.id!==request.authorId||n.system)return null
  return {...request,text:n.body,createdAt:n.created_at,updatedAt:n.updated_at,active:true,accessLevel:member.accessLevel,account:n.author.bot?'bot' as const:'human' as const,original:!n.system}
 }
 const raw=await this.#request(parent(target),opts)
 const obj=parse(issue,raw)
 if(obj.project_id!==this.binding.projectId||obj.id!==request.id||obj.author.id!==request.authorId)return null
 const assignedToBot=(obj.assignees??[]).some(a=>a.id===this.botId)
 return {...request,text:this.#clean(obj.description??''),createdAt:obj.created_at,updatedAt:obj.updated_at,active:true,accessLevel:member.accessLevel,account:obj.author.bot?'bot' as const:'human' as const,original:true,assignedToBot}
 }
 async transitionId(event:'push'|'pipeline',facts:Readonly<Record<string,string>>,opts:Pick<Options,'signal'|'guard'>={}){
 if(event==='pipeline'){
  const p=parse(pipeline.extend({updated_at:z.string().optional()}),await this.#request('pipelines/'+iidSchema(facts.id??''),opts))
  if(p.project_id!==this.binding.projectId)return null
  return p.updated_at??`${p.id}:${p.sha}:${p.status}`
 }
 const refName=facts.ref?.startsWith('refs/heads/')?facts.ref.slice('refs/heads/'.length):facts.ref
 if(!refName||!facts.id)return null
 const b=await this.#branch(refName,opts)
 return b.commit.id===facts.id?`${facts.before??''}:${facts.id}:${facts.ref}`:null
 }
 async getBranch(name:string,opts:Pick<Options,'signal'|'guard'>={}){
 const b=await this.#branch(name,opts)
 return {name:b.name,protected:b.protected,sha:b.commit.id}
 }
 async resolveWorkBranch(name:string,targetBranch:string,opts:Pick<Options,'signal'|'guard'>={}):Promise<WorkBranch>{
 ensure(/^detent\/[a-zA-Z0-9_-]+$/.test(name)&&name!==targetBranch,'BAD_INPUT')
 const [work,target]=await Promise.all([this.#branch(name,opts),this.#branch(targetBranch,opts)])
 ensure(!work.protected&&target.protected,'CONFLICT')
 return {name:work.name,ownerId:this.botId,expected:work.commit.id,target:target.name,targetSha:target.commit.id}
 }
 async ensureWorkBranch(call:Invocation,policy:WorkBranch):Promise<WorkBranch>{
 const opts=this.#options(call)
 ensure(call.scope.classification==='ordinary'&&!call.scope.child)
 ensure(/^detent\/[a-zA-Z0-9_-]+$/.test(policy.name)&&policy.ownerId===this.botId&&policy.name!==policy.target,'BAD_INPUT')
 const expected=parse(sha,policy.expected)
 const targetSha=parse(sha,policy.targetSha)
 const target=await this.#branch(policy.target,opts)
 ensure(target.protected&&target.commit.id===targetSha,'CONFLICT')
 const existing=await this.#tryBranch(policy.name,opts)
 if(existing){
 ensure(!existing.protected&&existing.commit.id===expected,'CONFLICT')
 return {...policy,name:existing.name,ownerId:this.botId,expected:existing.commit.id,target:target.name,targetSha:target.commit.id}
 }
 // Bootstrap strictly at the admitted protected target SHA.
 ensure(expected===targetSha,'CONFLICT')
 await call.guard()
 let created:Response
 let signal:AbortSignal
 try{
 const res=await this.#requestRaw('repository/branches',{...opts,method:'POST',body:{branch:policy.name,ref:targetSha}})
 created=res.response
 signal=res.signal
 }catch{throw new ToolError('EFFECT_UNKNOWN')}
 // Concurrent branch creation race: re-read and verify expected SHA and unprotected state.
 if(created.status===400||created.status===409){
 await created.body?.cancel().catch(()=>{})
 const reread=await this.#branch(policy.name,opts)
 ensure(!reread.protected&&reread.commit.id===expected,'CONFLICT')
 return {...policy,name:reread.name,ownerId:this.botId,expected:reread.commit.id,target:target.name,targetSha:target.commit.id}
 }
 if(!created.ok){
 await created.body?.cancel().catch(()=>{})
 throw new ToolError('EFFECT_UNKNOWN')
 }
 let data:unknown
 try{data=await this.#parseResponse(created,signal,{...opts,method:'POST'})}catch{throw new ToolError('EFFECT_UNKNOWN')}
 try{
 const b=parse(branch,data)
 ensure(b.name===policy.name&&!b.protected&&b.commit.id===targetSha)
 return {...policy,name:b.name,ownerId:this.botId,expected:b.commit.id,target:target.name,targetSha:target.commit.id}
 }catch{throw new ToolError('EFFECT_UNKNOWN')}
 }
 atomicPublisher():AtomicPublisher{
 const client=this
 return {
 atomicExpectedHead:true,
 async commit(input){
 ensure(same(input.binding,client.binding))
 ensure(/^detent\/[a-zA-Z0-9_-]+$/.test(input.branch),'BAD_INPUT')
 ensure(input.ownerId===client.botId)
 const expected=parse(sha,input.expected)
 const files=parse(patch,input.files)
 ensure(files.every(f=>!f.content.includes(client.#token)),'BAD_INPUT')
 ensure(typeof input.key==='string'&&input.key.length>0&&input.key.length<=128&&!input.key.includes(client.#token)&&safeText(input.key)===input.key,'BAD_INPUT')
 const opts={signal:input.signal}
 const head=await client.#branch(input.branch,opts)
 ensure(!head.protected&&head.commit.id===expected,'CONFLICT')
 const tree=await client.#tree(expected,opts)
 const existingPaths=new Set(tree.map(t=>t.path))
 const actions:Array<Record<string,string>>=[]
 for(const f of files){
 ensure(!tree.some(t=>t.path.toLowerCase()===f.path.toLowerCase()&&t.path!==f.path),'CONFLICT')
 // GitLab REST Commits API cannot enforce last_commit_id / expected-head preconditions
 // for file creation on an existing branch; fail closed instead of relying on post-commit parent checks.
 ensure(existingPaths.has(f.path),'CAS_REQUIRED')
 const meta=parse(z.object({file_path:filePath,last_commit_id:sha}),await client.#request('repository/files/'+enc(f.path)+query({ref:expected}),opts))
 ensure(meta.file_path===f.path,'CONFLICT')
 actions.push({action:'update',file_path:f.path,content:f.content,encoding:'text',last_commit_id:meta.last_commit_id})
 }
 const result=await client.#write(opts,'repository/commits','POST',{
 branch:input.branch,
 commit_message:'detent: '+input.key,
 actions,
 },data=>{
 const committed=parse(z.object({id:sha,parent_ids:z.array(sha)}),data)
 ensure(committed.id!==expected&&committed.parent_ids.length===1&&committed.parent_ids[0]===expected)
 return {branch:input.branch,old:expected,sha:committed.id}
 })
 return result
 },
 }
 }
 async #tryBranch(name:string,opts:Options){
 const parsed=parse(ref,name)
 try{
 const {response,signal}=await this.#requestRaw('repository/branches/'+enc(parsed),opts)
 if(response.status===404&&!response.redirected){
 await response.body?.cancel().catch(()=>{})
 return null
 }
 const b=parse(branch,await this.#parseResponse(response,signal,opts))
 ensure(b.name===name,'CONFLICT')
 return b
 }catch(e){throw safeError(e)}
 }
 async #branch(name:string,opts:Options){
 const b=parse(branch,await this.#request('repository/branches/'+enc(parse(ref,name)),opts))
 ensure(b.name===name,'CONFLICT')
 return b
 }
 async #tree(commit:string,opts:Options){
 const rows=parse(z.array(treeEntry),await this.#request('repository/tree'+query({recursive:'true',ref:parse(sha,commit),per_page:'100'}),{...opts,page:true}))
 ensure(rows.every(r=>(r.type==='tree')===(r.mode==='040000')),'BAD_INPUT')
 return rows.filter(r=>r.type==='blob')
 }
 async #blob(blobId:string,opts:Options){
 const b=parse(z.object({sha,encoding:z.literal('base64'),content:z.base64(),size:z.int().min(0).max(262144)}),await this.#request('repository/blobs/'+blobId,opts))
 const bytes=Buffer.from(b.content,'base64')
 ensure(b.sha===blobId&&bytes.length===b.size,'CONFLICT')
 const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
 ensure(!value.includes(this.#token),'BAD_INPUT')
 return value
 }
 async #stage(commit:string,opts:Options){
 const files:SourceFile[]=[]
 let bytes=0
 for(const entry of await this.#tree(commit,opts)){
 const content=await this.#blob(entry.id,opts)
 bytes+=Buffer.byteLength(content)
 ensure(bytes<=8388608,'LIMIT')
 files.push({path:entry.path,content})
 }
 return validateFiles(files)
 }
 async protectedHub(previous?:string,signal?:AbortSignal){
 const name=this.#hubBranch
 ensure(name)
 const head=await this.#branch(name,{signal})
 ensure(head.protected)
 const revision=head.commit.id
 if(previous&&previous!==revision){
 const base=parse(z.object({id:sha}),await this.#request('repository/merge_base'+query({'refs[]':parse(sha,previous)})+'&refs[]='+revision,{signal}))
 ensure(base.id===previous,'CONFLICT')
 }
 const files=await this.#stage(revision,{signal})
 const current=await this.#branch(name,{signal})
 ensure(current.protected&&current.commit.id===revision,'CONFLICT')
 return {revision,files}
 }
 #options(call:Invocation){
 ensure(same(this.binding,call.target))
 return {guard:call.guard,signal:call.signal}
 }
 stage(call:Invocation,commit:string){return this.#stage(commit,this.#options(call))}
 async read(call:Invocation,commit:string,path:string){
 const opts=this.#options(call)
 const entry=(await this.#tree(commit,opts)).find(r=>r.path===parse(filePath,path))
 ensure(entry)
 return {path,sha:commit,content:this.#clean(await this.#blob(entry.id,opts))}
 }
 async thread(call:Invocation){
 const target=call.scope.reply
 ensure(target)
 const obj=await this.getObject(target,this.#options(call))
 return {title:obj.title.slice(0,512),description:obj.description.slice(0,8192)}
 }
 async trace(call:Invocation,pipelineId:string,expected:string,jobId:string){
 const opts=this.#options(call)
 const p=await this.getPipeline(pipelineId,expected,opts)
 const job=parse(z.object({id,pipeline:pipeline.partial({ref:true}).required({id:true,project_id:true,sha:true}),commit:z.object({id:sha}),status:z.literal('failed')}),await this.#request('jobs/'+iidSchema(jobId),opts))
 ensure(job.id===jobId&&job.pipeline.id===p.id&&job.pipeline.project_id===p.project_id&&job.pipeline.sha===expected&&job.commit.id===expected&&(!job.pipeline.ref||job.pipeline.ref===p.ref),'CONFLICT')
 return {jobId,sha:expected,trace:parse(z.string(),await this.#request('jobs/'+jobId+'/trace',{...opts,trace:true}))}
 }
 async reply(call:Invocation,text:string,reserve:Reserve){
 const opts=this.#options(call),target=call.scope.reply
 ensure(target&&!call.scope.child)
 const obj=await this.getObject(target,opts)
 ensure(!text.includes(this.#token),'BAD_INPUT')
 if(call.scope.classification==='restricted')ensure(/^Settlement audit: (?:pass|fail|unknown|suppressed)$/.test(text))
 const key=effectKey(call,'reply')
 const body=safeText(text)+'\n\n<!-- detent-'+key+' -->'
 const path=notes(target)
 const list=target.discussionId?
 parse(z.object({id:label,notes:z.array(note).max(100)}),await this.#request(path.slice(0,-6),opts)):
 {id:undefined,notes:parse(z.array(note),await this.#request(path+'?per_page=100',{...opts,page:true}))}
 ensure(list.id===target.discussionId)
 const found=list.notes.filter(n=>n.author.id===this.botId&&n.body.includes(key))
 const type=target.kind==='issue'?'Issue':'MergeRequest'
 if(found.length){
 ensure(found.length===1&&found[0]?.body===body&&found[0].noteable_id===obj.id&&found[0].noteable_type===type&&!found[0].system,'CONFLICT')
 return {noteId:found[0].id}
 }
 await reserve(call,key,{kind:'reply',target,body})
 return this.#write(opts,path,'POST',{body},data=>{
 const n=parse(note,data)
 ensure(n.author.id===this.botId&&n.body===body&&n.noteable_id===obj.id&&n.noteable_type===type&&!n.system)
 return {noteId:n.id}
 })
 }
 async #write<T>(opts:Options,path:string,method:'POST'|'PUT',body:Record<string,unknown>,validate:(data:unknown)=>T){
 const data=await this.#request(path,{...opts,method,body})
 try{return validate(data)}catch{throw new ToolError('EFFECT_UNKNOWN')}
 }
 async #workHead(policy:WorkBranch,opts:Options){
 ensure(/^detent\/[a-zA-Z0-9_-]+$/.test(policy.name)&&policy.ownerId===this.botId&&policy.name!==policy.target)
 const current=await this.#branch(policy.name,opts)
 ensure(!current.protected&&current.commit.id===parse(sha,policy.expected),'CONFLICT')
 }
 async publish(call:Invocation,policy:WorkBranch,changes:SourceFile[],reserve:Reserve,cas?:AtomicPublisher){
 const opts=this.#options(call)
 ensure(call.scope.classification==='ordinary'&&!call.scope.child)
 ensure(cas?.atomicExpectedHead===true,'CAS_REQUIRED')
 const files=parse(patch,changes)
 ensure(files.every(f=>!f.content.includes(this.#token)),'BAD_INPUT')
 const tree=await this.#tree(policy.expected,opts)
 for(const f of files)ensure(!tree.some(t=>t.path.toLowerCase()===f.path.toLowerCase()&&t.path!==f.path),'CONFLICT')
 await this.#workHead(policy,opts)
 if(policy.repair){
 const {pipelineId,iid}=policy.repair
 ensure(call.scope.route.kind==='mr'&&call.scope.route.threadId===iid&&call.scope.route.projectId===this.binding.projectId&&policy.repair.generation)
 const p=await this.getPipeline(pipelineId,policy.expected,opts)
 ensure(p.status==='failed'&&(await this.correlate(pipelineId,policy.expected,policy.name,opts)).iid===iid,'CONFLICT')
 }
 const key=effectKey(call,'publish')
 await reserve(call,key,{kind:'publish',policy,files})
 await this.#workHead(policy,opts)
 await call.guard()
 try{
 const result=await cas.commit({binding:this.binding,branch:policy.name,expected:policy.expected,ownerId:this.botId,files,key,signal:call.signal})
 ensure(result.old===policy.expected&&result.branch===policy.name&&result.sha!==policy.expected)
 return {branch:policy.name,sha:parse(sha,result.sha)}
 }catch{throw new ToolError('EFFECT_UNKNOWN')}
 }
 async upsertMr(call:Invocation,policy:WorkBranch,title:string,description:string,reserve:Reserve){
 const opts=this.#options(call)
 ensure(call.scope.classification==='ordinary'&&!call.scope.child)
 ensure(!title.includes(this.#token)&&!description.includes(this.#token),'BAD_INPUT')
 await this.#workHead(policy,opts)
 const target=await this.#branch(policy.target,opts)
 ensure(target.protected&&target.commit.id===policy.targetSha,'CONFLICT')
 const list=parse(z.array(mr),await this.#request('merge_requests'+query({state:'opened',source_branch:policy.name,per_page:'100'}),{...opts,page:true}))
 ensure(list.length<=1,'CONFLICT')
 const validate=(m:z.infer<typeof mr>)=>{
 this.#local(m)
 ensure(m.author.id===this.botId&&m.source_branch===policy.name&&m.target_branch===policy.target&&m.sha===policy.expected,'CONFLICT')
 }
 const current=list[0]
 const fields={title:safeText(title),description:safeText(description)}
 if(current){
 validate(current)
 if(current.title===title&&(current.description??'')===description)return {iid:current.iid,sha:current.sha}
 }
 await reserve(call,effectKey(call,'mr'),{kind:'mr',policy,...fields})
 await this.#workHead(policy,opts)
 const latest=await this.#branch(policy.target,opts)
 ensure(latest.protected&&latest.commit.id===policy.targetSha,'CONFLICT')
 return this.#write(opts,current?'merge_requests/'+current.iid:'merge_requests',current?'PUT':'POST',current?fields:{...fields,source_branch:policy.name,target_branch:policy.target},data=>{
 const result=parse(mr,data)
 validate(result)
 ensure((!current||result.id===current.id)&&result.title===title&&(result.description??'')===description)
 return {iid:result.iid,sha:result.sha}
 })
 }
}
function effectKey(call:Invocation,action:string){
 return createHash('sha256').update(JSON.stringify([call.target.instance,call.target.projectId,call.scope.batchId,action])).digest('hex')
}
// Supplied by authoritative branch ownership records, never by the model.
export interface WorkBranch {
 name:string;ownerId:string;expected:string;target:string;targetSha:string
 repair?:{pipelineId:string;iid:string;generation:string}
}
// Must persist patch and consume a unique durable effect grant before I/O,
// including a bounded repair slot when applicable. Reject prior/unknown attempts.
export type Reserve=(call:Invocation,key:string,intent:
 |{kind:'publish';policy:WorkBranch;files:SourceFile[]}
 |{kind:'mr';policy:WorkBranch;title:string;description:string}
 |{kind:'reply';target:ReplyTarget;body:string})=>Promise<void>
// A trusted Git transport must atomically compare the ref, enforce bot ownership
// and protection, and fast-forward only. GitLab REST file CAS is insufficient.
export interface AtomicPublisher {
 atomicExpectedHead:true
 commit(input:{binding:Binding;branch:string;expected:string;ownerId:string;files:SourceFile[];key:string;signal:AbortSignal}):Promise<{branch:string;old:string;sha:string}>
}
