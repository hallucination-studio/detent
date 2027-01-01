import { readFile } from 'node:fs/promises'
import { check, type Transaction } from './client.js'

// Each atomic MySQL DDL carries its own version. A crash between statements
// leaves an idempotently resumable prefix. DDL implicitly commits.
export async function migrate(tx:Transaction) {
  const sql=await readFile(new URL('../../db/migrations/001_core.sql',import.meta.url),'utf8')
  for(const ddl of sql.split(';').map(s=>s.trim()).filter(Boolean)) {
    const name=/^CREATE TABLE IF NOT EXISTS (\w+)/.exec(ddl)?.[1]
    check(name,'invalid_migration')
    await tx(async db=>{
      await db.run(ddl)
      const [row]=await db.rows('SELECT TABLE_COMMENT AS version_tag FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?',[name])
      check(row?.version_tag==='detent:2','schema_mismatch')
    })
  }
}
