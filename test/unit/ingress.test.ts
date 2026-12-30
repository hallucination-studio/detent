import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { loadConfig, enrollmentSchema } from '../../src/config.js'
import { fingerprint } from '../../src/db/ingress.js'
import type { Store } from '../../src/db/index.js'
import { createGitLabAdapter, parseInvocation, verifyHuman, type CanonicalHuman } from '../../src/ingress/gitlab.js'
import { createImAdapter } from '../../src/ingress/im.js'
import { startService } from '../../src/main.js'

const binding=enrollmentSchema.parse({installationId:'primary',instance:'https://git.example.invalid',project:'demo',
  projectId:'17',botId:'4',humans:['9'],hubProjectId:'1',protectedRef:'main',retryHeader:'idempotency-key'})
const secret=randomUUID()
const gitlab=createGitLabAdapter({enrollments:[binding],secrets:()=>[secret]})
const issue=(project=17,description='normal evidence')=>({installationId:'primary',
  headers:{'x-gitlab-token':secret,'x-gitlab-event':'Issue Hook','idempotency-key':'delivery-one'},
  body:Buffer.from(JSON.stringify({object_kind:'issue',project:{id:project},user:{id:9},
    object_attributes:{id:12,iid:7,action:'open',description}}))})

it('keeps a stable dedup key across deliveries but gives a conflicting body a different fingerprint',async()=>{
  const first=await gitlab.authenticateAndNormalize(issue())
  const again=await gitlab.authenticateAndNormalize(issue())
  const changed=await gitlab.authenticateAndNormalize(issue(17,'changed evidence'))
  expect(first.origin).toBe('webhook')
  expect(first.key).toBe(changed.key)
  expect(fingerprint(first)).toEqual(fingerprint({...again,receivedAt:'2026-01-01T00:00:00Z'}))
  expect(fingerprint(changed)).not.toEqual(fingerprint(first))
  expect(JSON.stringify(first)).not.toContain('normal evidence')
})

it('rejects cross-project hooks even when the installation secret is correct',async()=>{
  await expect(gitlab.authenticateAndNormalize(issue(18))).rejects.toMatchObject({code:'NOT_BOUND'})
})

it('rejects stale IM evidence before resolving a human',async()=>{
  const resolveCurrentHuman=vi.fn(async ()=>'9')
  const now=new Date('2026-01-01T00:00:00Z')
  const adapter=createImAdapter({binding,channel:'ops',now:()=>now,resolveCurrentHuman,
    verify:async()=>({installationId:'primary',channel:'ops',thread:'thread',sender:'sender',eventId:'message',sentAt:+now-300001})})
  await expect(adapter.authenticateAndNormalize({installationId:'primary',headers:{},body:Buffer.from('{}')}))
    .rejects.toMatchObject({code:'UNAUTHORIZED'})
  expect(resolveCurrentHuman).not.toHaveBeenCalled()
})

it('starts with migrated storage and scoped hub credentials, then drains before closing storage',async()=>{
  const root=await mkdtemp(join(tmpdir(),'detent-start-'))
  try {
    const hooks=join(root,'hooks.json'), tokens=join(root,'gitlab.json'), primary=randomUUID(), secondary=randomUUID()
    await writeFile(hooks,JSON.stringify({primary:[secret],secondary:[randomUUID()]}),{mode:0o600})
    await writeFile(tokens,JSON.stringify({primary,secondary}),{mode:0o600})
    const config=loadConfig({DETENT_MODE:'dev',DETENT_HOOK_SECRETS_FILE:hooks,DETENT_GITLAB_TOKEN_FILE:tokens,
      DETENT_ENROLLMENTS:JSON.stringify([binding,{...binding,installationId:'secondary',project:'other',projectId:'18',hubProjectId:'2'}])})
    const stop=new AbortController(), order:string[]=[]
    config.port=0
    const store={migrate:async()=>{order.push('migrate')},close:async()=>{order.push('close')},
      hub:{active:async()=>({generation:0n,revision:null,blocked:false}),cas:async()=>{order.push('activate');return true}},
      pending:async()=>[],claim:async()=>{order.push('claim');stop.abort();return null},} as unknown as Store
    const fetcher:typeof fetch=async (input,init)=>{
      const url=new URL(String(input))
      expect(url.origin).toBe(binding.instance)
      const id=/\/projects\/([12])\//.exec(url.pathname)?.[1]
      expect(new Headers(init?.headers).get('PRIVATE-TOKEN')===(id==='1'?primary:secondary) && !!id).toBe(true)
      expect(init?.redirect).toBe('error')
      return Response.json(url.pathname.includes('/branches/')?{protected:true,commit:{id:'a'.repeat(40)}}:[])
    }
    await startService(config,stop.signal,{connect:async()=>store,fetch:fetcher})
    expect(order).toEqual(['migrate','activate','activate','claim','claim','close'])
  } finally {await rm(root,{recursive:true,force:true})}
})

