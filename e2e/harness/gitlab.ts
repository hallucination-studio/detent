import { readdir, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { redactedErrorMessage, redactText } from './observe.js'

export type Actor = 'bot' | 'root_owner' | 'dev_user' | 'prod_owner' | 'outsider_user'

export const ACTORS: readonly Actor[] = [
  'bot',
  'root_owner',
  'dev_user',
  'prod_owner',
  'outsider_user',
]

export interface GitLabRequestOptions {
  body?: unknown
  signal?: AbortSignal
}

export interface GitLabResponse<T> {
  status: number
  data: T
}

export interface GitLab {
  request<T = unknown>(
    actor: Actor,
    method: string,
    path: string,
    options?: GitLabRequestOptions,
  ): Promise<GitLabResponse<T>>
  uploadFixture(
    actor: Actor,
    projectId: number,
    branch: string,
    fixtureDir: string,
    message: string,
  ): Promise<string>
}

export interface GitLabClientOptions {
  origin: string
  tokens: Partial<Record<Actor, string>>
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
}

function validateOrigin(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Invalid GitLab origin URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('GitLab origin must use http or https')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('GitLab origin must be a bare origin without credentials, path, or query')
  }
  return url.origin
}

export function validateGitLabApiPath(path: string): string {
  if (!path || !path.startsWith('/') || path.startsWith('//')) {
    throw new Error('GitLab API path must be /api/v4-relative and start with a single "/"')
  }
  if (path.includes('://') || /[\r\n\0]/.test(path)) {
    throw new Error('GitLab API path contains disallowed characters')
  }
  const pathOnly = path.split('?')[0]?.split('#')[0] ?? path
  if (pathOnly.split('/').some(segment => segment === '..')) {
    throw new Error('GitLab API path must not contain parent traversal')
  }
  return path
}

interface FixtureFile {
  repoPath: string
  contentBase64: string
}

async function collectFixtureFiles(rootDir: string, currentDir: string, out: FixtureFile[]): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name === '.git') continue
    const fullPath = join(currentDir, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`Fixture contains disallowed symlink: ${entry.name}`)
    }
    if (entry.isDirectory()) {
      await collectFixtureFiles(rootDir, fullPath, out)
    } else if (entry.isFile()) {
      const rel = fullPath.slice(rootDir.length).replaceAll('\\', '/').replace(/^\/+/, '')
      const repoPath = posix.normalize(rel)
      if (!repoPath || repoPath === '.' || repoPath.startsWith('..')) {
        throw new Error(`Invalid fixture relative path: ${redactText(rel)}`)
      }
      const bytes = await readFile(fullPath)
      out.push({ repoPath, contentBase64: bytes.toString('base64') })
    }
  }
}

