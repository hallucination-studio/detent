import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'mysql2/promise'
import { vi, expect, it } from 'vitest'
import { Script, api } from './sop-fixtures.js'
import { issue, note, runtime, secret, adminToken, token, sha } from '../runtime.js'
import { hubFiles } from '../../e2e/harness/hub.js'
import { mysqlBackend } from '../../src/dsh/compose.js'
import { openStore } from '../../src/db/index.js'

const host=process.env.TEST_MYSQL_HOST
type Store = ReturnType<typeof openStore>

async function isolated(test:(store:Store,peer:Store)=>Promise<void>) {
  const database='detent_test_'+randomUUID().replaceAll('-','')
  const passwordFile=process.env.TEST_MYSQL_PASSWORD_FILE
  const options={host,port:Number(process.env.TEST_MYSQL_PORT??3306),
    user:process.env.TEST_MYSQL_USER??'root',connectTimeout:5000,
    password:passwordFile?(await readFile(passwordFile,'utf8')).replace(/\r?\n$/,''):undefined}
  const admin=await createConnection(options).catch(()=>{throw Error('test_database_unavailable')})
  const ddl=(sql:string)=>admin.query({sql,timeout:5000}).catch(()=>{throw Error('test_schema_failure')})
  const clients:Store[]=[]
  try {
    await ddl('CREATE DATABASE '+database)
    try {
      for(let i=0;i<2;i++) clients.push(openStore({...options,database}))
      const [store,peer]=clients
      await store.migrate()
      await peer.migrate()
      await test(store,peer)
    } finally {
      await Promise.allSettled(clients.map(client=>client.close()))
      await ddl('DROP DATABASE '+database)
    }
  } finally {admin.destroy()}
}

it.skipIf(!host)('MySQL 8 retains IM receipts, scoped sessions, and the event log across service restarts',async ()=>{
  await isolated(async (store,peer)=>{
    const r = await runtime({storage:mysqlBackend(store.tx)})
    r.files.clear()
    for (const file of await hubFiles({}, {}, ['mr-worker'])) r.files.set(file.path,file.content)
    r.hub.revision='b'.repeat(40)
    const gate=Promise.withResolvers<void>()
    r.model.gate=gate.promise
    try {
      const replies=await Promise.all([r.post(issue(1),'initial'),r.post({...issue(1,2),object_attributes:{...issue(1,2).object_attributes,description:'different repository'}},'initial',secret,true),r.post(issue(2),'other')])
      expect(replies.map(r=>r.status)).toEqual([202,202,202])
      await vi.waitFor(()=>expect(r.model.requests).toHaveLength(3),{timeout:5000})
      expect(r.service.hosts.get('mr-worker')?.ctx.im.sessions.list()).toHaveLength(3)
      expect((await r.post(note(1,'queued'),'queued')).status).toBe(202)
      expect(r.model.requests).toHaveLength(3)
      expect(r.posts).toHaveLength(0)
      gate.resolve()
      await vi.waitFor(()=>expect(r.posts).toHaveLength(4),{timeout:5000})
      await r.restart()
      expect((await r.post(issue(1),'initial')).status).toBe(202)
      expect((await r.post(note(1),'followup')).status).toBe(202)
      await vi.waitFor(()=>expect(r.posts).toHaveLength(5),{timeout:5000})
      expect(r.model.requests).toHaveLength(5)
      const history = JSON.stringify(r.model.requests[4].messages)
      expect(history).toContain('issue 1')
      expect(history).toContain('queued')
      expect(history).toContain('followup')
      expect(history).not.toContain('different repository')
      expect(r.posts.filter(p=>p.path.endsWith('/2/issues/1/notes'))).toHaveLength(1)
      const rows = await peer.tx(db=>db.rows('SELECT tenant,session_id,next_seq FROM dsh_session'))
      expect(rows).toHaveLength(3)
      expect(new Set(rows.map(row=>String(row.tenant))).size).toBe(1)
      expect(rows.every(row=>row.next_seq>0)).toBe(true)
    } finally {gate.resolve();await r.close()}
  })
})

