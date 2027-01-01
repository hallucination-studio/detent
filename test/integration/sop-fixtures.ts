import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import { LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { token } from '../runtime.js'

export type Call = [name:string, args:object, verify?:(result:unknown)=>void]
export const api = (method:string,path:string,body?:object,status=200):Call =>
  ['gitlab_api',{method,path,body},v=>expect(v).toMatchObject({status})]
/** Drives the same model/tool protocol without depending on an external model or sampling. */
export class Script extends LlmAdapter {
  calls:Call[] = []
  answer = 'Checked.'
  tools:string[]=[]
  requests = 0
  prompts:string[] = []
  error:unknown
  #previous?:Call
  #id = 0
  async *stream(req:GenerateOptions):AsyncIterable<StreamChunk> {
    try {
      this.requests++
      this.tools=req.tools?.map(t=>t.name)??[]
      this.prompts.push(JSON.stringify(req.messages))
      if (this.#previous?.[2]) {
        const message = req.messages.findLast(m=>m.role==='tool')
        expect(message?.role).toBe('tool')
        if (message?.role==='tool') {
          const part = message.content[0]
          expect(part?.type).toBe('text')
          if (part?.type==='text') {
            let value:unknown = part.text
            try { value = JSON.parse(part.text) } catch { /* text result */ }
            this.#previous[2](value)
          }
        }
      }
      const call = this.#previous = this.calls.shift()
      if (call) {
        const [name,args] = call
        expect(req.tools?.map(tool=>tool.name)).toContain(name)
        const id = ('call-'+ ++this.#id) as ToolCallId
        const argv = JSON.stringify(args)
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:argv}
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:argv}}
        yield {type:'finish',reason:{kind:'tool-calls'}}
        return
      }
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text:this.answer}
      yield {type:'block-end',index:0,block:{type:'text',text:this.answer}}
      yield {type:'finish',reason:{kind:'stop'}}
    } catch(error) { this.error = error; throw error }
  }
}

type Entry = {path:string;content:string}
type Merge = {iid:number;source_branch:string;target_branch:string;source_project_id:number;target_project_id:number;web_url:string}
export const fixture = (repo:string,path:string) => readFile(`examples/repos/${repo}/${path}`,'utf8')
export const fingerprint = (bytes:Buffer|string) => createHash('sha256').update(bytes).digest('hex')
export const shaOf = (i:number) => i.toString(16).padStart(40,'0')
export const json = (v:unknown) => Response.json(v)

