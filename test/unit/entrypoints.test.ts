import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { cli } from '../../src/cli.js'
import { loadConfig } from '../../src/config.js'
import { createAdmission, httpServer, routePending, serve, startService } from '../../src/main.js'
import { runCli } from '../../src/ingress/cli.js'
import type { Envelope } from '../../src/contracts/domain.js'
import type { Store } from '../../src/db/index.js'
import { GitLabClient } from '../../src/tools/index.js'
import type { AtomicPublisher, WorkBranch } from '../../src/tools/gitlab.js'

const binding={installationId:'lab',instance:'https://git.example.invalid',project:'demo',
  projectId:'17',botId:'3',hubProjectId:'1',protectedRef:'main',humans:['9'],retryHeader:'idempotency-key'}
const env={DETENT_ENROLLMENTS:JSON.stringify([binding]),DETENT_MODE:'dev',
  DETENT_HOOK_SECRETS_FILE:'/mount/hooks',DETENT_GITLAB_TOKEN_FILE:'/mount/gitlab'}
const config=loadConfig(env)
const fixture=JSON.stringify({object_kind:'issue',project:{id:17},user:{id:9},
  object_attributes:{id:12,iid:4,action:'open',description:'@detent test'}})
const args=['dev','trigger','--project','demo','--thread','issue:4']
const receipt={eventId:42n,conflict:false,duplicate:false,state:'pending'}
function fakeStore() {
  return {admit:vi.fn<Store['admit']>().mockResolvedValue(receipt),inspect:vi.fn<Store['inspect']>().mockResolvedValue([]),
    migrate:vi.fn(async()=>{}),close:vi.fn(async()=>{})}
}

it('accepts only official model settings, projects references and rejects unsafe overrides',()=>{
  expect(config.modelConfig).toEqual({model:'deepseek-v4-pro',provider:'deepseek-official',
    baseURL:'https://api.deepseek.com/anthropic',apiKeyEnv:'DEEPSEEK_API_KEY'})
  expect(loadConfig({...env,DETENT_MODEL:'deepseek-flash'}).modelConfig.model).toBe('deepseek-flash')
  for(const overrides of [{DETENT_MODEL_PROVIDER:'other'},{DETENT_MODEL_BASE_URL:'https://example.invalid'},
    {DETENT_MODEL_API_KEY_ENV:'MYSQL_PASSWORD'},{DETENT_MYSQL_PASSWORD_FILE:'/mount/gitlab'},
    {DETENT_MODEL:'unknown'},{DETENT_ENROLLMENTS:JSON.stringify([binding,binding])}]) {
    expect(()=>loadConfig({...env,...overrides})).toThrow('CONFIG_INVALID')
  }
})

it('migrates, enqueues dev-only references, rejects production before connecting and closes on errors',async()=>{
  const store=fakeStore(),connect=vi.fn(async()=>store)
  await expect(cli(args,{...env,DETENT_MODE:'production'},connect)).rejects.toThrow('NOT_BOUND')
  expect(connect).not.toHaveBeenCalled()
  expect(await cli(args,env,connect)).toEqual({eventId:'42',duplicate:false,state:'pending'})
  expect(store.migrate).toHaveBeenCalledBefore(store.admit)
  expect(store.admit.mock.calls[0][0]).toMatchObject({origin:'dev-cli',thread:{kind:'issue',threadId:'4'}})
  await expect(cli([...args,'--grant'],env,connect)).rejects.toThrow('BAD_EVENT')
  expect(store.close).toHaveBeenCalledTimes(2)
})

it('strips replay actor and command and never treats a dedup conflict as accepted',async()=>{
  const store=fakeStore()
  const replay=()=>runCli(['dev','replay','fixture'],{...config,...createAdmission(store),
    readFixture:async()=>Buffer.from(fixture)})
  await replay()
  const [input]=store.admit.mock.calls[0]
  expect(input.origin).toBe('dev-cli')
  expect(input.actorId).toBeUndefined()
  expect(JSON.stringify(input)).not.toContain('@detent')
  store.admit.mockResolvedValue({...receipt,conflict:true})
  await expect(replay()).rejects.toThrow('CONFLICT')
  expect(store.admit.mock.calls[1][0].key).toBe(input.key)
})

