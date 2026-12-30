import { createHash } from 'node:crypto'
import { createPool, type PoolOptions, type RowDataPacket, type ResultSetHeader } from 'mysql2/promise'
import type { SafeJSON } from '../contracts/domain.js'

export class StoreError extends Error {
  constructor(readonly code: string) { super(code) }
}
export function check(value: unknown, code = 'invalid_input'): asserts value {
  if (!value) throw new StoreError(code)
}
export const digest = (value: string) => createHash('sha256').update(value).digest()
export function decimal(value: string) {
  check(typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= 18446744073709551615n)
  return value
}
export function bounded(value: string, size = 128) {
  check(typeof value === 'string' && value.length && value.isWellFormed() && Buffer.byteLength(value) <= size)
  return value
}
export function encode(value: unknown, limit = 1048576) {
  function visit(x: unknown, depth: number): unknown {
    check(depth < 80)
    if (x === null || typeof x === 'boolean') return x
    if (typeof x === 'number') { check(Number.isFinite(x) && !Object.is(x,-0)); return x }
    if (typeof x === 'string') { check(x.isWellFormed()); return x }
    check(typeof x === 'object')
    const array = Array.isArray(x)
    check(array || [null,Object.prototype].includes(Object.getPrototypeOf(x)))
    const keys = Object.keys(x)
    check(Reflect.ownKeys(x).length === keys.length + Number(array))
    if (array) check(keys.length === x.length && keys.every((k,i)=> k === String(i)))
    const pairs = (array ? keys : keys.sort()).map(k => {
      const d = Object.getOwnPropertyDescriptor(x,k)
      check(k.isWellFormed() && d && 'value' in d)
      return [k,visit(d.value,depth+1)] as const
    })
    return array ? pairs.map(pair=>pair[1]) : Object.fromEntries(pairs)
  }
  const result = JSON.stringify(visit(value,0))
  check(Buffer.byteLength(result) <= limit,'payload_limit')
  return result
}
export function decode(raw: string): SafeJSON {
  try { return JSON.parse(raw) } catch { throw new StoreError('corrupt_json') }
}
export type DbConfig = Pick<PoolOptions,'host'|'port'|'user'|'password'|'database'|'connectionLimit'|'ssl'|'socketPath'>
export type Row = RowDataPacket
type Params = (string|number|bigint|Buffer|null)[]
export interface Sql {
  rows(sql:string, params?:Params):Promise<Row[]>
  run(sql:string, params?:Params):Promise<number>
}
export type Transaction = <T>(work:(sql:Sql)=>Promise<T>)=>Promise<T>
export function database(config:DbConfig) {
  const {host,port,user,password,database,connectionLimit=10,ssl,socketPath}=config
  const pool=createPool({host,port,user,password,database,connectionLimit,ssl,socketPath,
    connectTimeout:5000,timezone:'Z',dateStrings:true,bigNumberStrings:true,supportBigNumbers:true,jsonStrings:true,
    flags:['-FOUND_ROWS'],charset:'utf8mb4',queueLimit:256,multipleStatements:false})
  const tx:Transaction=async work=>{
    const c=await pool.getConnection().catch(()=>{throw new StoreError('db_unavailable')})
    const args=(p:Params)=>p.map(x=>typeof x==='bigint'?String(x):x)
    let committing=false
    try {
      await c.query("SET SESSION time_zone = '+00:00', innodb_lock_wait_timeout = 5, lock_wait_timeout = 5")
      await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      await c.beginTransaction()
      const value=await work({
        rows:async(s,p=[])=>(await c.execute<Row[]>(s,args(p)))[0],
        run:async(s,p=[])=> (await c.execute<ResultSetHeader>(s,args(p)))[0].affectedRows
      })
      committing=true
      await c.commit()
      return value
    } catch(e) {
      if(committing) { c.destroy(); throw new StoreError('commit_unknown') }
      await c.rollback().catch(()=>c.destroy())
      if(e instanceof StoreError) throw e
      throw new StoreError('db_failure')
    } finally { c.release() }
  }
  return {tx,close:()=>pool.end().catch(()=>{throw new StoreError('db_failure')})}
}
