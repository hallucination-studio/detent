import { enrollmentsSchemaForMode, type Enrollment, type Mode } from '../config.js'
import { shaSchema, type Envelope, type SafeJSON, type WakeDecision } from '../contracts/domain.js'
import { check, SafeError } from '../contracts/errors.js'
import type { HubCasEntry, HubRepository } from '../db/hub.js'
import { resolveRule, validatePolicy, type Correlate } from './policy.js'
import { immutable, materialize, validateSnapshot, type HubFile, type RecipeDescriptor, type Snapshot } from './snapshot.js'

export interface HubCatalogRepository {
  active: HubRepository['active']
  get: HubRepository['get']
  cas: HubRepository['cas']
  casBatch?: HubRepository['casBatch']
}

export interface ProtectedRefTarget {
  instance: string
  hubProjectId: string
  protectedRef: string
  lastRevision: string | null
}

export interface ProtectedRefSnapshot {
  revision: string
  files: readonly HubFile[]
  fastForward?: boolean
}

export type ProtectedRefLoader = (target: ProtectedRefTarget) => Promise<ProtectedRefSnapshot | null>

export interface ActivateResult {
  activated: boolean
  blocked: boolean
  conflict?: boolean
  revision: string
}

export interface ScopedRecipe {
  project: string
  revision: string
  reviewed: true
  name: string
  script: string
  meta: RecipeDescriptor['meta']
  approvedArgs?: Record<string, string[]>
  requiredEvidence?: string[]
}

export interface HubCatalogDeps {
  repository: HubCatalogRepository
  enrollments: readonly Enrollment[]
  correlate?: Correlate
  loader?: ProtectedRefLoader
  isRevoked?: (project: string, revision: string) => boolean | Promise<boolean>
  materializeSnapshot?: typeof materialize
  mode?: Mode
}

type ActiveState = Awaited<ReturnType<HubRepository['active']>>

interface HubGroup {
  key: string
  instance: string
  hubProjectId: string
  protectedRef: string
  enrollments: readonly Enrollment[]
}

function hubGroupKey(instance: string, hubProjectId: string) {
  return `${instance}\0${hubProjectId}`
}

function cacheKey(project: string, revision: string) {
  return `${project}\0${revision}`
}

function isSuppressed(envelope: Envelope): boolean {
  const ev = envelope.evidence
  return Boolean(ev && typeof ev === 'object' && !Array.isArray(ev) && ev.suppressed === true)
}

function isValidStoredSnapshot(raw: unknown, binding: Enrollment, revision: string): raw is Snapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const candidate = raw as Record<string, unknown>
  if (candidate.project !== binding.project || candidate.revision !== revision) return false
  if (!candidate.config || typeof candidate.config !== 'object' || Array.isArray(candidate.config)) return false
  if (!Array.isArray(candidate.skills) || !Array.isArray(candidate.recipes)) return false
  try {
    validatePolicy(candidate.policy, binding)
  } catch {
    return false
  }
  return true
}

export class HubCatalog {
  readonly enrollments: readonly Enrollment[]
  private readonly byProject = new Map<string, Enrollment>()
  private readonly byInstallation = new Map<string, Enrollment>()
  private readonly hubGroups = new Map<string, HubGroup>()
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly materialized = new Map<string, Promise<Awaited<ReturnType<typeof materialize>>>>()

  constructor(private readonly deps: HubCatalogDeps) {
    const parsed = enrollmentsSchemaForMode(deps.mode).safeParse(deps.enrollments)
    check(parsed.success, 'CONFIG_INVALID')
    this.enrollments = immutable(parsed.data)
    const grouped = new Map<string, Enrollment[]>()
    for (const b of this.enrollments) {
      this.byProject.set(b.project, b)
      this.byInstallation.set(b.installationId, b)
      const key = hubGroupKey(b.instance, b.hubProjectId)
      const list = grouped.get(key) ?? []
      list.push(b)
      grouped.set(key, list)
    }
    for (const [key, list] of grouped) {
      const first = list[0]!
      this.hubGroups.set(key, {
        key,
        instance: first.instance,
        hubProjectId: first.hubProjectId,
        protectedRef: first.protectedRef,
        enrollments: immutable(list),
      })
    }
  }

