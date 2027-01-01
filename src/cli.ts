#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { loadConfig } from './config.js'
import { check } from './contracts/errors.js'
import { providerIdSchema } from './contracts/domain.js'
import { parseBody } from './ingress/adapter.js'
import { report } from './main.js'

export async function cli(argv:readonly string[],env=process.env) {
  const config = loadConfig(env)
  check(config.mode==='dev','NOT_BOUND')
  const [mode,command,arg,project,flag,thread] = argv
  check(mode==='dev' && arg)
  let body:unknown
  if (command==='inspect') body=arg
  else if (command==='replay') body=parseBody(await readFile(arg))
  else {
    const match = /^(issue|mr):([1-9]\d*)$/.exec(thread)
    check(command==='trigger' && arg==='--project' && flag==='--thread' && match)
    const [id,path_with_namespace] = project.split(':')
    body = {object_kind:match[1]==='issue'?'issue':'merge_request',project:{id:providerIdSchema.parse(id),path_with_namespace},
      object_attributes:{id:match[2],iid:match[2],action:'open'}}
  }
  const response = await fetch('http://127.0.0.1:'+config.port+'/dev',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json','x-gitlab-token':config.webhookSecret,'idempotency-key':randomUUID()},
    body:JSON.stringify(body),
  })
  check(response.ok,'UNAVAILABLE')
  return response.json()
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await cli(process.argv.slice(2)))) }
  catch (error) { report(error); process.exitCode=1 }
}
