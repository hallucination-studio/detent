import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { providerIdSchema as id, refSchema, shaSchema, threadIdSchema, type Envelope } from '../contracts/domain.js'
import { check } from '../contracts/errors.js'
import { digest, identity, parseBody, validated, type IngressRequest } from './adapter.js'

const hooks = {
  issue:'Issue Hook', merge_request:'Merge Request Hook', note:'Note Hook', push:'Push Hook', pipeline:'Pipeline Hook',
}
const object = z.record(z.string(),z.unknown())

export function authenticate(request:IngressRequest,secret:string) {
  const token = request.headers['x-gitlab-token']
  check(typeof token==='string' && Buffer.byteLength(token)===Buffer.byteLength(secret) && timingSafeEqual(Buffer.from(token),Buffer.from(secret)),'UNAUTHORIZED')
}

export function normalize(request:IngressRequest,instance:string,dev=false):Envelope|undefined {
  const payload = object.parse(parseBody(request.body))
  if (!payload.project || typeof payload.object_kind!=='string' || !Object.hasOwn(hooks,payload.object_kind)) return
  const event = payload.object_kind as keyof typeof hooks
  if (!dev) check([hooks[event],'Group Hook'].includes(String(request.headers['x-gitlab-event'])))
  const project = object.parse(payload.project)
  const projectId = id.parse(project.id)
  const attrs = event==='push'?{}:object.parse(payload.object_attributes)
  const bound = (value:unknown)=>{ if (value!==undefined) check(value===projectId,'NOT_BOUND') }
  bound(payload.project_id)
  bound(attrs.project_id)
  bound(attrs.target_project_id)
  const stable = request.headers['x-gitlab-event-uuid'] ?? request.headers['idempotency-key']
  const evidence:Envelope['evidence'] = {}
  let key = identity(instance,projectId,dev?'dev':'gitlab',stable?threadIdSchema.parse(stable):digest(request.body))
  const objectId = event==='push'?shaSchema.parse(payload.after):id.parse(attrs.id)
  const user = payload.user && object.parse(payload.user).id
  if (user && payload.user_id) check(user===payload.user_id)
  const actorId = id.optional().parse(payload.user_id ?? user)
  if (attrs.system===true) return
  let reply:Envelope['reply']
  let action:unknown, status:unknown, ref:unknown
  if (event==='push') {
    ref = refSchema.parse(payload.ref)
    evidence.sha = objectId
    evidence.before = shaSchema.optional().parse(payload.before)
  } else if (event==='pipeline') {
    ref = refSchema.parse(attrs.ref)
    status = z.string().parse(attrs.status)
    evidence.sha = shaSchema.parse(attrs.sha)
    if (attrs.source) evidence.source = z.string().parse(attrs.source)
    if (attrs.tag===true) evidence.tag = true
    key = identity(instance,projectId,dev?'dev':'pipeline',objectId,String(status),String(ref),evidence.sha)
  } else {
    check(actorId || dev)
    if (event==='note') {
      if (attrs.author_id && attrs.author_id!==actorId) return
      const discussionId = threadIdSchema.optional().parse(attrs.discussion_id)
      if (attrs.noteable_type==='Commit') {
        if (!discussionId) return
        reply = {projectId,kind:'commit',iid:shaSchema.parse(attrs.commit_id),discussionId}
      } else {
        const kind = attrs.noteable_type==='Issue'?'issue':attrs.noteable_type==='MergeRequest'?'mr':undefined
        if (!kind) return
        const parent = object.parse(kind==='issue'?payload.issue:payload.merge_request)
        if (attrs.noteable_id!==undefined) check(parent.id===attrs.noteable_id)
        bound(parent.project_id)
        bound(parent.target_project_id)
        reply = {projectId,kind,iid:id.parse(parent.iid),discussionId}
      }
      action = attrs.action ?? 'create'
      evidence.text = z.string().parse(attrs.note).slice(0,16384)
    } else {
      action = attrs.action
      status = attrs.state
      if (event==='merge_request') {
        ref = attrs.source_branch
        if (attrs.target_branch) evidence.target = refSchema.parse(attrs.target_branch)
        if (attrs.last_commit) evidence.sha = shaSchema.parse(object.parse(attrs.last_commit).id)
      }
      reply = {projectId,kind:event==='issue'?'issue':'mr',iid:id.parse(attrs.iid)}
      evidence.text = [attrs.title,attrs.description].filter(v=>typeof v==='string').join('\n').slice(0,16384)
    }
  }
  return validated({key,instance,projectId,project:project.path_with_namespace??projectId,
    event,origin:dev?'dev-cli':event==='pipeline'?'ci':'webhook',receivedAt:new Date().toISOString(),
    actorId:dev?undefined:actorId,providerObject:{id:objectId},evidence,reply,ref,status,action})
}
