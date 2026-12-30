import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-ptc-runtime-node'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import Subagents, { type SubagentRun } from '@deepseek-ai/dsh-subagent'
import type { WorkflowEngine } from '@deepseek-ai/dsh-workflow'
import WorkflowPTC from '@deepseek-ai/dsh-workflow-ptc'
import { z } from 'zod'
import { nameSchema } from '../contracts/domain.js'
import { ensure, label, parse, safeError, sha, ToolError, type Invocation } from './scope.js'

export const workflowConfig = Object.freeze({
  provider:'detent-read-only', maxConcurrentAgents:3, maxTotalAgents:6, maxItemsPerCall:12, syncTimeoutMs:1000,
})
export const childPreset = Object.freeze({
  name:'detent-reader', allow:Object.freeze(['read_repo','read_pipeline','prometheus_probe']),
})
const refs = z.array(label).min(1).max(workflowConfig.maxItemsPerCall)
const description = z.string().trim().min(1).max(1024)
export const recipeInput = z.strictObject({name:nameSchema,args:z.record(label,label)})
export const recipeOutput = z.strictObject({
  evidence:z.array(z.strictObject({id:label,status:z.literal('pass')})).min(1).max(workflowConfig.maxItemsPerCall),
})
const descriptor = z.strictObject({
  project:nameSchema, revision:sha, reviewed:z.literal(true),
  script:z.string().max(65536).refine(s=>s.trim().length>0),
  meta:z.strictObject({
    name:nameSchema,description,whenToUse:description.optional(),
    phases:z.array(z.strictObject({title:description,detail:description.optional()})).max(12).optional(),
  }),
  approvedArgs:z.record(label,refs),
  requiredEvidence:refs.refine(ids=>new Set(ids).size===ids.length),
})
export type ReviewedRecipe = z.infer<typeof descriptor>
type Engine = Pick<WorkflowEngine,'start'>
export interface RecipeServices {
  resolveRecipe(project:string,revision:string,name:string):Promise<ReviewedRecipe|undefined>
  engine:Engine | ((call:Invocation, references:readonly string[])=>Engine)
  /** Qualify the exact provider and OS isolation, including fail-closed startup,
   * scrubbed environment, cancellation and child ownership, before each run. */
  verifyContainment(call:Invocation,config:typeof workflowConfig,recipe:ReviewedRecipe):Promise<{
    osIsolated:true;readOnly:true;recursive:false;project:string;revision:string
  }>
  verifyEvidence(call:Invocation,ids:readonly string[],args:Readonly<Record<string,string>>):Promise<boolean>
  timeoutMs?:number
}

/** Trusted factory opens a fresh child host with the given parent, read-only
 * preset and pinned scope. It never receives parent history or workflow code. */
export type StartReader = (options:{
  id:SessionId; parent:SessionId; preset:typeof childPreset; project:string; revision:string
  reference:string; signal:AbortSignal; guard:Invocation['guard']
})=>Promise<SubagentRun>

/** Install only on a dedicated host with a qualified PTC runtime and sandbox.
 * Workflow PTC does not pass an agentPreset to startActivation. A generic spawn
 * provider would inherit parent composition, so route through a private reader. */
