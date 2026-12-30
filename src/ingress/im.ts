import type { Enrollment } from '../config.js'
import { threadIdSchema } from '../contracts/domain.js'
import { check, safeError } from '../contracts/errors.js'
import { digest, identity, MAX_BODY, validated, type IngressAdapter, type IngressRequest } from './adapter.js'

export interface ImDeps {
  binding: Enrollment
  channel: string
  /** Provider verifies signature, timestamp, replay window, original message and immutable sender. */
  verify(request:IngressRequest): Promise<{
    installationId:string; channel:string; thread:string; sender:string; eventId:string; sentAt:number
  } | null>
  resolveCurrentHuman(sender:string, binding:Enrollment):Promise<string|null>
  now?: () => Date
}
export function createImAdapter(deps:ImDeps):IngressAdapter {
  return {async authenticateAndNormalize(req) {
    try {
      const b = deps.binding
      const now = deps.now?.() ?? new Date()
      check(req.body.length <= MAX_BODY,'TOO_LARGE')
      check(req.installationId === b.installationId,'NOT_BOUND')
      const event = await deps.verify(req)
      check(event && Math.abs(now.getTime()-event.sentAt) <= 300000,'UNAUTHORIZED')
      check(event.channel === deps.channel && event.installationId === b.installationId &&
        threadIdSchema.safeParse(event.thread).success,'NOT_BOUND')
      const actorId = await deps.resolveCurrentHuman(event.sender,b)
      check(actorId && b.humans.includes(actorId) && actorId !== b.botId,'NOT_BOUND')
      const {installationId,instance,project,projectId} = b
      return validated({installationId,instance,project,projectId,
        key:identity('im',installationId,instance,projectId,event.channel,event.eventId),
        origin:'direct-human',event:'im',actorId,receivedAt:now.toISOString(),
        providerObject:{kind:'im',id:event.eventId}, evidence:{bodyDigest:digest(req.body)},
        thread:{instance,projectId,kind:'im',threadId:identity(event.channel,event.thread)}})
    } catch(error) { throw safeError(error) }
  }}
}
