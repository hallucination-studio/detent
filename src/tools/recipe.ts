import type {WorkflowEngine} from '@deepseek-ai/dsh-workflow'
import {z} from 'zod'
import {ensure,label,parse,safeError,ToolError,type Invocation} from './scope.js'

export const workflowConfig=Object.freeze({provider:'detent-read-only',maxConcurrentAgents:3,maxTotalAgents:6,maxItemsPerCall:12,syncTimeoutMs:1000})
const name=z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
export const recipeInput=z.strictObject({name,args:z.record(label,label)})
export const recipeOutput=z.strictObject({evidence:z.array(z.strictObject({id:label,status:z.literal('pass')})).min(1).max(12)})
const descriptor=z.strictObject({
 project:z.string().min(1),revision:z.string().min(1),reviewed:z.literal(true),
 script:z.string().min(1).max(65536),meta:z.strictObject({name,description:z.string().min(1).max(512)}),
 approvedArgs:z.record(label,z.array(label).min(1).max(12)),
 requiredEvidence:z.array(label).min(1).max(12)
})
export type ReviewedRecipe=z.infer<typeof descriptor>
export interface RecipeServices {
 resolveRecipe(project:string,revision:string,name:string):Promise<ReviewedRecipe|undefined>
 engine:Pick<WorkflowEngine,'start'>
 /** Verify the actual engine configuration, OS sandbox with no fallback and
  * provider on this parent. Bind fresh child sessions to the same project and
  * pin, use only approved references and recheck guard on every child spawn. */
 verifyContainment(call:Invocation,config:typeof workflowConfig,recipe:ReviewedRecipe):Promise<{
 osIsolated:true;readOnly:true;recursive:false;project:string;revision:string
 }>
 verifyEvidence(call:Invocation,ids:readonly string[],args:Readonly<Record<string,string>>):Promise<boolean>
 timeoutMs?:number
}
export async function runRecipe(call:Invocation,services:RecipeServices,input:z.infer<typeof recipeInput>){
 try{
 ensure(!call.scope.child)
 const {project,revision}=call.scope
 const data=parse(recipeInput,input)
 const recipe=parse(descriptor,await services.resolveRecipe(project,revision,data.name))
 ensure(recipe.project===project&&recipe.revision===revision&&recipe.meta.name===data.name)
 const entries=Object.entries(data.args)
 ensure(entries.length<=12&&entries.length===Object.keys(recipe.approvedArgs).length&&entries.every(([k,v])=>Object.hasOwn(recipe.approvedArgs,k)&&recipe.approvedArgs[k]!.includes(v)))
 const proof=await services.verifyContainment(call,workflowConfig,recipe)
 ensure(proof?.osIsolated===true&&proof.readOnly===true&&proof.recursive===false&&proof.project===project&&proof.revision===revision,'CONTAINMENT_REQUIRED')
 const signal=AbortSignal.any([call.signal,AbortSignal.timeout(parse(z.int().min(1).max(120000),services.timeoutMs??30000))])
 await call.guard()
 ensure(!signal.aborted,'CANCELLED')
 const run=services.engine.start({script:recipe.script,meta:recipe.meta,args:structuredClone(data.args),parent:call.agent,signal,subagentProvider:workflowConfig.provider,maxTotalAgents:workflowConfig.maxTotalAgents})
 const cancel=()=>run.cancel('CANCELLED')
 try{
 signal.addEventListener('abort',cancel,{once:true})
 if(signal.aborted)cancel()
 const result=await run.result
 ensure(!signal.aborted,'CANCELLED')
 ensure(result.stopReason==='completed'&&!result.error&&Number.isInteger(result.agentsStarted)&&result.agentsStarted>=0&&result.agentsStarted<=6,'EVIDENCE_STALE')
 const output=parse(recipeOutput,result.value)
 const ids=output.evidence.map(e=>e.id)
 ensure(new Set(ids).size===ids.length&&ids.length===recipe.requiredEvidence.length&&new Set(recipe.requiredEvidence).size===ids.length&&ids.every(v=>recipe.requiredEvidence.includes(v)),'EVIDENCE_STALE')
 await call.guard()
 ensure(await services.verifyEvidence(call,ids,data.args),'EVIDENCE_STALE')
 ensure(!signal.aborted,'CANCELLED')
 return output
 }finally{signal.removeEventListener('abort',cancel);await run.dispose()}
 }catch(e){throw safeError(e)}
}
