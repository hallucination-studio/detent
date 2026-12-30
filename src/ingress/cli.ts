import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import type { Enrollment } from '../config.js'
import { check, SafeError, safeError } from '../contracts/errors.js'
import { identity, MAX_BODY, validated } from './adapter.js'
import { normalizeFixture } from './gitlab.js'
import type { Admission } from './server.js'

export interface CliDeps extends Admission {
  mode:'dev'|'production'
  enrollments:readonly Enrollment[]
  readFixture?:(path:string)=>Promise<Uint8Array>
}
async function readFixture(path:string) {
  const file = await open(path,'r')
  try {
    const stat = await file.stat()
    check(stat.isFile())
    check(stat.size <= MAX_BODY,'TOO_LARGE')
    const bytes = Buffer.alloc(stat.size)
    check((await file.read(bytes)).bytesRead === stat.size)
    return bytes
  } finally { await file.close() }
}
export async function runCli(argv:readonly string[],deps:CliDeps) {
  try {
    check(deps.mode === 'dev','NOT_BOUND')
    const [mode,command,arg,project,flag,thread] = argv
    check(mode === 'dev' && arg)
    if (command === 'inspect' && argv.length === 3) {
      check(/^[A-Za-z0-9_-]{1,128}$/.test(arg))
      return await deps.inspect(arg)
    }
    if (command === 'replay' && argv.length === 3) {
      const bytes = await (deps.readFixture ?? readFixture)(arg)
      return await deps.admit(await normalizeFixture(bytes,deps.enrollments))
    }
    check(command === 'trigger' && argv.length === 6 && arg === '--project' && flag === '--thread' && thread)
    const b = deps.enrollments.find(row => row.project === project)
    check(b,'NOT_BOUND')
    const match = /^(issue|mr|ops|discussion):([^:]+)$/.exec(thread)
    check(match)
    const [,kind,threadId] = match
    if (kind === 'ops') check(b.opsThreads.includes(threadId!),'NOT_BOUND')
    if (kind === 'discussion') check(b.discussions.includes(threadId!),'NOT_BOUND')
    const {instance,projectId,installationId} = b
    const id = randomUUID()
    return await deps.admit(validated({instance,projectId,installationId,project,
      key:identity('dev',installationId,projectId,id),event:'dev',origin:'dev-cli',
      thread:{instance,projectId,kind,threadId},providerObject:{kind:'dev',id},
      receivedAt:new Date().toISOString(),evidence:{}}))
  } catch(error) { throw error instanceof z.ZodError ? new SafeError('BAD_EVENT') : safeError(error) }
}