it('inspects a single decimal event and omits raw diagnostics, private identifiers and payloads',async()=>{
  const store=fakeStore()
  store.inspect.mockResolvedValue([{constructor:{name:'RowDataPacket'},state:'processed',delivery:'processed',reason:'private',batch_id:'private',
    policy_sha:'private',payload:'private',admission_sha:'a'.repeat(40)}])
  const admission=createAdmission(store)
  expect(JSON.stringify(await admission.inspect('42'))).not.toContain('private')
  expect(store.inspect).toHaveBeenCalledWith(42n)
  for(const id of ['0','1e3','18446744073709551616']) await expect(admission.inspect(id)).rejects.toThrow('BAD_EVENT')
  expect(store.inspect).toHaveBeenCalledTimes(1)
})

it('defers a failed decision using the stored attempt and continues routing independently',async()=>{
  const source=fakeStore()
  await cli(args,env,async()=>source)
  const envelope=source.admit.mock.calls[0][0]
  const decision={kind:'route' as const,route:envelope.thread!,revision:'a'.repeat(40)}
  const pending=async()=>[1n,2n].map(eventId=>({eventId,envelope,attempts:2}))
  const defer=vi.fn(async()=>true),routeEvent=vi.fn(async()=>({state:'queued',changed:true}))
  const decide=vi.fn(async()=>decision).mockRejectedValueOnce(Error('private'))
  const log=vi.spyOn(console,'error').mockImplementation(()=>{})
  try {
    await routePending({pending,defer,routeEvent},{decide},new AbortController().signal)
    expect(defer).toHaveBeenCalledWith(1n,2)
    expect(routeEvent).toHaveBeenCalledWith(2n,decision,{replyBinding:{route:decision.route}})
    expect(log.mock.calls[0][0]).not.toContain('private')
  } finally {log.mockRestore()}
})

it('authenticates both HTTP paths, waits for commit, and returns sanitized failures',async()=>{
  const store=fakeStore(),secret=randomUUID()
  const commit=Promise.withResolvers<typeof receipt>()
  const started=Promise.withResolvers<Envelope>()
  store.admit.mockImplementationOnce(async e=>{started.resolve(e);return commit.promise})
  const server=httpServer(config,createAdmission(store),()=>[secret],{im:()=>({
    channel:'ops',async resolveCurrentHuman(){return '9'},
    async verify(req){return req.headers['x-proof']==='verified'
      ? {installationId:'lab',thread:'4',sender:'a',channel:'ops',eventId:'event',sentAt:Date.now()} : null},
  })})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  try {
    const address=server.address()
    if(!address || typeof address==='string') throw Error()
    const send=(path:string,headers:Record<string,string>,body=fixture)=>fetch('http://127.0.0.1:'+address.port+'/hooks/'+path+'/lab',
      {method:'POST',headers:{'content-type':'application/json',...headers},body})
    expect((await send('gitlab',{})).status).toBe(401)
    expect((await send('im',{})).status).toBe(401)
    expect(store.admit).not.toHaveBeenCalled()
    const headers={'x-gitlab-token':secret,'x-gitlab-event':'Issue Hook','idempotency-key':'one'}
    expect((await send('gitlab',headers)).status).toBe(403)
    let acknowledged=false
    const response=send('gitlab',headers,fixture.replace('@detent test','context')).then(r=>{acknowledged=true;return r})
    expect((await started.promise).origin).toBe('webhook')
    expect(acknowledged).toBe(false)
    commit.resolve(receipt)
    expect((await response).status).toBe(202)
    expect((await send('im',{'x-proof':'verified'})).status).toBe(202)
    expect(store.admit.mock.calls[1][0].origin).toBe('direct-human')
    store.admit.mockRejectedValueOnce(Error('private'))
    const failure=await send('im',{'x-proof':'verified'})
    expect(failure.status).toBe(503)
    expect(await failure.text()).not.toContain('private')
  } finally {
    commit.resolve(receipt)
    server.closeAllConnections()
    server.close()
  }
})

it('stops the dispatcher once and closes HTTP on planned drain',async()=>{
  const controller=new AbortController(),loop=Promise.withResolvers<void>()
  const server=httpServer(config,createAdmission(fakeStore()),()=>[randomUUID()])
  const stop=vi.fn(async()=>loop.resolve())
  const pending=vi.fn(async()=>[])
  await serve(server,0,{pending,defer:vi.fn(),routeEvent:vi.fn()},
    {refresh:vi.fn(),decide:vi.fn(),skillRoots:vi.fn()},
    {run(){controller.abort();return loop.promise},stop},controller.signal)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(server.listening).toBe(false)
  expect(pending).toHaveBeenCalledTimes(1)
})

