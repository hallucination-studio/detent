#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { redactedErrorMessage } from './harness/observe.js'
import { createHarness, validateRunId, type Harness } from './harness/runtime.js'
import { reuseExistingStack, type Stack } from './harness/stack.js'

export type CaseName = 'order-api' | 'quota-ledger'
export type CaseSelection = 'all' | CaseName

export interface ParsedCliArgs {
  selection: CaseSelection
  runId: string
  timeoutMs: number
}

export type CaseRunner = (h: Harness) => Promise<void>

const DEFAULT_TIMEOUT_MS = 1_800_000

function normalizeCaseSelection(raw: string): CaseSelection {
  const value = raw.trim().toLowerCase()
  if (value === 'all') return 'all'
  if (value === 'order-api' || value === 'order_api' || value === 'order') return 'order-api'
  if (value === 'quota-ledger' || value === 'quota_ledger' || value === 'quota') return 'quota-ledger'
  throw new Error(`Unknown E2E case: ${raw}. Expected all, order-api, or quota-ledger.`)
}

function generateRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const suffix = randomBytes(3).toString('hex')
  return `r${stamp}-${suffix}`
}

export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  let selection: CaseSelection = 'all'
  let selectionSet = false
  let runId = env.E2E_RUN_ID?.trim() || generateRunId()
  let timeoutMs = env.E2E_TIMEOUT_MS ? Number(env.E2E_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--case') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --case')
      selection = normalizeCaseSelection(value)
      selectionSet = true
      continue
    }
    if (arg === '--run-id') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --run-id')
      runId = value.trim()
      continue
    }
    if (arg === '--timeout-ms') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --timeout-ms')
      timeoutMs = Number(value)
      continue
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`)
    }
    if (selectionSet) {
      throw new Error(`Unexpected positional argument: ${arg}`)
    }
    selection = normalizeCaseSelection(arg)
    selectionSet = true
  }

  validateRunId(runId)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`)
  }

  return { selection, runId, timeoutMs }
}

async function loadCaseModule(name: CaseName): Promise<CaseRunner> {
  if (name === 'order-api') {
    const mod = (await import('./cases/order-api.js' as string)) as { runOrderApi?: unknown }
    if (typeof mod.runOrderApi !== 'function') {
      throw new Error('Case module ./cases/order-api.js does not export runOrderApi(h)')
    }
    return mod.runOrderApi as CaseRunner
  }
  const mod = (await import('./cases/quota-ledger.js' as string)) as { runQuotaLedger?: unknown }
  if (typeof mod.runQuotaLedger !== 'function') {
    throw new Error('Case module ./cases/quota-ledger.js does not export runQuotaLedger(h)')
  }
  return mod.runQuotaLedger as CaseRunner
}

export interface RunE2eResult {
  runId: string
  passed: CaseName[]
  failed: Array<{ caseName: CaseName; error: string }>
}

export interface RunE2eDeps {
  reuseStack?: () => Promise<Stack>
  loadCase?: (name: CaseName) => Promise<CaseRunner>
  makeHarness?: (options: { stack: Stack; runId: string; signal: AbortSignal }) => Promise<Harness>
}

export async function runE2eCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: RunE2eDeps = {},
): Promise<RunE2eResult> {
  const parsed = parseCliArgs(argv, env)
  const cases: CaseName[] =
    parsed.selection === 'all' ? ['order-api', 'quota-ledger'] : [parsed.selection]

  const stack = await (deps.reuseStack ?? (() => reuseExistingStack({ env })))()
  const loadCase = deps.loadCase ?? loadCaseModule
  const makeHarness =
    deps.makeHarness ??
    (opts => createHarness({ stack: opts.stack, runId: opts.runId, signal: opts.signal, env }))

  const passed: CaseName[] = []
  const failed: Array<{ caseName: CaseName; error: string }> = []

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('E2E run timeout exceeded')), parsed.timeoutMs)
  timer.unref()
  const onSignal = () => controller.abort(new Error('E2E run interrupted'))
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    for (const caseName of cases) {
      const caseRunId = `${parsed.runId}-${caseName === 'order-api' ? 'order' : 'quota'}`.slice(0, 48)
      const h = await makeHarness({ stack, runId: caseRunId, signal: controller.signal })
      try {
        const runner = await loadCase(caseName)
        await runner(h)
        passed.push(caseName)
      } catch (error) {
        failed.push({ caseName, error: redactedErrorMessage(error) })
      } finally {
        await h.stop()
      }
    }
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }

  return { runId: parsed.runId, passed, failed }
}

if (import.meta.main) {
  try {
    const result = await runE2eCli(process.argv.slice(2))
    console.log(JSON.stringify(result, null, 2))
    if (result.failed.length > 0) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: redactedErrorMessage(error) }))
    process.exitCode = 1
  }
}
