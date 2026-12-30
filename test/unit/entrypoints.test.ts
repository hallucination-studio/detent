import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { cli } from '../../src/cli.js'
import { loadConfig } from '../../src/config.js'
import { createAdmission, httpServer, routePending, serve } from '../../src/main.js'
import { runCli } from '../../src/ingress/cli.js'
import type { Envelope } from '../../src/contracts/domain.js'
import type { Store } from '../../src/db/index.js'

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
