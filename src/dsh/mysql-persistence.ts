import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionPersistence, {
  SessionPersistenceRevision, SessionPersistenceNotFoundError, SessionAlreadyOwnedError,
  SessionAlreadyExistsError, SessionHandleClosedError, SessionReadOnlyError,
  assertContiguous, assertStoredId, assertVersion,
  materializeAppendBatch, materializeCreateHeader, validateStoredEvents,
  type SessionPersistenceCreateOptions, type SessionHandle, type SessionAccess,
} from '@deepseek-ai/dsh-session-persistence'
import { check, type Row, type Transaction } from '../db/client.js'

type Options = { signal?: AbortSignal }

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

/** One hub agent per context, one DSH writer per live session. */
export class MysqlPersistence extends SessionPersistence {
  private readonly writers = new Map<SessionId, SessionHandle>()

  constructor(ctx: Context, private tx: Transaction, private tenant: string) {
    super(ctx)
    // SessionData writes the initial prefix. The backend owns events after entry.
    ctx.on('session/event', (session,event) => {
      void this.writer(session.id).append([safeEvent(event)]).catch(() => {
        ctx.logger.error('Session %s failed to append',session.id)
      })
    })
    ctx.on('session/flush', session => this.writer(session.id).flush())
    ctx.effect(() => async () => {
      await Promise.all([...this.writers.values()].map(handle => handle.close()))
    })
  }

  private writer(id: SessionId) {
    const handle = this.writers.get(id)
    if (!handle) throw new SessionPersistenceNotFoundError(id)
    return handle
  }

  capabilities() { return {delete:false} }
  async reserveDeletion(): Promise<never> { throw Error('Session deletion unsupported') }

  private snapshot(row: Row) {
    const header: SessionHeader = JSON.parse(row.header)
    assertStoredId(SessionId(row.session_id), header)
    assertVersion(header)
    return {
      header: Object.freeze(header), eventCount: Number(row.next_seq),
      revision: SessionPersistenceRevision(`${header.id}/${row.next_seq}`),
    }
  }

  async stat(id: SessionId, options?: Options) {
    options?.signal?.throwIfAborted()
    const [row] = await this.tx(db => db.rows('SELECT * FROM dsh_session WHERE tenant=? AND session_id=?',[this.tenant,id]))
    return row && this.snapshot(row)
  }

  async list(options?: Options) {
    options?.signal?.throwIfAborted()
    const rows = await this.tx(db => db.rows('SELECT * FROM dsh_session WHERE tenant=?',[this.tenant]))
    return rows.map(row => this.snapshot(row))
  }

  async create(input: SessionHeader, options?: SessionPersistenceCreateOptions) {
    options?.signal?.throwIfAborted()
    const header = Object.freeze(materializeCreateHeader(input))
    assertVersion(header)
    if (header.isSeeded || options?.parentSource || options?.inheritedEventCount) throw Error('Session forks unsupported')
    const created = await this.tx(db => db.run(
      'INSERT INTO dsh_session (tenant,session_id,header) VALUES (?,?,?) ON DUPLICATE KEY UPDATE next_seq=next_seq',
      [this.tenant,header.id,JSON.stringify(header)]))
    if (!created) throw new SessionAlreadyExistsError(header.id)
    this.notifyFlushed(header.id)
    return this.attach(header,'write',0)
  }

  async open(id: SessionId, access: SessionAccess, options?: Options) {
    const row = await this.stat(id,options)
    if (!row) throw new SessionPersistenceNotFoundError(id)
    return this.attach(row.header,access,row.eventCount)
  }

  async flush() {
    await Promise.all([...this.writers.values()].map(h => h.flush()))
  }

  private attach(header: SessionHeader, access: SessionAccess, cursor: number) {
    const { id } = header
    if (access === 'write' && this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    const prefix = [this.tenant,id]
    let tail = Promise.resolve()
    let closing: Promise<void> | undefined
    const active = (op: string) => {
      if (closing) throw new SessionHandleClosedError(id,op)
      if (access === 'read' && op !== 'read') throw new SessionReadOnlyError(id,op)
    }
    const handle: SessionHandle = {
      id, header, access, inheritedEventCount: SessionLogOffset(0),
      read: async (offset=0,length=Number.MAX_SAFE_INTEGER,opts) => {
        active('read')
        await tail
        opts?.signal?.throwIfAborted()
        check([offset,length].every(n => Number.isSafeInteger(n) && n >= 0))
        const row = await this.stat(id,opts)
        if (!row) throw new SessionPersistenceNotFoundError(id)
        const end = Math.min(row.eventCount, offset+length)
        const rows = await this.tx(db => db.rows(
          'SELECT payload FROM dsh_event WHERE tenant=? AND session_id=? AND seq>=? AND seq<? ORDER BY seq',
          [...prefix,offset,end]))
        check(rows.length === Math.max(0,end-offset),'bad_history')
        const events = rows.map(row => JSON.parse(row.payload))
        assertContiguous(id,events,offset)
        return {events:validateStoredEvents(header,events),eventState:'shared-frozen'}
      },
      append: async (events,opts) => {
        active('append')
        opts?.signal?.throwIfAborted()
        const batch = materializeAppendBatch(events)
        if (!batch.length) return tail
        // Never hide an earlier failed append from a later flush.
        return tail = tail.then(async () => {
          assertContiguous(id,batch,cursor)
          validateStoredEvents(header,[...batch])
          await this.tx(async db => {
            check(await db.run('UPDATE dsh_session SET next_seq=? WHERE tenant=? AND session_id=? AND next_seq=?',
              [cursor+batch.length,...prefix,cursor]),'invalid_sequence')
            for (const event of batch) await db.run('INSERT INTO dsh_event VALUES (?,?,?,?)',
              [...prefix,event.seq,JSON.stringify(event)])
          })
          cursor += batch.length
          this.notifyFlushed(id)
        })
      },
      flush: async opts => {
        active('flush')
        opts?.signal?.throwIfAborted()
        await tail
      },
      close: () => closing ??= tail.finally(() => {
        if (access === 'write') this.writers.delete(id)
      }),
      [Symbol.asyncDispose]() { return this.close() },
    }
    if (access === 'write') this.writers.set(id,handle)
    return handle
  }
}
