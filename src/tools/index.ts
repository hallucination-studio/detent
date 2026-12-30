import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { safeJsonSchema } from '../contracts/domain.js'
import { checksInput, checkResult, filePath, patch, runChecks, type WorkspaceRunner } from './runner.js'
import type { AtomicPublisher, GitLabClient, Reserve, WorkBranch } from './gitlab.js'
import { observation, probeInput, prometheusProbe, type Inventory } from './prometheus.js'
import { recipeInput, recipeOutput, runRecipe, type RecipeServices } from './recipe.js'
import { authorize, decimal, ensure, label, parse, redact, safeError, same, sha, ToolError,
  type Action, type Binding, type Invocation, type ScopeServices } from './scope.js'
import { auditInput, auditResult, settlementAudit, type AuditSource } from './settlement.js'

export type { Action, Binding, Invocation, ScopeServices, ToolGrant, ToolScope } from './scope.js'
export type { WorkspaceRunner } from './runner.js'
export { LocalScrubbedRunner } from './runner.js'
export { GitLabClient } from './gitlab.js'

export interface MutationServices {
  /** Durably reserve a unique intent under the current fence, including any repair slot. */
  reserve: Reserve
  /** Clear only this reservation after an authoritative, validated response. */
  confirm(call: Invocation, key: string, result: unknown): Promise<void>
  branch?(call: Invocation): Promise<WorkBranch>
  publisher?(binding: Binding): AtomicPublisher | undefined
  /** A published status for restricted threads comes exclusively from approved evidence. */
  approvedStatus?(call: Invocation): Promise<'pass'|'fail'|'unknown'|'suppressed'>
}

export interface ToolDeps extends ScopeServices {
  gitlab?(binding: Binding): GitLabClient | undefined
  runner?(binding: Binding): WorkspaceRunner | undefined
  audit?(binding: Binding): AuditSource | undefined
  inventory?(binding: Binding): Inventory | undefined
  mutations?: MutationServices
  recipes?: RecipeServices
}

// DSH enforces a structural subset. Keep the stricter ranges, lengths, formats
// and refinements in the Zod validator used before and after dispatch.
function outputSchema(schema: z.ZodType): ToolDefinition['output']['schema'] {
  const keys = new Set(['type','properties','required','additionalProperties','items','const','enum'])
  const json = z.toJSONSchema(schema, { override({jsonSchema}) {
    for (const key of Object.keys(jsonSchema)) if (!keys.has(key)) delete jsonSchema[key]
  }})
  delete json.$schema
  return json as ToolDefinition['output']['schema']
}

function bound<T>(value: T | undefined): T {
  ensure(value, 'UNAVAILABLE')
  return value
}

async function mutate<T>(call: Invocation, services: MutationServices, perform: (reserve: Reserve) => Promise<T>) {
  let reserved: string | undefined
  const result = await perform(async (candidate, key, intent) => {
    ensure(candidate === call && !reserved)
    await call.guard()
    await services.reserve(call, key, intent)
    reserved = key
  })
  // An existing exact bot note/MR may have been read back without a new write.
  if (reserved) {
    try {
      await call.guard()
      await services.confirm(call, reserved, result)
    } catch { throw new ToolError('EFFECT_UNKNOWN') }
  }
  return result
}

const companion = label.optional()
const pipelineInput = z.strictObject({pipelineId:decimal, sha})
const text = z.string().min(1).max(8192)
const replyInput = z.strictObject({text:text.optional()})
const publishInput = z.strictObject({sha, patch, companion})
const mrInput = z.strictObject({sha, title:text.max(255), description:text, companion})

/** Install inside Agent setup. Resolve the viewing agent again for every operation,
 * including post-I/O checks. Never retain a global current project or credential. */
