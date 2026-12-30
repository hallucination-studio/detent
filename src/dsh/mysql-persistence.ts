import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionPersistence, {
  SessionPersistenceRevision, SessionPersistenceNotFoundError, SessionAlreadyOwnedError,
  SessionAlreadyExistsError, SessionHandleClosedError, SessionReadOnlyError,
  SessionOwnershipLostError, assertContiguous, assertStoredId, assertVersion,
  materializeAppendBatch, materializeCreateHeader, validateStoredEvents,
  type SessionPersistenceCreateOptions, type SessionHandle, type SessionAccess,
} from '@deepseek-ai/dsh-session-persistence'
import type { SafeJSON } from '../contracts/domain.js'
import { StoreError, type HistoryHandle, type Store } from '../db/index.js'

// One repository bound by trusted code to one lease and one session. acquire,
// append and release must compare the handle token inside the DB transaction.
export interface History {
  id: string
  parent?: string
  stat(): Promise<{ header: SafeJSON, count: number } | undefined>
  acquire(token: string, create?: SafeJSON): Promise<void>
  read(offset: number, length: number): Promise<readonly SafeJSON[]>
  append(token: string, offset: number, events: readonly SafeJSON[]): Promise<void>
  check(token: string): Promise<void>
  release(token: string): Promise<void>
}

// Each DSH token refers to exactly one DB handle. The handle has its own
// writer UUID, checked under the route + session locks on every write/flush.
export function bindHistory(scope: ReturnType<Store['history']['scoped']>, id: string, parent?: string): History {
  const writers = new Map<string,HistoryHandle>()
  function writer(token: string) {
    const handle = writers.get(token)
    if (!handle) throw new StoreError('ownership_lost')
    return handle
  }
  return {
    id, parent,
    async stat() {
      try {
        const {header,eventCount} = await scope.stat(id)
        return {header,count:eventCount}
      } catch (error) {
        if (error instanceof StoreError && error.code === 'not_found') return undefined
        throw error
      }
    },
    async acquire(token, create) {
      const handle = create === undefined
        ? await scope.open(id,'write')
        : await scope.create(create,{parentId:parent})
      writers.set(token,handle)
    },
    async read(offset,length) {
      const reader = await scope.open(id,'read')
      try { return await reader.read(offset,offset+length) }
      finally { await reader.close() }
    },
    async append(token,offset,events) {
      if (events.length && (events[0] as {seq?:number})?.seq !== offset) throw new StoreError('invalid_sequence')
      await writer(token).append(events)
    },
    check: token => writer(token).flush(),
    async release(token) {
      const handle = writer(token)
      writers.delete(token)
      await handle.close()
    },
  }
}
type Options = { signal?: AbortSignal }
const lost = (id: SessionId) => new SessionOwnershipLostError(id)

// Provider failures may include raw transport diagnostics. Keep the structured
// failure boundary without copying those strings into the resumed transcript.
function safeEvent(event: SessionEvent): SessionEvent {
  const failure = { code:'UNAVAILABLE', message:'UNAVAILABLE' }
  if (event.type === 'turn/end' && event.data.reason.kind === 'error') {
    return {...event, data:{turn:event.data.turn,reason:{kind:'error',error:failure}}}
  }
  if (event.type === 'assistant/attempt' || event.type === 'assistant/message') {
    const stream = event.data.stream.map(record => {
      if (record.type !== 'chunk' || record.chunk.type !== 'finish' || record.chunk.reason.kind !== 'error') return record
      return {...record,chunk:{type:'finish' as const,reason:{kind:'error' as const,failure}}}
    })
    // Keep narrowed union branches so TS preserves each event's exact data shape.
    if (event.type === 'assistant/attempt') return {...event,data:{...event.data,stream}}
    return {...event,data:{...event.data,stream}}
  }
  return event
}

export class MysqlPersistence extends SessionPersistence {
  private failed = false
  private readonly instance = randomUUID()
  private readonly handles = new Set<SessionHandle>()
  constructor(ctx: Context, private readonly history: History) {
    super(ctx)
    // PersistedSessionData writes only pre-entry events. After entry the
    // provider owns live events, including the wake splice and turn end.
    ctx.on('session/event', (session, event) => {
      if (session.id !== history.id) return
      const writer = [...this.handles].find(h => h.access === 'write')
      if (!writer) { this.failed = true; return }
      void writer.append([safeEvent(event)]).catch(() => { this.failed = true })
    })
    ctx.on('session/flush', session => {
      if (session.id !== history.id) throw Error('NOT_BOUND')
      return this.flush()
    })
    ctx.effect(() => async () => {
      await Promise.all([...this.handles].map(h => h.close()))
    })
  }

  private validate(header: SessionHeader) {
    assertVersion(header)
    assertStoredId(SessionId(this.history.id), header)
    if (header.isSeeded || header.parentSession !== this.history.parent) throw Error('NOT_BOUND')
    return Object.freeze(header)
  }