it('wires scoped GitLab tools, runner, and mutations into the default startService dispatcher',async()=>{
  const root=await mkdtemp(join(tmpdir(),'detent-wire-'))
  try {
    const hooks=join(root,'hooks.json'), tokens=join(root,'gitlab.json'), secret=randomUUID(), token=randomUUID()
    const sha='a'.repeat(40), sessionId=randomUUID()
    const wired={...binding,capabilities:['read_repo','run_checks','reply','unknown_cap']}
    await writeFile(hooks,JSON.stringify({lab:[secret]}),{mode:0o600})
    await writeFile(tokens,JSON.stringify({lab:token}),{mode:0o600})
    const cfg=loadConfig({...env,DETENT_HOOK_SECRETS_FILE:hooks,DETENT_GITLAB_TOKEN_FILE:tokens,
      DETENT_ENROLLMENTS:JSON.stringify([wired])})
    cfg.port=0
    const stop=new AbortController()
    const claimed={id:randomUUID(),lease:{routeId:1n,sessionId,bootId:'boot',epoch:1n},
      route:{instance:binding.instance,projectId:binding.projectId,kind:'mr' as const,threadId:'7'},
      project:'demo',revision:'bootstrap',policyRevision:'bootstrap',activeRevision:null,origin:'dev-cli' as const,
      eventIds:[1n],attempts:1,delivered:false,recovery:[],classification:'private',replyBinding:null,
      envelopes:[{key:'e',installationId:'lab',instance:binding.instance,projectId:binding.projectId,project:'demo',
        receivedAt:'2026-01-01T00:00:00Z',event:'dev' as const,origin:'dev-cli' as const,
        thread:{instance:binding.instance,projectId:binding.projectId,kind:'mr' as const,threadId:'7'},
        providerObject:{kind:'dev',id:sha},evidence:{sha}}]}
    const store={migrate:async()=>{},close:async()=>{},pending:async()=>[],defer:vi.fn(),routeEvent:vi.fn(),
      hub:{active:async()=>({generation:0n,revision:null,blocked:false}),cas:async()=>true},
      claim:vi.fn<Store['claim']>().mockImplementationOnce(async bootId=>({...claimed,lease:{...claimed.lease,bootId}})).mockResolvedValue(null),
      assertLease:vi.fn(async()=>{}),renew:vi.fn(async()=>{}),release:vi.fn(async()=>{}),
      history:{scoped:vi.fn()},saveMessage:vi.fn(async(_,m)=>m),saveRecovery:vi.fn(async(_,m)=>m),
      lookupWake:vi.fn(async()=>'missing' as const),markDelivered:vi.fn(async()=>{}),
      beginMutation:vi.fn(async()=>{}),confirmMutation:vi.fn(async()=>{}),
      settle:vi.fn(async()=>{stop.abort();return 'retryable' as const})} as unknown as Store
    let capturedHostDeps: Parameters<NonNullable<Parameters<typeof startService>[2]>['openHost'] & ((...args:any[])=>any)>[1] | undefined
    const fetcher:typeof fetch=async input=>{
      const url=new URL(String(input))
      return Response.json(url.pathname.includes('/branches/')?{protected:true,commit:{id:sha}}:[])
    }
    await startService(cfg,stop.signal,{connect:async()=>store,fetch:fetcher,openHost:async(_batch,hostDeps)=>{
      capturedHostDeps=hostDeps
      return {admit(){},followup(){},flush:async()=>{},idle:async()=>{},log:async()=>[],close:async()=>{}}
    }})
    expect(capturedHostDeps?.allow).toEqual(['read_repo','run_checks','reply'])
    expect(capturedHostDeps?.tools?.gitlab?.({instance:binding.instance,project:'demo',projectId:'17'})).toBeDefined()
    expect(capturedHostDeps?.tools?.gitlab?.({instance:binding.instance,project:'other',projectId:'99'})).toBeUndefined()
    expect(capturedHostDeps?.tools?.runner?.({instance:binding.instance,project:'demo',projectId:'17'})).toBeDefined()
    const scope=await capturedHostDeps?.tools?.resolveScope({session:{id:sessionId}} as never)
    expect(scope).toMatchObject({project:'demo',classification:'ordinary',capabilities:['read_repo','run_checks','reply'],reply:{kind:'mr',iid:'7'}})
    expect(scope?.grants).toEqual([
      {batchId:claimed.id,action:'read_repo',target:{instance:binding.instance,project:'demo',projectId:'17'},resource:sha},
      {batchId:claimed.id,action:'run_checks',target:{instance:binding.instance,project:'demo',projectId:'17'},resource:sha},
      {batchId:claimed.id,action:'reply',target:{instance:binding.instance,project:'demo',projectId:'17'},resource:'7'},
    ])
    expect(await capturedHostDeps?.tools?.resolveScope({session:{id:randomUUID()}} as never)).toBeNull()
  } finally {await rm(root,{recursive:true,force:true})}
})

