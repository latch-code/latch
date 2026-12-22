import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readGitLayout, readGitMetadataFile, type GitLayout } from './branch-reader.ts'

const MAX_GIT_CONFIG_BYTES = 64 * 1024
const MAX_REF_BYTES = 512
const MAX_PACKED_REFS_BYTES = 256 * 1024
const CACHE_TTL_MS = 30_000
const MAX_CACHE_ENTRIES = 1024
const MAX_KEYS_PER_PROJECT = 4
const MAX_CONCURRENCY = 4
const SAFE_REPO_KEY = /^[a-z0-9.-]{1,100}(?::\d{1,5})?\/[A-Za-z0-9._/-]{1,140}$/u
const SHA_HEX = /^[0-9a-f]{40}$/iu
const SAFE_BRANCH = /^[A-Za-z0-9._/@+-]{1,80}$/u
const DEFAULT_PORTS: Record<string, string> = {
  'https:': '443',
  'http:': '80',
  'ssh:': '22',
  'git:': '9418',
}

export interface FolderGitMeta {
  repoKeys: string[]
  branch?: string
  commit?: string
  fullCommit?: string
}

export interface WorkspaceFolderGitMeta extends FolderGitMeta {
  id: string
  name: string
}

/**
 * Normalizes a Git remote URL into a credential-free `host[:port]/owner/repo` key so desktop handoff can match the
 * exact repository across computers without exchanging local filesystem paths or auth tokens.
 * Default ports (22/80/443/9418) are stripped while explicit non-default ports are preserved to prevent collisions.
 */
export function normalizeGitRemoteKey(raw: string): string | undefined {
  const value = raw.trim()
  if (!value || value.length > 512) return undefined
  let host = ''
  let path = ''
  const scp = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):([^/\s][^\s]*)$/u.exec(value)
  if (scp && !value.includes('://')) {
    host = scp[1]!.toLowerCase()
    path = scp[2]!
  } else {
    try {
      const url = new URL(value)
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return undefined
      const hostname = url.hostname.toLowerCase()
      const explicitPort = url.port && url.port !== DEFAULT_PORTS[url.protocol] ? `:${url.port}` : ''
      host = `${hostname}${explicitPort}`
      path = url.pathname
    } catch {
      return undefined
    }
  }
  const cleanPath = path
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .replace(/\.git$/iu, '')
  if (!host || !cleanPath || cleanPath.includes('..') || cleanPath.includes('\\')) return undefined
  const key = `${host}/${cleanPath}`
  return SAFE_REPO_KEY.test(key) ? key : undefined
}

async function readRegularTextNoFollow(filePath: string, maxBytes: number): Promise<string | undefined> {
  let handle
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) return undefined
    return await handle.readFile('utf8')
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
}

/** Resolves verified `commondir` from a `readGitLayout`-verified worktree admin dir (never follows symlinks). */
async function resolveCommonDir(layout: GitLayout): Promise<string> {
  const { gitdir } = layout
  try {
    const { text } = await readGitMetadataFile(join(gitdir, 'commondir'))
    const rawCommon = text.trim()
    if (!rawCommon || rawCommon.includes('\0')) return gitdir
    const commonDir = resolve(gitdir, rawCommon)
    const info = await lstat(commonDir)
    if (info.isDirectory() && !info.isSymbolicLink()) return commonDir
  } catch {
    // Plain repositories have no `commondir` file.
  }
  return gitdir
}

async function resolveHeadFresh(layout: GitLayout, commonDir: string): Promise<{ branch?: string; commit?: string; fullCommit?: string }> {
  if ('detached' in layout.head) {
    const full = layout.head.detached.toLowerCase()
    return { commit: full.slice(0, 7), fullCommit: full }
  }
  const rawBranch = layout.head.branch
  const branch = SAFE_BRANCH.test(rawBranch) ? rawBranch : undefined
  const refName = `refs/heads/${rawBranch}`
  if (refName.includes('..') || refName.includes('\\')) return branch ? { branch } : {}
  const loose =
    (await readRegularTextNoFollow(join(layout.gitdir, refName), MAX_REF_BYTES))?.trim()
    ?? (commonDir !== layout.gitdir ? (await readRegularTextNoFollow(join(commonDir, refName), MAX_REF_BYTES))?.trim() : undefined)
  if (loose && SHA_HEX.test(loose)) {
    const full = loose.toLowerCase()
    return { ...(branch ? { branch } : {}), commit: full.slice(0, 7), fullCommit: full }
  }
  const packed = await readRegularTextNoFollow(join(commonDir, 'packed-refs'), MAX_PACKED_REFS_BYTES)
  if (packed) {
    for (const rawLine of packed.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith('^')) continue
      const space = line.indexOf(' ')
      if (space === 40 && line.slice(space + 1) === refName) {
        const sha = line.slice(0, 40)
        if (SHA_HEX.test(sha)) {
          const full = sha.toLowerCase()
          return { ...(branch ? { branch } : {}), commit: full.slice(0, 7), fullCommit: full }
        }
      }
    }
  }
  return branch ? { branch } : {}
}

