import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Provenance, SafeJSON, WakeBatch } from '../contracts/domain.js'

const kinds = {
  webhook: 'detent-webhook', ci: 'detent-ci', monitor: 'detent-monitor',
  'direct-human': 'detent-human', 'dev-cli': 'detent-cli', recovery: 'detent-recovery',
} as const satisfies Record<Provenance, string>

type Kind = typeof kinds[Provenance]
type Sources = { [K in Kind]: { kind: K, delivery: string } }
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap extends Sources {}
}

export function sourceLabel(message: UserMessage): string {
  return Object.values(kinds).find(kind => kind === message.source.kind) ?? 'other'
}

export function wakeMessage(batch: WakeBatch, evidence: SafeJSON, recovery = false): UserMessage {
  const kind = kinds[recovery ? 'recovery' : batch.origin]
  const text = JSON.stringify({
    delivery: batch.id, events: batch.eventIds.map(String),
    ...(recovery ? { instruction: 'Reconcile prior work. Do not repeat writes.' } : { evidence }),
  })
  if (!kind || Buffer.byteLength(text) > 32768) throw Error('BAD_EVENT')
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind, delivery: batch.id } })
}

export function restoreMessage(batch: WakeBatch, json: SafeJSON, recovery = false): UserMessage {
  const message = structuredClone(json) as unknown as UserMessage
  const kind = kinds[recovery ? 'recovery' : batch.origin]
  if (message?.role !== 'user' || typeof message.id !== 'string' ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(message.id) ||
      message.source?.kind !== kind || message.source.delivery !== batch.id ||
      !Array.isArray(message.content) || message.content.length !== 1 ||
      message.content[0]?.type !== 'text' || typeof message.content[0].text !== 'string' ||
      Buffer.byteLength(message.content[0].text) > 32768) throw Error('BAD_MESSAGE')
  return message
}