it.skipIf(!host)('bootstraps empty hub, uses admin authority and drains through the final note on self-update',async ()=>{
  await isolated(async store=>{
    const model=new Script()
    const webhookUrl='https://pod.example/hooks/gitlab'
    const pack=await hubFiles({}, {}, ['admin','mr-worker'])
    const calls:{method:string,path:string,body:any}[]=[]
    const commit=Promise.withResolvers<void>(), publish=Promise.withResolvers<void>()
    let seeded=false,attached=false
    const r=await runtime({adapter:model,storage:mysqlBackend(store.tx),async fetch(input,init) {
      const path=new URL(String(input)).pathname.slice('/api/v4'.length)
      const credential=new Headers(init?.headers).get('private-token')
      const method=init?.method??'GET'
      const body=init?.body && JSON.parse(String(init.body))
      if (path==='/user') return Response.json({id:credential===token?9:10})
      if (credential!==adminToken) throw Error('wrong token')
      if (path==='/projects/3') return Response.json({empty_repo:true})
      if (path.endsWith('/branches/main')) return seeded ? Response.json({name:'main',protected:true,commit:{id:sha}}) : new Response(null,{status:404})
      if (path.endsWith('/repository/tree')) return Response.json(pack.map(({path})=>({path,type:'blob'})))
      if (path.includes('/repository/files/')) return new Response(pack.find(f=>path.endsWith(encodeURIComponent(f.path)+'/raw'))!.content)
      if (path.includes('/members/all/')) {
        const id=Number(path.split('/').at(-1))
        return Response.json({id,state:id===7?'blocked':'active',access_level:id===6?30:40})
      }
      if (method==='GET' && path.endsWith('/hooks')) return Response.json(attached?[{id:4,url:webhookUrl}]:[])
      calls.push({method,path,body})
      if (path==='/projects/3/hooks') attached=true
      if (path.endsWith('/repository/commits')) { seeded=true; await commit.promise }
      if (path.endsWith('/notes')) await publish.promise
      if (path==='/users/22/block') return new Response(null,{status:204})
      if (path.includes('/hooks')) return Response.json({id:4,...body,echo:secret})
      return Response.json({id:22})
    }},{DETENT_WEBHOOK_URL:webhookUrl})
    const first=r.service.hosts.get('admin')
    const adminIssue=issue(1,3)
    adminIssue.object_attributes.description='@detent-admin provision and install agents'
    try {
      expect(calls).toHaveLength(1)
      for (const id of [6,7]) {
        const denied=await r.post({...adminIssue,user:{id}},'denied-'+id)
        expect(await denied.json()).toMatchObject({receipt:{suppressed:true}})
      }
      expect(model.requests).toBe(0)
      model.calls=[
        api('POST','/users',{name:'New',username:'new',email:'new@example.org',reset_password:true}),
        api('POST','/users/22/block',undefined,204),
        api('POST','/projects/root%2Farchived/archive'),
        api('POST','/groups/root%2Fteam/hooks',{note_events:true}),
        api('POST','/projects/22/hooks',{url:'$DETENT_WEBHOOK_URL',token:'$DETENT_WEBHOOK_SECRET',issues_events:true}),
        api('POST','/projects/3/repository/commits',{branch:'main',commit_message:'Install agents',
          actions:pack.map(f=>({action:'create',file_path:f.path,content:f.content}))}),
      ]
      expect((await r.post(adminIssue,'admin')).status).toBe(202)
      await vi.waitFor(()=>expect(model.error??seeded).toBe(true),{timeout:5000})
      // Rediscover HEAD while the tool response and its final publication are still in flight.
      const push={object_kind:'push',user_id:10,after:sha,ref:'refs/heads/main',project:{id:3,path_with_namespace:'root/hub'}}
      expect(await (await r.post(push,'reload')).json()).toMatchObject({receipt:{suppressed:true}})
      expect(r.service.hosts.has('admin')).toBe(false)
      commit.resolve()
      await vi.waitFor(()=>expect(calls.at(-1)?.path).toBe('/projects/3/issues/1/notes'),{timeout:5000})
      expect(r.service.hosts.has('admin')).toBe(false)
      await vi.waitFor(()=>expect(r.service.hosts.has('mr-worker')).toBe(true))
      const worker=r.service.hosts.get('mr-worker')
      expect(worker).toBeDefined()
      expect(calls.at(-1)?.body.body).toBe('Checked.')
      publish.resolve()
      await vi.waitFor(()=>expect(r.service.hosts.get('admin')).toBeDefined())
      expect(r.service.hosts.get('admin')).not.toBe(first)
      expect(r.service.hosts.get('mr-worker')).toBe(worker)
      expect(model.error).toBeUndefined()
      expect(calls.map(c=>c.path)).toEqual(['/projects/3/hooks','/users','/users/22/block','/projects/root%2Farchived/archive',
        '/groups/root%2Fteam/hooks','/projects/22/hooks','/projects/3/repository/commits','/projects/3/issues/1/notes'])
      for (const call of calls.filter(c=>c.path.endsWith('/hooks')))
        expect(call.body).toMatchObject({url:webhookUrl,token:secret})
      for (const value of [secret,token,adminToken]) {
        expect(model.prompts.join('')).not.toContain(value)
        for (const table of ['dsh_event','dsh_kv'])
          expect(await store.tx(db=>db.rows('SELECT 1 FROM '+table+' WHERE INSTR(CAST(payload AS CHAR),?)>0',[value]))).toHaveLength(0)
      }
      await r.restart()
      expect(calls.at(-1)).toMatchObject({method:'PUT',path:'/projects/3/hooks/4'})
      expect(calls.filter(c=>c.path==='/projects/3/hooks')).toHaveLength(1)
    } finally { commit.resolve();publish.resolve();await r.close() }
  })
},30000)