  async stat(id: SessionId, options?: Options) {
    options?.signal?.throwIfAborted()
    if (id !== this.history.id) return undefined
    const row = await this.history.stat()
    if (!row) return undefined
    if (!Number.isSafeInteger(row.count) || row.count < 0) throw Error('BAD_HISTORY')
    return {
      header: this.validate(materializeCreateHeader(row.header as unknown as SessionHeader)),
      revision: SessionPersistenceRevision([this.instance,id,row.count].join('/')),
      eventCount: row.count,
    }
  }

  async list(options?: Options) {
    const snapshot = await this.stat(SessionId(this.history.id), options)
    return snapshot ? [snapshot] : []
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions) {
    options?.signal?.throwIfAborted()
    if (options?.parentSource || (options?.inheritedEventCount ?? 0) !== 0) throw Error('UNSUPPORTED_FORK')
    const meta = this.validate(materializeCreateHeader(header))
    if (await this.stat(meta.id)) throw new SessionAlreadyExistsError(meta.id)
    return this.attach(meta, 'write', true, options)
  }

  async open(id: SessionId, access: SessionAccess, options?: Options) {
    const row = await this.stat(id, options)
    if (!row) throw new SessionPersistenceNotFoundError(id)
    if (access !== 'read' && access !== 'write') throw Error('BAD_ACCESS')
    return this.attach(row.header, access, false, options)
  }

  async flush() {
    const failed: Error[] = []
    await Promise.all([...this.handles].filter(h => h.access === 'write').map(async h => {
      try { await h.flush() } catch { failed.push(lost(h.id)) }
    }))
    if (this.failed) failed.push(lost(SessionId(this.history.id)))
    if (failed.length) throw new AggregateError(failed, 'SESSION_FLUSH_FAILED')
  }

  private async attach(header: SessionHeader, access: SessionAccess, create: boolean, options?: Options) {
    const { id } = header
    const token = randomUUID()
    const db = this.history
    options?.signal?.throwIfAborted()
    let cursor = 0
    if (access === 'write') {
      try { await db.acquire(token, create ? header as unknown as SafeJSON : undefined) }
      catch (e) {
        const code = (e as {code?:string})?.code
        if (code === 'already_owned') throw new SessionAlreadyOwnedError(id)
        if (code === 'already_exists') throw new SessionAlreadyExistsError(id)
        throw lost(id)
      }
      try {
        const row = await this.stat(id, options)
        if (!row) throw lost(id)
        cursor = row.eventCount
      } catch (e) { await db.release(token); throw e }
    }
    let tail = Promise.resolve()
    let closing: Promise<void> | undefined
    let fenced = false
    function enqueue<T>(op: string, opts: Options | undefined, work: () => Promise<T>): Promise<T> {
      if (closing) return Promise.reject(new SessionHandleClosedError(id, op))
      if (op !== 'read' && access === 'read') return Promise.reject(new SessionReadOnlyError(id, op))
      const result = tail.then(() => {
        opts?.signal?.throwIfAborted()
        if (fenced) throw lost(id)
        return work()
      })
      tail = result.then(() => undefined, () => undefined)
      return result
    }
    async function write(fn: () => Promise<void>) {
      try { await fn() } catch { fenced = true; throw lost(id) }
    }
    const handle: SessionHandle = {
      id, header, access, inheritedEventCount: SessionLogOffset(0),
      read: (offset = 0, length = Number.MAX_SAFE_INTEGER, opts) => enqueue('read', opts, async () => {
        if (![offset,length].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('BAD_RANGE')
        const row = await this.stat(id, opts)
        if (!row) throw new SessionPersistenceNotFoundError(id)
        const size = Math.min(length, row.eventCount - offset)
        const events: SessionEvent[] = []
        while (events.length < size) {
          opts?.signal?.throwIfAborted()
          const limit = Math.min(128, size - events.length)
          const page = await db.read(offset + events.length, limit)
          if (!page.length || page.length > limit) throw Error('BAD_HISTORY')
          events.push(...structuredClone(page) as unknown as SessionEvent[])
        }
        assertContiguous(id, events, offset)
        return { events: validateStoredEvents(header, events), eventState: 'shared-frozen' as const }
      }),
      async append(events, opts) {
        const batch = materializeAppendBatch(events)
        return enqueue('append', opts, async () => {
          assertContiguous(id, batch, cursor)
          validateStoredEvents(header, [...batch])
          await write(() => batch.length ? db.append(token, cursor, batch as unknown as SafeJSON[]) : db.check(token))
          cursor += batch.length
        })
      },
      flush: opts => enqueue('flush', opts, () => write(() => db.check(token))),
      close: () => closing ??= tail.then(async () => {
        if (access === 'write') await write(() => db.release(token))
      }).finally(() => this.handles.delete(handle)),
      [Symbol.asyncDispose]() { return this.close() },
    }
    this.handles.add(handle)
    return handle
  }
}

export async function readLog(service: SessionPersistence, id: SessionId) {
  const reader = await service.open(id, 'read')
  try { return (await reader.read()).events } finally { await reader.close() }
}
