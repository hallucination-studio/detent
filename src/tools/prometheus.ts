import {z} from 'zod'
import {boundedBody,originForMode} from './gitlab.js'
import {ensure,label,parse,same,type Binding,type Invocation} from './scope.js'

export const probeInput=z.strictObject({target:label,query:z.enum(['up','replicas','version','export','order_info','order_healthy','order_timeout'])})
export const observation=z.strictObject({...probeInput.shape,status:z.enum(['pass','fail','unknown']),observedAt:z.iso.datetime(),sampleAt:z.iso.datetime().optional(),revision:label.optional(),maxAgeSeconds:z.int().positive(),minReplicas:z.int().positive().optional(),provenance:z.enum(['prometheus','https'])})
export interface Inventory {
 binding:Binding
 origin:string
 targets:ReadonlyMap<string,{instance:string;job:string;revision:string;minReplicas:number;maxAgeSeconds:number;afterMs:number;probeOrigin?:string;expectedTimeoutSeconds?:number}>
 transport?:typeof fetch
 mode?:'dev'|'production'
}
const vector=z.object({status:z.literal('success'),data:z.object({resultType:z.literal('vector'),result:z.array(z.object({metric:z.record(z.string(),z.string()),value:z.tuple([z.number(),z.string().regex(/^\d+(?:\.\d+)?$/)])})).length(1)})})
const metrics={up:'up',replicas:'detent_ready_replicas',version:'detent_build_info',order_info:'order_api_info',order_healthy:'order_api_healthy',order_timeout:'order_api_request_timeout_seconds'} as const
export const prometheusTargetSchema=z.strictObject({
 instance:z.string().regex(/^[\w.:-]{1,180}$/),
 job:label,
 revision:label,
 minReplicas:z.int().positive().default(1),
 maxAgeSeconds:z.int().min(1).max(300).default(60),
 afterMs:z.int().nonnegative().default(0),
 probeOrigin:z.string().min(1).optional(),
 expectedTimeoutSeconds:z.number().positive().finite().optional(),
})
export type PrometheusTarget=z.infer<typeof prometheusTargetSchema>
const prometheusTargetsMapSchema=z.record(label,prometheusTargetSchema)

/** Resolve and validate the default Prometheus origin from environment variables. */
export function resolvePrometheusOrigin(env:NodeJS.ProcessEnv,mode:'dev'|'production'='production'):string|undefined{
 const raw=(env.DETENT_PROMETHEUS_URL??env.PROMETHEUS_URL)?.trim()
 if(!raw)return undefined
 return originForMode(raw,mode)
}

/** Build a per-enrollment Inventory lookup from env vars, honoring mode protocol policy. */
export function createEnvInventory(
 env:NodeJS.ProcessEnv,
 mode:'dev'|'production',
 enrollments:readonly (Binding&{targets?:readonly string[]})[],
 transport?:typeof fetch,
):((binding:Binding)=>Inventory|undefined)|undefined{
 const origin=resolvePrometheusOrigin(env,mode)
 if(!origin)return undefined
 const configured=new Map<string,PrometheusTarget>()
 const rawTargets=env.DETENT_PROMETHEUS_TARGETS?.trim()
 if(rawTargets){
  const parsed=parse(prometheusTargetsMapSchema,JSON.parse(rawTargets))
  for(const [name,entry] of Object.entries(parsed)){
   if(entry.probeOrigin)originForMode(entry.probeOrigin,mode)
   configured.set(name,entry)
  }
 }
 const byProject=new Map<string,Inventory>()
 for(const enrollment of enrollments){
  const targets=new Map<string,PrometheusTarget>()
  for(const name of enrollment.targets??[]){
   const entry=configured.get(name)
   if(entry)targets.set(name,entry)
  }
  byProject.set(enrollment.project,{
   binding:{instance:enrollment.instance,project:enrollment.project,projectId:enrollment.projectId},
   origin,
   targets,
   mode,
   ...(transport?{transport}:{}),
  })
 }
 return (target:Binding)=>{
  const inv=byProject.get(target.project)
  return inv&&same(inv.binding,target)?inv:undefined
 }
}

