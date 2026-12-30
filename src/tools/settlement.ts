import {readFile} from 'node:fs/promises'
import {createPool,type Pool} from 'mysql2/promise'
import {z} from 'zod'
import {check} from '../contracts/errors.js'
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

const auditIncidentsSchema=z.record(label,z.strictObject({synthetic:z.boolean()}))

export type EnvAuditLookup=((binding:Binding)=>AuditSource|undefined)&{close():Promise<void>}

/** Build a dedicated read-only MySQL AuditSource lookup from env vars when configured. */
export async function createEnvAuditSource(
 env:NodeJS.ProcessEnv,
 mode:'dev'|'production',
 enrollments:readonly Binding[],
):Promise<EnvAuditLookup|undefined>{
 const user=(env.DETENT_AUDIT_MYSQL_USER??(mode==='dev'?env.E2E_QUOTA_AUDIT_USER:undefined))?.trim()
 if(!user)return undefined
 const host=(env.DETENT_AUDIT_MYSQL_HOST??env.DETENT_MYSQL_HOST??'127.0.0.1').trim()
 const portRaw=env.DETENT_AUDIT_MYSQL_PORT??env.DETENT_MYSQL_PORT??'3306'
 const port=parse(z.coerce.number().int().min(1).max(65535),portRaw)
 const database=(env.DETENT_AUDIT_MYSQL_DATABASE??'quota_billing').trim()
 const passwordFile=env.DETENT_AUDIT_MYSQL_PASSWORD_FILE?.trim()
 const caFile=env.DETENT_AUDIT_MYSQL_CA_FILE?.trim()
 const local=['127.0.0.1','::1','localhost'].includes(host)
 check(local||(mode==='production'&&Boolean(caFile)),'CONFIG_INVALID')
 check(Boolean(passwordFile)||mode==='dev','CONFIG_INVALID')
 const password=passwordFile
  ?(await readFile(passwordFile,'utf8')).replace(/\r?\n$/,'')
  :(mode==='dev'?(env.DETENT_AUDIT_MYSQL_PASSWORD??env.E2E_QUOTA_AUDIT_PASSWORD):undefined)
 check(!passwordFile||(password&&!/[\r\n\0]/.test(password)),'CONFIG_INVALID')
 const ssl=caFile?{ca:await readFile(caFile,'utf8'),rejectUnauthorized:true,verifyIdentity:true}:undefined

 const incidents=new Map<string,{synthetic:boolean}>()
 const rawIncidents=env.DETENT_AUDIT_INCIDENTS?.trim()
 if(rawIncidents){
  const parsed=parse(auditIncidentsSchema,JSON.parse(rawIncidents))
  for(const [id,meta] of Object.entries(parsed))incidents.set(id,meta)
 }
 if(mode==='dev'&&env.DETENT_E2E_QUOTA?.trim()){
  const quota=parse(z.object({incident:label}),JSON.parse(env.DETENT_E2E_QUOTA))
  if(!incidents.has(quota.incident))incidents.set(quota.incident,{synthetic:true})
 }

 const pool:Pool=createPool({host,port,user,password,database,ssl,connectionLimit:2,connectTimeout:5000})
 const byProject=new Map<string,AuditSource>()
 for(const enrollment of enrollments){
  const binding:Binding={instance:enrollment.instance,project:enrollment.project,projectId:enrollment.projectId}
  byProject.set(enrollment.project,{
   binding,
   incidents,
   execute:(statement,parameters)=>{
    ensure(statement===sql,'BAD_INPUT')
    return pool.execute(statement,parameters)
   },
  })
 }
 const lookup=((target:Binding)=>{
  const src=byProject.get(target.project)
  return src&&same(src.binding,target)?src:undefined
 }) as EnvAuditLookup
 lookup.close=()=>pool.end()
 return lookup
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