it.skipIf(!host)('routes group and project deliveries by priority or mention, suppresses both bots and retries native merge on green',async ()=>{
  await isolated(async store=>{
    const model=new Script()
    const files=await hubFiles({}, {}, ['mr-worker'])
    files.push({path:'agents/other/agent.yaml',content:JSON.stringify({token:'bot',mention:'@other',projects:['*'],
      priority:1,rules:[{events:['*']}]})})
    const merges:unknown[]=[]
    const notes:string[]=[]
    const r=await runtime({adapter:model,storage:mysqlBackend(store.tx),async fetch(input,init) {
      const path=new URL(String(input)).pathname
      const credential=new Headers(init?.headers).get('private-token')
      if (path.endsWith('/user')) return Response.json({id:credential===token?9:10})
      if (path.endsWith('/branches/main')) return Response.json({name:'main',protected:true,commit:{id:sha}})
      if (path.endsWith('/repository/tree')) return Response.json(files.map(({path})=>({path,type:'blob'})))
      if (path.includes('/repository/files/')) return new Response(files.find(f=>path.endsWith(encodeURIComponent(f.path)+'/raw'))!.content)
      if (credential!==token) throw Error('wrong token')
      if (path.endsWith('/notes')) { notes.push(path); return Response.json({id:notes.length}) }
      if (path.endsWith('/pipelines/5')) return Response.json({id:5,project_id:1,ref:'fix',status:'success',sha})
      if (path.endsWith('/merge_requests')) return Response.json([{source_project_id:1,target_project_id:1,iid:7,source_branch:'fix',sha}])
      if (path.endsWith('/merge_requests/7/merge') && init?.method==='PUT') {
        merges.push(JSON.parse(String(init.body)))
        return merges.length===1 ? Response.json({message:'not ready'},{status:409}) : Response.json({state:'merged'})
      }
      throw Error(path)
    }})
    const project=issue(1).project
    const mr={object_kind:'merge_request',project,user:{id:8},object_attributes:{id:11,iid:7,action:'open',source_branch:'fix',last_commit:{id:sha}}}
    const merge={sha,auto_merge:true}
    const path='/projects/1/merge_requests/7/merge'
    try {
      for (const id of [9,10]) for (const event of [{...note(1),user:{id}},{...mr,user:{id}},
        {object_kind:'push',user_id:id,project,ref:'refs/heads/main',after:sha}])
        expect(await (await r.post(event,randomUUID())).json()).toMatchObject({receipt:{suppressed:true}})
      expect(model.requests).toBe(0)
      model.calls=[['skill',{name:'deliver'}],['gitlab_api',{method:'PUT',path,body:merge},
        v=>expect(v).toEqual({status:409,body:{message:'not ready'}})]]
      expect(await (await r.post(mr,'open',secret,true)).json()).toMatchObject({receipt:{agent:'mr-worker'}})
      await vi.waitFor(()=>expect(model.error??notes.length).toBe(1),{timeout:5000})
      model.calls=[api('PUT',path,merge)]
      const pipeline={object_kind:'pipeline',project,user:{id:9},object_attributes:{id:5,status:'success',ref:'fix',sha}}
      expect((await r.post(pipeline,'green')).status).toBe(202)
      await vi.waitFor(()=>expect(model.error??notes.length).toBe(2))
      expect(merges).toEqual([merge,merge])
      expect(notes).toEqual(Array(2).fill('/api/v4/projects/1/merge_requests/7/notes'))
      expect(await (await r.post(note(2,'@other help'),'mention')).json()).toMatchObject({receipt:{agent:'other'}})
      await vi.waitFor(()=>expect(notes).toHaveLength(3))
      expect(model.error).toBeUndefined()
    } finally {await r.close()}
  })
})
