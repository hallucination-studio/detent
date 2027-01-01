import { expect, it, vi } from 'vitest'
import { issue, note, runtime, sha } from '../runtime.js'

it('admits before inference, overlaps projects and threads, serializes followups, and deduplicates retries', async () => {
  const r = await runtime()
  const gate = Promise.withResolvers<void>()
  r.model.gate = gate.promise
  try {
    const replies = await Promise.all([r.post(issue(1),'a'),r.post(issue(1),'a'),r.post(issue(2),'b'),
      r.post(issue(1,2),'a'),r.post(note(1),'c')])
    expect(replies.map(x=>x.status)).toEqual([202,202,202,202,202])
    await vi.waitFor(()=>expect(r.model.requests).toHaveLength(3),{timeout:4000})
    expect(r.posts).toHaveLength(0)
    gate.resolve()
    await vi.waitFor(()=>expect(r.posts).toHaveLength(4),{timeout:4000})
    expect(r.posts.filter(p=>p.path.endsWith('/1/issues/1/notes'))).toHaveLength(2)
  } finally { gate.resolve(); await r.close() }
})

const project = issue(1).project
const push = {object_kind:'push',user_id:8,project,before:'0'.repeat(40),after:sha,ref:'refs/heads/main'}
const pipeline = {object_kind:'pipeline',user:{id:9},project,object_attributes:{id:5,sha,ref:'fix',status:'failed'}}
const mr = {object_kind:'merge_request',project,user:{id:8},object_attributes:{iid:7,id:70,action:'open',title:'fix export'}}

it('loads shared and local skills and correlates bot pipeline feedback to the existing MR session', async ()=>{
  const r = await runtime()
  try {
    const host = ()=>r.service.hosts.get('worker')!
    expect(await (await r.post(push,'empty')).json()).toMatchObject({receipt:{suppressed:true}})
    expect((await r.post(mr,'open')).status).toBe(202)
    await vi.waitFor(()=>expect(r.posts).toHaveLength(1))
    r.files.set('agents/worker/agent.yaml',JSON.stringify({
      token:'bot',mention:'@worker',projects:['services/*'],rules:[
        {events:['push'],refs:['refs/*/ma*n'],task:'Release'},
        {events:['pipe*'],statuses:['fail*'],route:'mr'},
      ],
    }))
    r.files.set('agents/worker/skills/deploy/SKILL.md','---\nname: deploy\ndescription: ship safely\n---\nRead logs')
    r.files.set('shared/skills/common/SKILL.md','# Shared')
    r.hub.revision='b'.repeat(40)
    for (const [event,key] of [[push,'one'],[push,'two'],[push,'one'],[pipeline,'failed']] as const)
      expect((await r.post(event,key)).status).toBe(202)
    await vi.waitFor(()=>expect(r.posts).toHaveLength(2),{timeout:3500})
    expect(r.model.requests).toHaveLength(4)
    const prompts = r.model.requests.slice(1).map(req=>JSON.stringify(req.messages))
    expect(prompts.some(p=>p.includes('pipeline') && p.includes('fix export'))).toBe(true)
    expect((await host().ctx.skills.list()).map(s=>s.name).sort()).toEqual(['common','deploy'])
    expect(host().ctx.im.sessions.list()).toHaveLength(3)
    expect(r.posts[1].path).toMatch(/\/merge_requests\/7\/notes$/)
    r.hub.protected=false
    expect((await r.post(mr,'denied')).status).toBe(503)
    r.hub.protected=true
    r.hub.revision='c'.repeat(40)
    r.files.delete('agents/worker/agent.yaml')
    expect(await (await r.post(mr,'removed')).json()).toMatchObject({receipt:{suppressed:true}})
    expect(host()).toBeUndefined()
  } finally {await r.close()}
})