export function createGitLabClient(options: GitLabClientOptions): GitLab {
  const origin = validateOrigin(options.origin)
  const fetcher = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 30_000

  const tokenStore = new Map<Actor, string>()
  const allSecrets: string[] = []
  for (const actor of ACTORS) {
    const token = options.tokens[actor]
    if (typeof token === 'string' && token.length > 0) {
      tokenStore.set(actor, token)
      allSecrets.push(token)
    }
  }

  function tokenFor(actor: Actor): string {
    const token = tokenStore.get(actor)
    if (!token) {
      throw new Error(`Missing GitLab credential for actor "${actor}"`)
    }
    return token
  }

  const request: GitLab['request'] = async <T = unknown>(
    actor: Actor,
    method: string,
    path: string,
    reqOptions: GitLabRequestOptions = {},
  ): Promise<GitLabResponse<T>> => {
    const token = tokenFor(actor)
    const validatedPath = validateGitLabApiPath(path)
    const normalizedMethod = method.toUpperCase()
    const targetUrl = new URL(`/api/v4${validatedPath}`, origin)
    if (targetUrl.origin !== origin) {
      throw new Error('GitLab request resolved outside configured origin')
    }

    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': token,
      accept: 'application/json',
    }
    let body: string | undefined
    if (reqOptions.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(reqOptions.body)
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = reqOptions.signal
      ? AbortSignal.any([reqOptions.signal, timeoutSignal])
      : timeoutSignal

    let res: Response
    try {
      res = await fetcher(targetUrl.toString(), {
        method: normalizedMethod,
        headers,
        body,
        redirect: 'error',
        signal,
      })
    } catch (error) {
      throw new Error(
        `GitLab ${normalizedMethod} ${validatedPath} (actor=${actor}) failed: ${redactedErrorMessage(error, allSecrets)}`,
      )
    }

    const rawText = await res.text()
    let data: unknown
    if (!rawText) {
      data = null
    } else {
      const contentType = res.headers.get('content-type') ?? ''
      if (contentType.includes('json')) {
        try {
          data = JSON.parse(rawText)
        } catch {
          throw new Error(
            `GitLab ${normalizedMethod} ${validatedPath} (actor=${actor}) returned invalid JSON (status=${res.status})`,
          )
        }
      } else {
        try {
          data = JSON.parse(rawText)
        } catch {
          data = rawText
        }
      }
    }

    return { status: res.status, data: data as T }
  }

  const uploadFixture: GitLab['uploadFixture'] = async (
    actor,
    projectId,
    branch,
    fixtureDir,
    message,
  ) => {
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error(`Invalid GitLab projectId: ${projectId}`)
    }
    if (!branch || !branch.trim()) {
      throw new Error('Fixture upload branch must be non-empty')
    }
    if (!message || !message.trim()) {
      throw new Error('Fixture upload commit message must be non-empty')
    }

    const files: FixtureFile[] = []
    await collectFixtureFiles(fixtureDir, fixtureDir, files)
    if (files.length === 0) {
      throw new Error(`Fixture directory is empty: ${redactText(fixtureDir, allSecrets)}`)
    }

    // Check existing tree on branch so updates use "update" and new files use "create".
    const encodedBranch = encodeURIComponent(branch)
    const existingPaths = new Set<string>()
    let page = 1
    let branchExists = true
    while (branchExists) {
      const treeRes = await request<Array<{ path?: string; type?: string }>>(
        actor,
        'GET',
        `/projects/${projectId}/repository/tree?ref=${encodedBranch}&recursive=true&per_page=100&page=${page}`,
      )
      if (treeRes.status === 404) {
        branchExists = false
        break
      }
      if (treeRes.status < 200 || treeRes.status >= 300) {
        throw new Error(
          `GitLab tree check failed for project=${projectId} branch=${branch} actor=${actor} (status=${treeRes.status})`,
        )
      }
      const entries = Array.isArray(treeRes.data) ? treeRes.data : []
      for (const entry of entries) {
        if (entry.type === 'blob' && typeof entry.path === 'string') {
          existingPaths.add(entry.path)
        }
      }
      if (entries.length < 100) break
      page += 1
    }

    const actions = files.map(file => ({
      action: existingPaths.has(file.repoPath) ? 'update' : 'create',
      file_path: file.repoPath,
      content: file.contentBase64,
      encoding: 'base64',
    }))

    const commitRes = await request<{ id?: string }>(
      actor,
      'POST',
      `/projects/${projectId}/repository/commits`,
      {
        body: {
          branch,
          commit_message: message,
          actions,
        },
      },
    )
    if (commitRes.status < 200 || commitRes.status >= 300) {
      throw new Error(
        `GitLab commit upload failed for project=${projectId} branch=${branch} actor=${actor} (status=${commitRes.status})`,
      )
    }
    const sha = commitRes.data?.id
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) {
      throw new Error(
        `GitLab commit upload returned invalid SHA for project=${projectId} branch=${branch}`,
      )
    }
    return sha
  }

  return Object.freeze({ request, uploadFixture })
}
