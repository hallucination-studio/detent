import { readFile } from 'node:fs/promises'
import type { Config } from '../config.js'
import { check, SafeError } from '../contracts/errors.js'
import { migrate } from './migrate.js'
import { database, type DbConfig } from './client.js'

export function openStore(options: DbConfig) {
  const db = database(options)
  return {...db, migrate: () => migrate(db.tx)}
}

export async function connectStore(config: Config) {
  const {passwordFile,caFile,...options}=config.mysql
  const local=['127.0.0.1','::1','localhost'].includes(options.host)
  check(local || config.mode==='dev' || Boolean(caFile),'CONFIG_INVALID')
  check(passwordFile || config.mode==='dev','CONFIG_INVALID')
  try {
    const password=passwordFile ? (await readFile(passwordFile,'utf8')).replace(/\r?\n$/,'') : undefined
    check(!passwordFile || (password && !/[\r\n\0]/.test(password)),'CONFIG_INVALID')
    return openStore({...options,password,
      ...(caFile ? {ssl:{ca:await readFile(caFile,'utf8'),rejectUnauthorized:true,verifyIdentity:true}}
        : config.mode==='dev' ? {allowPublicKeyRetrieval:true} : {}),
    })
  } catch { throw new SafeError('CONFIG_INVALID') }
}