it('rejects forged or misbound hooks, suppresses echoes and replies in the source discussion',async ()=>{
  const r = await runtime()
  try {
    expect((await r.post(issue(2),'a','invalid')).status).toBe(401)
    expect((await r.post({...issue(2,2),project_id:1},'a')).status).toBe(403)
    expect((await r.post({...note(2),user:{id:9}},'self')).status).toBe(202)
    const discussion = note(2,'@worker verify')
    Object.assign(discussion.object_attributes,{discussion_id:'abc123'})
    expect((await r.post(discussion,'note')).status).toBe(202)
    await vi.waitFor(()=>expect(r.posts).toHaveLength(1))
    expect(r.posts[0].path).toMatch(/issues\/2\/discussions\/abc123\/notes$/)
    expect(r.model.requests).toHaveLength(1)
    const tools = r.model.requests[0].tools?.map(t=>t.name)
    expect(tools).toContain('gitlab_api')
    expect(tools).not.toContain('im_send')
    const commitNote = {
      object_kind:'note',project,user:{id:8},
      object_attributes:{id:301,noteable_type:'Commit',commit_id:sha,discussion_id:'disc1',author_id:8,note:'review commit'},
    }
    expect((await r.post(commitNote,'commit-disc')).status).toBe(202)
    await vi.waitFor(()=>expect(r.posts).toHaveLength(2))
    expect(r.posts[1].path).toMatch(new RegExp(`repository/commits/${sha}/discussions/disc1/notes$`))
  } finally {await r.close()}
})

it('ignores non-project group events, unknown mentions and echoes from every token',async ()=>{
  const r=await runtime()
  try {
    for (const id of [9,10]) {
      const user={id}
      for (const event of [{...mr,user},{...note(1),user},{...push,user_id:id}])
        expect(await (await r.post(event,event.object_kind)).json()).toMatchObject({receipt:{suppressed:true}})
    }
    for (const event of [{object_kind:'group_member'},note(1,'@other hello'),note(1,'@worker-extra')])
      expect(await (await r.post(event,'skip')).json()).toMatchObject({receipt:{suppressed:true}})
    expect(r.model.requests).toHaveLength(0)
  } finally {await r.close()}
})

it('drains queued discussions to their own targets across rapid revisions while another agent keeps working',async ()=>{
  const r=await runtime()
  const gate=Promise.withResolvers<void>()
  const discussion=(id:string)=>{
    const event=note(1,'@worker '+id)
    return {...event,object_attributes:{...event.object_attributes,discussion_id:id}}
  }
  try {
    r.files.set('agents/peer/agent.yaml',JSON.stringify({
      token:'bot',mention:'@peer',projects:['*'],rules:[{events:['note']}],
    }))
    r.hub.revision='b'.repeat(40)
    await r.post(note(2,'@peer start'),'start')
    await vi.waitFor(()=>expect(r.posts).toHaveLength(1))
    const peer=r.service.hosts.get('peer')
    const worker=r.service.hosts.get('worker')
    r.model.gate=gate.promise
    await r.post(discussion('first'),'first')
    await vi.waitFor(()=>expect(r.model.requests).toHaveLength(2))
    await r.post(discussion('second'),'second')
    await r.post(discussion('third'),'third')
    r.model.gate=undefined
    for (const revision of ['c','d']) {
      r.files.set('agents/worker/PROMPT.md','Revision '+revision)
      r.hub.revision=revision.repeat(40)
      expect((await r.post(note(2,'@peer continue'),revision)).status).toBe(202)
      expect(r.service.hosts.get('peer')).toBe(peer)
      expect(r.service.hosts.has('worker')).toBe(false)
    }
    await vi.waitFor(()=>expect(r.posts).toHaveLength(3))
    gate.resolve()
    await vi.waitFor(()=>expect(r.service.hosts.get('worker')?.catalog.prompt).toBe('Revision d'),{timeout:4000})
    expect(r.service.hosts.get('worker')).not.toBe(worker)
    expect(r.posts.slice(3).map(p=>p.path)).toEqual(['first','second','third'].map(d=>'/api/v4/projects/1/issues/1/discussions/'+d+'/notes'))
  } finally {gate.resolve();await r.close()}
})

it('rejects invalid agent bindings and ambiguous mentions before replacing any host',async ()=>{
  const r=await runtime()
  try {
    const worker=r.service.hosts.get('worker')
    for (const [key,token,mention] of [['b','missing','@new'],['c','bot','@Worker']]) {
      r.files.set('agents/extra/agent.yaml',JSON.stringify({token,mention,projects:['*'],rules:[{events:['*']}]}))
      r.hub.revision=key.repeat(40)
      expect((await r.post(issue(1),key)).status).toBe(503)
      expect(r.service.hosts.get('worker')).toBe(worker)
    }
    expect(r.model.requests).toHaveLength(0)
  } finally {await r.close()}
})
