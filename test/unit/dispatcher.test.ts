import { randomUUID } from 'node:crypto'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import type { Outcome, SafeJSON } from '../../src/contracts/domain.js'
import type { ClaimedBatch } from '../../src/db/index.js'
import { createDispatcher, type DispatcherDeps } from '../../src/dsh/delivery.js'
import { wakeMessage } from '../../src/dsh/sources.js'

const policy='a'.repeat(40), work='b'.repeat(40)
const route={instance:'https://git.example.invalid',projectId:'17',kind:'ops' as const,threadId:'ops'}

function fixture() {
  const batch:ClaimedBatch={id:randomUUID(),lease:{routeId:1n,sessionId:randomUUID(),bootId:'unset',epoch:2n},
    route,project:'demo',revision:work,policyRevision:policy,activeRevision:work,origin:'webhook',eventIds:[1n],
    attempts:1,delivered:false,recovery:[],classification:'private',replyBinding:null,
    envelopes:[{key:'event',installationId:'lab',instance:route.instance,projectId:route.projectId,project:'demo',
      receivedAt:'2026-01-01T00:00:00Z',event:'push',origin:'webhook',providerObject:{kind:'push',id:work},evidence:{sha:work}}]}
  const settled=Promise.withResolvers<Outcome>()
  const host={followup:vi.fn<(msg:UserMessage)=>void>(),flush:vi.fn(async()=>{}),idle:vi.fn(async()=>{}),log:vi.fn(async()=>[]),
    admit:vi.fn(),close:vi.fn(async()=>{})}
  type DB=DispatcherDeps['repositories']
  const db={claim:vi.fn<DB['claim']>().mockImplementationOnce(async bootId=>({...batch,lease:{...batch.lease,bootId}}))
    .mockResolvedValue(null),assertLease:vi.fn(async()=>{}),renew:vi.fn(async()=>{}),release:vi.fn(async()=>{}),
    history:{scoped:vi.fn()} as unknown as DB['history'],
    saveMessage:vi.fn<DB['saveMessage']>().mockImplementation(async (_,msg)=>msg),
    saveRecovery:vi.fn<DB['saveRecovery']>().mockImplementation(async (_,msg)=>msg),
    lookupWake:vi.fn<DB['lookupWake']>().mockResolvedValue('missing'),markDelivered:vi.fn(async()=>{}),
    settle:vi.fn<DB['settle']>().mockImplementation(async (_,outcome)=>{settled.resolve(outcome);return 'retryable'})}
  const roots=vi.fn(async()=>['/fixture/pinned-skills'])
  const openHost=vi.fn<NonNullable<DispatcherDeps['openHost']>>().mockResolvedValue(host)
  const decide=vi.fn<NonNullable<DispatcherDeps['decide']>>().mockResolvedValue({kind:'route',route,revision:policy})
  const dispatcher=createDispatcher({repositories:db,skillRoots:roots,openHost,decide,concurrency:1,pollMs:10})
  async function run() {
    const running=dispatcher.run()
    const timeout=AbortSignal.timeout(2000)
    try {
      return await Promise.race([settled.promise,new Promise<never>((_,reject)=>
        timeout.addEventListener('abort',()=>reject(Error('no settlement')),{once:true}))])
    } finally {await dispatcher.stop();await running}
  }
  return {batch,host,db,roots,openHost,decide,run}
}

it('persists identity and uses the work pin, but cannot deliver an unspliced wake',async()=>{
  const {host,db,roots,openHost,run}=fixture()
  expect(await run()).toBe('retryable')
  expect(roots).toHaveBeenCalledWith('demo',work)
  expect(openHost.mock.calls[0][1]).toMatchObject({skillRoots:['/fixture/pinned-skills'],allow:[]})
  expect(db.saveMessage).toHaveBeenCalledBefore(host.followup)
  expect(host.followup.mock.calls[0][0]).toMatchObject({id:(db.saveMessage.mock.calls[0][1] as {id:string}).id,
    source:{kind:'detent-webhook'}})
  expect(host.followup).toHaveBeenCalledBefore(host.flush)
  expect(db.lookupWake).toHaveBeenCalledTimes(2)
  expect(db.markDelivered).not.toHaveBeenCalled()
})

it('journals a distinct recovery for a pending wake and does not treat idle as settlement',async()=>{
  const {batch,host,db,run}=fixture()
  const original=wakeMessage(batch,null)
  batch.message=original as unknown as SafeJSON
  db.lookupWake.mockResolvedValue('pending')
  expect(await run()).toBe('retryable')
  expect(db.saveMessage).not.toHaveBeenCalled()
  expect(db.saveRecovery).toHaveBeenCalledBefore(host.followup)
  expect(host.followup).toHaveBeenCalledTimes(1)
  expect(host.followup.mock.calls[0][0]).toMatchObject({source:{kind:'detent-recovery'}})
  expect(host.followup.mock.calls[0][0].id).not.toBe(original.id)
  expect(host.admit).not.toHaveBeenCalled()
  expect(host.idle).toHaveBeenCalled()
  expect(host.flush).toHaveBeenCalledTimes(3)
})

it('does not open a model host after policy withdraws the route',async()=>{
  const {db,decide,openHost,run}=fixture()
  decide.mockResolvedValue({kind:'ignore',reason:'revision_revoked'})
  expect(await run()).toBe('needs_review')
  expect(db.saveMessage).not.toHaveBeenCalled()
  expect(openHost).not.toHaveBeenCalled()
})
