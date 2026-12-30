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
import { GitLabClient, LocalScrubbedRunner, type Action, type Binding, type MutationServices, type ToolDeps, type ToolScope, type WorkspaceRunner } from './tools/index.js'
import { createEnvInventory, type Inventory } from './tools/prometheus.js'
import type { RecipeServices } from './tools/recipe.js'
import { same } from './tools/scope.js'
import { createEnvAuditSource, type AuditSource, type EnvAuditLookup } from './tools/settlement.js'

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
    ...createGitLabAdapter({enrollments:config.enrollments,secrets,mode:config.mode,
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
  runner?(binding:Binding): WorkspaceRunner | undefined
  audit?(binding:Binding): AuditSource | undefined
  inventory?(binding:Binding): Inventory | undefined
  mutations?: Pick<MutationServices,'branch'|'publisher'|'approvedStatus'>
  recipes?: Omit<RecipeServices,'resolveRecipe'>
}

const knownActions = new Set<Action>([
  'read_repo','publish_patch','upsert_mr','read_pipeline','read_trace','reply',
  'run_checks','run_recipe','settlement_audit','prometheus_probe','read_thread',
])

function createGitLabClients(config:Config, tokens:(id:string)=>string[], fetcher?:typeof globalThis.fetch) {
  const byProject = new Map<string, GitLabClient>()
  for (const b of config.enrollments) {
    const token = tokens(b.installationId)[0]!
    const client = new GitLabClient({
      instance: b.instance, origin: b.instance, project: b.project,
      projectId: b.projectId, botId: b.botId, token, hubBranch: b.protectedRef,
      mode: config.mode,
    }, fetcher)
    byProject.set(b.project, client)
  }
  return (target:Binding) => {
    const client = byProject.get(target.project)
    return client && same(client.binding, target) ? client : undefined
  }
}

function buildHostTools(
  config:Config,
  store:Pick<Store,'beginMutation'|'confirmMutation'|'assertLease'>,
  catalog:Pick<HubCatalog,'resolveRecipe'>,
  gitlabFor:(target:Binding)=>GitLabClient|undefined,
  defaultRunner:WorkspaceRunner,
  deps:ServiceDeps,
): NonNullable<DispatcherDeps['hostTools']> {
  return (batch) => {
    const binding = config.enrollments.find(b => b.project === batch.project &&
      b.instance === batch.route.instance && b.projectId === batch.route.projectId)
    if (!binding) return { allow: [] }
    const allow = binding.capabilities.filter((name): name is Action => knownActions.has(name as Action))
    const classification = batch.classification === 'restricted' ? 'restricted' as const : 'ordinary' as const
    const reply = batch.route.kind === 'issue' || batch.route.kind === 'mr'
      ? { kind: batch.route.kind, iid: batch.route.threadId }
      : undefined
    const target: Binding = { instance: binding.instance, project: binding.project, projectId: binding.projectId }
    const scope: ToolScope = {
      route: batch.route, project: batch.project, lease: batch.lease, batchId: batch.id,
      revision: batch.revision, classification, capabilities: allow,
      ...(reply ? { reply } : {}),
      grants: allow.map(action => ({
        batchId: batch.id, action, target, resource: batch.route.threadId,
      })),
    }
    const tools: ToolDeps = {
      gitlab: gitlabFor,
      runner: targetBinding => same(targetBinding, target) ? (deps.runner?.(targetBinding) ?? defaultRunner) : undefined,
      audit: deps.audit,
      inventory: deps.inventory
        ? targetBinding => {
            const inv = deps.inventory!(targetBinding)
            if (!inv) return undefined
            return { ...inv, mode: config.mode === 'dev' && inv.mode === 'dev' ? 'dev' as const : 'production' as const }
          }
        : undefined,
      mutations: {
        reserve: async (_call, key) => { await store.beginMutation(batch, key) },
        confirm: async (_call, key) => { await store.confirmMutation(batch, key) },
        branch: deps.mutations?.branch,
        publisher: deps.mutations?.publisher,
        approvedStatus: deps.mutations?.approvedStatus,
      },
      ...(deps.recipes ? { recipes: {
        ...deps.recipes,
        resolveRecipe: async (project, revision, name) => {
          const recipe = await catalog.resolveRecipe(project, revision, name)
          if (!recipe?.approvedArgs || !recipe.requiredEvidence) return undefined
          return { ...recipe, approvedArgs: recipe.approvedArgs, requiredEvidence: recipe.requiredEvidence }
        },
      } } : {}),
      resolveScope: agent => agent.session.id === batch.lease.sessionId ? scope : null,
      assertScope: async s => { await store.assertLease(s.lease, s.batchId) },
    }
    return { allow, tools }
  }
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
  let defaultAudit:EnvAuditLookup|undefined
  try {
    await store.migrate()
    if(signal.aborted) return
    const gitlabFor=createGitLabClients(config,tokens,deps.fetch)
    const loader=createGitLabProtectedRefLoader({mode:config.mode,fetch:deps.fetch,token(instance,target){
      const binding=config.enrollments.find(b=>b.instance===instance && b.hubProjectId===target.hubProjectId &&
        b.protectedRef===target.protectedRef)
      check(binding,'NOT_BOUND')
      return tokens(binding.installationId)[0]!
    }})
    const correlate=async (binding:Enrollment,pipelineId:string)=>{
      const client=gitlabFor({instance:binding.instance,project:binding.project,projectId:binding.projectId})
      check(client,'NOT_BOUND')
      return client.correlatePipeline(pipelineId)
    }
    const catalog=hub=new HubCatalog({repository:store.hub,enrollments:config.enrollments,mode:config.mode,loader,correlate})
    await catalog.refresh()
    const integrations:Integrations={
      im:deps.integrations?.im,
      readHuman:deps.integrations?.readHuman ?? ((binding,request)=>{
        const client=gitlabFor({instance:binding.instance,project:binding.project,projectId:binding.projectId})
        return client ? client.readHuman(request) : Promise.resolve(null)
      }),
      transitionId:deps.integrations?.transitionId ?? ((binding,event,facts)=>{
        const client=gitlabFor({instance:binding.instance,project:binding.project,projectId:binding.projectId})
        return client ? client.transitionId(event,facts) : Promise.resolve(null)
      }),
    }
    const defaultRunner=new LocalScrubbedRunner({trustedDevelopment:config.mode==='dev'})
    let inventory=deps.inventory
    try {
      inventory??=createEnvInventory(process.env,config.mode,config.enrollments,deps.fetch)
      if(!deps.audit) defaultAudit=await createEnvAuditSource(process.env,config.mode,config.enrollments)
    } catch {throw new SafeError('CONFIG_INVALID')}
    const hostTools=buildHostTools(config,store,catalog,gitlabFor,defaultRunner,{
      ...deps,inventory,audit:deps.audit??defaultAudit,
    })
    const server=httpServer(config,createAdmission(store),secrets,integrations)
    const dispatcher=createDispatcher({repositories:store,modelConfig:config.modelConfig,mode:config.mode,
      skillRoots:catalog.skillRoots.bind(catalog),decide:catalog.decide.bind(catalog),
      openHost:deps.openHost,hostTools})
    await serve(server,config.port,store,catalog,dispatcher,signal)
  } finally {
    try {await hub?.dispose()} finally {
      try {await defaultAudit?.close()} finally {await store.close()}
    }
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
