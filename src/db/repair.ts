import type { Lease } from '../contracts/domain.js'
import { bounded, check, decimal, type Transaction } from './client.js'
import { fence } from './routes.js'

export interface Repair {
  lease:Lease
  batchId?:string
  mrIid:string
  incident:string
  startingSha:string
}
function sha(value:string) {
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))
  return value
}
export function repairRepository(tx:Transaction) {
  return {
    reserve:(input:Repair)=>tx(async db=>{
      const {lease,mrIid,incident,startingSha}=input
      const route=await fence(db,lease,input.batchId)
      check(route.route_kind==='mr' && route.thread_key.toString()===decimal(mrIid),'scope_mismatch')
      const key=[route.instance_id,route.project_id,mrIid,bounded(incident)]
      const rows=await db.rows(`SELECT * FROM repair_attempt WHERE instance_id=? AND project_id=? AND mr_iid=?
        AND incident_generation=? ORDER BY slot FOR UPDATE`,key)
      check(rows.every(r=>r.state==='confirmed'),'review_required')
      check(rows.length<3,'repair_limit')
      check(!rows.some(r=>r.starting_sha===startingSha),'already_reserved')
      const slot=rows.length+1
      await db.run(`INSERT INTO repair_attempt(instance_id,project_id,mr_iid,incident_generation,slot,route_id,epoch,
        starting_sha,state,reserved_at) VALUES(?,?,?,?,?,?,?,?,'in_flight',UTC_TIMESTAMP(6))`,
        [...key,slot,lease.routeId,lease.epoch,sha(startingSha)])
      return slot
    }),
    complete:(input:Repair,slot:number,resultingSha:string|null)=>tx(async db=>{
      const {lease,mrIid,incident,startingSha}=input
      const route=await fence(db,lease,input.batchId)
      check(route.route_kind==='mr' && route.thread_key.toString()===decimal(mrIid),'scope_mismatch')
      check(Number.isInteger(slot) && slot>=1 && slot<=3,'repair_limit')
      check(await db.run(`UPDATE repair_attempt SET state=?,resulting_sha=? WHERE instance_id=? AND project_id=? AND mr_iid=?
        AND incident_generation=? AND slot=? AND route_id=? AND epoch=? AND starting_sha=? AND state='in_flight'`,
        [resultingSha?'confirmed':'needs_review',resultingSha===null?null:sha(resultingSha),route.instance_id,route.project_id,
        decimal(mrIid),incident,slot,lease.routeId,lease.epoch,startingSha]),'review_required')
    })
  }
}
