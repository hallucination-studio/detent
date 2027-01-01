import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import type { Config } from '../config.js'
import type { Envelope } from '../contracts/domain.js'
import { check, SafeError, safeError } from '../contracts/errors.js'
import { MAX_BODY, parseBody } from './adapter.js'
import { authenticate, normalize } from './gitlab.js'

export interface Admission {
  admit(envelope:Envelope): Promise<unknown>
  inspect(deliveryId:string): unknown
}

export function registerRoutes(server:WebServer, config:Config,service:Admission) {
  function route(prefix:string,dev:boolean) {
    server.register({
      kind:'prefix',path:prefix,auth:'anonymous',
      async handler(req,res) {
        function respond(status:number,data:unknown) {
          if (res.destroyed || res.headersSent) return
          res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',connection:'close'})
          res.end(JSON.stringify(data))
        }
        try {
          check(req.method==='POST' && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??''))
          for (const [name,values] of Object.entries(req.headersDistinct)) {
            if (name.startsWith('x-gitlab-') || name==='idempotency-key') check(values?.length===1)
          }
          check(req.url===prefix,'NOT_BOUND')
          const request = {headers:req.headers,body:Buffer.alloc(0)}
          authenticate(request,config.webhookSecret)
          check(!req.headers['content-encoding'])
          check(Number(req.headers['content-length']??0)<=MAX_BODY,'TOO_LARGE')
          req.setTimeout(10000,()=>req.destroy())
          const parts:Buffer[] = []
          let size = 0
          for await (const chunk of req.iterator({destroyOnReturn:false})) {
            size += chunk.length
            check(size<=MAX_BODY,'TOO_LARGE')
            parts.push(chunk)
          }
          check(req.complete && size>0)
          request.body = Buffer.concat(parts)
          if (dev) {
            const value = parseBody(request.body)
            if (typeof value==='string') return respond(200,service.inspect(value))
          }
          const event = normalize(request,config.instance,dev)
          const receipt = event ? await service.admit(event) : {suppressed:true}
          respond(202,{accepted:true,id:event?.key,receipt})
        } catch (error) {
          const safe = error instanceof z.ZodError ? new SafeError('BAD_EVENT') : safeError(error)
          respond(safe.status,safe)
        }
      },
    })
  }
  route('/hooks/gitlab',false)
  if (config.mode==='dev') route('/dev',true)
}
