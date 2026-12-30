import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { hookSecretsSchema, loadConfig, type Config, type Enrollment } from './config.js'
import { envelopeSchema, shaSchema, type Envelope, type WakeDecision } from './contracts/domain.js'
import { check, SafeError, safeError } from './contracts/errors.js'
import { connectStore, type Store } from './db/index.js'
import { createDispatcher, type DispatcherDeps } from './dsh/delivery.js'
import { createGitLabProtectedRefLoader, HubCatalog } from './hub/catalog.js'
import { MAX_BODY } from './ingress/adapter.js'
import { createGitLabAdapter, type GitLabIngressDeps } from './ingress/gitlab.js'
import { createImAdapter, type ImDeps } from './ingress/im.js'
import { createIngressServer, type Admission } from './ingress/server.js'

export function report(error:unknown) {
  console.error(JSON.stringify(safeError(error)))
}

export function createAdmission(store:Pick<Store,'admit'|'inspect'>):Admission {
  return {
    async admit(input) {
      const envelope=envelopeSchema.parse(input)
      const receipt=await store.admit(envelope)
      if(receipt.conflict) throw new SafeError('CONFLICT')
      return {eventId:String(receipt.eventId),duplicate:receipt.duplicate,state:receipt.state}
    },
    async inspect(id) {
      check(/^[1-9]\d{0,19}$/.test(id) && BigInt(id)<=18446744073709551615n)
      const [row]=await store.inspect(BigInt(id))
      if(!row) return null
      const pin=(value:unknown)=>shaSchema.safeParse(value).data ?? null
      return {eventId:id,state:row.state,kind:row.kind,conflict:!!row.conflicted,
        delivery:row.delivery,attempts:row.attempts,outcome:row.outcome,
        policyRevision:pin(row.policy_sha),workRevision:pin(row.admission_sha)}
    },
  }
}

interface Catalog {
  decide(envelope:Envelope):Promise<WakeDecision>
  refresh():Promise<void>
  skillRoots(project:string,revision:string):Promise<readonly string[]>
  dispose?():Promise<void>
}

export async function routePending(store:Pick<Store,'pending'|'routeEvent'|'defer'>,
  hub:Pick<Catalog,'decide'>,signal:AbortSignal) {
  for(const {eventId,envelope,attempts} of await store.pending()) {
    if(signal.aborted) break
    try {
      const decision=await hub.decide(envelopeSchema.parse(envelope))
      if(signal.aborted) break
      await store.routeEvent(eventId,decision,decision.kind==='route'
        ? {replyBinding:{route:decision.route}} : {})
    } catch(error) {
      report(error)
      if(!signal.aborted) await store.defer(eventId,attempts)
    }
  }
}

export interface Integrations extends Pick<GitLabIngressDeps,'readHuman'|'transitionId'> {
  im?(binding:Enrollment):Omit<ImDeps,'binding'>|undefined
}

const local=(req:IncomingMessage)=>req.socket.remoteAddress==='127.0.0.1'

async function handleIm(req:IncomingMessage,res:ServerResponse,config:Config,
  admission:Admission,integrations:Integrations) {
  const send=(status:number,value:unknown)=>{
    if(!res.destroyed && !res.headersSent) {
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',connection:'close'})
      res.end(JSON.stringify(value))
    }
  }
  const timer=setTimeout(()=>send(503,new SafeError('UNAVAILABLE')),10000)
  try {
    check(local(req) && (config.mode==='dev'||config.tlsProxy),'UNAUTHORIZED')
    const match=/^\/hooks\/im\/([a-z0-9][a-z0-9_-]{0,62})$/.exec(req.url??'')
    check(match && req.method==='POST' && !req.headers['content-encoding'])
    const binding=config.enrollments.find(b=>b.installationId===match[1])
    check(binding,'NOT_BOUND')
    const provider=integrations.im?.(binding)
    check(provider,'NOT_BOUND')
    const parts:Buffer[]=[]
    let size=0
    for await(const chunk of req.iterator({destroyOnReturn:false})) {
      size+=chunk.length
      check(size<=MAX_BODY,'TOO_LARGE')
      parts.push(chunk)
    }
    check(req.complete && size>0 && !res.headersSent)
    const headers=Object.create(null)
    for(const [key,values] of Object.entries(req.headersDistinct)) {
      check(values?.length===1)
      headers[key]=values[0]
    }
    const envelope=await createImAdapter({...provider,binding}).authenticateAndNormalize({
      installationId:binding.installationId,headers,body:Buffer.concat(parts),
    })
    if(res.destroyed || res.headersSent) return
    await admission.admit(envelope)
    send(202,{accepted:true})
  } catch(error) {
    const safe=safeError(error)
    send(safe.status,safe)
  } finally {clearTimeout(timer)}
}

export function httpServer(config:Config,admission:Admission,secrets:GitLabIngressDeps['secrets'],
  integrations:Integrations={}) {
  check(config.mode==='dev'||config.tlsProxy,'CONFIG_INVALID')
  const gitlab=createIngressServer({...admission,trustedTransport:local,
    ...createGitLabAdapter({enrollments:config.enrollments,secrets,
      readHuman:integrations.readHuman,transitionId:integrations.transitionId})})
  return createServer({maxHeaderSize:16384,requestTimeout:10000,headersTimeout:10000,
    connectionsCheckingInterval:1000},(req,res)=>{
    if(req.url?.startsWith('/hooks/im/')) void handleIm(req,res,config,admission,integrations)
    else gitlab.emit('request',req,res)
  })
}