it('wires deferred ensureWorkBranch/atomicPublisher, omits unconfigured grants, and gates restricted audit',async()=>{
  const root=await mkdtemp(join(tmpdir(),'detent-mutations-'))
  try {
    const hooks=join(root,'hooks.json'), tokens=join(root,'gitlab.json'), secret=randomUUID(), token=randomUUID()
    const sha='b'.repeat(40), sessionId=randomUUID()
    const wired={...binding,capabilities:['read_repo','publish_patch','upsert_mr','reply','settlement_audit','prometheus_probe','run_recipe'],
      recipes:['check-deploy'],targets:['order-api']}
    await writeFile(hooks,JSON.stringify({lab:[secret]}),{mode:0o600})
    await writeFile(tokens,JSON.stringify({lab:token}),{mode:0o600})
    const cfg=loadConfig({...env,DETENT_HOOK_SECRETS_FILE:hooks,DETENT_GITLAB_TOKEN_FILE:tokens,
      DETENT_ENROLLMENTS:JSON.stringify([wired])})
    cfg.port=0
    const makeStore=(classification:'private'|'restricted',revision:string)=>{
      const stop=new AbortController()
      const claimed={id:randomUUID(),lease:{routeId:1n,sessionId,bootId:'boot',epoch:1n},
        route:{instance:binding.instance,projectId:binding.projectId,kind:'issue' as const,threadId:'9'},
        project:'demo',revision,policyRevision:revision,activeRevision:null,origin:'dev-cli' as const,
        eventIds:[1n],attempts:1,delivered:false,recovery:[],classification,replyBinding:null,
        envelopes:[{key:'e',installationId:'lab',instance:binding.instance,projectId:binding.projectId,project:'demo',
          receivedAt:'2026-01-01T00:00:00Z',event:'dev' as const,origin:'dev-cli' as const,
          thread:{instance:binding.instance,projectId:binding.projectId,kind:'issue' as const,threadId:'9'},
          providerObject:{kind:'dev',id:sha},evidence:{sha}}]}
      const store={migrate:async()=>{},close:async()=>{},pending:async()=>[],defer:vi.fn(),routeEvent:vi.fn(),
        hub:{active:async()=>({generation:0n,revision:null,blocked:false}),cas:async()=>true},
        claim:vi.fn<Store['claim']>().mockImplementationOnce(async bootId=>({...claimed,lease:{...claimed.lease,bootId}})).mockResolvedValue(null),
        assertLease:vi.fn(async()=>{}),renew:vi.fn(async()=>{}),release:vi.fn(async()=>{}),
        history:{scoped:vi.fn()},saveMessage:vi.fn(async(_,m)=>m),saveRecovery:vi.fn(async(_,m)=>m),
        lookupWake:vi.fn(async()=>'missing' as const),markDelivered:vi.fn(async()=>{}),
        beginMutation:vi.fn(async()=>{}),confirmMutation:vi.fn(async()=>{}),
        settle:vi.fn(async()=>{stop.abort();return 'retryable' as const})} as unknown as Store
      return {store,stop,claimed}
    }
    const fetcher:typeof fetch=async input=>{
      const url=new URL(String(input))
      return Response.json(url.pathname.includes('/branches/')?{protected:true,commit:{id:sha}}:[])
    }

    const proto=GitLabClient.prototype as unknown as {
      ensureWorkBranch?:(call:unknown,policy:WorkBranch)=>Promise<WorkBranch>
      atomicPublisher?:()=>AtomicPublisher
    }
    const origEnsureWorkBranch=proto.ensureWorkBranch
    const origAtomicPublisher=proto.atomicPublisher
    const restoreProto=()=>{
      if (origEnsureWorkBranch) proto.ensureWorkBranch=origEnsureWorkBranch
      else delete proto.ensureWorkBranch
      if (origAtomicPublisher) proto.atomicPublisher=origAtomicPublisher
      else delete proto.atomicPublisher
    }

    // 1. Without ensureWorkBranch / atomicPublisher / audit / inventory / recipes, those grants are omitted.
    let captured: Parameters<NonNullable<Parameters<typeof startService>[2]>['openHost'] & ((...args:any[])=>any)>[1] | undefined
    delete proto.ensureWorkBranch
    delete proto.atomicPublisher
    try {
      const ordinary=makeStore('private',sha)
      await startService(cfg,ordinary.stop.signal,{connect:async()=>ordinary.store,fetch:fetcher,openHost:async(_b,h)=>{
        captured=h
        return {admit(){},followup(){},flush:async()=>{},idle:async()=>{},log:async()=>[],close:async()=>{}}
      }})
      expect(captured?.allow).toEqual(['read_repo','reply'])
      expect(await captured?.tools?.mutations?.approvedStatus?.({} as never)).toBe('unknown')
    } finally {
      restoreProto()
    }

    // 2. With ensureWorkBranch / atomicPublisher on GitLabClient prototype, branch/publisher are deferred and wired.
    const ensureWorkBranch=vi.fn(async(_call:unknown,policy:WorkBranch)=>({...policy,expected:sha}))
    const fakePublisher:AtomicPublisher={atomicExpectedHead:true,commit:vi.fn()}
    const atomicPublisher=vi.fn(()=>fakePublisher)
    proto.ensureWorkBranch=ensureWorkBranch
    proto.atomicPublisher=atomicPublisher
    try {
      const withMut=makeStore('private',sha)
      await startService(cfg,withMut.stop.signal,{connect:async()=>withMut.store,fetch:fetcher,
        inventory:()=>({binding:{instance:binding.instance,project:'demo',projectId:'17'},origin:binding.instance,
          targets:new Map([['order-api',{instance:'k3s:30081',job:'order-api',revision:'v1',minReplicas:1,maxAgeSeconds:60,afterMs:0}]]),
          mode:'dev'}),
        openHost:async(_b,h)=>{
          captured=h
          return {admit(){},followup(){},flush:async()=>{},idle:async()=>{},log:async()=>[],close:async()=>{}}
        }})
      expect(captured?.allow).toEqual(['read_repo','publish_patch','upsert_mr','reply','prometheus_probe'])
      // No eager branch creation at admission!
      expect(ensureWorkBranch).not.toHaveBeenCalled()
      expect(atomicPublisher).not.toHaveBeenCalled()
      const branchPolicy=await captured?.tools?.mutations?.branch?.({guard:async()=>{},signal:new AbortController().signal} as never)
      expect(ensureWorkBranch).toHaveBeenCalledTimes(1)
      expect(ensureWorkBranch.mock.calls[0]?.[1]).toEqual({
        name:'detent/issue-9',ownerId:'3',expected:sha,target:'main',targetSha:sha,
      })
      expect(branchPolicy?.name).toBe('detent/issue-9')
      expect(captured?.tools?.mutations?.publisher?.({instance:binding.instance,project:'demo',projectId:'17'})).toBe(fakePublisher)
      expect(atomicPublisher).toHaveBeenCalledTimes(1)
    } finally {
      restoreProto()
    }

    // 3. Restricted classification grants settlement_audit ONLY when audit source has incidents, with concrete incident resources.
    const restricted=makeStore('restricted',sha)
    await startService(cfg,restricted.stop.signal,{connect:async()=>restricted.store,fetch:fetcher,
      audit:()=>({binding:{instance:binding.instance,project:'demo',projectId:'17'},
        incidents:new Map([['inc-42',{synthetic:true}]]),execute:async()=>[[],[]]}),
      openHost:async(_b,h)=>{
        captured=h
        return {admit(){},followup(){},flush:async()=>{},idle:async()=>{},log:async()=>[],close:async()=>{}}
      }})
    expect(captured?.allow).toEqual(['read_repo','reply','settlement_audit'])
    const restrictedScope=await captured?.tools?.resolveScope({session:{id:sessionId}} as never)
    expect(restrictedScope?.classification).toBe('restricted')
    expect(restrictedScope?.grants.filter((g:{action:string})=>g.action==='settlement_audit')).toEqual([
      {batchId:restricted.claimed.id,action:'settlement_audit',target:{instance:binding.instance,project:'demo',projectId:'17'},resource:'inc-42'},
    ])
    expect(await captured?.tools?.mutations?.approvedStatus?.({} as never)).toBe('unknown')
  } finally {await rm(root,{recursive:true,force:true})}
})
