import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { envelopeSchema, shaSchema, type Envelope, type Outcome, type SafeJSON, type ThreadKey, type WakeDecision } from '../contracts/domain.js'
import type { ClaimedBatch, Store } from '../db/index.js'
import { inboxProjection } from '../db/delivery.js'
import type { Mode, ModelConfig } from '../config.js'
import { createDshHost, type DshHost, type HostDeps } from './compose.js'
import { bindHistory } from './mysql-persistence.js'
import { restoreMessage, wakeMessage } from './sources.js'
import type { ToolDeps } from '../tools/index.js'

type Repositories = Pick<Store,'claim'|'renew'|'assertLease'|'release'|'history'|'saveMessage'|
  'saveRecovery'|'lookupWake'|'markDelivered'|'settle'> & Partial<Pick<Store,'leaseSeconds'>>

export interface DispatcherDeps {
  repositories: Repositories
  skillRoots(project:string, revision:string): Promise<readonly string[]>
  modelConfig?: ModelConfig
  mode?: Mode
  openHost?(batch:ClaimedBatch, deps:HostDeps): Promise<DshHost>
  hostTools?(batch:ClaimedBatch, signal:AbortSignal): { allow:readonly string[]; tools?:ToolDeps }
  decide?(envelope:Envelope): Promise<WakeDecision>
  concurrency?: number
  pollMs?: number
  renewMs?: number
  turnTimeoutMs?: number
  drainMs?: number
}

const sameRoute = (a:ThreadKey,b:ThreadKey) => a.instance===b.instance && a.projectId===b.projectId &&
  a.kind===b.kind && a.threadId===b.threadId

// Never put raw payloads, arbitrary evidence, credentials or error text in the wake.
function references(batch:ClaimedBatch) {
  const {envelopes,route,eventIds,origin} = batch
  if (!envelopes.length || envelopes.length>8 || envelopes.length!==eventIds.length ||
      eventIds.some((id,i)=>id<=0n || (i>0 && id<=eventIds[i-1])) ||
      (envelopes.length>1 && !['webhook','ci','monitor'].includes(origin))) throw Error('NOT_BOUND')
  return envelopes.map(input=>{
    const parsed = envelopeSchema.safeParse(input)
    if (!parsed.success) throw Error('NOT_BOUND')
    const e = parsed.data
    if (e.origin!==origin || e.project!==batch.project || e.installationId!==envelopes[0].installationId ||
        e.instance!==route.instance || e.projectId!==route.projectId ||
        (e.thread && !sameRoute(e.thread,route))) throw Error('NOT_BOUND')
    const {event,providerObject,evidence} = e
    const sha = shaSchema.safeParse(evidence && typeof evidence==='object' && !Array.isArray(evidence) && evidence.sha)
    return {event,providerObject,...(e.status && {status:e.status}),...(e.action && {action:e.action}),
      ...(sha.success && {sha:sha.data})}
  })
}

// A claim can be returned to the queue on interruption, and a turn can end
// without ever entering its first step. Only count the bound turn's result.
function receipt(events:readonly SessionEvent[], message:UserMessage) {
  const inbox = inboxProjection(message.id)
  let turn:number|undefined
  let claimed=false, entered=false, failed=false
  let outcome:Outcome|undefined
  for (const event of events) {
    if (event.type==='agent/inbox/spliced') {
      const before=inbox.state()
      inbox.apply(event as unknown as SafeJSON)
      if (before==='pending' && inbox.state()==='consumed') claimed=true
      if (inbox.state()==='pending') outcome=undefined
    } else if (event.type==='turn/start') {
      turn=event.data.turn
      claimed=entered=failed=false
    } else if (event.type==='user/message' && event.data.id===message.id && claimed) {
      entered=true
    } else if (event.type==='tool/result' && entered && event.data.turn===turn) {
      if (event.data.error?.code==='EFFECT_UNKNOWN') return {outcome:'needs_review' as const,pending:[]}
      if (event.data.message.isError) failed=true
    } else if (event.type==='turn/end' && turn!==undefined && event.data.turn===turn) {
      const reason=event.data.reason.kind
      if (claimed && reason==='blocked') outcome='blocked'
      if (entered && reason==='completed') outcome=failed?'blocked':'done'
      turn=undefined
      claimed=entered=false
    }
  }
  return {outcome,pending:inbox.pending()}
}

