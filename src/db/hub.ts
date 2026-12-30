import type { SafeJSON } from '../contracts/domain.js'
import { bounded, check, decode, encode, type Sql, type Transaction } from './client.js'

// The reserved empty commit key holds the CAS head. All other rows are immutable.
export async function head(db:Sql,hub:string,project:string,lock=false) {
  const [row]=await db.rows(`SELECT generation,active_sha,rejection FROM hub_revision
    WHERE hub_id=? AND project_key=? AND commit_sha='' ${lock?'FOR UPDATE':''}`,[hub,project])
  return {generation:BigInt(row?.generation??0),revision:(row?.active_sha??null) as string|null,blocked:!!row?.rejection}
}
export function hubRepository(tx:Transaction,hubFor:(project:string)=>string) {
  return {
    active:(project:string)=>tx(db=>head(db,hubFor(project),project)),
    get:(project:string,revision:string)=>tx(async db=>{
      const [row]=await db.rows('SELECT descriptor FROM hub_revision WHERE hub_id=? AND project_key=? AND commit_sha=?',[hubFor(project),project,bounded(revision)])
      return row?decode(row.descriptor):undefined
    }),
    cas(project:string,expected:bigint,candidate:{revision:string,descriptor:SafeJSON}|null) {
      const key=[bounded(hubFor(project),191),bounded(project,191)]
      const sha=candidate?bounded(candidate.revision):null
      const body=candidate?encode(candidate.descriptor):null
      return tx(async db=>{
        await db.run("INSERT INTO hub_revision(hub_id,project_key,commit_sha,updated_at) VALUES(?,?,'',UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE generation=generation",key)
        const current=await head(db,key[0]!,project,true)
        if(current.generation!==expected) return false
        if(sha) {
          await db.run(`INSERT INTO hub_revision(hub_id,project_key,commit_sha,descriptor,updated_at)
            VALUES(?,?,?,?,UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE generation=generation`,[...key,sha,body])
          const [row]=await db.rows('SELECT descriptor FROM hub_revision WHERE hub_id=? AND project_key=? AND commit_sha=?',[...key,sha])
          check(row && encode(decode(row.descriptor))===body,'immutable_revision')
        }
        await db.run(`UPDATE hub_revision SET generation=generation+1,active_sha=?,rejection=?,updated_at=UTC_TIMESTAMP(6)
          WHERE hub_id=? AND project_key=? AND commit_sha=''`,[sha??current.revision,sha?null:'policy_rejected',...key])
        return true
      })
    }
  }
}
