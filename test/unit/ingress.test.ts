import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { loadConfig, enrollmentSchema } from '../../src/config.js'
import { fingerprint } from '../../src/db/ingress.js'
import type { Store } from '../../src/db/index.js'
import { createGitLabAdapter } from '../../src/ingress/gitlab.js'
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
