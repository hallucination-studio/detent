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