it('parses explicit and natural multi-word @detent invocations while rejecting ambient mentions',()=>{
  expect(parseInvocation('@detent fix')).toEqual({action:'fix',target:undefined,instruction:'@detent fix'})
  expect(parseInvocation('@detent audit inc-1')).toEqual({action:'audit',target:'inc-1',instruction:'@detent audit inc-1'})
  expect(parseInvocation('@detent investigate and fix the 137-row export truncation regression against abc123'))
    .toEqual({action:'instruct',instruction:'investigate and fix the 137-row export truncation regression against abc123'})
  expect(parseInvocation('@detent Please check why pipeline 42 failed')).toEqual({
    action:'instruct',instruction:'Please check why pipeline 42 failed',
  })
  for(const text of [
    '@detent',
    '@detent   ',
    'cc @detent please fix this',
    'hello\n@detent fix this',
    '> @detent fix this',
    '@detent-bot fix this',
    '@detent123 fix this',
    'normal comment',
  ]) {
    expect(parseInvocation(text)).toBeNull()
  }
})

it('admits fresh unedited human natural multi-word notes and still rejects edited, stale, bot, system and nonmember notes',async()=>{
  const now=new Date('2026-01-01T00:01:00Z')
  const fresh='2026-01-01T00:00:30Z'
  const noteText='@detent investigate and fix the 137-row export truncation regression'
  const makeNote=(overrides:Record<string,unknown>={},userId=9)=>({
    installationId:'primary',
    headers:{'x-gitlab-token':secret,'x-gitlab-event':'Note Hook','idempotency-key':randomUUID()},
    body:Buffer.from(JSON.stringify({
      object_kind:'note',project:{id:17},user:{id:userId},
      issue:{id:12,iid:7},
      object_attributes:{id:55,noteable_type:'Issue',noteable_id:12,author_id:userId,action:'create',
        note:noteText,updated_at:fresh,system:false,...overrides},
    })),
  })
  const canonicalBase=(text=noteText):CanonicalHuman=>({
    projectId:'17',kind:'note',id:'55',thread:{instance:binding.instance,projectId:'17',kind:'issue',threadId:'7'},
    authorId:'9',updatedAt:fresh,createdAt:fresh,text,active:true,accessLevel:30,account:'human',original:true,
  })
  const readHuman=vi.fn(async(_b,req)=>canonicalBase(noteText) && {...canonicalBase(),...req,text:noteText})
  const adapter=createGitLabAdapter({enrollments:[binding],secrets:()=>[secret],readHuman,now:()=>now})

  const admitted=await adapter.authenticateAndNormalize(makeNote())
  expect(admitted.origin).toBe('direct-human')
  expect(admitted.actorId).toBe('9')
  expect(readHuman).toHaveBeenCalledTimes(1)

  // Ambient mention is webhook, never direct-human
  const ambient=await adapter.authenticateAndNormalize(makeNote({note:'please tell @detent to fix the bug'}))
  expect(ambient.origin).toBe('webhook')
  expect(readHuman).toHaveBeenCalledTimes(1)

  // Edited note (update action) is rejected
  await expect(adapter.authenticateAndNormalize(makeNote({action:'update'}))).rejects.toMatchObject({code:'NOT_BOUND'})

  // Bot & system notes stay suppressed webhooks
  const bot=await adapter.authenticateAndNormalize(makeNote({},4))
  expect(bot.origin).toBe('webhook')
  expect((bot.evidence as Record<string,unknown>).suppressed).toBe(true)
  const sys=await adapter.authenticateAndNormalize(makeNote({system:true}))
  expect(sys.origin).toBe('webhook')
  expect((sys.evidence as Record<string,unknown>).suppressed).toBe(true)

  // Non-member rejected
  await expect(adapter.authenticateAndNormalize(makeNote({},99))).rejects.toMatchObject({code:'NOT_BOUND'})

  // Stale note rejected
  const staleTime='2025-12-31T23:50:00Z'
  readHuman.mockResolvedValueOnce({...canonicalBase(),createdAt:staleTime,updatedAt:staleTime})
  await expect(adapter.authenticateAndNormalize(makeNote({updated_at:staleTime}))).rejects.toMatchObject({code:'EVIDENCE_STALE'})

  // verifyHuman directly rejects edited timestamps
  readHuman.mockResolvedValueOnce({...canonicalBase(),createdAt:'2026-01-01T00:00:00Z',updatedAt:fresh})
  await expect(verifyHuman({enrollments:[binding],secrets:()=>[secret],readHuman,now:()=>now},binding,
    {projectId:'17',kind:'note',id:'55',thread:{instance:binding.instance,projectId:'17',kind:'issue',threadId:'7'},authorId:'9',updatedAt:fresh},
    noteText)).rejects.toMatchObject({code:'EVIDENCE_STALE'})
})
