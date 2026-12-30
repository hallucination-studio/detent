import type { Agent } from '@deepseek-ai/dsh-agent'
import { nameSchema, providerIdSchema, shaSchema, threadKeySchema, type Lease, type ThreadKey } from '../contracts/domain.js'
import { z } from 'zod'

export const decimal = providerIdSchema
export const sha = shaSchema.refine(s => !/^0+$/.test(s))
export const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/)
export type Action = 'read_repo'|'publish_patch'|'upsert_mr'|'read_pipeline'|'read_trace'|'reply'|'run_checks'|'run_recipe'|'settlement_audit'|'prometheus_probe'|'read_thread'
export type Binding = {project:string; projectId:string; instance:string}
export type ReplyTarget = {kind:'issue'|'mr'; iid:string; discussionId?:string}
export interface ToolGrant {
  batchId:string
  action:Action
  target:Binding
  resource:string
  companion?:string
  /** Exact paths approved by enrollment and current policy. Required for companion files. */
  paths?:readonly string[]
}
export interface ToolScope {
  route:ThreadKey; project:string; lease:Lease; batchId:string; revision:string
  classification:'ordinary'|'restricted'
  capabilities:readonly Action[]
  child?:boolean
  reply?:ReplyTarget
  grants:readonly ToolGrant[]
}
export interface ScopeServices {
  resolveScope(agent:Agent): Promise<ToolScope|null>|ToolScope|null
  /** Verify durable delivery, owner, epoch, batch, pin and current grant (including revocation). */
  assertScope(scope:ToolScope, action:Action, target:Binding, resource:string):Promise<void>
}
export class ToolError extends Error {
  constructor(readonly code:'BAD_INPUT'|'NOT_BOUND'|'LEASE_LOST'|'EFFECT_UNKNOWN'|'UNAVAILABLE'|'CONFLICT'|'EVIDENCE_STALE'|'CANCELLED'|'LIMIT'|'CONTAINMENT_REQUIRED'|'CAS_REQUIRED'){super(code)}
}
export function ensure(value:unknown,code:ToolError['code']='NOT_BOUND'):asserts value {if(!value)throw new ToolError(code)}
export function safeError(e:unknown){return e instanceof ToolError?new ToolError(e.code):new ToolError('UNAVAILABLE')}
export function parse<T>(schema:z.ZodType<T>,value:unknown):T{
  const result=schema.safeParse(value)
  if(!result.success) throw new ToolError('BAD_INPUT')
  return result.data
}
export function redact(text:string){
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi,'[redacted]')
    .replace(/(?:https?|mysql):\/\/\S+@\S+/gi,'[redacted]')
    .replace(/(?:\b[\w-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)[\w-]*["']?\s*[:=]|\b(?:Bearer|Basic)\s+).*/gi,'[redacted]')
    .replace(/(?:glpat-|glcbt-|glrt-|sk-|gh[pousr]_|AKIA)[\w.-]+/gi,'[redacted]')
}
export function safeText(value:string){
  ensure(value.trim()&&value===redact(value)&&!/^\s*\//m.test(value)&&!/@(?:all|here)\b/i.test(value),'BAD_INPUT')
  return value
}
export function same(a:Binding,b:Binding){return a.project===b.project&&a.projectId===b.projectId&&a.instance===b.instance}
export type Guard=()=>Promise<void>

export async function authorize(deps:ScopeServices,agent:Agent|undefined,action:Action,requested:string|undefined,signal:AbortSignal,companion?:string){
  ensure(agent)
  ensure(!signal.aborted,'CANCELLED')
  const live=await deps.resolveScope(agent)
  ensure(live)
  const scope=structuredClone(live)
  const {lease,route,project,classification,reply}=scope
  ensure(lease.epoch>0n&&lease.routeId>0n&&lease.bootId&&lease.sessionId&&scope.batchId)
  ensure(sha.safeParse(scope.revision).success&&nameSchema.safeParse(project).success&&threadKeySchema.safeParse(route).success)
  const {session}=agent
  if(scope.child) {
    ensure(session.header.parentSession===lease.sessionId&&session.id!==lease.sessionId&&session.header.agentPreset==='detent-reader')
    ensure(['read_repo','read_pipeline','prometheus_probe'].includes(action)&&!companion)
  } else ensure(session.id===lease.sessionId&&session.header.parentSession===undefined)
  ensure(['ordinary','restricted'].includes(classification)&&scope.capabilities.includes(action))
  if(classification==='restricted')ensure(['settlement_audit','reply','run_checks','read_repo','read_pipeline'].includes(action)&&!companion)
  if(action==='settlement_audit')ensure(classification==='restricted')
  if(action==='reply'||action==='read_thread'){
    ensure(reply&&decimal.safeParse(reply.iid).success)
    ensure(route.kind==='discussion' ? route.threadId===reply.discussionId :
      route.kind===reply.kind&&route.threadId===reply.iid&&reply.discussionId===undefined)
  }
  if(companion)ensure(['read_repo','publish_patch','upsert_mr','read_pipeline'].includes(action))
  const resource=requested??route.threadId
  ensure(resource&&!resource.includes('*'))
  if(action==='reply'||action==='read_thread')ensure(resource===route.threadId)
  else if(action==='settlement_audit'||action==='prometheus_probe')ensure(label.safeParse(resource).success,'BAD_INPUT')
  else if(action==='run_recipe')ensure(nameSchema.safeParse(resource).success,'BAD_INPUT')
  else ensure(sha.safeParse(resource).success,'BAD_INPUT')
  const matches=(g:ToolGrant)=>g.batchId===scope.batchId&&g.action===action&&!g.resource.includes('*')&&g.resource===resource&&g.companion===companion
  const grants=scope.grants.filter(matches)
  const grant=grants[0]
  ensure(grants.length===1&&grant)
  const target=grant.target
  ensure(target.instance===route.instance&&decimal.safeParse(target.projectId).success&&nameSchema.safeParse(target.project).success)
  if(!companion)ensure(same(target,{project,projectId:route.projectId,instance:route.instance}))
  else {
    ensure(target.project!==project&&target.projectId!==route.projectId)
    if(action==='read_repo'||action==='publish_patch')ensure(grant.paths?.length&&grant.paths.every(p=>p&&!p.includes('*')))
  }
  const guard=async()=>{
    ensure(!signal.aborted,'CANCELLED')
    const current=await deps.resolveScope(agent)
    ensure(current&&current.batchId===scope.batchId&&current.project===project&&current.revision===scope.revision&&
      current.classification===classification&&current.child===scope.child&&current.capabilities.includes(action)&&
      current.lease.epoch===lease.epoch&&current.lease.sessionId===lease.sessionId&&current.lease.routeId===lease.routeId&&
      current.lease.bootId===lease.bootId&&current.route.instance===route.instance&&current.route.projectId===route.projectId&&
      current.route.kind===route.kind&&current.route.threadId===route.threadId,'LEASE_LOST')
    const active=current.grants.filter(matches)
    ensure(active.length===1&&same(active[0]!.target,target)&&JSON.stringify(active[0]!.paths)===JSON.stringify(grant.paths),'LEASE_LOST')
    if(action==='reply'||action==='read_thread')ensure(JSON.stringify(current.reply)===JSON.stringify(reply),'LEASE_LOST')
    try{await deps.assertScope(scope,action,target,resource)}catch{throw new ToolError('LEASE_LOST')}
    ensure(!signal.aborted,'CANCELLED')
  }
  await guard()
  return {agent,scope,target,guard,signal,grant}
}
export type Invocation=Awaited<ReturnType<typeof authorize>>
