#!/usr/bin/env node
import { loadConfig, type Config } from './config.js'
import { check } from './contracts/errors.js'
import { connectStore, type Store } from './db/index.js'
import { runCli } from './ingress/cli.js'
import { createAdmission, report } from './main.js'

type Connect=(config:Config)=>Promise<Pick<Store,'migrate'|'admit'|'inspect'|'close'>>
export async function cli(argv:readonly string[],env=process.env,connect:Connect=connectStore) {
  const config=loadConfig(env)
  check(config.mode==='dev','NOT_BOUND')
  const store=await connect(config)
  try {
    await store.migrate()
    return await runCli(argv,{mode:config.mode,enrollments:config.enrollments,...createAdmission(store)})
  } finally {await store.close()}
}

if(import.meta.main) {
  try {console.log(JSON.stringify(await cli(process.argv.slice(2))))}
  catch(error) {report(error);process.exitCode=1}
}
