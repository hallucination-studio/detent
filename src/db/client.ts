import { createPool, type PoolOptions, type RowDataPacket, type ResultSetHeader } from 'mysql2/promise'

export class StoreError extends Error {
  constructor(readonly code: string) { super(code) }
}
export function check(value: unknown, code = 'invalid_input'): asserts value {
  if (!value) throw new StoreError(code)
}
export type DbConfig = Pick<PoolOptions,'host'|'port'|'user'|'password'|'database'|'connectionLimit'|'ssl'|'socketPath'|'allowPublicKeyRetrieval'>
export type Row = RowDataPacket
type Params = (string|number|bigint|Buffer|null)[]
export interface Sql {
  rows(sql:string, params?:Params):Promise<Row[]>
  run(sql:string, params?:Params):Promise<number>
}
export type Transaction = <T>(work:(sql:Sql)=>Promise<T>)=>Promise<T>
export function database(config:DbConfig) {
  const {host,port,user,password,database,allowPublicKeyRetrieval,connectionLimit=10,ssl,socketPath}=config
  const pool=createPool({host,port,user,password,database,allowPublicKeyRetrieval,connectionLimit,ssl,socketPath,
    connectTimeout:5000,timezone:'Z',dateStrings:true,bigNumberStrings:true,supportBigNumbers:true,jsonStrings:true,
    flags:['-FOUND_ROWS'],charset:'utf8mb4',queueLimit:256,multipleStatements:false})
  const tx:Transaction=async work=>{
    const c=await pool.getConnection().catch(()=>{throw new StoreError('db_unavailable')})
    const args=(p:Params)=>p.map(x=>typeof x==='bigint'?String(x):x)
    let committing=false, reusable=true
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
      if(committing) { reusable=false; throw new StoreError('commit_unknown') }
      await c.rollback().catch(()=>{reusable=false})
      if(e instanceof StoreError) throw e
      throw new StoreError('db_failure')
    } finally { if(reusable) c.release(); else c.destroy() }
  }
  return {tx,close:()=>pool.end().catch(()=>{throw new StoreError('db_failure')})}
}
