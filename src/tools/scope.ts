import { shaSchema } from '../contracts/domain.js'
import { z } from 'zod'

export const sha = shaSchema.refine(s => !/^0+$/.test(s))
export class ToolError extends Error {
  constructor(readonly code:'BAD_INPUT'|'NOT_BOUND'|'EFFECT_UNKNOWN'|'UNAVAILABLE'|'CONFLICT'|'EVIDENCE_STALE'|'CANCELLED'|'LIMIT'){super(code)}
}
export function ensure(value:unknown,code:ToolError['code']='NOT_BOUND'):asserts value {if(!value)throw new ToolError(code)}
export function safeError(e:unknown){return e instanceof ToolError?new ToolError(e.code):new ToolError('UNAVAILABLE')}
export function parse<T>(schema:z.ZodType<T>,value:unknown):T{
  const result=schema.safeParse(value)
  if(!result.success) throw new ToolError('BAD_INPUT')
  return result.data
}