export function registerTools(ctx: Context, deps: ToolDeps, isLive: (candidate: Agent) => boolean, lifetime?: AbortSignal) {
  const authority: ScopeServices = {
    resolveScope: agent => isLive(agent) ? deps.resolveScope(agent) : null,
    assertScope: (...args) => deps.assertScope(...args),
  }
  function client(call: Invocation) {
    const gitlab = bound(deps.gitlab?.(call.target))
    ensure(same(gitlab.binding, call.target))
    return gitlab
  }
  async function branch(call: Invocation, expected: string) {
    const policy = structuredClone(bound(await deps.mutations?.branch?.(call)))
    ensure(policy.expected === expected, 'CONFLICT')
    return policy
  }
  async function verifyPipelineProvenance(gitlab: GitLabClient, call: Invocation, pipelineId: string, expectedSha: string, pipelineRef: string) {
    const opts = { guard: call.guard, signal: call.signal }
    if (call.scope.route.kind === 'mr' && !call.grant.companion) {
      const m = await gitlab.correlate(pipelineId, expectedSha, pipelineRef, opts)
      ensure(m.iid === call.scope.route.threadId, 'CONFLICT')
      return
    }
    if (!call.grant.companion && deps.mutations?.branch) {
      const policy = structuredClone(bound(await deps.mutations.branch(call)))
      ensure(pipelineRef === policy.name || pipelineRef === policy.target, 'CONFLICT')
    }
  }
  function register<T>(name: Action, description: string, input: z.ZodType<T>, output: z.ZodType,
    resource: (args:T) => string | undefined, run: (call: Invocation, args:T) => Promise<unknown>) {
    const parameters = z.toJSONSchema(input, {io:'input'})
    delete parameters.$schema
    ctx.tools.register({
      name, description, parameters, host:'independent',
      output: {
        schema:outputSchema(output),
        render: (_, value) => [{type:'text', text:JSON.stringify(value)}],
      },
      async execute(args, exec) {
        try {
          ensure(exec.agent && isLive(exec.agent))
          const data = parse(input, parse(safeJsonSchema,args))
          const signal = lifetime ? AbortSignal.any([lifetime, exec.signal]) : exec.signal
          const alias = typeof data==='object' && data && 'companion' in data ? data.companion : undefined
          const call = await authorize(authority,exec.agent,name,resource(data),signal,parse(companion,alias))
          const result = parse(output, await run(call,data))
          await call.guard()
          ensure(isLive(exec.agent),'LEASE_LOST')
          const value = parse(safeJsonSchema,result)
          // Reject unexpected sensitive strings even in otherwise valid identifiers.
          JSON.stringify(value, (_,v) => {
            if (typeof v==='string') ensure(redact(v)===v,'UNAVAILABLE')
            return v
          })
          return value
        } catch (error) { throw safeError(error) }
      },
    })
  }

  register('read_repo','Read a tracked text file at an approved commit.',
    z.strictObject({path:filePath,sha,companion}),z.strictObject({path:filePath,sha,content:z.string().max(262144)}),
    a=>a.sha,async (call,a)=>{
      ensure(!call.grant.paths || call.grant.paths.includes(a.path))
      return client(call).read(call,a.sha,a.path)
    })
  register('read_thread','Read the bound issue or merge request.',z.strictObject({}),
    z.strictObject({title:z.string().max(512),description:z.string().max(8192)}),
    ()=>undefined,async call=>client(call).thread(call))
  register('read_pipeline','Read status for one exact pipeline and commit.',pipelineInput.extend({companion}),
    z.strictObject({pipelineId:decimal,sha,status:label}),a=>a.sha,async (call,a)=>{
      const gitlab = client(call)
      const p = await gitlab.getPipeline(a.pipelineId,a.sha,{guard:call.guard,signal:call.signal})
      await verifyPipelineProvenance(gitlab,call,a.pipelineId,a.sha,p.ref)
      return {pipelineId:p.id,sha:p.sha,status:p.status}
    })
  register('read_trace','Read a redacted excerpt from a failed job at the specified commit.',
    pipelineInput.extend({jobId:decimal}),z.strictObject({jobId:decimal,sha,trace:z.string().max(8192)}),
    a=>a.sha,async (call,a)=>{
      const gitlab = client(call)
      const p = await gitlab.getPipeline(a.pipelineId,a.sha,{guard:call.guard,signal:call.signal})
      await verifyPipelineProvenance(gitlab,call,a.pipelineId,a.sha,p.ref)
      return gitlab.trace(call,a.pipelineId,a.sha,a.jobId)
    })
  register('reply','Reply to the current thread. Omit text for approved restricted status reports.',
    replyInput,z.strictObject({noteId:decimal}),()=>undefined,async (call,a)=>{
      const writes = bound(deps.mutations)
      let body: string
      if (call.scope.classification==='restricted') {
        ensure(a.text===undefined)
        const status = parse(auditResult.shape.status,await writes.approvedStatus?.(call))
        body = 'Settlement audit: '+status
      } else body = parse(text,a.text)
      return mutate(call,writes,reserve=>client(call).reply(call,body,reserve))
    })
  register('publish_patch','Apply tracked changes to the approved bot branch at its expected head.',
    publishInput,z.strictObject({branch:z.string().regex(/^detent\/[a-zA-Z0-9_-]+$/),sha}),
    a=>a.sha,async (call,a)=>{
      ensure(!call.grant.paths || a.patch.every(f=>call.grant.paths!.includes(f.path)))
      const writes = bound(deps.mutations)
      const gitlab = client(call)
      const publisher = writes.publisher?.(call.target)
      ensure(publisher?.atomicExpectedHead === true, 'CAS_REQUIRED')
      const policy = await branch(call,a.sha)
      const provisioned = await gitlab.ensureWorkBranch(call,policy)
      ensure(provisioned.name===policy.name&&provisioned.expected===a.sha,'CONFLICT')
      return mutate(call,writes,reserve=>gitlab.publish(call,provisioned,a.patch,reserve,publisher))
    })
  register('upsert_mr','Create or update a bot merge request with pinned source and target.',
    mrInput,z.strictObject({iid:decimal,sha}),a=>a.sha,async (call,a)=>{
      const policy = await branch(call,a.sha)
      return mutate(call,bound(deps.mutations),reserve=>client(call).upsertMr(call,policy,a.title,a.description,reserve))
    })
  register('run_checks','Run a named check on a clean snapshot plus optional tracked edits.',
    checksInput,checkResult,a=>a.sha,async (call,a)=>
      runChecks(call,a,bound(deps.runner?.(call.target)),()=>client(call).stage(call,a.sha)))
  register('settlement_audit','Compare single and multiple entry aggregate failures.',
    auditInput,auditResult,a=>a.incident,async (call,a)=>settlementAudit(call,bound(deps.audit?.(call.target)),a))
  register('prometheus_probe','Measure an approved inventory target using an allowlisted query or synthetic probe.',
    probeInput,observation,a=>a.target,async (call,a)=>prometheusProbe(call,bound(deps.inventory?.(call.target)),a))
  register('run_recipe','Run a reviewed read-only recipe using approved references.',
    recipeInput,recipeOutput,a=>a.name,async (call,a)=>runRecipe(call,bound(deps.recipes),a))
}
