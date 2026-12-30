import { createHash } from 'node:crypto'
import { envelopeSchema, type Envelope } from '../contracts/domain.js'
import { check, SafeError } from '../contracts/errors.js'

export interface IngressRequest {
  installationId: string
  headers: Readonly<Record<string, string | string[] | undefined>>
  body: Uint8Array
}
export interface IngressAdapter<Request = IngressRequest> {
  authenticateAndNormalize(request: Request): Promise<Envelope>
}
export const MAX_BODY = 1_048_576
export function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}
export function identity(...parts: string[]) { return digest(JSON.stringify(parts)) }

export function validated(value: unknown): Envelope {
  const result = envelopeSchema.safeParse(value)
  check(result.success)
  return result.data
}

export function parseBody(bytes: Uint8Array): unknown {
  check(bytes.byteLength <= MAX_BODY, 'TOO_LARGE')
  try {
    const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes)
    // Node 24+ supplies the original token before integer precision is lost.
    return JSON.parse(text, (key: string, value: unknown, context?: {source?:string}) => {
      if (key === '__proto__') throw new SafeError('BAD_EVENT')
      if (typeof value === 'number' && (key === 'id' || key === 'iid' || key.endsWith('_id'))) {
        check(context?.source && /^[1-9]\d{0,19}$/.test(context.source))
        return context.source
      }
      return value
    })
  } catch { throw new SafeError('BAD_EVENT') }
}