/** Stateful GitLab HTTP contract double. Owner-only transitions are made by the driver, never bot HTTP calls. */
export class GitLabTrial {
  refs = new Map<string,string>()
  snapshots = new Map<string,Map<string,string>>()
  mrs:Merge[] = []
  notes:{path:string; body:string; key?:string}[] = []
  refsWritten:string[] = []
  commits=new Map<string,string[]>()
  lints:{project:number;content:string}[]=[]
  calls:string[] = []
  serial = 20
  pipeline?:{project_id:number;id:number;ref:string;sha:string;status:string;source:'push'|'api'}
  artifact?:Record<string,unknown>
  diff = ['src/app.py','tests/test_orders.py']
  trace = 'AssertionError: ORDER_NEGATIVE_COUNT: export(-1) must raise ValueError'
  seed(project:number, ref:string, files:Entry[]) {
    const id = shaOf(++this.serial)
    this.snapshots.set(project+'/'+id,new Map(files.map(f=>[f.path,f.content])))
    this.refs.set(project+'/'+ref,id)
    return id
  }
  head(p:number, ref:string) { return this.refs.get(p+'/'+ref) }
  file(p:number,ref:string,path:string) { return this.snapshots.get(p+'/'+(this.head(p,ref)??ref))?.get(path) }
  merge(mr:Merge) { this.refs.set(mr.target_project_id+'/'+mr.target_branch,this.head(mr.source_project_id,mr.source_branch)!) }
  async request(url:URL, req:IncomingMessage) {
    if (req.headers['private-token']!==token) return new Response(null,{status:401})
    if (url.pathname==='/api/v4/user') return json({id:9})
    const [,p,path] = /^\/api\/v4\/projects\/(\d+)\/(.*)$/.exec(url.pathname)??[]
    const project = Number(p), args = url.searchParams
    if (!path) return new Response(null,{status:404})
    const {method} = req
    this.calls.push(method+' '+p+'/'+path)
    const notFound = () => new Response(null,{status:404})
    if (path==='members/all/8') return json({id:8,state:'active',access_level:40})
    if (path.startsWith('members/all/') || path.startsWith('repository/tags/')) return notFound()
    const head = this.head.bind(this,project)
    const branches = /^repository\/branches\/(.+)$/.exec(path)
    if (branches) {
      const name = decodeURIComponent(branches[1]), id = head(name)
      return id ? json({name,protected:['main','dev','control'].includes(name),commit:{id}}) : notFound()
    }
    if (path==='repository/tree') {
      const ref = args.get('ref')!, files = this.snapshots.get(p+'/'+(head(ref)??ref))
      return files ? json([...files.keys()].map(path=>({path,mode:'100644',type:'blob'}))) : notFound()
    }
    const raw = /^repository\/files\/(.+)\/raw$/.exec(path)
    if (raw) {
      const file = this.file(project,args.get('ref')!,decodeURIComponent(raw[1]))
      return file!==undefined ? new Response(file) : notFound()
    }
    const parseBody = async () => {
      const chunks:Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    }
    if (path==='ci/lint' && method==='POST') {
      const {content} = await parseBody()
      this.lints.push({project,content})
      const valid = content.includes('script:')
      return json({valid,errors:valid?[]:['job requires script'],warnings:[],merged_yaml:'private includes'})
    }
    if (path==='repository/commits' && method==='POST') {
      const body = await parseBody()
      const {branch,start_sha,start_branch} = body
      expect(branch).toMatch(/^detent\//)
      const base = this.snapshots.get(p+'/'+(head(branch)??start_sha??head(start_branch)))
      expect(base).toBeDefined()
      const next = new Map(base)
      for (const {action,file_path,content,previous_path,execute_filemode} of body.actions) {
        expect(next.has(file_path)).toBe(!['create','move'].includes(action))
        if (action==='delete') next.delete(file_path)
        else if (action==='chmod') expect(typeof execute_filemode).toBe('boolean')
        else if (action==='move') {
          next.set(file_path,content??next.get(previous_path)!)
          expect(next.delete(previous_path)).toBe(true)
        } else next.set(file_path,content)
      }
      const id = this.seed(project,branch,[...next].map(([path,content])=>({path,content})))
      this.refsWritten.push(p+'/'+branch)
      this.commits.set(p+'/'+branch,[id,...this.commits.get(p+'/'+branch)??[]])
      return json({id})
    }
    if (path==='merge_requests' && method==='POST') {
      const {source_branch,target_branch} = await parseBody()
      const iid = this.mrs.length+1
      const mr = {iid,source_branch,target_branch,source_project_id:project,target_project_id:project,web_url:url.origin+'/mr/'+iid}
      this.mrs.push(mr)
      return json(mr)
    }
    if (path==='merge_requests') return json(this.mrs.filter(m=>m.target_project_id===project &&
      (!args.has('source_branch')||m.source_branch===args.get('source_branch')) &&
      (!args.has('target_branch')||m.target_branch===args.get('target_branch')))
      .map(m=>({...m,sha:head(m.source_branch)})))
    if (/^merge_requests\/\d+\/commits$/.test(path)) {
      const current = this.mrs.find(m=>m.iid===Number(path.split('/')[1]) && m.target_project_id===project)!
      return json(this.commits.get(p+'/'+current.source_branch)!.map(id=>({id})))
    }
    if (method==='PUT' && /^merge_requests\/\d+$/.test(path)) {
      const current=this.mrs.find(m=>m.iid===Number(path.split('/').at(-1)))
      return current ? json(current) : notFound()
    }
    if (path==='repository/compare') return json({compare_timeout:false,compare_same_ref:false,
      diffs:this.diff.map(path=>({old_path:path,new_path:path,diff:'@@ ...'}))})
    if (path==='pipelines') return json(this.pipeline ? [this.pipeline] : [])
    if (path===`pipelines/${this.pipeline?.id}`) return json(this.pipeline)
    if (path===`pipelines/${this.pipeline?.id}/jobs`) return json([{
      id:5,status:this.pipeline?.status,name:project===2?'audit':'verify-live',ref:this.pipeline?.ref,
      commit:{id:this.pipeline?.sha},pipeline:this.pipeline,finished_at:new Date().toISOString(),
    }])
    if (path==='jobs/5/artifacts/evidence.json' && this.artifact) return json(this.artifact)
    if (path==='jobs/5/trace') return new Response(this.trace)
    if (path.endsWith('/notes') && method==='POST') {
      const {body} = await parseBody()
      expect(body).not.toContain(token)
      this.notes.push({body,path:p+'/'+path,key:req.headers['idempotency-key'] as string|undefined})
      return json({id:this.notes.length})
    }
    throw Error(`Unexpected GitLab route: ${method} ${p}/${path}`)
  }
}

export async function endpoint(handler:(url:URL,req:IncomingMessage)=>Promise<Response>|Response) {
  const errors:unknown[] = []
  const server = createServer(async (req,res)=>{
    try {
      const output=await handler(new URL(req.url!,'http://'+req.headers.host),req)
      res.writeHead(output.status,Object.fromEntries(output.headers))
      res.end(Buffer.from(await output.arrayBuffer()))
    } catch(error) { errors.push(error); res.writeHead(500).end() }
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address = server.address()
  if (!address || typeof address==='string') throw Error('server address')
  return {origin:'http://127.0.0.1:'+address.port, errors,async close(){server.closeAllConnections();server.close();await once(server,'close')}}
}
