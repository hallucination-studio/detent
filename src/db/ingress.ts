import { randomUUID } from 'node:crypto'
import type { Envelope, SafeJSON, WakeDecision } from '../contracts/domain.js'
import { bounded, check, decimal, decode, digest, encode, type Transaction } from './client.js'

export interface RoutingOptions {
  replyBinding?: SafeJSON
  classification?: string
  coalesce?: boolean
  policyRevision?: string
}
export function fingerprint(envelope:Envelope) {
  const {receivedAt:_, ...identity}=envelope
  return digest(encode(identity))
}
export function ingress(tx:Transaction) {
  return {
    async admit(envelope:Envelope, bodyDigest?:string) {
      const payload=encode(envelope,262144)
      const key=[bounded(envelope.installationId),decimal(envelope.projectId),digest(bounded(envelope.key,2048))]
      if(bodyDigest!==undefined) check(/^[a-f0-9]{64}$/.test(bodyDigest))
      const hash=bodyDigest ? Buffer.from(bodyDigest,'hex') : fingerprint(envelope)
      const values=[...key,bounded(envelope.instance,191),bounded(envelope.project,191),hash,envelope.event,envelope.origin,
        envelope.actorId===undefined?null:decimal(envelope.actorId),payload]
      return tx(async db=>{
        const count=await db.run(`INSERT INTO ingress_event
          (installation_id,project_id,dedup_key,instance_id,project_key,body_digest,kind,origin,actor_id,payload,received_at,available_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE id=id`,values)
        const [row]=await db.rows('SELECT id,body_digest,state,payload FROM ingress_event WHERE installation_id=? AND project_id=? AND dedup_key=? FOR UPDATE',key)
        check(row,'missing_event')
        const conflict=!hash.equals(row.body_digest) || (count===0 && bodyDigest!==undefined &&
          !fingerprint(decode(row.payload) as unknown as Envelope).equals(fingerprint(envelope)))
        if(conflict) await db.run('UPDATE ingress_event SET conflicted=TRUE WHERE id=?',[row.id])
        return {eventId:BigInt(row.id),duplicate:count===0,conflict,state:String(row.state)}
      })
    },
    pending(limit=32) {
      check(Number.isInteger(limit)&&limit>0&&limit<=128)
      return tx(async db=>(await db.rows(`SELECT id,payload,attempts FROM ingress_event
        WHERE state='pending' AND available_at<=UTC_TIMESTAMP(6) ORDER BY available_at,id LIMIT ${limit}`))
        .map(r=>({eventId:BigInt(r.id),envelope:decode(r.payload) as unknown as Envelope,attempts:Number(r.attempts)})))
    },
    defer(eventId:bigint,attempt:number) {
      return tx(async db=> (await db.run(`UPDATE ingress_event SET state=IF(attempts>=4,'dead','pending'),
        reason='routing_failed',available_at=TIMESTAMPADD(SECOND,POW(2,attempts),UTC_TIMESTAMP(6)),attempts=attempts+1
        WHERE id=? AND state='pending' AND attempts=?`,[eventId,attempt]))===1)
    },
    routeEvent(eventId:bigint,decision:WakeDecision,options:RoutingOptions={}) {
      return tx(async db=>{
        const [event]=await db.rows('SELECT * FROM ingress_event WHERE id=? FOR UPDATE',[eventId])
        check(event,'not_found')
        if(event.state!=='pending') return {state:String(event.state),changed:false}
        if(decision.kind==='ignore') {
          const reason=/^[a-z0-9_-]{1,64}$/.test(decision.reason)?decision.reason:'policy_ignore'
          await db.run("UPDATE ingress_event SET state='ignored',reason=?,policy_sha=? WHERE id=?",[reason,options.policyRevision??null,eventId])
          return {state:'ignored',changed:true}
        }
        const r=decision.route
        check(r.instance===event.instance_id && r.projectId===event.project_id,'scope_mismatch')
        const env=decode(event.payload) as unknown as Envelope
        if(env.thread) check(encode(env.thread)===encode(r),'scope_mismatch')
        const [older]=await db.rows("SELECT id FROM ingress_event WHERE instance_id=? AND project_id=? AND state='pending' AND id<? LIMIT 1",[r.instance,r.projectId,eventId])
        if(older) return {state:'pending',changed:false}
        const key=[r.instance,r.projectId,r.kind,Buffer.from(bounded(r.threadId,191))]
        const binding=encode(options.replyBinding??null,4096)
        const classification=bounded(options.classification??'private',64)
        await db.run(`INSERT INTO thread_route (instance_id,project_id,route_kind,thread_key,session_id,project_key,reply_binding,classification)
          VALUES(?,?,?,?,UUID_TO_BIN(?),?,?,?) ON DUPLICATE KEY UPDATE id=id`,[...key,randomUUID(),event.project_key,binding,classification])
        const [route]=await db.rows('SELECT * FROM thread_route WHERE instance_id=? AND project_id=? AND route_kind=? AND thread_key=? FOR UPDATE',key)
        check(route && route.project_key===event.project_key && route.classification===classification &&
          (options.replyBinding===undefined || encode(decode(route.reply_binding))===binding),'scope_mismatch')
        const coalesce=options.coalesce && ['webhook','ci','monitor'].includes(event.origin)
          ? digest(encode([event.installation_id,event.kind,event.origin,env.providerObject,decision.revision])):null
        await db.run('INSERT INTO wake_delivery(route_id,event_id,available_at,coalesce_key) VALUES(?,?,UTC_TIMESTAMP(6),?)',[route.id,eventId,coalesce])
        await db.run('UPDATE thread_route SET ready_at=COALESCE(ready_at,UTC_TIMESTAMP(6)) WHERE id=?',[route.id])
        await db.run("UPDATE ingress_event SET state='queued',reason=NULL,policy_sha=? WHERE id=?",[bounded(decision.revision),eventId])
        return {state:'queued',changed:true,routeId:BigInt(route.id)}
      })
    },
    inspect(eventId?:bigint) {
      return tx(async db=>(await db.rows(`SELECT e.id,e.state,e.kind,e.reason,e.conflicted,e.policy_sha,d.route_id,d.state AS delivery,
        d.admission_sha,d.attempts,d.outcome,BIN_TO_UUID(d.batch_id) AS batch_id FROM ingress_event e
        LEFT JOIN wake_delivery d ON d.event_id=e.id ${eventId===undefined?'':'WHERE e.id=?'} ORDER BY e.id DESC LIMIT 100`,
        eventId===undefined?[]:[eventId])).map(row=>({...row})))
    }
  }
}
