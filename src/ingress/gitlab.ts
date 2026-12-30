import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { enrollmentsSchemaForMode, hookSecretsSchema, type Enrollment, type Mode } from '../config.js'
import { nameSchema, providerIdSchema, refSchema, shaSchema, threadIdSchema, type Envelope, type ThreadKey } from '../contracts/domain.js'
import { check, SafeError } from '../contracts/errors.js'
import { digest, identity, parseBody, validated, type IngressAdapter, type IngressRequest } from './adapter.js'

const hooks = {
  issue: 'Issue Hook', merge_request: 'Merge Request Hook', note: 'Note Hook',
  push: 'Push Hook', pipeline: 'Pipeline Hook',
} as const
const object = z.record(z.string(), z.unknown())
const version = z.string().regex(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,9})?(?: UTC|Z|[+-]\d\d:\d\d)$/)
  .refine(v => Number.isFinite(Date.parse(v.replace(' UTC','Z').replace(' ','T'))))
const invocationPrefix = /^@detent[ \t]+/
const explicitCommand = /^([a-z][a-z0-9_-]{0,62})(?:[ \t]+([A-Za-z0-9_.\/-]{1,128}))?$/

export function parseInvocation(text: string): { action: string; target?: string; instruction: string } | null {
  const prefix = invocationPrefix.exec(text)
  if (!prefix) return null
  const body = text.slice(prefix[0].length)
  if (body.length > 4096 || !/^\S/.test(body)) return null

  // Command syntax classifies the body; it does not gate natural-language intake.
  const explicit = explicitCommand.exec(body)
  if (explicit) return { action: explicit[1]!, target: explicit[2], instruction: text }
  return { action: 'instruct', instruction: body.trimEnd() }
}

export interface HumanRequest {
  projectId: string
  kind: 'note'|'issue'
  id: string
  thread: ThreadKey
  authorId: string
  updatedAt: string
}
export interface CanonicalHuman extends HumanRequest {
  text: string
  createdAt: string
  active: boolean
  accessLevel: number
  account: 'human'|'bot'|'service'
  original: boolean // API attests unedited, not forwarded, deleted, internal automation or system text
  assignedToBot?: boolean
}
export interface GitLabIngressDeps {
  enrollments: readonly Enrollment[]
  secrets(installationId:string): readonly string[]
  mode?: Mode
  readHuman?(binding:Enrollment, request:HumanRequest): Promise<CanonicalHuman | null>
  // For installations without retry-stable headers: an authoritative transition ID, never a local clock.
  transitionId?(binding:Enrollment, event: 'push'|'pipeline', facts:Readonly<Record<string,string>>): Promise<string|null>
  now?: () => Date
}

function header(request:IngressRequest, name:string) {
  const value = request.headers[name]
  check(value === undefined || typeof value === 'string', name === 'x-gitlab-token' ? 'UNAUTHORIZED' : 'BAD_EVENT')
  return value
}

function authenticate(request:IngressRequest, binding:Enrollment, deps:GitLabIngressDeps) {
  const secrets = hookSecretsSchema.safeParse(deps.secrets(binding.installationId))
  check(secrets.success, 'CONFIG_INVALID')
  const token = header(request,'x-gitlab-token')
  check(token && token.length <= 256, 'UNAUTHORIZED')
  const supplied = Buffer.from(digest(token),'hex')
  let matched = 0
  for (const secret of secrets.data) matched |= Number(timingSafeEqual(supplied,Buffer.from(digest(secret),'hex')))
  check(matched, 'UNAUTHORIZED')
  if (binding.hookId) check(header(request,'x-gitlab-hook-id') === binding.hookId,'NOT_BOUND')
}

