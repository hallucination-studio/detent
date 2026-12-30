import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Lease, ThreadKey } from '../contracts/domain.js'
import { z } from 'zod'

export const decimal = z.string().regex(/^[1-9]\d{0,19}$/)
export const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
export const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/)
export type Action = 'read_repo'|'publish_patch'|'upsert_mr'|'read_pipeline'|'read_trace'|'reply'|'run_checks'|'run_recipe'|'settlement_audit'|'prometheus_probe'|'read_thread'
export type Binding = {project:string; projectId:string; instance:string}
export type ReplyTarget = {kind:'issue'|'mr'; iid:string; discussionId?:string}
export interface ToolScope {
 route:ThreadKey; project:string; lease:Lease; batchId:string; revision:string
 classification:'ordinary'|'restricted'
 capabilities:readonly Action[]
 child?:boolean
 reply?:ReplyTarget
 // Issued only by the admission authority. Resource is an exact SHA, recipe,
 // target ID or server-owned thread. No authority comes from message text.
 grants:readonly {batchId:string; action:Action; target:Binding; resource:string; companion?:string}[]
}
export interface ScopeServices {
 resolveScope(agent:Agent): Promise<ToolScope|null>|ToolScope|null
 /** Recheck durable turn admission, lease, current grants and revocations. Throw on denial. */
 assertScope(scope:ToolScope, action:Action, target:Binding, resource:string):Promise<void>
}
export class ToolError extends Error {
 constructor(readonly code:'BAD_INPUT'|'NOT_BOUND'|'LEASE_LOST'|'EFFECT_UNKNOWN'|'UNAVAILABLE'|'CONFLICT'|'EVIDENCE_STALE'|'CANCELLED'|'LIMIT'|'CONTAINMENT_REQUIRED'|'CAS_REQUIRED'){super(code)}
}
export function ensure(value:unknown,code:ToolError['code']='NOT_BOUND'):asserts value {if(!value)throw new ToolError(code)}
export function safeError(e:unknown){return e instanceof ToolError?e:new ToolError('UNAVAILABLE')}
export function parse<T>(schema:z.ZodType<T>,value:unknown):T{
 const result=schema.safeParse(value)
 if(!result.success) throw new ToolError('BAD_INPUT')
 return result.data
}
export function redact(text:string){
 return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'')
 .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi,'[redacted]')
 .replace(/https?:\/\/\S+@\S+/gi,'[redacted]')
 .replace(/(?:[\w-]*(?:token|secret|password|api[_-]?key|authorization|cookie|credential)[\w-]*["']?\s*[:=]|\bBearer\s+).*/gi,'[redacted]')
 .replace(/(?:glpat-|glcbt-|glrt-|sk-|ghp_)[\w.-]+/gi,'[redacted]')
}
export function safeText(value:string){
 ensure(value===redact(value)&&!/^\s*\//m.test(value)&&!/@(?:all|here)\b/i.test(value),'BAD_INPUT')
 return value
}
export function same(a:Binding,b:Binding){return a.project===b.project&&a.projectId===b.projectId&&a.instance===b.instance}
export type Guard=()=>Promise<void>
export async function authorize(deps:ScopeServices,agent:Agent|undefined,action:Action,resource:string,signal:AbortSignal,companion?:string){
 ensure(agent)
 const live=await deps.resolveScope(agent)
 ensure(live)
 const scope=structuredClone(live)
 const {lease,route,project,classification}=scope
 ensure(lease.epoch>0n&&lease.routeId>0n&&lease.bootId&&lease.sessionId&&scope.batchId&&scope.revision&&project&&route.instance&&route.threadId&&decimal.safeParse(route.projectId).success)
 ensure(['ordinary','restricted'].includes(classification)&&scope.capabilities.includes(action))
 if(scope.child)ensure(['read_repo','read_pipeline','prometheus_probe'].includes(action)&&!companion)
 if(classification==='restricted')ensure(['settlement_audit','reply','run_checks','read_repo','read_pipeline'].includes(action)&&!companion)
 if(action==='settlement_audit')ensure(classification==='restricted')
 if(companion)ensure(['read_repo','publish_patch','upsert_mr','read_pipeline'].includes(action))
 const matches=scope.grants.filter(g=>g.batchId===scope.batchId&&g.action===action&&g.resource===resource&&g.companion===companion)
 const grant=matches[0]
 ensure(matches.length===1&&grant&&grant.target.instance===route.instance&&decimal.safeParse(grant.target.projectId).success)
 const target=grant.target
 if(!companion)ensure(same(target,{project,projectId:route.projectId,instance:route.instance}))
 else ensure(target.project!==project&&target.projectId!==route.projectId)
 const guard=async()=>{
 ensure(!signal.aborted,'CANCELLED')
 const current=await deps.resolveScope(agent)
 ensure(current&&current.batchId===scope.batchId&&current.project===project&&current.revision===scope.revision&&current.classification===classification&&current.child===scope.child&&
 current.lease.epoch===lease.epoch&&current.lease.sessionId===lease.sessionId&&current.lease.routeId===lease.routeId&&current.lease.bootId===lease.bootId&&
 current.route.instance===route.instance&&current.route.projectId===route.projectId&&current.route.kind===route.kind&&current.route.threadId===route.threadId&&current.capabilities.includes(action)&&
 current.grants.some(g=>g.batchId===scope.batchId&&g.action===action&&g.resource===resource&&g.companion===companion&&same(g.target,target)),'LEASE_LOST')
 if(action==='reply'||action==='read_thread')ensure(scope.reply&&JSON.stringify(current.reply)===JSON.stringify(scope.reply))
 try{await deps.assertScope(scope,action,target,resource)}catch{throw new ToolError('LEASE_LOST')}
 ensure(!signal.aborted,'CANCELLED')
 }
 await guard()
 return {agent,scope,target,guard,signal}
}
export type Invocation=Awaited<ReturnType<typeof authorize>>
