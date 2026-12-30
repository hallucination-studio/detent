import { readFile } from 'node:fs/promises'
import { digest } from './client.js'
import type { Config } from '../config.js'
import { check, SafeError } from '../contracts/errors.js'

import { database, type DbConfig } from './client.js'
import { delivery } from './delivery.js'
import { ingress } from './ingress.js'
import { historyRepository } from './history.js'
import { hubRepository } from './hub.js'
import { migrate } from './migrate.js'
import { repairRepository } from './repair.js'
import { routes } from './routes.js'

export { StoreError } from './client.js'
export type { HistoryHandle, CreateOptions } from './history.js'
export type { ClaimedBatch } from './routes.js'
export type { RoutingOptions } from './ingress.js'
export type { Repair } from './repair.js'
export interface StoreConfig extends DbConfig {
  leaseSeconds?:number
  hubFor?:(project:string)=>string
}
export function openStore(config:StoreConfig) {
  const {tx,close}=database(config)
  const hubFor=config.hubFor??((project:string)=>project)
  return {
    ...ingress(tx),...routes(tx,hubFor,config.leaseSeconds??30),...delivery(tx),
    history:historyRepository(tx),hub:hubRepository(tx,hubFor),repair:repairRepository(tx),
    migrate:()=>migrate(tx),close
  }
}
export type Store=ReturnType<typeof openStore>

/** Both launch modes address the same enrollment-specific hub head. */
export async function connectStore(config:Config) {
  const {passwordFile,caFile,...options}=config.mysql
  const local=['127.0.0.1','::1','localhost'].includes(options.host)
  check(local || config.mode==='dev' || Boolean(caFile),'CONFIG_INVALID')
  check(passwordFile || config.mode==='dev','CONFIG_INVALID')
  const hubs=new Map(config.enrollments.map(b=>[b.project,digest(JSON.stringify([
    b.instance,b.hubProjectId,b.protectedRef,b.installationId,b.projectId,
  ])).toString('hex')]))
  try {
    const password=passwordFile ? (await readFile(passwordFile,'utf8')).replace(/\r?\n$/,'') : undefined
    check(!passwordFile || (password && !/[\r\n\0]/.test(password)),'CONFIG_INVALID')
    return openStore({...options,password,
      ssl:caFile ? {ca:await readFile(caFile,'utf8'),rejectUnauthorized:true,verifyIdentity:true} : undefined,
      hubFor(project) {
        const id=hubs.get(project)
        check(id,'NOT_BOUND')
        return id
      },
    })
  } catch { throw new SafeError('CONFIG_INVALID') }
}
