import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { TLSSocket } from 'node:tls'
import type { Envelope } from '../contracts/domain.js'
import { check, SafeError, safeError } from '../contracts/errors.js'
import { MAX_BODY, type IngressAdapter } from './adapter.js'

export interface Admission {
  admit(envelope:Envelope): Promise<unknown>
  inspect(deliveryId:string): Promise<unknown>
}
export interface ServerDeps extends Admission, IngressAdapter {
  /** Deployment-attested TLS terminator. Never infer this from forwarded headers. */
  trustedTransport?: (request:IncomingMessage) => boolean
  authorizeInspect?: (request:IncomingMessage) => Promise<boolean>
  maxBytes?: number
  timeoutMs?: number
}

function respond(res:ServerResponse,status:number,value:unknown) {
  if (res.destroyed || res.headersSent) return
  const json = JSON.stringify(value,(_,v) => typeof v === 'bigint' ? v.toString() : v)
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',connection:'close'})
  res.end(json)
}

async function handle(req:IncomingMessage,res:ServerResponse,deps:ServerDeps,limit:number) {
  check((req.socket instanceof TLSSocket && req.socket.encrypted) || deps.trustedTransport?.(req),'UNAUTHORIZED')
  const inspection = /^\/deliveries\/([a-zA-Z0-9_-]{1,128})$/.exec(req.url ?? '')
  if (req.method === 'GET' && inspection) {
    check(await deps.authorizeInspect?.(req),'NOT_BOUND')
    const result = await deps.inspect(inspection[1]!)
    // Inspect DTOs may contain private data. Expose existence only over HTTP.
    return respond(res,result == null ? 404 : 200,{found:result != null})
  }
  const path = /^\/hooks\/gitlab\/([a-z0-9][a-z0-9_-]{0,62})$/.exec(req.url ?? '')
  check(req.method === 'POST' && path)
  check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') && !req.headers['content-encoding'])
  check(Number(req.headers['content-length'] ?? 0) <= limit,'TOO_LARGE')
  const headers = Object.create(null) as Record<string,string>
  for (const [name,values] of Object.entries(req.headersDistinct)) {
    if (!name.startsWith('x-gitlab-') && name !== 'idempotency-key') continue
    check(values?.length === 1)
    headers[name] = values[0]!
  }
  const parts:Buffer[] = []
  let size = 0
  for await (const part of req.iterator({destroyOnReturn:false})) {
    size += part.length
    check(size <= limit,'TOO_LARGE')
    parts.push(part)
  }
  check(req.complete && size > 0)
  const envelope = await deps.authenticateAndNormalize({headers,installationId:path[1]!,body:Buffer.concat(parts)})
  if (res.destroyed || res.headersSent) return
  const receipt = await deps.admit(envelope)
  check(receipt && typeof receipt === 'object','UNAVAILABLE')
  if ('conflict' in receipt && receipt.conflict || 'kind' in receipt && receipt.kind === 'conflict') throw new SafeError('CONFLICT')
  respond(res,202,{accepted:true})
}

export function createIngressServer(deps:ServerDeps) {
  const limit = deps.maxBytes ?? MAX_BODY, timeout = deps.timeoutMs ?? 10000
  check(Number.isInteger(limit) && limit > 0 && limit <= MAX_BODY &&
    Number.isInteger(timeout) && timeout > 0 && timeout <= 60000,'CONFIG_INVALID')
  return createServer({maxHeaderSize:16384,requestTimeout:timeout,headersTimeout:timeout,
    connectionsCheckingInterval:Math.min(timeout,1000)},(req,res) => {
    const timer = setTimeout(() => {
      respond(res,503,new SafeError('UNAVAILABLE'))
      res.once('finish',() => req.destroy())
    },timeout)
    void handle(req,res,deps,limit).catch(error => {
      const safe = safeError(error)
      respond(res,safe.status,safe)
    }).finally(() => clearTimeout(timer))
  })
}