  private matchEnrollment(envelope: Envelope): Enrollment | undefined {
    const b = this.byInstallation.get(envelope.installationId)
    if (!b) return undefined
    if (b.instance !== envelope.instance || b.projectId !== envelope.projectId || b.project !== envelope.project) {
      return undefined
    }
    return b
  }

  private async isRevisionRevoked(project: string, revision: string): Promise<boolean> {
    if (!this.deps.isRevoked) return false
    return Boolean(await this.deps.isRevoked(project, revision))
  }

  private async loadSnapshot(binding: Enrollment, revision: string): Promise<Snapshot | undefined> {
    const key = cacheKey(binding.project, revision)
    const cached = this.snapshots.get(key)
    if (cached) {
      try {
        validatePolicy(cached.policy, binding)
        return cached
      } catch {
        return undefined
      }
    }
    const raw = await this.deps.repository.get(binding.project, revision)
    if (!isValidStoredSnapshot(raw, binding, revision)) return undefined
    const frozen = immutable(structuredClone(raw))
    this.snapshots.set(key, frozen)
    return frozen
  }

  private async commitCas(entries: readonly HubCasEntry[]): Promise<boolean> {
    if (entries.length === 1) {
      const [only] = entries
      return this.deps.repository.cas(only!.project, only!.expected, only!.candidate)
    }
    check(this.deps.repository.casBatch, 'UNAVAILABLE')
    return this.deps.repository.casBatch(entries)
  }

  async activate(
    target: { instance: string; hubProjectId: string; protectedRef: string },
    fetched: ProtectedRefSnapshot,
  ): Promise<ActivateResult> {
    const group = this.hubGroups.get(hubGroupKey(target.instance, target.hubProjectId))
    check(group && group.protectedRef === target.protectedRef, 'NOT_BOUND')

    return this.publish(group, await this.readHeads(group), fetched)
  }

  private async readHeads(group:HubGroup) {
    return new Map(await Promise.all(group.enrollments.map(async b =>
      [b.project, await this.deps.repository.active(b.project)] as const)))
  }

  private block(group:HubGroup, states:ReadonlyMap<string,ActiveState>) {
    return this.commitCas(group.enrollments.map(b => ({
      project:b.project, expected:states.get(b.project)!.generation, candidate:null,
    })))
  }

  private async publish(group:HubGroup, states:ReadonlyMap<string,ActiveState>, fetched:ProtectedRefSnapshot) {
    if (fetched.fastForward === false || !shaSchema.safeParse(fetched.revision).success) {
      const ok = await this.block(group, states)
      return { activated: false, blocked: ok, conflict: !ok, revision: fetched.revision }
    }

    let validated: readonly Snapshot[]
    try {
      validated = validateSnapshot(fetched.revision, fetched.files, group.enrollments)
    } catch {
      const ok = await this.block(group, states)
      return { activated: false, blocked: ok, conflict: !ok, revision: fetched.revision }
    }

    const ok = await this.commitCas(validated.map(snapshot => ({
      project: snapshot.project,
      expected: states.get(snapshot.project)!.generation,
      candidate: { revision: snapshot.revision, descriptor: snapshot as unknown as SafeJSON },
    })))
    if (!ok) {
      return { activated: false, blocked: false, conflict: true, revision: fetched.revision }
    }
    for (const snapshot of validated) {
      this.snapshots.set(cacheKey(snapshot.project, snapshot.revision), snapshot)
    }
    return { activated: true, blocked: false, revision: fetched.revision }
  }

  async refresh(): Promise<void> {
    if (!this.deps.loader) return
    for (const group of this.hubGroups.values()) {
      // Fence the result by the heads observed before the network read.
      const states = await this.readHeads(group)
      const activeList = [...states.values()]
      const firstRev = activeList[0]?.revision ?? null
      if (!activeList.every(a => a.revision === firstRev)) {
        if (activeList.some(a => !a.blocked)) await this.block(group, states)
        continue
      }
      let fetched:ProtectedRefSnapshot|null
      try {
        fetched = await this.deps.loader({
          instance: group.instance,
          hubProjectId: group.hubProjectId,
          protectedRef: group.protectedRef,
          lastRevision: firstRev,
        })
      } catch (error) {
        if (!(error instanceof SafeError) || error.code !== 'HUB_INVALID') throw error
        if (activeList.some(a => !a.blocked)) await this.block(group, states)
        continue
      }
      if (!fetched || (fetched.revision === firstRev && fetched.fastForward !== false)) continue
      await this.publish(group, states, fetched)
    }
  }

