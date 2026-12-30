import { expect, it, vi } from 'vitest'
import { enrollmentSchema } from '../../src/config.js'
import type { Envelope, SafeJSON } from '../../src/contracts/domain.js'
import { SafeError } from '../../src/contracts/errors.js'
import type { HubCasEntry } from '../../src/db/hub.js'
import { createGitLabProtectedRefLoader, HubCatalog } from '../../src/hub/catalog.js'

const target={instance:'https://git.example.invalid',hubProjectId:'90',protectedRef:'main'}
const binding=enrollmentSchema.parse({...target,installationId:'demo',project:'demo',projectId:'10',botId:'4',opsThreads:['ops']})
const peer=enrollmentSchema.parse({...binding,installationId:'peer',project:'peer',projectId:'11'})
const base='a'.repeat(40), next='b'.repeat(40), newer='c'.repeat(40)
const push:Envelope={key:'event',installationId:'demo',instance:target.instance,project:'demo',projectId:'10',
  event:'push',origin:'webhook',providerObject:{kind:'push',id:base},receivedAt:'2026-01-01T00:00:00Z',evidence:{sha:base}}
const file=(path:string,content:string)=>({path,content,mode:'100644'})
const files=[file('projects/demo/project.yaml','projectId: "10"'),file('projects/demo/wakeup.yaml',`
version: 1
rules:
  - id: pushes
    match: {event: push}
    route: {kind: ops, correlation: ops}
    wake: true
`)]

function repository() {
  const heads=new Map<string,{generation:bigint;revision:string|null;blocked:boolean}>()
  const descriptors=new Map<string,SafeJSON>()
  const head=(project:string)=>heads.get(project)??{generation:0n,revision:null,blocked:false}
  const casBatch=vi.fn(async (entries:readonly HubCasEntry[])=>{
    if(entries.some(e=>head(e.project).generation!==e.expected)) return false
    for(const {project,candidate,expected} of entries) {
      if(candidate) descriptors.set(`${project}:${candidate.revision}`,candidate.descriptor)
      heads.set(project,{generation:expected+1n,revision:candidate?.revision??head(project).revision,blocked:!candidate})
    }
    return true
  })
  return {casBatch,cas:(project:string,expected:bigint,candidate:HubCasEntry['candidate'])=>casBatch([{project,expected,candidate}]),
    active:vi.fn(async (project:string)=>head(project)),get:async (project:string,revision:string)=>descriptors.get(`${project}:${revision}`)}
}

it('uses explicit human bootstrap without granting machine wakeups',async()=>{
  const hub=new HubCatalog({repository:repository(),enrollments:[binding]})
  const route={instance:target.instance,projectId:'10',kind:'issue' as const,threadId:'7'}
  expect(await hub.decide({...push,event:'dev',origin:'dev-cli',thread:route})).toEqual({kind:'route',route,revision:'bootstrap'})
  expect(await hub.skillRoots('demo','bootstrap')).toEqual([])
  expect(await hub.decide(push)).toEqual({kind:'ignore',reason:'hub_uninitialized'})
})

it('matches trusted tenant identity before reading policy and prevents skill fallback',async()=>{
  const repo=repository(), hub=new HubCatalog({repository:repo,enrollments:[binding,peer]})
  expect(await hub.decide({...push,projectId:'11'})).toEqual({kind:'ignore',reason:'not_bound'})
  expect(repo.active).not.toHaveBeenCalled()
  await hub.activate(target,{revision:base,files})
  await expect(hub.skillRoots('outside',base)).rejects.toThrow('NOT_BOUND')
  await expect(hub.skillRoots('peer',next)).rejects.toThrow('HUB_INVALID')
})

it('publishes shared heads together and attaches the exact policy pin',async()=>{
  const repo=repository(), hub=new HubCatalog({repository:repo,enrollments:[binding,peer]})
  expect(await hub.activate(target,{revision:base,files})).toMatchObject({activated:true})
  expect(repo.casBatch).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({project:'demo',expected:0n}),expect.objectContaining({project:'peer',expected:0n}),
  ])
  expect(await hub.decide(push)).toEqual({kind:'route',route:{instance:target.instance,projectId:'10',kind:'ops',threadId:'ops'},revision:base})
  expect(await hub.decide({...push,installationId:'peer',project:'peer',projectId:'11'})).toEqual({kind:'ignore',reason:'default_ignore'})
})

it('blocks all shared heads on an invalid file without publishing a partial revision',async()=>{
  const repo=repository(), hub=new HubCatalog({repository:repo,enrollments:[binding,peer]})
  await hub.activate(target,{revision:base,files})
  expect(await hub.activate(target,{revision:next,files:[...files,file('projects/peer/project.yaml','projectId: "10"')]})).toMatchObject({blocked:true})
  expect(await repo.get('demo',next)).toBeUndefined()
  expect(await repo.active('peer')).toMatchObject({revision:base,blocked:true})
  expect(await hub.decide(push)).toEqual({kind:'ignore',reason:'hub_blocked'})
})

it('fences a slow refresh by the head observed before the fetch',async()=>{
  const repo=repository(), fetching=Promise.withResolvers<void>()
  const fetched=Promise.withResolvers<{revision:string;files:typeof files}>()
  const hub=new HubCatalog({repository:repo,enrollments:[binding],loader:async t=>{
    expect(t.lastRevision).toBe(base)
    fetching.resolve()
    return fetched.promise
  }})
  await hub.activate(target,{revision:base,files})
  const refresh=hub.refresh()
  await fetching.promise
  await hub.activate(target,{revision:newer,files})
  fetched.resolve({revision:next,files})
  await refresh
  expect(await repo.active('demo')).toMatchObject({revision:newer,generation:2n})
  expect(await repo.get('demo',next)).toBeUndefined()
})

it('does not serve a newly revoked pin from cache',async()=>{
  let revoked=false
  const hub=new HubCatalog({repository:repository(),enrollments:[binding],isRevoked:()=>revoked})
  await hub.activate(target,{revision:base,files})
  expect(await hub.skillRoots('demo',base)).toEqual([])
  revoked=true
  await expect(hub.skillRoots('demo',base)).rejects.toThrow('HUB_INVALID')
  expect(await hub.decide(push)).toEqual({kind:'ignore',reason:'revision_revoked'})
})

it('rejects malformed tree responses instead of publishing an empty policy',async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({protected:true,commit:{id:base}}))
    .mockResolvedValueOnce(Response.json({unexpected:[]}))
  const loader=createGitLabProtectedRefLoader({token:()=> 'fixture',fetch:fetcher})
  await expect(loader({...target,lastRevision:null})).rejects.toMatchObject({code:'HUB_INVALID'})
  expect(fetcher.mock.calls.map(([url,options])=>[new URL(String(url)).origin,options?.redirect])).toEqual([
    [target.instance,'error'],[target.instance,'error'],
  ])
})

it('blocks machine work when the trusted ref is no longer protected',async()=>{
  const repo=repository(), hub=new HubCatalog({repository:repo,enrollments:[binding],loader:async()=>{throw new SafeError('HUB_INVALID')}})
  await hub.activate(target,{revision:base,files})
  await hub.refresh()
  expect(await hub.decide(push)).toEqual({kind:'ignore',reason:'hub_blocked'})
})
