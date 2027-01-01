import { z } from 'zod'
import { reportSchema, type Envelope } from '../contracts/domain.js'
import type { Catalog } from './catalog.js'

const patterns = z.array(z.string().min(1).max(255)).min(1)
export const ruleSchema = z.strictObject({
  events:patterns, projects:patterns.optional(), refs:patterns.optional(), targets:patterns.optional(),
  actions:patterns.optional(), statuses:patterns.optional(), task:z.string().optional(),
  route:z.enum(['thread','mr','task']).optional(),
  report:reportSchema.optional(),
})
export type Rule = z.infer<typeof ruleSchema>

// Whole-string matching, including '/' within a star. No regex backtracking.
export function matches(pattern:string,value:string) {
  const states = new Uint8Array(value.length + 1)
  states[0] = 1
  for (const char of pattern.split('')) {
    if (char === '*') {
      for (let i=1;i<=value.length;i++) states[i] ||= states[i-1]
    } else {
      for (let i=value.length;i>0;i--) states[i] = char === value[i-1] ? states[i-1] : 0
      states[0] = 0
    }
  }
  return !!states[value.length]
}

const accepts = (patterns?:string[],value?:string) =>
  !patterns || (value!==undefined && patterns.some(p=>matches(p,value)))

export function select(catalogs:Catalog[],e:Envelope,hubId:string) {
  const mentions = e.evidence.text?.match(/(?<![\w@])@[\w.-]+/g)?.map(m=>m.replace(/\.+$/,'').toLowerCase()) ?? []
  const addressed = mentions.length>0 && (e.event==='note' || catalogs.some(c=>mentions.includes(c.mention)))
  for (const agent of catalogs) {
    if (addressed && !mentions.includes(agent.mention)) continue
    if (agent.token==='admin' && (e.projectId!==hubId || !mentions.includes(agent.mention) || e.origin!=='webhook')) continue
    if (!accepts(agent.projects,e.project)) continue
    const rule = agent.rules.find(r=>accepts(r.events,e.event) && accepts(r.projects,e.project) &&
      accepts(r.refs,e.ref) && accepts(r.targets,e.evidence.target) && accepts(r.actions,e.action) && accepts(r.statuses,e.status))
    if (rule) return {agent,rule}
  }
}