async function dispatch(deps:DispatcherDeps,b:ClaimedBatch,signal:AbortSignal,check:()=>Promise<void>,
                        attach:(host:DshHost)=>void):Promise<Outcome> {
  const db=deps.repositories
  const evidence=references(b)
  // A changed machine policy needs fresh authorization for this same route.
  // The work pin remains immutable even if a retry sees a newer policy.
  for (const e of b.envelopes) {
    if (!['push','pipeline','monitor'].includes(e.event) || !['webhook','ci','monitor'].includes(e.origin)) continue
    if (deps.decide) {
      const decision=await deps.decide(e)
      if (decision.kind!=='route' || !sameRoute(decision.route,b.route)) return 'needs_review'
    } else if (b.activeRevision!==undefined && b.activeRevision!==b.policyRevision) return 'needs_review'
  }
  await check()
  const saved=b.message ?? await db.saveMessage(b,wakeMessage(b,evidence) as unknown as SafeJSON)
  const original=restoreMessage(b,saved)
  const recovery=b.recovery.map(entry=>restoreMessage(b,entry,true))
  const latest=recovery.at(-1)
  const skillRoots=await deps.skillRoots(b.project,b.revision)
  await check()
  const scopedTools=deps.hostTools?.(b,signal)
  const hostDeps:HostDeps={
    signal,skillRoots,modelConfig:deps.modelConfig,
    ...(deps.mode !== undefined ? {mode:deps.mode} : {}),
    history:bindHistory(db.history.scoped(b.lease,b.project,b.id),b.lease.sessionId),
    allow:scopedTools?.allow ?? [],
    ...(scopedTools?.tools ? {tools:scopedTools.tools} : {}),
  }
  const host=await (deps.openHost ? deps.openHost(b,hostDeps) : createDshHost(hostDeps))
  attach(host)
  signal.throwIfAborted()
  // Cold open may itself have durably repaired an interrupted claim.
  if (b.message) await host.flush()
  const state=await db.lookupWake(b,original.id)
  if (state==='canceled' || (state==='missing' && (b.delivered || latest))) return 'needs_review'
  let target=latest ?? original
  const prior=receipt(await host.log(),target)
  const known=new Set([original,...recovery].map(m=>String(m.id)))
  if (prior.pending.some(id=>!known.has(id)) || prior.outcome==='needs_review') return 'needs_review'
  const lastState=latest ? await db.lookupWake(b,latest.id) : state
  if (lastState==='canceled') return 'needs_review'
  const complete=state==='consumed' && lastState==='consumed' && prior.outcome && !prior.pending.length
  if (!complete) {
    // Reuse an already journaled but missing recovery verbatim. A pending
    // message needs a separate wake to restart the driver on cold resume.
    if (lastState!=='missing') {
      if (recovery.length>=5) return 'needs_review'
      signal.throwIfAborted()
      const entry=await db.saveRecovery(b,wakeMessage(b,null,true) as unknown as SafeJSON)
      target=restoreMessage(b,entry,true)
    }
    await check()
    // Ordinary human input also uses next-turn. A batch contains no evidence
    // of same-owner clarification of an already active task.
    host.followup(target)
  }
  await host.flush()
  await check()
  const splice=await db.lookupWake(b,target.id)
  if (splice==='missing') return 'retryable'
  if (splice==='canceled') return 'needs_review'
  await db.markDelivered(b)
  await check()
  // No prior grants survive operator replay or recovery.
  if (!complete && !b.replayed && state==='missing' && b.origin!=='recovery') host.admit()
  await host.idle()
  signal.throwIfAborted()
  await host.flush()
  const final=receipt(await host.log(),target)
  if (final.outcome==='needs_review') return 'needs_review'
  if (final.pending.length || !final.outcome || await db.lookupWake(b,original.id)!=='consumed' ||
      (target!==original && await db.lookupWake(b,target.id)!=='consumed')) return 'retryable'
  return final.outcome
}

function untilAbort<T>(work:Promise<T>,signal:AbortSignal):Promise<T> {
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(Error('CANCELLED'))
    signal.addEventListener('abort',stop,{once:true})
    if (signal.aborted) stop()
    work.then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop))
  })
}

function errorCode(error:unknown) {
  return error && typeof error==='object' && 'code' in error ? error.code : undefined
}

