import { StorageError, UNIT_NAME_RE, type KvUnit, type StorageBackend } from '@deepseek-ai/dsh-storage'
import { check, StoreError, type Sql, type Transaction } from './client.js'

/** DSH owns the write chain, cache, validation and retention of each domain. */
export function mysqlStorage(tx: Transaction, tenant: string): StorageBackend {
  const units = new Map<string, KvUnit>()
  let closed = false
  return {
    kv: { async open({name, tables, hasGlobal, version, compatibleVersions}) {
      if (closed) throw new StorageError('closed', name)
      check(UNIT_NAME_RE.test(name) && tables.every(t => UNIT_NAME_RE.test(t)) && !units.has(name))
      const prefix = [tenant, name]
      let closing: Promise<void> | undefined
      let failure: StorageError | undefined
      const pending = new Set<Promise<unknown>>()
      function run<T>(work: (db: Sql) => Promise<T>) {
        if (closing || closed) return Promise.reject<T>(new StorageError('closed', name))
        if (failure) return Promise.reject<T>(failure)
        const result = tx(work).catch(error => {
          if (error instanceof StoreError && error.code === 'commit_unknown') {
            failure = new StorageError('unknown-state', name)
            throw failure
          }
          throw error
        }).finally(() => pending.delete(result))
        pending.add(result)
        return result
      }
      const stamp = (db: Sql) => db.run('UPDATE dsh_unit SET version=? WHERE tenant=? AND unit_name=?', [version,...prefix])
      const put = (table: string, key: string, value: unknown) => run(async db => {
        check(table ? tables.includes(table) : hasGlobal)
        await db.run(`INSERT INTO dsh_kv VALUES (?,?,?,?,?) AS incoming
          ON DUPLICATE KEY UPDATE payload=incoming.payload`, [...prefix,table,key,JSON.stringify(value)])
        await stamp(db)
      })
      const unit: KvUnit = {
        loadAll: () => run(async db => {
          const rows = await db.rows('SELECT bucket,record_key,payload FROM dsh_kv WHERE tenant=? AND unit_name=?',prefix)
          const snapshot = Object.fromEntries(tables.map(t => [t,Object.create(null)]))
          let global: unknown = null
          for (const row of rows) {
            const table = row.bucket.toString()
            if (table === '' && hasGlobal) global = JSON.parse(row.payload)
            else {
              check(tables.includes(table))
              snapshot[table][row.record_key.toString()] = JSON.parse(row.payload)
            }
          }
          return {tables:snapshot,global}
        }),
        putRecord: put,
        setGlobal: value => put('','',value),
        deleteRecord: (table,key) => unit.deleteRecords(table,[key]),
        deleteRecords: (table,keys) => run(async db => {
          check(tables.includes(table))
          if (keys.length && await db.run(`DELETE FROM dsh_kv WHERE tenant=? AND unit_name=? AND bucket=?
            AND record_key IN (${keys.map(() => '?').join(',')})`, [...prefix,table,...keys])) await stamp(db)
        }),
        close: () => closing ??= Promise.allSettled(pending).then(() => { units.delete(name) }),
      }
      units.set(name,unit)
      try {
        const saved = await run(async db => {
          await db.run('INSERT INTO dsh_unit VALUES (?,?,?) ON DUPLICATE KEY UPDATE version=version',[...prefix,version])
          return (await db.rows('SELECT version FROM dsh_unit WHERE tenant=? AND unit_name=?',prefix))[0].version
        })
        if (saved !== version && !compatibleVersions?.includes(saved)) throw new StorageError('version-mismatch', name)
        return unit
      } catch (error) {
        await unit.close()
        throw error
      }
    }},
    async close() {
      closed = true
      await Promise.all([...units.values()].map(unit => unit.close()))
    },
  }
}
