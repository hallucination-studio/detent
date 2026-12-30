import { randomUUID } from 'node:crypto'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import type { SafeJSON, WakeBatch } from '../../src/contracts/domain.js'
import { createDshHost } from '../../src/dsh/compose.js'
import type { History } from '../../src/dsh/mysql-persistence.js'
import { sourceLabel, restoreMessage, wakeMessage } from '../../src/dsh/sources.js'

class Offline extends LlmAdapter {
  async *stream(): AsyncIterable<StreamChunk> {
    yield { type:'block-start', index:0, blockType:'text' }
    yield { type:'text-delta', index:0, text:'ok' }
    yield { type:'block-end', index:0, block:{type:'text',text:'ok'} }
    yield { type:'finish', reason:{kind:'stop'} }
  }
}
const batch: WakeBatch = {
  id:randomUUID(), eventIds:[9007199254740993n], origin:'ci', project:'example', revision:'a',
  lease:{routeId:1n,bootId:randomUUID(),epoch:1n,sessionId:randomUUID()},
  route:{instance:'example',projectId:'1',kind:'mr',threadId:'1'},
}

it('retains generated identity and only the opaque source reference', () => {
  const message = wakeMessage(batch, null)
  expect(message.source).toEqual({kind:'detent-ci',delivery:batch.id})
  expect(sourceLabel(message)).toBe('detent-ci')
  expect(JSON.stringify(message)).toContain('9007199254740993')
  expect(restoreMessage(batch,JSON.parse(JSON.stringify(message)))).toEqual(message)
  expect(() => restoreMessage({...batch,id:'another'},JSON.parse(JSON.stringify(message)))).toThrow()
})

it('runs a real Cordis turn, durably splices, drains and cold resumes', async () => {
  let header: SafeJSON | undefined
  let owner: string | undefined
  const events: SafeJSON[] = []
  const history: History = {
    id:batch.lease.sessionId, async stat(){return header ? {header,count:events.length}:undefined},
    async acquire(token, meta){expect(owner).toBeUndefined(); owner=token; header ??= meta},
    async check(token){expect(token).toBe(owner)},
    async release(token){await this.check(token);owner=undefined},
    async append(token,offset,rows){await this.check(token);expect(offset).toBe(events.length);events.push(...rows)},
    async read(offset,n){return events.slice(offset,offset+n)},
  }
  const open = () => createDshHost({history,signal:AbortSignal.timeout(10000),skillRoots:[],allow:[],
    register(ctx){expect(ctx.tools).toBeDefined()},adapter:new Offline()})
  const first = await open()
  const message = wakeMessage(batch,null)
  try {
    first.followup(message)
    await first.flush()
    expect((await first.log()).some(e=>e.type==='agent/inbox/spliced' && e.data.inserted[0]?.id===message.id)).toBe(true)
    await first.idle()
    await first.flush()
    expect((await first.log()).at(-1)).toMatchObject({type:'turn/end',data:{reason:{kind:'completed'}}})
  } finally {await first.close()}
  const second = await open()
  try {
    expect((await second.log()).filter(e=>e.type==='user/message' && e.data.id===message.id)).toHaveLength(1)
  } finally {await second.close()}
})