export async function prometheusProbe(call:Invocation,source:Inventory,args:z.infer<typeof probeInput>,now=Date.now){
 const {target,query}=parse(probeInput,args)
 ensure(same(source.binding,call.target))
 const item=source.targets.get(target)
 ensure(item&&/^[\w.:-]{1,180}$/.test(item.instance)&&label.safeParse(item.job).success)
 const maxAgeSeconds=parse(z.int().min(1).max(300),item.maxAgeSeconds)
 const revision=parse(label,item.revision)
 const after=parse(z.int().nonnegative(),item.afterMs)
 const min=parse(z.int().positive(),item.minReplicas)
 const signal=AbortSignal.any([call.signal,AbortSignal.timeout(5000)])
 const base={target,query,maxAgeSeconds,...(query==='replicas'?{minReplicas:min}:{}),provenance:query==='export'?'https':'prometheus'}
 const finish=(status:'unknown'|'fail'|'pass',sample?:number,actual?:string)=>parse(observation,{...base,status,observedAt:new Date(now()).toISOString(),...(sample===undefined?{}:{sampleAt:new Date(sample).toISOString()}),...(actual?{revision:actual}:{})})
 async function get(url:URL){
 await call.guard()
 const response=await (source.transport??fetch)(url,{redirect:'error',credentials:'omit',signal})
 const data:unknown=JSON.parse(await boundedBody(response,32768))
 ensure(!signal.aborted,'CANCELLED')
 await call.guard()
 return data
 }
 try{
 if(query==='export'){
 ensure(item.probeOrigin&&now()>=after)
 for(const size of [3,137]){
 const url=new URL('/probes/export',originForMode(item.probeOrigin,source.mode))
 url.searchParams.set('fixture',String(size))
 const data=parse(z.strictObject({revision:label,rows:z.array(z.int()).max(137)}),await get(url))
 if(data.revision!==revision||data.rows.length!==size||data.rows.some((v,i)=>v!==i+1))return finish('fail')
 }
 ensure(now()>=after)
 return finish('pass',now(),revision)
 }
 const selector='{job="'+item.job+'",instance="'+item.instance+'"}'
 const evaluation=now()/1000
 async function read(expression:string){
 const url=new URL('/api/v1/query',originForMode(source.origin,source.mode))
 url.searchParams.set('query',expression);url.searchParams.set('time',String(evaluation))
 const result=parse(vector,await get(url)).data.result[0]!
 ensure(result.metric.instance===item!.instance&&result.metric.job===item!.job)
 const value=Number(result.value[1])
 ensure(Number.isFinite(value))
 return {value,version:result.metric.version}
 }
 let oldest=Infinity,actual:string|undefined,ok=true
 for(const key of new Set(['up',query] as const)){
 const expr=metrics[key]+selector
 const sample=await read(expr)
 // The vector pair's first field is evaluation time. Only timestamp(metric)'s
 // VALUE identifies the underlying scrape.
 const stamp=await read('timestamp('+expr+')')
 ensure(sample.version===stamp.version&&stamp.value<=evaluation)
 oldest=Math.min(oldest,stamp.value*1000)
 ensure(stamp.value*1000<=now())
 if(key==='version'||key==='order_info'){actual=parse(label,sample.version);ok&&=actual===revision}
 if(key==='replicas')ok&&=Number.isSafeInteger(sample.value)&&sample.value>=min
 else if(key==='order_timeout')ok&&=sample.value>0&&(item.expectedTimeoutSeconds===undefined||sample.value===item.expectedTimeoutSeconds)
 else ok&&=sample.value===1
 }
 if(oldest<after||now()-oldest>maxAgeSeconds*1000)return finish('unknown',oldest)
 return finish(ok?'pass':'fail',oldest,actual)
 }catch{await call.guard();return finish('unknown')}
}