function parseRepoKeys(configText: string): string[] {
  const keys: string[] = []
  let inRemote = false
  for (const rawLine of configText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      inRemote = /^\[remote\s+"[^"]+"\]$/iu.test(line)
      continue
    }
    if (!inRemote) continue
    const match = /^url\s*=\s*(.+)$/iu.exec(line)
    if (!match) continue
    const key = normalizeGitRemoteKey(match[1]!)
    if (key && !keys.includes(key)) {
      keys.push(key)
      if (keys.length >= MAX_KEYS_PER_PROJECT) break
    }
  }
  return keys
}

/**
 * Bounded on-demand Git repository metadata reader:
 * - Reuses `readGitLayout` for `O_NOFOLLOW`, realpath, and external linked worktree reverse-binding safety.
 * - Caches ONLY `.git/config` remote `repoKeys` (30s TTL, LRU 1024) so repeated folder scans stay O(1) for config I/O.
 * - ALWAYS reads HEAD branch & full 40-char commit SHA fresh so switching branches never shows a stale worktree baseline.
 */
export function createRepoKeyCache(now: () => number = Date.now) {
  const configCache = new Map<string, { at: number; repoKeys: string[] }>()
  const inflightConfig = new Map<string, Promise<string[]>>()
  let active = 0
  const queue: Array<() => void> = []

  async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= MAX_CONCURRENCY) {
      await new Promise<void>(resolveSlot => queue.push(resolveSlot))
    }
    active += 1
    try {
      return await fn()
    } finally {
      active -= 1
      queue.shift()?.()
    }
  }

  function readRepoKeysCached(commonDir: string): Promise<string[]> {
    const currentAt = now()
    const hit = configCache.get(commonDir)
    if (hit && currentAt - hit.at < CACHE_TTL_MS) {
      configCache.delete(commonDir)
      configCache.set(commonDir, hit)
      return Promise.resolve(hit.repoKeys)
    }
    const existing = inflightConfig.get(commonDir)
    if (existing) return existing
    const pending = withSlot(async () => {
      const configText = await readRegularTextNoFollow(join(commonDir, 'config'), MAX_GIT_CONFIG_BYTES)
      return configText ? parseRepoKeys(configText) : []
    })
      .then(repoKeys => {
        configCache.delete(commonDir)
        configCache.set(commonDir, { at: now(), repoKeys })
        if (configCache.size > MAX_CACHE_ENTRIES) {
          const oldest = configCache.keys().next().value
          if (oldest !== undefined) configCache.delete(oldest)
        }
        return repoKeys
      })
      .finally(() => {
        inflightConfig.delete(commonDir)
      })
    inflightConfig.set(commonDir, pending)
    return pending
  }

  async function readFolder(folder: string): Promise<FolderGitMeta> {
    const layout = await withSlot(() => readGitLayout(folder))
    if (!layout) return { repoKeys: [] }
    const commonDir = await resolveCommonDir(layout)
    const [repoKeys, head] = await Promise.all([readRepoKeysCached(commonDir), resolveHeadFresh(layout, commonDir)])
    return {
      repoKeys,
      ...(head.branch ? { branch: head.branch } : {}),
      ...(head.commit ? { commit: head.commit } : {}),
      ...(head.fullCommit ? { fullCommit: head.fullCommit } : {}),
    }
  }

  return {
    async metaForWorkspaceFolders(folders: readonly { id: string; name: string; path: string }[]): Promise<{
      repoKeys: string[]
      branch?: string
      commit?: string
      fullCommit?: string
      folders: WorkspaceFolderGitMeta[]
    }> {
      const repoKeys: string[] = []
      const folderMetas: WorkspaceFolderGitMeta[] = []
      for (const folder of folders.slice(0, 8)) {
        const meta = await readFolder(folder.path)
        folderMetas.push({
          id: folder.id,
          name: folder.name,
          ...meta,
        })
        for (const key of meta.repoKeys) {
          if (!repoKeys.includes(key) && repoKeys.length < MAX_KEYS_PER_PROJECT) repoKeys.push(key)
        }
      }
      const gitFolders = folderMetas.filter(item => item.branch || item.commit || item.repoKeys.length > 0)
      // Only promote a workspace-level branch/commit when there is one Git folder (multi-repo workspaces use per-folder baselines).
      const single = gitFolders.length === 1 ? gitFolders[0] : undefined
      return {
        repoKeys,
        ...(single?.branch ? { branch: single.branch } : {}),
        ...(single?.commit ? { commit: single.commit } : {}),
        ...(single?.fullCommit ? { fullCommit: single.fullCommit } : {}),
        folders: folderMetas,
      }
    },
    async metaForFolders(folders: readonly string[]): Promise<FolderGitMeta> {
      const res = await this.metaForWorkspaceFolders(folders.map((path, i) => ({ id: String(i), name: String(i), path })))
      const first = res.folders.find(item => item.branch || item.commit)
      return {
        repoKeys: res.repoKeys,
        ...((res.branch ?? first?.branch) ? { branch: res.branch ?? first?.branch } : {}),
        ...((res.commit ?? first?.commit) ? { commit: res.commit ?? first?.commit } : {}),
        ...((res.fullCommit ?? first?.fullCommit) ? { fullCommit: res.fullCommit ?? first?.fullCommit } : {}),
      }
    },
    async forFolders(folders: readonly string[]): Promise<string[]> {
      return (await this.metaForFolders(folders)).repoKeys
    },
  }
}
