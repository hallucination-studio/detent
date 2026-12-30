import type { Outcome, SafeJSON, WakeBatch } from '../contracts/domain.js'
import { bounded, check, decode, digest, encode, type Sql, type Transaction } from './client.js'
import { object } from './history.js'
import { fence, finish, releaseLocked } from './routes.js'

async function journal(db:Sql,b:WakeBatch) {
  const route=await fence(db,b.lease,b.id)
  check(b.id && route.project_key===b.project,'scope_mismatch')
  const [row]=await db.rows(`SELECT * FROM wake_delivery WHERE route_id=? AND batch_id=UUID_TO_BIN(?)
    ORDER BY event_id LIMIT 1 FOR UPDATE`,[b.lease.routeId,b.id])
  check(row && row.admission_sha===b.revision,'invalid_batch')
  return row
}
function messageId(message:SafeJSON) {
  const m=object(message)
  check(typeof m.id==='string' && m.role==='user' && Array.isArray(m.content) && m.source,'invalid_message')
  return bounded(m.id,191)
}
export function inboxProjection(id:string) {
  const queues=new Map<string,string[]>()
  let state:'missing'|'pending'|'consumed'|'canceled'='missing'
  return {
    apply(event:SafeJSON) {
      const e=object(event)
      if(e.type!=='agent/inbox/spliced') return
      const d=object(e.data)
      check(typeof d.target==='string' && Array.isArray(d.inserted),'invalid_splice')
      const queue=queues.get(d.target)??[]
      const start=d.start, count=d.removedCount??0
      check(typeof start==='number' && Number.isInteger(start) && start>=0 && start<=queue.length &&
        typeof count==='number' && Number.isInteger(count) && count>=0 && start+count<=queue.length,'invalid_splice')
      const inserted=d.inserted.map(messageId)
      const removed=queue.splice(start,count,...inserted)
      if(removed.includes(id)) state=d.outcome==='canceled'?'canceled':'consumed'
      if(inserted.includes(id)) state='pending'
      queues.set(d.target,queue)
    },
    state:()=>state
  }
}
export function delivery(tx:Transaction) {
  async function lookupWake(b:WakeBatch,id?:string) {
    const {messageId,until}=await tx(async db=>{
      const row=await journal(db,b)
      const [session]=await db.rows('SELECT next_seq FROM dsh_session WHERE session_id=UUID_TO_BIN(?)',[b.lease.sessionId])
      return {messageId:id??row.message_id,until:Number(session?.next_seq??0)}
    })
    if(!messageId) return 'missing' as const
    const projection=inboxProjection(messageId)
    let offset=0
    while(offset<until) {
      const page=await tx(db=>db.rows(`SELECT seq,payload FROM dsh_event WHERE session_id=UUID_TO_BIN(?) AND seq>=?
        AND seq<? AND payload->>'$.type'='agent/inbox/spliced' ORDER BY seq LIMIT 128`,[b.lease.sessionId,offset,until]))
      for(const row of page) {
        projection.apply(decode(row.payload))
        offset=Number(row.seq)+1
      }
      if(page.length<128) break
    }
    return projection.state()
  }
  return {
    lookupWake,
    async saveMessage(b:WakeBatch,message:SafeJSON) {
      const body=encode(message),id=messageId(message)
      return tx(async db=>{
        const row=await journal(db,b)
        if(row.serialized_message) check(encode(decode(row.serialized_message))===body,'message_conflict')
        else await db.run('UPDATE wake_delivery SET message_id=?,serialized_message=? WHERE event_id=?',[id,body,row.event_id])
        return decode(body)
      })
    },
    async saveRecovery(b:WakeBatch,message:SafeJSON) {
      const body=encode(message,65536),id=messageId(message)
      check(await lookupWake(b)!=='missing','missing_splice')
      return tx(async db=>{
        const row=await journal(db,b)
        check(!row.mutation_key && row.message_id!==id,'review_required')
        const list=row.recovery?decode(row.recovery) as SafeJSON[]:[]
        const prior=list.find(m=>messageId(m)===id)
        if(prior) { check(encode(prior)===body,'message_conflict');return prior }
        check(list.length<5,'recovery_limit')
        const saved=decode(body)
        await db.run('UPDATE wake_delivery SET recovery=? WHERE event_id=?',[encode([...list,saved]),row.event_id])
        return saved
      })
    },
    async markDelivered(b:WakeBatch) {
      check(await lookupWake(b)!=='missing','missing_splice')
      await tx(async db=>{
        const row=await journal(db,b)
        check(row.message_id,'missing_message')
        await db.run("UPDATE wake_delivery SET state='delivered' WHERE batch_id=UUID_TO_BIN(?)",[b.id])
      })
    },
    beginMutation:(b:WakeBatch,key:string)=>tx(async db=>{
      const row=await journal(db,b)
      check(row.state==='delivered' && !row.mutation_key,'review_required')
      await db.run('UPDATE wake_delivery SET mutation_key=? WHERE event_id=?',[digest(bounded(key,1024)),row.event_id])
    }),
    confirmMutation:(b:WakeBatch,key:string)=>tx(async db=>{
      const row=await journal(db,b)
      check(row.mutation_key && digest(key).equals(row.mutation_key),'review_required')
      await db.run('UPDATE wake_delivery SET mutation_key=NULL WHERE event_id=?',[row.event_id])
    }),
    async settle(b:WakeBatch,outcome:Outcome) {
      check(['done','blocked','retryable','needs_review'].includes(outcome),'invalid_outcome')
      if(outcome==='done'||outcome==='blocked') check(await lookupWake(b)==='consumed','unconsumed')
      return tx(async db=>{
        const row=await journal(db,b)
        const id=b.lease.routeId
        if(row.mutation_key || outcome==='needs_review') {
          await finish(db,id,b.id,'needs_review','needs_review')
          return 'needs_review'
        }
        if(outcome==='retryable' && row.attempts<5) {
          await db.run(`UPDATE wake_delivery SET outcome='retryable',
            available_at=TIMESTAMPADD(SECOND,POW(2,attempts)+FLOOR(RAND()*3),UTC_TIMESTAMP(6))
            WHERE batch_id=UUID_TO_BIN(?)`,[b.id])
          await releaseLocked(db,id)
          return 'retryable'
        }
        check(outcome==='retryable'||row.state==='delivered','not_delivered')
        const state=outcome==='retryable'?'dead':'processed'
        await finish(db,id,b.id,state,outcome)
        return state
      })
    },
    // Only the authenticated operator port may call this. Preserve message and
    // batch identity so history reconciliation still precedes any new input.
    replay:(routeId:bigint,batchId:string)=>tx(async db=>{
      const [route]=await db.rows('SELECT id FROM thread_route WHERE id=? AND active_batch IS NULL AND owner_boot_id IS NULL FOR UPDATE',[routeId])
      check(route,'route_busy')
      check(await db.run(`UPDATE wake_delivery d JOIN ingress_event e ON e.id=d.event_id SET d.state='claimed',
        d.attempts=0,d.available_at=UTC_TIMESTAMP(6),e.origin='recovery',e.state='queued',e.reason=NULL
        WHERE d.route_id=? AND d.batch_id=UUID_TO_BIN(?) AND d.state='dead' AND d.mutation_key IS NULL`,[routeId,batchId]),'not_replayable')
      await db.run('UPDATE thread_route SET active_batch=UUID_TO_BIN(?),ready_at=UTC_TIMESTAMP(6) WHERE id=?',[batchId,routeId])
    })
  }
}