export async function installRecipeEngine(ctx:Context,startReader:StartReader) {
  ensure(ctx.get('ptcRuntime')?.isolation==='process'&&!ctx.ptcRuntime.retainsState&&ctx.ptcRuntime.sandboxMode==='read-only'&&ctx.get('sandboxPolicy')?.defaultMode==='read-only',
    'CONTAINMENT_REQUIRED')
  await ctx.plugin(Subagents,{maxDepth:1,maxActiveSubagents:workflowConfig.maxConcurrentAgents})
  let active: {call:Invocation; references:readonly string[]; signal:AbortSignal; started:number; failed:boolean}|undefined
  ctx.subagents.registerProvider({
    name:workflowConfig.provider, inheritsParentContext:false,
    capabilities:{agentOptions:false,agentPreset:false,outputSchema:false,depthLimit:false},
    async start(request) {
      const run=active
      ensure(run && run.call.agent===request.parent && !run.call.scope.child)
      const [block]=request.prompt
      ensure(request.prompt.length===1 && block?.type==='text' && run.references.includes(block.text))
      ensure(++run.started<=workflowConfig.maxTotalAgents,'LIMIT')
      const signal=AbortSignal.any([request.signal,run.signal])
      const guard=async()=>{
        await run.call.guard()
        ensure(active===run&&!signal.aborted,'CANCELLED')
      }
      await guard()
      const id=SessionId(randomUUID())
      const reader=await startReader({id,parent:request.parent.session.id,preset:childPreset,
        project:run.call.scope.project,revision:run.call.scope.revision,reference:block.text,signal,guard})
      try {
        ensure(reader.id===id)
        await guard()
        return {id,dispose:()=>reader.dispose(),result:reader.result.then(result=>{
          if(result.stopReason!=='completed')run.failed=true
          return result
        })}
      } catch(error) { await reader.dispose(); throw safeError(error) }
    },
  })
  await ctx.plugin(WorkflowPTC,workflowConfig)
  return (call:Invocation,references:readonly string[]):Engine=>({
    start(request) {
      ensure(!active && request.parent===call.agent && request.signal && !request.signal.aborted)
      ensure(ctx.ptcRuntime.sandboxMode==='read-only' &&
        ctx.sandboxPolicy.resolve({session:call.agent.session}).mode==='read-only','CONTAINMENT_REQUIRED')
      const state={call,references,signal:request.signal,started:0,failed:false}
      active=state
      try {
        const run=ctx.workflowEngine.start(request)
        return {
          id:run.id,meta:run.meta,cancel:reason=>run.cancel(reason),
          result:run.result.then(result=>{
            ensure(!state.failed && result.agentsStarted===state.started,'EVIDENCE_STALE')
            return result
          }),
          async dispose() {
            await run.dispose()
            if(active===state)active=undefined
          },
        }
      } catch(error) { active=undefined; throw safeError(error) }
    },
  })
}

export async function runRecipe(call:Invocation,services:RecipeServices,input:z.infer<typeof recipeInput>){
  try {
    ensure(!call.scope.child && call.scope.classification==='ordinary')
    const {project,revision}=call.scope
    const data=parse(recipeInput,input)
    await call.guard()
    const recipe=parse(descriptor,await services.resolveRecipe(project,revision,data.name))
    ensure(recipe.project===project && recipe.revision===revision && recipe.meta.name===data.name)
    const entries=Object.entries(data.args)
    ensure(entries.length<=workflowConfig.maxItemsPerCall&&entries.length===Object.keys(recipe.approvedArgs).length&&
      entries.every(([k,v])=>Object.hasOwn(recipe.approvedArgs,k)&&recipe.approvedArgs[k]!.includes(v)))
    ensure(typeof services.verifyContainment==='function','CONTAINMENT_REQUIRED')
    const proof=await services.verifyContainment(call,workflowConfig,structuredClone(recipe))
    ensure(proof?.osIsolated===true&&proof.readOnly===true&&proof.recursive===false&&
      proof.project===project&&proof.revision===revision,'CONTAINMENT_REQUIRED')
    const timeout=parse(z.int().min(1).max(120000),services.timeoutMs??30000)
    const signal=AbortSignal.any([call.signal,AbortSignal.timeout(timeout)])
    const engine=typeof services.engine==='function'
      ? services.engine(call,[...recipe.requiredEvidence,...Object.values(data.args)]) : services.engine
    await call.guard()
    ensure(!signal.aborted,'CANCELLED')
    const run=engine.start({script:recipe.script,meta:recipe.meta,args:structuredClone(data.args),parent:call.agent,
      signal,subagentProvider:workflowConfig.provider,maxTotalAgents:workflowConfig.maxTotalAgents})
    const aborted=Promise.withResolvers<never>()
    const cancel=()=>{
      aborted.reject(new ToolError('CANCELLED'))
      run.cancel('CANCELLED')
    }
    try {
      signal.addEventListener('abort',cancel,{once:true})
      if(signal.aborted)cancel()
      const result=await Promise.race([run.result,aborted.promise])
      ensure(result.stopReason==='completed'&&result.error===undefined&&result.errorCode===undefined&&
        Number.isInteger(result.agentsStarted)&&result.agentsStarted>=0&&
        result.agentsStarted<=workflowConfig.maxTotalAgents,'EVIDENCE_STALE')
      const output=parse(recipeOutput,result.value)
      const ids=output.evidence.map(e=>e.id)
      ensure(new Set(ids).size===ids.length&&ids.length===recipe.requiredEvidence.length&&
        ids.every(v=>recipe.requiredEvidence.includes(v)),'EVIDENCE_STALE')
      await call.guard()
      ensure(await Promise.race([services.verifyEvidence(call,ids,data.args),aborted.promise]),'EVIDENCE_STALE')
      ensure(!signal.aborted,'CANCELLED')
      return output
    } finally {
      signal.removeEventListener('abort',cancel)
      await run.dispose()
    }
  } catch(error) { throw safeError(error) }
}
