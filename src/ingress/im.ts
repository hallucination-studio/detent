import type { Context } from '@deepseek-ai/cordis'
import { Adapter, defineMode, ElementRegistry, h, PlatformError, Satori, type SendContext, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import Im, { type ImComposition, type ImMessageKey, type ImOutcome } from '@deepseek-ai/dsh-im'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { envelopeSchema, type Envelope, reportSchema, replyTargetSchema, type ReplyTarget } from '../contracts/domain.js'
import { check } from '../contracts/errors.js'
import type { Catalog } from '../hub/catalog.js'
import type { Rule } from '../hub/policy.js'
import type { GitLabClient } from '../tools/gitlab.js'
import { z } from 'zod'
import { identity } from './adapter.js'

type Text = {node:string;draft:string;payload:string}
const markdown = defineMode<Text>()({
  id:'markdown',limits:{},
  elements:new ElementRegistry<Text>()
    .register('text',el=>el.attrs.content)
    .register('p',(el,ctx)=>ctx.render(el.children).join(''))
    .register('br',()=>'\n'),
  assemble:nodes=>[nodes.join('')],
  serialize:msg=>msg.draft,
})

const chatId = (target:ReplyTarget) => [target.projectId,target.kind,target.iid].join(':')

export async function mountGitLab(ctx:Context, git:GitLabClient, botId:string, catalog:Catalog,
  workspace:Workspace, composition:ImComposition) {
  const {output} = catalog
  const id = 'gitlab:'+catalog.id
  await ctx.plugin(Satori)
  await ctx.plugin(class GitLabBot extends Adapter {
    readonly modes = {markdown}
    readonly modeOrder = ['markdown']
    constructor(scope:Context) {
      super(scope,{}, {id,platform:'gitlab'})
      this.selfId = botId
    }
    async connect() { this.online() }
    resourceScope(target:Target) { return target.chat.id }
    async upload():Promise<never> { throw new PlatformError('invalid','Text only') }
    classify() { return new PlatformError('fatal','GitLab publication failed') }
    async sendPayload(payload:unknown,target:Target,{options}:SendContext) {
      const reply = replyTargetSchema.parse(target.referrer)
      check(chatId(reply)===target.chat.id && typeof payload==='string')
      const note = await git.reply(reply,payload,options.idempotencyKey,options.signal)
      return {kind:'note',id:note,time:Date.now()}
    }
  })
  const bot = ctx.bots.find(bot=>bot.id===id)!
  await ctx.plugin(Im,Im.Config({maxInputBytes:1048576}))
  ctx.im.sources.provide({id:'gitlab',bot:id,writable:true})
  ctx.im.outputs.register({
    id:'gitlab',
    begin:(_,io)=>({
      update() {},
      async end({status,session,segments,turn,trigger}) {
        const last = segments.at(-1)
        if (status!=='done') return
        if (session.meta?.report && !output) {
          const {projectId,issue,observation,sha,pipeline} = reportSchema.extend({
            sha:z.string(),pipeline:z.string()}).parse(session.meta.report)
          const result = await git.observe(catalog.observations[observation],AbortSignal.timeout(20000),undefined,sha,pipeline)
          await git.reply({projectId,kind:'issue',iid:issue},observation+' status: '+result,
            identity(session.sessionId,String(turn)))
          return
        }
        let text = last?.kind==='text' ? last.text : ''
        if (output) {
          const observation = segments.findLast(part=>part.kind==='tool' && part.name==='observe')
          let value = 'unknown'
          if (observation?.kind==='tool' && observation.status==='done' && observation.result) {
            try {
              value = z.strictObject({name:z.literal(output.observation),status:z.enum(['pass','fail','unknown','suppressed'])})
                .parse(JSON.parse(observation.result)).status
            } catch { /* No verified result. */ }
          }
          text = output.template.replace('{status}',value)
        }
        if (!text.trim()) return
        const {reply} = envelopeSchema.parse(trigger?.referrer)
        check(reply)
        await io.send(h.text(git.redact(text)),{referrer:reply,operationId:identity(session.sessionId,String(turn))})
      },
    }),
  })

  async function deliver(event:Envelope,rule:Rule) {
    if (rule.route==='mr') {
      event.reply = await git.pipelineTarget(event)
      if (!event.reply) return {suppressed:true}
    }
    if (rule.route==='task') delete event.reply
    if (output) delete event.evidence.text
    event.instruction = rule.task
    if (rule.report && event.event==='pipeline' && catalog.observations[rule.report.observation].projectId===event.projectId)
      event.report = rule.report
    const time = Date.parse(event.receivedAt)
    const chat = event.reply ? chatId(event.reply) : event.projectId+':task:'+event.key
    await bot.receive(bot.session({type:'message',id:event.key,timestamp:time,message:{
      id:event.key,time,chat:{type:'group',id:chat},sender:{id:event.event==='pipeline'?'ci':event.actorId??event.origin},
      mentions:{self:true,all:false,users:[]},content:h('message',h.text(event.evidence.text??event.event)),
      referrer:event,raw:null,
    }}))
    return {id:event.key,agent:catalog.id}
  }

  ctx.on('im/message',async (input):Promise<ImOutcome>=>{
    const event = envelopeSchema.parse(input.message.referrer)
    const {reply,projectId,instance,key} = event
    const thread = {projectId,instance,kind:reply?.kind??'task',threadId:reply?.iid??key}
    const report = event.report && {...event.report,sha:event.evidence.sha,pipeline:event.providerObject.id}
    const chat = input.message.chat.key
    const session = await ctx.im.sessions.ensure({
      key:chat,owner:'gitlab',composition,chat,meta:{thread,...(report && {report})},
      output:reply||report?'gitlab':'none',ephemeral:!reply,
    })
    // IM remembers one trigger per session. Never replace it under a queued followup.
    await ctx.agents.get(session.sessionId)?.whenIdle()
    await input.deliver(session.sessionId,{mode:'followup',trigger:input.message,
      content:[{type:'text',text:JSON.stringify(event)}]})
    await workspace.attachSession(session.sessionId)
    return {kind:'handled',by:'gitlab',sessions:[session.sessionId]}
  })

  const receiving = new Set<Promise<unknown>>()
  return {
    admit(event:Envelope,rule:Rule) {
      const pending = deliver(event,rule)
      receiving.add(pending)
      return pending.finally(()=>receiving.delete(pending))
    },
    async drain() {
      await Promise.allSettled(receiving)
      await ctx.im.intake.idle()
      await ctx.im.sessions.whenRecovered()
      await Promise.all(ctx.agents.list().map(agent=>agent.whenIdle()))
      await ctx.im.outputs.dispose()
      await ctx.im.intake.drainAnnouncements()
    },
    inspect(key:string) {
      const state = ctx.im.store.state((id+'|'+key) as ImMessageKey)
      if (!state) return null
      const event = envelopeSchema.parse(state.message.referrer)
      const sessions = ctx.im.sessions.forChat(state.message.chat.key).map(s=>s.sessionId)
      return {id:key,project:event.project,event:event.event,origin:event.origin,sessions,
        dispatch:state.dispatch,outcome:state.outcome}
    },
  }
}