async function secretMap(path:string,bindings:readonly Enrollment[],hooks:boolean) {
  const raw:unknown=JSON.parse(await readFile(path,'utf8'))
  check(raw && typeof raw==='object' && !Array.isArray(raw),'CONFIG_INVALID')
  const result=new Map<string,string[]>()
  for(const {installationId} of bindings) {
    check(Object.hasOwn(raw,installationId),'CONFIG_INVALID')
    const value=(raw as Record<string,unknown>)[installationId]
    const entries=hookSecretsSchema.parse(hooks?value:[value])
    result.set(installationId,entries)
  }
  const all=[...result.values()].flat()
  if(hooks) check(new Set(all).size===all.length,'CONFIG_INVALID')
  return (id:string)=>{
    const value=result.get(id)
    check(value,'NOT_BOUND')
    return value
  }
}

interface Dispatcher {run():Promise<void>;stop():Promise<void>}

async function periodic(signal:AbortSignal,ms:number,work:()=>Promise<void>,immediate=true) {
  if(!immediate) await sleep(ms,undefined,{signal}).catch(()=>{})
  while(!signal.aborted) {
    await work().catch(report)
    await sleep(ms,undefined,{signal}).catch(()=>{})
  }
}

/** Stop accepting new work before draining the worker. The caller owns the pool. */
export async function serve(server:ReturnType<typeof httpServer>,port:number,
  store:Pick<Store,'pending'|'defer'|'routeEvent'>,hub:Catalog,dispatcher:Dispatcher,signal:AbortSignal) {
  if(signal.aborted) return
  const controller=new AbortController()
  const stop=()=>controller.abort()
  signal.addEventListener('abort',stop,{once:true})
  const background:Promise<void>[]=[]
  try {
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject)
      server.listen(port,'127.0.0.1',()=>{
        server.off('error',reject)
        resolve()
      })
    })
    if(controller.signal.aborted) return
    const stopped=new Promise<void>((resolve,reject)=>{
      controller.signal.addEventListener('abort',()=>resolve(),{once:true})
      server.once('error',reject)
    })
    background.push(periodic(controller.signal,500,()=>routePending(store,hub,controller.signal)),
      periodic(controller.signal,60000,()=>hub.refresh(),false))
    const running=dispatcher.run()
    background.push(running)
    await Promise.race([running,stopped])
  } finally {
    signal.removeEventListener('abort',stop)
    stop()
    const closed=new Promise<void>(resolve=>server.close(()=>resolve()))
    const timer=setTimeout(()=>server.closeAllConnections(),10500).unref()
    try {
      const results=await Promise.allSettled([closed,dispatcher.stop(),...background])
      check(results.every(r=>r.status==='fulfilled'),'UNAVAILABLE')
    } finally {clearTimeout(timer)}
  }
}

export interface ServiceDeps {
  connect?: typeof connectStore
  fetch?: typeof globalThis.fetch
  integrations?: Integrations
  openHost?: DispatcherDeps['openHost']
}

export async function startService(config:Config,signal:AbortSignal,deps:ServiceDeps={}) {
  if(signal.aborted) return
  check(config.mode==='dev'||config.tlsProxy,'CONFIG_INVALID')
  const [secrets,tokens]=await Promise.all([
    secretMap(config.hookSecretsFile,config.enrollments,true),
    secretMap(config.gitlabTokenFile,config.enrollments,false),
  ]).catch(()=>{throw new SafeError('CONFIG_INVALID')})
  if(signal.aborted) return
  const store=await (deps.connect??connectStore)(config)
  let hub:HubCatalog|undefined
  try {
    await store.migrate()
    if(signal.aborted) return
    const loader=createGitLabProtectedRefLoader({fetch:deps.fetch,token(instance,target){
      const binding=config.enrollments.find(b=>b.instance===instance && b.hubProjectId===target.hubProjectId &&
        b.protectedRef===target.protectedRef)
      check(binding,'NOT_BOUND')
      return tokens(binding.installationId)[0]!
    }})
    const catalog=hub=new HubCatalog({repository:store.hub,enrollments:config.enrollments,loader})
    await catalog.refresh()
    const server=httpServer(config,createAdmission(store),secrets,deps.integrations)
    const dispatcher=createDispatcher({repositories:store,modelConfig:config.modelConfig,
      skillRoots:catalog.skillRoots.bind(catalog),decide:catalog.decide.bind(catalog),openHost:deps.openHost})
    await serve(server,config.port,store,catalog,dispatcher,signal)
  } finally {
    try {await hub?.dispose()} finally {await store.close()}
  }
}

if(import.meta.main) {
  const shutdown=new AbortController()
  const stop=()=>shutdown.abort()
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try {await startService(loadConfig(process.env),shutdown.signal)}
  catch(error) {report(error);process.exitCode=1}
  finally {process.off('SIGINT',stop);process.off('SIGTERM',stop)}
}
