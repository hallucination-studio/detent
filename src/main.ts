import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { loadConfig, type Config } from './config.js'
import { GitLabClient } from './tools/gitlab.js'
import { select } from './hub/policy.js'
import { check, safeError } from './contracts/errors.js'
import { connectStore } from './db/index.js'
import { createDshHost, mysqlBackend, type HostDeps } from './dsh/compose.js'
import { registerRoutes } from './ingress/server.js'
import { hubCatalog, revision, type Catalog } from './hub/catalog.js'

export function report(error:unknown) {
  console.error(JSON.stringify(safeError(error)))
}

export async function startService(config:Config, deps:Partial<HostDeps>={}) {
  check(config.mode==='dev'||config.tlsProxy,'CONFIG_INVALID')
  const clients = new Map(await Promise.all(Object.entries(config.tokens).map(async ([name,token])=>{
    const git = new GitLabClient(config,token,deps.fetch)
    return [name,{git,id:await git.user()}] as const
  })))
  const bots = new Set([...clients.values()].map(client=>client.id))
  const hub = (clients.get('admin') ?? clients.get('bot') ?? clients.values().next().value!).git
  const ctx = new Context()
  const hosts = new Map<string,Awaited<ReturnType<typeof createDshHost>>>()
  const live = new Set<Awaited<ReturnType<typeof createDshHost>>>()
  const db = deps.storage ? undefined : await connectStore(config)
  const storage = deps.storage ?? mysqlBackend(db!.tx)
  let current:string|undefined
  let pending:Promise<void>|undefined
  let timer:NodeJS.Timeout|undefined

  let agents:Catalog[] = []
  const swaps = new Map<string,Promise<void>>()
  // A separate drain per id keeps unrelated agents available and prevents two writers for one tenant.
  async function replace(id:string) {
    for (;;) {
      const previous = hosts.get(id)
      const catalog = agents.find(a=>a.id===id)
      if (previous?.catalog===catalog) return
      if (previous) {
        hosts.delete(id)
        await previous.drain()
        await previous.close()
        live.delete(previous)
        continue // HEAD may have moved again during the drain.
      }
      if (!catalog) return
      const client = clients.get(catalog.token)!
      const host = await createDshHost(config,catalog,client.git,client.id,{root:resolve('.cache/detent'),...deps,storage})
      live.add(host)
      hosts.set(id,host)
    }
  }

  async function reconcile() {
    const sha = await revision(hub)
    if (sha===current) return
    const next = await hubCatalog(hub,sha)
    check(sha===await revision(hub),'HUB_INVALID')
    agents = next.map(spec=>{
      const previous = agents.find(a=>a.id===spec.id)
      return previous && isDeepStrictEqual(previous,spec) ? previous : spec
    })
    current = sha
    for (const id of new Set([...hosts.keys(),...next.map(a=>a.id)])) {
      if (swaps.has(id) || hosts.get(id)?.catalog===agents.find(a=>a.id===id)) continue
      const swap = replace(id).finally(()=>swaps.delete(id))
      swaps.set(id,swap)
      swap.catch(error=>{current=undefined;report(error)})
    }
  }
  const refresh = ()=>pending ??= reconcile().finally(()=>{pending=undefined})
  async function close() {
    clearInterval(timer)
    try {
      await ctx.fiber.dispose()
      await pending?.catch(()=>{})
      await Promise.all([...live].map(host=>host.close()))
      await Promise.allSettled(swaps.values())
    } finally { await db?.close() }
  }
  try {
    await db?.migrate()
    await refresh()
    await Promise.all(swaps.values())
    await ctx.plugin(WebServer,{host:config.host,port:config.port})
    registerRoutes(ctx.webServer,config,{
      inspect(key) {
        for (const host of hosts.values()) {
          const result = host.inspect(key)
          if (result) return result
        }
        return null
      },
      async admit(event) {
        const echo = event.event!=='pipeline' && event.actorId && bots.has(event.actorId)
        if (!echo || event.projectId===config.hubProjectId && event.event==='push') await refresh()
        if (echo) return {suppressed:true}
        if (event.evidence.text) event.evidence.text = hub.redact(event.evidence.text)
        const match = select(agents,event,config.hubProjectId)
        if (!match) return {suppressed:true}
        const {agent,rule} = match
        if (agent.token==='admin' && (!event.actorId || !await hub.maintainer(event.actorId))) return {suppressed:true}
        await swaps.get(agent.id)
        const host = hosts.get(agent.id)
        check(host && !swaps.has(agent.id) && agents.includes(agent),'UNAVAILABLE')
        return host.admit(event,rule)
      },
    })
    if (config.webhookUrl && clients.has('admin')) await hub.ensureHook()
    timer = setInterval(()=>refresh().catch(report),30000)
    return {hosts,origin:ctx.webServer.getOrigin(),close}
  } catch (error) {
    await close()
    throw error
  }
}

if (import.meta.main) {
  const shutdown = Promise.withResolvers<void>()
  process.once('SIGINT',shutdown.resolve)
  process.once('SIGTERM',shutdown.resolve)
  try {
    const service = await startService(loadConfig(process.env))
    await shutdown.promise
    await service.close()
  } catch (error) { report(error); process.exitCode=1 }
}