async function attempt(deps:DispatcherDeps,b:ClaimedBatch,shutdown:AbortSignal,renewMs:number,leaseMs:number) {
  const db=deps.repositories
  const cancel=new AbortController()
  const signal=AbortSignal.any([cancel.signal,shutdown])
  const lost=()=>cancel.abort()
  const timeout=setTimeout(lost,deps.turnTimeoutMs ?? 300_000)
  let deadline=setTimeout(lost,leaseMs)
  let renewal:NodeJS.Timeout
  let finished=false
  async function renew() {
    const start=performance.now()
    try {
      await db.renew(b.lease,b.id)
      if (finished || signal.aborted) return
      clearTimeout(deadline)
      const remaining=leaseMs-(performance.now()-start)
      if (remaining<=0) return lost()
      deadline=setTimeout(lost,remaining)
      renewal=setTimeout(renew,renewMs)
    } catch { lost() }
  }
  renewal=setTimeout(renew,renewMs)
  async function check() {
    signal.throwIfAborted()
    try { await db.assertLease(b.lease,b.id) }
    catch { lost() }
    signal.throwIfAborted()
  }
  let host:DshHost|undefined
  function attach(opened:DshHost) {
    if (signal.aborted) void opened.close().catch(()=>{})
    else host=opened
  }
  try {
    let outcome:Outcome
    try {
      outcome=await untilAbort(dispatch(deps,b,signal,check,attach),signal)
    } catch (error) {
      const code=errorCode(error)
      if (code==='ownership_lost' || code==='LEASE_LOST' || code==='commit_unknown') lost()
      outcome=code==='EFFECT_UNKNOWN' || code==='review_required' ? 'needs_review':'retryable'
    }
    if (host) {
      // Dispose before relinquishing the route. Never publish success after
      // a failed close or retry an uncertain settlement in this epoch.
      try { await untilAbort(host.close(),signal) }
      catch { if (outcome!=='needs_review') outcome='retryable' }
    }
    if (signal.aborted) return
    await untilAbort(check(),signal)
    await untilAbort(db.settle(b,outcome),signal)
  } catch {
    // A lost lease or uncertain COMMIT is reclaimed from the durable head.
  } finally {
    finished=true
    clearTimeout(timeout)
    clearTimeout(deadline)
    clearTimeout(renewal)
    lost()
  }
}

export function createDispatcher(deps:DispatcherDeps) {
  const db=deps.repositories
  const bootId=randomUUID()
  const stopping=new AbortController()
  const shutdown=new AbortController()
  const concurrency=deps.concurrency ?? 2
  const pollMs=deps.pollMs ?? 250
  const leaseMs=(db.leaseSeconds ?? 30)*1000
  const renewMs=deps.renewMs ?? Math.min(8000,Math.floor(leaseMs/3))
  const drainMs=deps.drainMs ?? 5000
  if (![concurrency,pollMs,renewMs,leaseMs,deps.turnTimeoutMs ?? 300_000].every(
      n=>Number.isSafeInteger(n) && n>0 && n<=2_147_483_647) || renewMs>=leaseMs || concurrency>32 ||
      !Number.isSafeInteger(drainMs) || drainMs<0 || drainMs>2_147_483_647) throw Error('CONFIG_INVALID')
  let running:Promise<void>|undefined
  let stopped:Promise<void>|undefined

  async function worker() {
    let delay=pollMs
    while (!stopping.signal.aborted) {
      try {
        const batch=await untilAbort(db.claim(bootId),shutdown.signal)
        if (batch && batch.lease.bootId===bootId) {
          if (stopping.signal.aborted) {
            await untilAbort(db.release(batch.lease,batch.id),shutdown.signal)
            return
          }
          delay=pollMs
          await attempt(deps,batch,shutdown.signal,renewMs,leaseMs)
          continue
        }
      } catch {
        // Back off on unavailable storage. Never log raw adapter errors.
      }
      if (stopping.signal.aborted) return
      await sleep(delay,undefined,{signal:stopping.signal}).catch(()=>{})
      delay=Math.min(delay*2,Math.max(2000,pollMs))
    }
  }
  async function drain() {
    stopping.abort()
    const timer=setTimeout(()=>shutdown.abort(),drainMs)
    try { await running }
    finally { clearTimeout(timer); shutdown.abort() }
  }
  return {
    run():Promise<void> {
      return running ??= Promise.all(Array.from({length:concurrency},worker)).then(()=>{})
    },
    stop():Promise<void> { return stopped ??= drain() },
  }
}
