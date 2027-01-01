import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as json from '@deepseek-ai/dsh-storage-json'
import * as domains from '@deepseek-ai/dsh-storage-domain'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { loadConfig } from '../src/config.js'
import type { HostDeps } from '../src/dsh/compose.js'
import { startService } from '../src/main.js'

export const sha = 'a'.repeat(40)
export const token = 'gitlab-private-credential'
export const adminToken = 'privileged-credential'
export const secret = 'gitlab-hook-secret-'
export const issue = (iid:number, project=1) => ({
  object_kind:'issue',project:{id:project,path_with_namespace:'services/team/p'+project},user:{id:8},
  object_attributes:{id:100+iid,iid,action:'open',description:'issue '+iid},
})
export const note = (iid:number,body='followup') => ({
  object_kind:'note',project:{id:1,path_with_namespace:'services/team/p1'},user:{id:8},issue:{id:100+iid,iid},
  object_attributes:{id:200+iid,noteable_id:100+iid,noteable_type:'Issue',author_id:8,note:body},
})

export class Model extends LlmAdapter {
  requests:GenerateOptions[] = []
  gate?:Promise<void>
  async *stream(req:GenerateOptions):AsyncIterable<StreamChunk> {
    this.requests.push(req)
    if (this.gate) await this.gate
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',index:0,text:'answer'}
    yield {type:'block-end',index:0,block:{type:'text',text:'answer'}}
    yield {type:'finish',reason:{kind:'stop'}}
  }
}

export async function runtime(options:Partial<HostDeps>={},extra:NodeJS.ProcessEnv={}) {
  const root = await mkdtemp(join(tmpdir(),'detent-test-'))
  const model = new Model()
  const posts:{path:string;body:string}[] = []
  const files = new Map<string,string>()
  const env = {
    DETENT_MODE:'dev',
    DETENT_WEBHOOK_SECRET:secret,DETENT_TOKENS:join(root,'tokens'),
    DETENT_GITLAB_ORIGIN:'https://git.example.org',DETENT_HUB_PROJECT_ID:'3',...extra,
  }
  files.set('agents/worker/agent.yaml',JSON.stringify({
    token:'bot',mention:'@worker',projects:['services/*'],rules:[{events:['issue','note','merge_request']}],
  }))
  await writeFile(join(root,'tokens'),JSON.stringify({bot:token,admin:adminToken}))
  const hub = {revision:sha,protected:true}
  const config = {...loadConfig(env),port:0}
  const start = () => startService(config,{
    root,adapter:model,
    async storage(ctx,tenant) {
      await ctx.plugin(json,{root:join(root,tenant,'kv')})
      await ctx.plugin(domains,{backend:'json'})
      await ctx.plugin(jsonl,{root:join(root,tenant,'sessions'),compression:'none'})
    },
    async fetch(input,init) {
      const path = decodeURIComponent(new URL(String(input)).pathname)
      const credential = new Headers(init?.headers).get('private-token')
      if (credential!==token && credential!==adminToken) throw Error('credential missing')
      if (path.endsWith('/user')) return Response.json({id:credential===token?9:10})
      if (path.endsWith('/3/repository/branches/main'))
        return Response.json({name:'main',protected:hub.protected,commit:{id:hub.revision}})
      if (path.endsWith('/3/repository/tree'))
        return Response.json([...files.keys()].map(path=>({type:'blob',mode:'100644',path})))
      if (path.includes('/repository/files/')) return new Response(files.get(path.split('/files/')[1].slice(0,-4)))
      if (path.endsWith('/1/pipelines/5')) return Response.json({project_id:1,id:5,ref:'fix',sha,status:'failed'})
      if (path.endsWith('/1/merge_requests')) return Response.json([{
        iid:7,source_project_id:1,target_project_id:1,source_branch:'fix',sha,
      }])
      if (path.endsWith('/notes') && init?.method==='POST') {
        posts.push({path,body:JSON.parse(String(init.body)).body})
        return Response.json({id:1000+posts.length})
      }
      throw Error('unexpected GitLab request '+path)
    },...options,
  })
  let service = await start().catch(async e=>{await rm(root,{recursive:true});throw e})
  return {
    get service(){return service},
    model,posts,files,hub,config,
    get env(){return {...env,DETENT_PORT:new URL(service.origin).port}},
    async restart(){await service.close(); service = await start()},
    async close(){try {await service.close()} finally {await rm(root,{recursive:true})}},
    post(event:{object_kind:string;[field:string]:unknown},key:string,auth=secret,group=false) {
      return fetch(service.origin+'/hooks/gitlab',{
        method:'POST',headers:{'content-type':'application/json','x-gitlab-token':auth,'idempotency-key':key,...(group && {'x-gitlab-hook-id':'88'}),
          'x-gitlab-event':group?'Group Hook':event.object_kind.split('_').map(s=>s[0].toUpperCase()+s.slice(1)).join(' ')+' Hook'},
        body:JSON.stringify(event),signal:AbortSignal.timeout(3000),
      })
    },
  }
}
