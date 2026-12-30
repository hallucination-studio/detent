import { setTimeout as sleep } from 'node:timers/promises'

export interface WaitForOptions {
  description: string
  timeoutMs: number
  signal?: AbortSignal
  intervalMs?: number
}

const SECRET_KEY_RE = /^(token|secret|password|passwd|api[_-]?key|access[_-]?token|private[_-]?token|auth(orization)?|cookie|set-cookie|credential|private[_-]?key|hook[_-]?secret)$/i
const TOKEN_VALUE_RE = /\b(?:glpat|gldt|glrt|glcbt|glsoat)-[A-Za-z0-9._-]{8,}\b/gi
const AUTH_HEADER_RE = /\b(authorization|private-token)\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?[^\s,;]+/gi
const URL_CRED_RE = /:\/\/([^/\s:@]+):([^/\s@]+)@/g
const KV_SECRET_RE = /\b(token|secret|password|api[_-]?key|private[_-]?token)\s*[:=]\s*["']?([^\s"',;}{]+)["']?/gi

export function redactText(input: string, extraSecrets: readonly string[] = []): string {
  let out = input
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  out = out.replace(TOKEN_VALUE_RE, '[REDACTED_TOKEN]')
  out = out.replace(URL_CRED_RE, '://[REDACTED]@')
  out = out.replace(AUTH_HEADER_RE, '$1: [REDACTED]')
  out = out.replace(KV_SECRET_RE, '$1=[REDACTED]')
  return out
}

export function redactValue(value: unknown, extraSecrets: readonly string[] = [], depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactText(value, extraSecrets)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message, extraSecrets),
    }
  }
  if (Array.isArray(value)) {
    return value.map(item => redactValue(item, extraSecrets, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactValue(v, extraSecrets, depth + 1)
      }
    }
    return out
  }
  return redactText(String(value), extraSecrets)
}

export function redactedErrorMessage(error: unknown, extraSecrets: readonly string[] = []): string {
  if (error instanceof Error) {
    return redactText(error.message || error.name, extraSecrets)
  }
  return redactText(String(error), extraSecrets)
}

/**
 * Poll `sample` until it returns any value other than `undefined`.
 * Only `undefined` means retry. Throws redacted errors on timeout, abort, or sample failure.
 */
export async function waitFor<T>(
  sample: () => Promise<T | undefined>,
  options: WaitForOptions,
): Promise<T> {
  const { description, timeoutMs, signal, intervalMs = 250 } = options
  const safeDesc = redactText(description)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`waitFor invalid timeoutMs for "${safeDesc}": ${timeoutMs}`)
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new Error(`waitFor invalid intervalMs for "${safeDesc}": ${intervalMs}`)
  }

  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  let attempts = 0

  while (true) {
    if (signal?.aborted) {
      throw new Error(`waitFor aborted for "${safeDesc}" after ${attempts} attempt(s) (${Date.now() - startedAt}ms)`)
    }
    attempts += 1
    let value: T | undefined
    try {
      value = await sample()
    } catch (error) {
      throw new Error(
        `waitFor failed for "${safeDesc}" on attempt ${attempts}: ${redactedErrorMessage(error)}`,
      )
    }
    if (value !== undefined) {
      return value
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(
        `waitFor timed out for "${safeDesc}" after ${timeoutMs}ms (${attempts} attempt(s))`,
      )
    }
    const delay = Math.min(intervalMs, remaining)
    if (delay > 0) {
      try {
        await sleep(delay, undefined, signal ? { signal } : undefined)
      } catch {
        throw new Error(
          `waitFor aborted for "${safeDesc}" after ${attempts} attempt(s) (${Date.now() - startedAt}ms)`,
        )
      }
    }
  }
}