/** Re-run with current membership at grant time. This result alone has no turn or capability. */
export async function verifyHuman(deps:GitLabIngressDeps, binding:Enrollment, request:HumanRequest, text:string) {
  check(deps.readHuman && binding.humans.includes(request.authorId) && request.authorId !== binding.botId,'NOT_BOUND')
  const canonical = await deps.readHuman(binding, request)
  const now = (deps.now?.() ?? new Date()).getTime()
  check(canonical && canonical.projectId === binding.projectId && request.projectId === binding.projectId &&
    canonical.kind === request.kind && canonical.id === request.id && canonical.authorId === request.authorId &&
    canonical.thread.instance === binding.instance && canonical.thread.projectId === binding.projectId &&
    canonical.thread.threadId === request.thread.threadId && canonical.thread.kind === request.thread.kind &&
    canonical.active && canonical.account === 'human' && canonical.original && canonical.accessLevel >= 30 &&
    canonical.text === text && (request.kind !== 'issue' || canonical.assignedToBot), 'NOT_BOUND')
  const created = Date.parse(canonical.createdAt)
  check(created === Date.parse(canonical.updatedAt) && created === Date.parse(request.updatedAt.replace(' UTC','Z').replace(' ','T')) &&
    now >= created && now-created <= 300_000, 'EVIDENCE_STALE')
  const command = parseInvocation(canonical.text)
  check(command, 'NOT_BOUND')
  return { actorId: canonical.authorId, action:command.action, target:command.target }
}

async function normalize(request:IngressRequest, b:Enrollment, deps:GitLabIngressDeps, dev:boolean):Promise<Envelope> {
  const payload = object.parse(parseBody(request.body))
  const event = z.enum(hooksKeys).parse(payload.object_kind)
  check(header(request,'x-gitlab-event') === hooks[event])
  const bound = (value:unknown) => check(providerIdSchema.parse(value) === b.projectId,'NOT_BOUND')
  bound(object.parse(payload.project).id)
  if (payload.project_id !== undefined) bound(payload.project_id)
  const tenant = {instance:b.instance, projectId:b.projectId}
  const attrs = event === 'push' ? {} : object.parse(payload.object_attributes)
  if (attrs.project_id !== undefined) bound(attrs.project_id)
  if (attrs.target_project_id !== undefined) bound(attrs.target_project_id)
  const stable = b.retryHeader && header(request,b.retryHeader)
  if (stable !== undefined) threadIdSchema.parse(stable)
  const evidence:Record<string,string|boolean> = {bodyDigest:digest(request.body)}
  const base = {
    ...tenant, installationId:b.installationId, project:b.project, event, evidence,
    receivedAt:(deps.now?.() ?? new Date()).toISOString(),
  }
  const id = event === 'push' ? shaSchema.parse(payload.after) : providerIdSchema.parse(attrs.id)
  const providerObject = {kind:event,id}
  let origin:Envelope['origin'] = event === 'pipeline' ? 'ci' : 'webhook'
  let actorId:string|undefined
  let thread:ThreadKey|undefined
  let action:string|undefined, status:string|undefined, ref:string|undefined
  let fallback:string[] = []
  if (event === 'push' || event === 'pipeline') {
    const facts:Record<string,string> = {id}
    if (event === 'push') {
      ref = refSchema.parse(payload.ref)
      check(/^refs\/(heads|tags)\/.+/.test(ref))
      facts.before = shaSchema.parse(payload.before)
      check(facts.before !== id && facts.before.length === id.length)
      evidence.before = facts.before
      evidence.sha = id
    } else {
      ref = refSchema.parse(attrs.ref)
      status = nameSchema.parse(attrs.status)
      facts.status = status
      facts.sha = shaSchema.parse(attrs.sha)
      evidence.sha = facts.sha
      if (attrs.updated_at != null) facts.version = version.parse(attrs.updated_at)
    }
    facts.ref = ref
    if (!stable) {
      const transition = facts.version ?? (!dev && deps.transitionId ? await deps.transitionId(b,event,facts) : null)
      check(transition)
      fallback = [id,ref,facts.before ?? '',status ?? '',transition]
    }
  } else {
    actorId = providerIdSchema.parse(object.parse(payload.user).id)
    if (actorId === b.botId || attrs.system === true) evidence.suppressed = true
    if (event === 'note') {
      const type = z.enum(['Issue','MergeRequest','Commit']).parse(attrs.noteable_type)
      if (type === 'Commit') {
        const discussion = threadIdSchema.parse(attrs.discussion_id)
        check(b.discussions.includes(discussion),'NOT_BOUND')
        thread = {...tenant,kind:'discussion',threadId:discussion}
      } else {
        const parent = object.parse(type === 'Issue' ? payload.issue : payload.merge_request)
        check(providerIdSchema.parse(parent.id) === providerIdSchema.parse(attrs.noteable_id))
        if (parent.project_id !== undefined) bound(parent.project_id)
        if (parent.target_project_id !== undefined) bound(parent.target_project_id)
        thread = {...tenant,kind:type === 'Issue'?'issue':'mr',threadId:providerIdSchema.parse(parent.iid)}
      }
      action = z.enum(['create','update','delete']).parse(attrs.action ?? 'create')
    } else {
      action = nameSchema.parse(attrs.action)
      thread = {...tenant,kind:event === 'issue'?'issue':'mr',threadId:providerIdSchema.parse(attrs.iid)}
    }
    const updated = attrs.updated_at == null ? undefined : version.parse(attrs.updated_at)
    check(stable || updated)
    fallback = [id, action, updated ?? '']
    const text = event === 'note' ? attrs.note : attrs.description
    if (event === 'note') z.string().parse(text)
    if (!dev && !evidence.suppressed && event !== 'merge_request' && typeof text === 'string' && parseInvocation(text)) {
      check(updated && (event === 'note' ? action === 'create' : action === 'open') &&
        providerIdSchema.parse(attrs.author_id) === actorId, 'NOT_BOUND')
      await verifyHuman(deps,b,{projectId:b.projectId,kind:event,id,thread,authorId:actorId,updatedAt:updated},text)
      origin = 'direct-human'
      evidence.version = updated
    }
  }
  const key = identity(b.installationId,b.instance,b.projectId,dev?'dev':'gitlab',
    ...(stable ? [b.retryHeader!,stable] : [event,...fallback]))
  return validated({...base, key, origin:dev?'dev-cli':origin, providerObject,
    ...(actorId && !dev ? {actorId}:{}), ...(thread && {thread}), ...(ref && {ref}),
    ...(action && {action}), ...(status && {status})})
}

