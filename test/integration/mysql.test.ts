import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'mysql2/promise'
import { describe, expect, it } from 'vitest'
import type { Envelope, SafeJSON } from '../../src/contracts/domain.js'
import { openStore, type Store } from '../../src/db/index.js'

const host=process.env.TEST_MYSQL_HOST
const revision='a'.repeat(40)
const next='b'.repeat(40)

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

function event(project='one',key='same'):Envelope & {thread:NonNullable<Envelope['thread']>} {
  const instance='https://example.invalid',projectId=project==='one'?'1':'2'
  return {key,installationId:project,instance,projectId,project,event:'merge_request',origin:'webhook',
    providerObject:{kind:'merge_request',id:'12'},receivedAt:new Date().toISOString(),evidence:{},
    thread:{instance,projectId,kind:'mr',threadId:'7'}}
}

async function queue(store:Store,input=event()) {
  const {eventId}=await store.admit(input)
  const result=await store.routeEvent(eventId,{kind:'route',route:input.thread,revision})
  expect(result.state).toBe('queued')
  return eventId
}

describe.skipIf(!host)('MySQL 8 disposable schema',()=>{
  it('preserves immutable heads, concurrent dedup, conflicting bodies and tenant boundaries',()=>isolated(async(a,b)=>{
    const activated=await Promise.all([a,b].map(s=>s.hub.cas('one',0n,{revision,descriptor:{project:'one'}})))
    expect(activated.sort()).toEqual([false,true])
    expect(await b.hub.get('two',revision)).toBeUndefined()
    await expect(a.hub.cas('one',1n,{revision,descriptor:null})).rejects.toThrow('immutable_revision')
    expect(await b.hub.active('one')).toEqual({generation:1n,revision,blocked:false})
    const input=event()
    const receipts=await Promise.all([a.admit(input),b.admit(event())])
    expect(receipts[0].eventId).toBe(receipts[1].eventId)
    expect(receipts.map(r=>r.duplicate).sort()).toEqual([false,true])
    expect((await a.admit({...input,evidence:{changed:true}})).conflict).toBe(true)
    expect((await b.admit(event('two'))).duplicate).toBe(false)
    const rows=await a.pending()
    expect(rows).toHaveLength(2)
    expect(rows[0].envelope.evidence).toEqual({})
    expect(await a.hub.cas('one',1n,null)).toBe(true)
    await a.routeEvent(rows[0].eventId,{kind:'route',route:input.thread,revision})
    expect(await b.claim(randomUUID())).toBeNull()
  }),30000)

  it('pins cutover, fences stale writers, recovers the pending inbox and processes FIFO',()=>isolated(async(a,b)=>{
    await a.hub.cas('one',0n,{revision,descriptor:{}})
    const first=await queue(a)
    const second=await queue(a,event('one','second'))
    await b.hub.cas('one',1n,{revision:next,descriptor:{}})
    const batch=(await a.claim(randomUUID()))!
    expect(batch).toMatchObject({eventIds:[first],revision:next,policyRevision:revision})
    expect(await b.claim(randomUUID())).toBeNull()
    const {lease}=batch
    const history=a.history.scoped(lease,'one')
    const writer=await history.create({id:lease.sessionId,version:4,isSeeded:false,createdAt:0})
    await expect(history.open(lease.sessionId,'write')).rejects.toThrow('already_owned')
    const message={id:randomUUID(),role:'user',content:[],source:{kind:'detent-webhook'}}
    await a.saveMessage(batch,message)
    expect(await a.lookupWake(batch)).toBe('missing')
    await expect(a.markDelivered(batch)).rejects.toThrow('missing_splice')
    const splice=(seq:number,inserted:SafeJSON[],removedCount:number)=>({
      seq,time:seq,type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted,removedCount},
    })
    await writer.append([splice(0,[message],0)])
    await writer.flush()
    await a.release(lease)
    await b.hub.cas('one',2n,{revision,descriptor:{}})
    const resumed=(await b.claim(randomUUID()))!
    expect(resumed).toMatchObject({id:batch.id,revision:next,message,eventIds:[first]})
    expect(resumed.lease.epoch).toBeGreaterThan(lease.epoch)
    await expect(a.renew(lease)).rejects.toThrow('ownership_lost')
    await expect(writer.append([splice(1,[],1)])).rejects.toThrow('ownership_lost')
    await expect(writer.close()).rejects.toThrow('ownership_lost')
    expect(await b.lookupWake(resumed)).toBe('pending')
    await b.markDelivered(resumed)
    await expect(b.settle(resumed,'done')).rejects.toThrow('unconsumed')
    const reopened=await b.history.scoped(resumed.lease,'one').open(lease.sessionId,'write')
    expect(await reopened.read()).toEqual([splice(0,[message],0)])
    await reopened.append([splice(1,[],1)])
    await reopened.flush()
    await reopened.close()
    expect(await b.lookupWake(resumed)).toBe('consumed')
    expect(await b.settle(resumed,'done')).toBe('processed')
    expect((await a.claim(randomUUID()))?.eventIds).toEqual([second])
  }),30000)

  it('holds ambiguous repairs and enforces three confirmed slots independently per project',()=>isolated(async(a,b)=>{
    await queue(a)
    await queue(b,event('two'))
    const first=(await a.claim(randomUUID()))!
    const other=(await b.claim(randomUUID()))!
    expect(first.project).not.toBe(other.project)
    expect(first.lease.sessionId).not.toBe(other.lease.sessionId)
    const input={lease:first.lease,mrIid:'7',incident:'incident',startingSha:revision}
    for(let i=1;i<=3;i++) {
      const repair={...input,startingSha:String(i).repeat(40)}
      expect(await a.repair.reserve(repair)).toBe(i)
      await expect(b.repair.reserve(input)).rejects.toThrow('review_required')
      await a.repair.complete(repair,i,String(i+1).repeat(40))
    }
    await expect(a.repair.reserve(input)).rejects.toThrow('repair_limit')
    expect(await b.repair.reserve({...input,lease:other.lease})).toBe(1)
  }),30000)
})
