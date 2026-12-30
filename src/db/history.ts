import { randomUUID } from 'node:crypto'
import type { Lease, SafeJSON } from '../contracts/domain.js'
import { check, decode, encode, StoreError, type Row, type Sql, type Transaction } from './client.js'
import { fence } from './routes.js'

export function object(value:SafeJSON|undefined):Record<string,SafeJSON> {
  check(value && typeof value==='object' && !Array.isArray(value),'invalid_format')
  return value
}
function validateHeader(header:SafeJSON,id:string,parent:string|null) {
  const h=object(header)
  check(h.id===id && h.version===4 && h.isSeeded===false && Number.isSafeInteger(h.createdAt)
    && Number(h.createdAt)>=0 && (h.parentSession??null)===parent,'invalid_format')
}
function validateEvent(event:SafeJSON,seq:number) {
  const e=object(event)
  check(Number.isSafeInteger(seq) && e.seq===seq && typeof e.type==='string' && e.type.length
    && Number.isSafeInteger(e.time) && 'data' in e,'invalid_sequence')
}
const projection='BIN_TO_UUID(session_id) AS sid,BIN_TO_UUID(parent_id) AS parent,header,next_seq,writer_epoch,BIN_TO_UUID(writer_id) AS writer'
function snapshot(row:Row,service:string) {
  const header=decode(row.header)
  validateHeader(header,row.sid,row.parent)
  const eventCount=Number(row.next_seq)
  check(Number.isSafeInteger(eventCount),'invalid_sequence')
  return {header,eventCount,inheritedEventCount:0,revision:[service,row.sid,eventCount].join('/')}
}
async function readRange(db:Sql,id:string,start:number,end:number) {
  const rows=await db.rows(`SELECT seq,payload FROM dsh_event WHERE session_id=UUID_TO_BIN(?)
    AND seq>=? AND seq<? ORDER BY seq`,[id,start,end])
  check(rows.length===end-start,'corrupt_prefix')
  return rows.map((row,i)=>{
    check(Number(row.seq)===start+i,'corrupt_prefix')
    const event=decode(row.payload)
    validateEvent(event,start+i)
    return event
  })
}
export interface CreateOptions {
  parentId?:string
  inheritedEventCount?:number
  parentSource?:unknown
}
export interface HistoryHandle {
  readonly header:SafeJSON
  readonly inheritedEventCount:number
  read(start?:number,end?:number):Promise<SafeJSON[]>
  append(events:readonly SafeJSON[]):Promise<void>
  flush():Promise<void>
  close():Promise<void>
}
export function historyRepository(tx:Transaction) {
  const service=randomUUID()
  const handles=new Set<HistoryHandle>()
  function scoped(ownership:Lease,project:string,batchId?:string) {
    const lease={...ownership}
    const scope=[lease.routeId,project]
    async function session(db:Sql,id:string,lock=false) {
      const [row]=await db.rows(`SELECT ${projection} FROM dsh_session WHERE route_id=? AND project_key=?
        AND session_id=UUID_TO_BIN(?) ${lock?'FOR UPDATE':''}`,[...scope,id])
      check(row,'not_found')
      return row
    }
    async function acquire(id:string,write:boolean,create?:{body:string,parent:string|null}) {
      const token=randomUUID()
      const initial=await tx(async db=>{
        if(write) {
          const route=await fence(db,lease,batchId)
          check(route.project_key===project,'scope_mismatch')
          if(create) {
            if(create.parent!==null) check(create.parent===lease.sessionId && id!==lease.sessionId,'scope_mismatch')
            else check(id===lease.sessionId,'scope_mismatch')
            check(await db.run(`INSERT INTO dsh_session(session_id,route_id,project_id,project_key,parent_id,header)
              VALUES(UUID_TO_BIN(?),?,?,?,UUID_TO_BIN(?),?) ON DUPLICATE KEY UPDATE session_id=session_id`,
              [id,lease.routeId,route.project_id,project,create.parent,create.body]),'already_exists')
          }
        }
        const row=await session(db,id,write)
        if(write) {
          if(id!==lease.sessionId) {
            check(row.parent===lease.sessionId,'scope_mismatch')
            const parent=await session(db,lease.sessionId,true)
            check(parent.writer && BigInt(parent.writer_epoch)===lease.epoch,'ownership_lost')
          }
          check(!row.writer || BigInt(row.writer_epoch)<lease.epoch,'already_owned')
          await db.run('UPDATE dsh_session SET writer_id=UUID_TO_BIN(?),writer_epoch=? WHERE session_id=UUID_TO_BIN(?)',[token,lease.epoch,id])
        }
        return snapshot(row,service)
      })
      let next=initial.eventCount
      let tail=Promise.resolve()
      let failed:unknown
      let closing:Promise<void>|undefined
      async function locked(db:Sql) {
        await fence(db,lease,batchId)
        const row=await session(db,id,true)
        check(row.writer===token && BigInt(row.writer_epoch)===lease.epoch,'ownership_lost')
        return Number(row.next_seq)
      }
      async function persist(batch:string[]) {
        if(failed) throw failed
        const start=next,end=start+batch.length
        batch.forEach((body,i)=>validateEvent(decode(body),start+i))
        if(!batch.length) {
          await tx(async db=>check(await locked(db)===start,'invalid_sequence'))
          return
        }
        try {
          await tx(async db=>{
            check(await locked(db)===start,'invalid_sequence')
            await db.run(`INSERT INTO dsh_event(session_id,seq,payload) VALUES ${batch.map(()=>'(UUID_TO_BIN(?),?,?)')}`,
              batch.flatMap((body,i)=>[id,start+i,body]))
            check(await db.run('UPDATE dsh_session SET next_seq=? WHERE session_id=UUID_TO_BIN(?) AND next_seq=? AND writer_id=UUID_TO_BIN(?)',
              [end,id,start,token]),'ownership_lost')
          })
        } catch(error) {
          if(!(error instanceof StoreError && error.code==='commit_unknown')) throw error
          // Never resubmit after an uncertain COMMIT. Reacquire both locks and
          // accept only the exact detached bytes at the expected offsets.
          await tx(async db=>{
            check(await locked(db)===end,'commit_unknown')
            const stored=await readRange(db,id,start,end)
            check(stored.every((event,i)=>encode(event)===batch[i]),'commit_unknown')
          })
        }
        next=end
      }
      const handle:HistoryHandle={
        header:initial.header,inheritedEventCount:0,
        async read(start=0,end?:number) {
          check(!closing,'closed')
          await handle.flush()
          const count=(await tx(async db=>snapshot(await session(db,id),service))).eventCount
          const until=end??count
          check(Number.isSafeInteger(start)&&start>=0&&Number.isSafeInteger(until)&&until>=start&&until<=count,'invalid_sequence')
          const events:SafeJSON[]=[]
          for(let offset=start;offset<until;offset+=64) {
            events.push(...await tx(db=>readRange(db,id,offset,Math.min(offset+64,until))))
          }
          return events
        },
        async append(events) {
          check(!closing,'closed')
          check(write,'read_only')
          check(events.length<=1024,'payload_limit')
          const batch=events.map(event=>encode(event))
          check(batch.reduce((n,s)=>n+Buffer.byteLength(s),0)<=4194304,'payload_limit')
          const result=tail.then(()=>persist(batch))
          tail=result.catch(err=>{failed=err})
          return result
        },
        async flush(){
          if(write && !closing) return handle.append([])
          await tail
          if(failed) throw failed
        },
        close(){
          return closing??=(async()=>{
            try { await tail; if(failed) throw failed }
            finally {
              handles.delete(handle)
              if(write) await tx(async db=>{
                try { await fence(db,lease,batchId) }
                catch(e) { if(e instanceof StoreError && e.code==='ownership_lost') return; throw e }
                await db.run(`UPDATE dsh_session SET writer_id=NULL,writer_epoch=NULL
                  WHERE session_id=UUID_TO_BIN(?) AND writer_id=UUID_TO_BIN(?) AND writer_epoch=?`,[id,token,lease.epoch])
              })
            }
          })()
        }
      }
      handles.add(handle)
      return handle
    }
    return {
      async create(header:SafeJSON,options:CreateOptions={}) {
        check(options.parentSource===undefined && (options.inheritedEventCount??0)===0,'seed_unsupported')
        const body=encode(header)
        const id=object(header).id
        check(typeof id==='string','invalid_format')
        const parent=options.parentId??null
        validateHeader(header,id,parent)
        return acquire(id,true,{body,parent})
      },
      open:(id:string,access:'read'|'write'='read')=>acquire(id,access==='write'),
      stat:(id:string)=>tx(async db=>snapshot(await session(db,id),service)),
      list:()=>tx(async db=>(await db.rows(`SELECT ${projection} FROM dsh_session
        WHERE route_id=? AND project_key=? ORDER BY session_id`,scope)).map(row=>snapshot(row,service)))
    }
  }
  return {scoped,async flush(){
    const results=await Promise.allSettled([...handles].map(h=>h.flush()))
    const errors=results.flatMap(r=>r.status==='rejected'?[r.reason]:[])
    if(errors.length) throw new AggregateError(errors,'flush_failed')
  }}
}