const hooksKeys = Object.keys(hooks) as Array<keyof typeof hooks>
export function createGitLabAdapter(deps:GitLabIngressDeps): IngressAdapter {
  const bindings = enrollmentsSchemaForMode(deps.mode).safeParse(deps.enrollments)
  check(bindings.success,'CONFIG_INVALID')
  return {async authenticateAndNormalize(request) {
    try {
      const binding = bindings.data.find(row => row.installationId === request.installationId)
      check(binding,'NOT_BOUND')
      authenticate(request,binding,deps)
      return await normalize(request,binding,deps,false)
    } catch (error) {
      if (error instanceof z.ZodError) throw new SafeError('BAD_EVENT')
      throw error instanceof SafeError ? error : new SafeError('UNAVAILABLE')
    }
  }}
}

export async function normalizeFixture(body:Uint8Array, enrollments:readonly Enrollment[]) {
  const payload = object.parse(parseBody(body))
  const event = z.enum(hooksKeys).parse(payload.object_kind)
  const id = providerIdSchema.parse(object.parse(payload.project).id)
  const matches = enrollments.filter(b => b.projectId === id)
  check(matches.length === 1,'NOT_BOUND')
  const binding = {...matches[0]!,retryHeader:'idempotency-key' as const}
  return normalize({body,installationId:binding.installationId,headers:{
    'x-gitlab-event':hooks[event], 'idempotency-key':digest(body),
  }},binding,{enrollments,secrets:()=>[]},true)
}
