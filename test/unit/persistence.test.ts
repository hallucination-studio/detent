import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError, SessionReadOnlyError, SessionOwnershipLostError } from '@deepseek-ai/dsh-session-persistence'
import { expect, it } from 'vitest'
import { MysqlPersistence, type History } from '../../src/dsh/mysql-persistence.js'
import type { SafeJSON } from '../../src/contracts/domain.js'

it('excludes writers, detaches events, fences stale flush and reopens the committed prefix', async () => {
  const id = SessionId(randomUUID())
  let header: SafeJSON | undefined
  let owner: string | undefined
  const events: SafeJSON[] = []
  const history: History = {
    id, async stat() { return header ? { header, count: events.length } : undefined },
    async acquire(token, meta) {
      if (owner) throw { code: 'already_owned' }
      owner = token
      header ??= meta
    },
    async check(token) { if (token !== owner) throw Error('ownership_lost') },
    async read(offset, n) { return events.slice(offset,offset+n) },
    async append(token, offset, batch) {
      await this.check(token)
      expect(offset).toBe(events.length)
      events.push(...batch)
    },
    async release(token) { if (owner === token) owner = undefined },
  }
  const ctx = new Context()
  const service = new MysqlPersistence(ctx, history)
  const meta = { id, version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded:false } as const
  await expect(service.create({...meta,isSeeded:true})).rejects.toThrow()
  const writer = await service.create(meta)
  await expect(service.open(id,'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
  const reader = await service.open(id,'read')
  await expect(reader.flush()).rejects.toBeInstanceOf(SessionReadOnlyError)
  await expect(reader.append([])).rejects.toBeInstanceOf(SessionReadOnlyError)
  const event: SessionEvent = { type:'turn/start', seq:SessionSeq(0), time:1, data:{turn:1} }
  const pending = writer.append([event])
  event.data.turn = 2
  await service.flush()
  await pending
  await expect(writer.append([event])).rejects.toThrow()
  expect((await reader.read()).events[0].data).toEqual({turn:1})
  const revision = (await service.list())[0].revision
  await Promise.all([writer.close(),writer.close()])
  const next = await service.open(id,'write')
  expect((await service.stat(id))?.revision).toBe(revision)
  expect(await service.stat(SessionId(randomUUID()))).toBeUndefined()
  owner = randomUUID()
  await expect(next.flush()).rejects.toBeInstanceOf(SessionOwnershipLostError)
  await expect(service.flush()).rejects.toBeInstanceOf(AggregateError)
  await next.close()
  await reader.close()
  await ctx.fiber.dispose()
})
