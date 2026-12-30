import {readFile} from 'node:fs/promises'
import {createPool,type Pool} from 'mysql2/promise'
import {z} from 'zod'
import {ensure,label,parse,same,type Binding,type Invocation} from './scope.js'

export const auditInput=z.strictObject({window:z.enum(['1h','24h']),incident:label})
const bucket=z.strictObject({total:z.int().nonnegative(),failed:z.int().nonnegative()})
export const auditResult=z.strictObject({status:z.enum(['pass','fail','unknown','suppressed']),multi:bucket.optional(),single:bucket.optional()})
const count=z.union([z.int().nonnegative(),z.string().regex(/^\d{1,15}$/).transform(Number)])
const row=z.strictObject({cohort:z.enum(['single','multi']),total:count,failed:count,watermark_ms:count})
const sql=`SELECT /*+ MAX_EXECUTION_TIME(1500) */ cohort, SUM(sample_count) AS total,
 SUM(failure_count) AS failed, MIN(replica_watermark_ms) AS watermark_ms
 FROM quota_billing.settlement_audit_aggregate
 WHERE project_id = ? AND incident_id = ?
 AND bucket_at >= UTC_TIMESTAMP() - INTERVAL ? HOUR AND bucket_at <= UTC_TIMESTAMP()
 GROUP BY cohort LIMIT 3`
// A dedicated, SELECT-on-view-only replica connection. Never share the app pool.
export interface AuditSource {
 binding:Binding
 incidents:ReadonlyMap<string,{synthetic:boolean}>
 execute(statement:string,parameters:(string|number)[]):Promise<[unknown,unknown]>
}
export async function settlementAudit(call:Invocation,source:AuditSource,args:z.infer<typeof auditInput>,now=Date.now){
 const {incident,window}=parse(auditInput,args)
 ensure(call.scope.classification==='restricted'&&same(call.target,source.binding))
 const allowed=source.incidents.get(incident)
 ensure(allowed&&typeof allowed.synthetic==='boolean')
 await call.guard()
 try{
 const [raw]=await source.execute(sql,[call.target.projectId,incident,window==='1h'?1:24])
 await call.guard()
 const rows=parse(z.array(row).length(2),raw)
 const measured=now()
 const read=(kind:'multi'|'single')=>{
 const r=rows.find(v=>v.cohort===kind)
 ensure(r&&r.total>0&&r.failed<=r.total&&r.watermark_ms<=measured&&measured-r.watermark_ms<=60000,'EVIDENCE_STALE')
 return {total:r.total,failed:r.failed}
 }
 const single=read('single'),multi=read('multi')
 if(!allowed.synthetic&&[single,multi].some(b=>[b.total,b.failed,b.total-b.failed].some(n=>n>0&&n<10)))return {status:'suppressed' as const}
 return parse(auditResult,{status:single.failed||multi.failed?'fail':'pass',single,multi})
 }catch{await call.guard();return {status:'unknown' as const}}
}
