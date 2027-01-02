import { isSkillName, type SkillRegistration } from '@deepseek-ai/dsh-skill'
import { parse } from 'yaml'
import { z } from 'zod'
import { check, SafeError } from '../contracts/errors.js'
import { filePath, nameSchema, providerIdSchema, refSchema } from '../contracts/domain.js'
import type { GitLabClient } from '../tools/gitlab.js'
import { ruleSchema } from './policy.js'

const yaml = (text:string):unknown => parse(text,{maxAliasCount:0,uniqueKeys:true,stringKeys:true})
const observation = z.strictObject({
  projectId:providerIdSchema, ref:refSchema, job:z.string().min(1).max(255), artifact:filePath,
  source:z.enum(['push','api','schedule','web']).default('push'),
  maxAgeSeconds:z.number().int().positive().max(86400), after:z.iso.datetime({offset:true}).optional(),
})
export const agentSchema = z.strictObject({
  token:nameSchema, mention:z.string().regex(/^@[\w.-]+$/).toLowerCase(), priority:z.number().default(0),
  projects:z.array(z.string().min(1).max(255)).min(1), rules:z.array(ruleSchema).min(1),
  enabled:z.boolean().default(true), observations:z.record(nameSchema,observation).default({}),
  output:z.strictObject({mode:z.literal('status_only'), observation:nameSchema,
    template:z.string().regex(/^[A-Za-z0-9 ._-]{1,80}: \{status\}$/)}).optional(),
})
export interface Catalog extends z.output<typeof agentSchema> {
  id:string
  prompt:string
  skills:SkillRegistration[]
}

export async function revision(hub:GitLabClient) {
  const {hubRef,hubProjectId} = hub.config
  const head = await hub.head(hubProjectId,hubRef)
  if (head) {
    check(head.protected,'HUB_INVALID')
    return head.commit.id
  }
  const repo = await hub.request('/projects/'+hubProjectId)
  check(z.object({empty_repo:z.literal(true)}).safeParse(repo).success,'HUB_INVALID')
  return ''
}

function skill(path:string,text:string):SkillRegistration {
  const name = path.split('/').at(-2)!
  check(isSkillName(name),'HUB_INVALID')
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(text)
  const meta = front ? z.object({name:z.literal(name),description:z.string().min(1)}).parse(yaml(front[1])) :
    {description:text.split('\n')[0].replace(/^#+\s*/,'') || name}
  return {name,description:meta.description,content:front?.[2]??text,source:'project-dsh'}
}

export async function hubCatalog(hub:GitLabClient,sha:string):Promise<Catalog[]> {
  try {
    const paths = sha ? (await hub.files(sha)).sort() : []
    const read = (path:string)=>hub.read(sha,path)
    const shared = await Promise.all(paths.filter(p=>/^shared\/skills\/[^/]+\/SKILL\.md$/.test(p))
      .map(async path=>skill(path,await read(path))))
    const agents:Catalog[] = []
    for (const path of paths) {
      const match = /^agents\/([^/]+)\/agent\.yaml$/.exec(path)
      if (!match) continue
      const id = nameSchema.parse(match[1])
      const spec = agentSchema.parse(yaml(await read(path)))
      if (!spec.enabled) continue
      check(Object.hasOwn(hub.config.tokens,spec.token) && !agents.some(a=>a.mention===spec.mention),'HUB_INVALID')
      if (spec.output) check(Object.hasOwn(spec.observations,spec.output.observation),'HUB_INVALID')
      for (const {report} of spec.rules) {
        if (report) check(!spec.output && Object.hasOwn(spec.observations,report.observation),'HUB_INVALID')
      }
      const prefix = 'agents/'+id+'/'
      const prompt = paths.includes(prefix+'PROMPT.md') ? await read(prefix+'PROMPT.md') : ''
      const skills = [...shared]
      for (const file of paths) {
        if (!file.startsWith(prefix) || !/^skills\/[^/]+\/SKILL\.md$/.test(file.slice(prefix.length))) continue
        const entry = skill(file,await read(file))
        check(!skills.some(s=>s.name===entry.name),'HUB_INVALID')
        skills.push(entry)
      }
      agents.push({...spec,id,prompt,skills})
    }
    if (!paths.length && hub.config.tokens.admin) agents.push({
      ...agentSchema.parse({token:'admin',mention:'@detent-admin',projects:['*'],
        rules:[{events:['note','issue'],actions:['create','open']}]}),
      id:'admin',skills:[],prompt:'Administer GitLab for the requesting hub Maintainer. Bootstrap this hub on its first branch and protect that branch. '+
        'Each agent lives at agents/<id>/agent.yaml (strict keys only: token, mention, priority, projects, enabled, observations, output, rules) '+
        'with optional PROMPT.md and skills/<name>/SKILL.md (plus shared/skills/<name>/SKILL.md). '+
        'Each rule allows only: events ([issue, note, merge_request, push, pipeline]), projects, refs, targets, actions, statuses, route (thread|mr|task), task, report. '+
        'Note: pipeline events match via statuses (e.g. [failed, success] with route: mr), whereas issue/note/merge_request match via actions. '+
        'Keep agents/admin/agent.yaml (token: admin, mention: "@detent-admin", projects: ["*"], rules: [{events: [issue, note], actions: [open, create]}]). '+
        'When creating users via POST /users, set skip_confirmation: true so accounts are confirmed for Git and CI. '+
        'When attaching webhooks via POST /projects/:id/hooks (or /groups/:id/hooks if supported), omit url and token to inherit Detent settings.',
    })
    return agents.sort((a,b)=>b.priority-a.priority)
  } catch { throw new SafeError('HUB_INVALID') }
}