  async decide(envelope: Envelope): Promise<WakeDecision> {
    const binding = this.matchEnrollment(envelope)
    if (!binding) return { kind: 'ignore', reason: 'not_bound' }
    if (isSuppressed(envelope)) return { kind: 'ignore', reason: 'suppressed' }

    const active = await this.deps.repository.active(binding.project)
    const revoked = active.revision !== null && await this.isRevisionRevoked(binding.project, active.revision)

    if (envelope.event === 'push' || envelope.event === 'pipeline' || envelope.event === 'monitor') {
      if (active.blocked) return { kind: 'ignore', reason: 'hub_blocked' }
      if (!active.revision) return { kind: 'ignore', reason: 'hub_uninitialized' }
      if (revoked) return { kind: 'ignore', reason: 'revision_revoked' }
      const snapshot = await this.loadSnapshot(binding, active.revision)
      if (!snapshot) return { kind: 'ignore', reason: 'hub_invalid' }
      const route = await resolveRule(snapshot.policy, envelope, binding, this.deps.correlate)
      if (!route) return { kind: 'ignore', reason: 'default_ignore' }
      return { kind: 'route', route, revision: active.revision }
    }

    if (envelope.origin !== 'direct-human' && envelope.origin !== 'dev-cli' && envelope.origin !== 'recovery') {
      return { kind: 'ignore', reason: 'not_actionable' }
    }
    const thread = envelope.thread
    if (!thread || thread.instance !== binding.instance || thread.projectId !== binding.projectId) {
      return { kind: 'ignore', reason: 'not_bound' }
    }
    if (thread.kind === 'ops' && !binding.opsThreads.includes(thread.threadId)) {
      return { kind: 'ignore', reason: 'not_bound' }
    }
    if (thread.kind === 'discussion' && !binding.discussions.includes(thread.threadId)) {
      return { kind: 'ignore', reason: 'not_bound' }
    }
    if (revoked) return { kind: 'ignore', reason: 'revision_revoked' }
    return { kind: 'route', route: thread, revision: active.revision ?? 'bootstrap' }
  }

  async skillRoots(project: string, revision: string): Promise<readonly string[]> {
    const binding = this.byProject.get(project)
    check(binding, 'NOT_BOUND')
    if (revision === 'bootstrap') return []
    check(!(await this.isRevisionRevoked(project, revision)), 'HUB_INVALID')
    const snapshot = await this.loadSnapshot(binding, revision)
    check(snapshot, 'HUB_INVALID')
    if (!snapshot.skills.length) return []
    const key = cacheKey(project, revision)
    let pending = this.materialized.get(key)
    if (!pending) {
      const mat = this.deps.materializeSnapshot ?? materialize
      pending = mat(snapshot).catch(err => {
        this.materialized.delete(key)
        throw err
      })
      this.materialized.set(key, pending)
    }
    const projected = await pending
    return projected.skillRoots
  }

  async resolveRecipe(project: string, revision: string, name: string): Promise<ScopedRecipe | undefined> {
    const binding = this.byProject.get(project)
    check(binding, 'NOT_BOUND')
    if (!binding.recipes.includes(name) || revision === 'bootstrap') return undefined
    if (await this.isRevisionRevoked(project, revision)) return undefined
    const snapshot = await this.loadSnapshot(binding, revision)
    if (!snapshot) return undefined
    const recipe = snapshot.recipes.find(r => r.name === name)
    if (!recipe) return undefined
    return immutable({
      project,
      revision,
      reviewed: true as const,
      name: recipe.name,
      script: recipe.script,
      meta: recipe.meta,
      ...(recipe.meta.approvedArgs ? { approvedArgs: recipe.meta.approvedArgs } : {}),
      ...(recipe.meta.requiredEvidence ? { requiredEvidence: recipe.meta.requiredEvidence } : {}),
    })
  }

  async dispose(): Promise<void> {
    const pending = Array.from(this.materialized.values())
    this.materialized.clear()
    await Promise.all(pending.map(async p => {
      try {
        const item = await p
        await item.dispose()
      } catch {
        // Already failed materialization cleans up itself.
      }
    }))
  }
}

