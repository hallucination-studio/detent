import { randomUUID } from 'node:crypto'
import type { Envelope, Lease, SafeJSON, WakeBatch } from '../contracts/domain.js'
import { bounded, check, decode, type Row, type Sql, type Transaction } from './client.js'
import { head } from './hub.js'

export interface ClaimedBatch extends WakeBatch {
  policyRevision:string
  attempts:number
  delivered:boolean
  recovery:SafeJSON[]
  envelopes:Envelope[]
  classification:string
  replyBinding:SafeJSON
  replayed?:boolean
  activeRevision?:string|null
}
export async function fence(db:Sql,lease:Lease,batchId?:string) {
  const [row]=await db.rows(`SELECT *,BIN_TO_UUID(active_batch) AS batch FROM thread_route
    WHERE id=? AND session_id=UUID_TO_BIN(?) AND owner_boot_id=? AND epoch=? FOR UPDATE`,
    [lease.routeId,lease.sessionId,lease.bootId,lease.epoch])
  check(row && (batchId===undefined || row.batch===batchId),'ownership_lost')
  // A statement timestamp taken before waiting on a lock may be stale.
  const [live]=await db.rows('SELECT id FROM thread_route WHERE id=? AND lease_until>UTC_TIMESTAMP(6)',[lease.routeId])
  check(live,'ownership_lost')
  return row
}
export async function releaseLocked(db:Sql,id:bigint) {
  await db.run(`UPDATE thread_route SET owner_boot_id=NULL,lease_until=NULL,
    ready_at=(SELECT available_at FROM wake_delivery WHERE route_id=? AND state IN ('queued','claimed','delivered')
    ORDER BY event_id LIMIT 1) WHERE id=?`,[id,id])
}
export async function finish(db:Sql,id:bigint,batch:string,state:'processed'|'dead'|'needs_review',outcome:string) {
  await db.run(`UPDATE wake_delivery d JOIN ingress_event e ON d.event_id=e.id
    SET d.state=?,d.outcome=?,e.state=?,e.reason=? WHERE d.route_id=? AND d.batch_id=UUID_TO_BIN(?)`,
    [state,outcome,state,state==='processed'?null:state==='dead'?'retry_exhausted':'review_required',id,batch])
  await db.run('UPDATE thread_route SET active_batch=NULL WHERE id=?',[id])
  await releaseLocked(db,id)
}
export function prefix(rows:Row[]) {
  const first=rows[0]
  if(!first) return []
  const group=[first]
  for(const row of rows.slice(1,8)) {
    if(!first.coalesce_key || row.batch || !first.coalesce_key.equals(row.coalesce_key) || !row.due) break
    group.push(row)
  }
  return group
}
export function routes(tx:Transaction,hubFor:(project:string)=>string,leaseSeconds:number) {
  check(Number.isSafeInteger(leaseSeconds)&&leaseSeconds>=1&&leaseSeconds<=300)
  return {
    leaseSeconds,
    claim(bootId:string):Promise<ClaimedBatch|null> {
      bounded(bootId)
      return tx(async db=>{
        const [route]=await db.rows(`SELECT *,BIN_TO_UUID(session_id) AS sid,BIN_TO_UUID(active_batch) AS batch
          FROM thread_route FORCE INDEX(ready) WHERE ready_at<=UTC_TIMESTAMP(6)
          AND (lease_until IS NULL OR lease_until<=UTC_TIMESTAMP(6))
          ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`)
        if(!route) return null
        const id=BigInt(route.id)
        const rows=await db.rows(`SELECT d.*,BIN_TO_UUID(d.batch_id) AS batch,e.payload,e.origin,e.policy_sha,e.reason,
          d.available_at<=UTC_TIMESTAMP(6) AS due FROM wake_delivery d JOIN ingress_event e ON e.id=d.event_id
          WHERE route_id=? AND d.state IN ('queued','claimed','delivered') ORDER BY event_id LIMIT 8 FOR UPDATE`,[id])
        const first=rows[0]
        if(!first?.due) { await releaseLocked(db,id); return null }
        check(first.batch===route.batch,'invalid_head')
        const group=route.batch?rows.filter(r=>r.batch===route.batch):prefix(rows)
        if(first.mutation_key || first.attempts>=5) {
          await finish(db,id,route.batch,first.mutation_key?'needs_review':'dead',first.mutation_key?'needs_review':'retryable')
          return null
        }
        const project=String(route.project_key)
        const active=await head(db,hubFor(project),project)
        if(active.blocked && ['webhook','ci','monitor'].includes(first.origin)) {
          await db.run('UPDATE thread_route SET ready_at=UTC_TIMESTAMP(6)+INTERVAL 30 SECOND WHERE id=?',[id])
          return null
        }
        const revision=first.admission_sha??active.revision??first.policy_sha
        const batch=route.batch??randomUUID()
        const eventIds=group.map(row=>BigInt(row.event_id))
        await db.run(`UPDATE wake_delivery SET batch_id=UUID_TO_BIN(?),admission_sha=?,attempts=attempts+1,
          state=IF(state='delivered','delivered','claimed') WHERE route_id=? AND event_id IN (${eventIds.map(()=>'?')})`,
          [batch,revision,id,...eventIds])
        await db.run(`UPDATE thread_route SET epoch=epoch+1,owner_boot_id=?,active_batch=UUID_TO_BIN(?),
          lease_until=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)),ready_at=lease_until WHERE id=?`,[bootId,batch,leaseSeconds,id])
        return {
          id:batch,lease:{bootId,routeId:id,sessionId:route.sid,epoch:BigInt(route.epoch)+1n},
          route:{instance:route.instance_id,projectId:route.project_id,kind:route.route_kind,threadId:route.thread_key.toString()},
          project,revision,policyRevision:first.policy_sha,origin:first.origin,eventIds,
          activeRevision:active.revision,replayed:first.reason==='operator_replay',
          attempts:Number(first.attempts)+1,delivered:first.state==='delivered',
          ...(first.serialized_message?{message:decode(first.serialized_message)}:{}),
          envelopes:group.map(r=>decode(r.payload) as unknown as Envelope),
          recovery:first.recovery?decode(first.recovery) as SafeJSON[]:[],
          classification:route.classification,replyBinding:route.reply_binding?decode(route.reply_binding):null
        }
      })
    },
    assertLease:(lease:Lease,batchId?:string)=>tx(async db=>{ await fence(db,lease,batchId) }),
    renew:(lease:Lease,batchId?:string)=>tx(async db=>{
      await fence(db,lease,batchId)
      check(await db.run(`UPDATE thread_route SET lease_until=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)),ready_at=lease_until
        WHERE id=? AND lease_until>UTC_TIMESTAMP(6)`,[leaseSeconds,lease.routeId]),'ownership_lost')
    }),
    release:(lease:Lease,batchId?:string)=>tx(async db=>{
      await fence(db,lease,batchId)
      await releaseLocked(db,lease.routeId)
    })
  }
}