export interface GitLabProtectedRefLoaderDeps {
  token(instance: string, target: ProtectedRefTarget): string
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
  mode?: Mode
}

/** Trusted GitLab protected-ref loader: fixed origin, no redirects, token in memory header only. */
export function createGitLabProtectedRefLoader(deps: GitLabProtectedRefLoaderDeps): ProtectedRefLoader {
  const fetcher = deps.fetch ?? globalThis.fetch
  const timeoutMs = deps.timeoutMs ?? 15_000
  return async target => {
    check(URL.canParse(target.instance), 'CONFIG_INVALID')
    const origin = new URL(target.instance).origin
    const allowedProtocol = origin.startsWith('https://') || (deps.mode === 'dev' && origin.startsWith('http://'))
    check(origin === target.instance && allowedProtocol, 'CONFIG_INVALID')
    const token = deps.token(origin, target)
    check(token.length > 0, 'CONFIG_INVALID')
    const pid = encodeURIComponent(target.hubProjectId)
    const branchName = target.protectedRef.startsWith('refs/heads/')
      ? target.protectedRef.slice('refs/heads/'.length)
      : target.protectedRef
    const ref = encodeURIComponent(branchName)

    async function apiJson(path: string): Promise<unknown> {
      const response = await fetcher(`${origin}/api/v4/projects/${pid}${path}`, {
        method: 'GET',
        redirect: 'error',
        headers: { 'PRIVATE-TOKEN': token, accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new SafeError(response.status === 404 ? 'HUB_INVALID' : 'UNAVAILABLE')
      return response.json().catch(() => {throw new SafeError('HUB_INVALID')})
    }

    const branch = await apiJson(`/repository/branches/${ref}`) as Record<string, unknown>
    check(branch && branch.protected === true, 'HUB_INVALID')
    const commit = branch.commit as Record<string, unknown> | undefined
    const revision = typeof commit?.id === 'string' ? commit.id : ''
    check(shaSchema.safeParse(revision).success, 'HUB_INVALID')
    if (target.lastRevision === revision) return null

    let fastForward = true
    if (target.lastRevision) {
      const cmp = await apiJson(`/repository/compare?from=${encodeURIComponent(target.lastRevision)}&to=${encodeURIComponent(revision)}`) as Record<string, unknown>
      const revCmp = await apiJson(`/repository/compare?from=${encodeURIComponent(revision)}&to=${encodeURIComponent(target.lastRevision)}`) as Record<string, unknown>
      check(Array.isArray(cmp?.commits) && Array.isArray(revCmp?.commits) &&
        cmp.compare_timeout !== true && revCmp.compare_timeout !== true, 'HUB_INVALID')
      if (revCmp.commits.length > 0 || cmp.commits.length === 0) fastForward = false
    }
    if (!fastForward) return { revision, files: [], fastForward: false }

    const files: HubFile[] = []
    for (let page = 1; page <= 10; page++) {
      const entries = await apiJson(`/repository/tree?ref=${encodeURIComponent(revision)}&recursive=true&per_page=100&page=${page}`) as Array<Record<string, unknown>>
      check(Array.isArray(entries) && entries.length <= 100, 'HUB_INVALID')
      for (const entry of entries) {
        check(entry && typeof entry === 'object', 'HUB_INVALID')
        if (entry.type === 'tree') continue
        check(entry.type === 'blob', 'HUB_INVALID')
        check(files.length < 512, 'HUB_INVALID')
        const path = String(entry.path ?? '')
        const mode = String(entry.mode ?? '')
        const blobId = typeof entry.id === 'string' ? entry.id : ''
        check(shaSchema.safeParse(blobId).success, 'HUB_INVALID')
        const rawResp = await fetcher(`${origin}/api/v4/projects/${pid}/repository/blobs/${encodeURIComponent(blobId)}/raw`, {
          method: 'GET',
          redirect: 'error',
          headers: { 'PRIVATE-TOKEN': token },
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!rawResp.ok) throw new SafeError('UNAVAILABLE')
        const content = await rawResp.text()
        files.push({ path, mode, content })
      }
      if (entries.length < 100) return { revision, files, fastForward: true }
    }
    throw new SafeError('HUB_INVALID')
  }
}
