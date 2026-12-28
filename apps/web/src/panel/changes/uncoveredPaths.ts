import { isSecretPathName, type ChangeStatus, type FileDiff, type Message } from '@latch-code/protocol'
import { diffCounts, previousState } from '../../diff.ts'

const CLI_LOGIN_NAMES = new Set([
  'auth.json',
  'credentials.json',
  '.credentials.json',
  'credentials.yaml',
  '.credentials.yaml',
  'oauth_creds.json',
  'google_accounts.json',
  'mcp-oauth-tokens.json',
  'secrets.yaml',
  'secrets.json',
])
const CLI_DATABASE = /\.(?:db|sqlite3?|db-wal|db-shm|sqlite-wal|sqlite-shm)$/iu

function collapseSegments(path: string): string | undefined {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) return undefined
      parts.pop()
    } else {
      parts.push(part)
    }
  }
  return parts.join('/')
}

/** Normalizes Host-recorded path spellings lexically without touching any filesystem. */
export function normalizeUncoveredPath(raw: string, homePrefix?: string): string | undefined {
  let path = raw.trim()
  if (!path || path.length > 8192 || /[\u0000-\u001f\u007f]/u.test(path)) return undefined
  if (/^file:\/\//iu.test(path)) {
    try {
      const url = new URL(path)
      if (url.hostname && url.hostname !== 'localhost') return undefined
      path = decodeURIComponent(url.pathname)
    } catch {
      return undefined
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(path)) {
    return undefined
  }
  path = path.replaceAll('\\', '/')
  if (path === '~' || path.startsWith('~/')) {
    const tail = path === '~' ? '' : path.slice(2)
    if (homePrefix) {
      return normalizeUncoveredPath(tail ? `${homePrefix}/${tail}` : homePrefix)
    }
    const rest = collapseSegments(tail)
    return rest === undefined ? undefined : rest ? `~/${rest}` : '~'
  }
  const drive = /^[A-Za-z]:(?=\/|$)/u.exec(path)?.[0]
  const absolute = path.startsWith('/') || drive !== undefined
  const body = drive ? path.slice(drive.length) : path
  const collapsed = collapseSegments(body)
  if (collapsed === undefined) return undefined
  if (drive) return `${drive}/${collapsed}`
  return `${absolute ? '/' : ''}${collapsed}`
}

/** Infers the OS home prefix (e.g. `/Users/alice`, `/home/alice`, `C:/Users/alice`) from known session folders when possible. */
export function inferHomePrefix(folders: readonly { path: string }[]): string | undefined {
  for (const folder of folders) {
    const normalized = normalizeUncoveredPath(folder.path)
    if (!normalized) continue
    const match = /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/u.exec(normalized)
    if (match) return match[0]
  }
  return undefined
}

export function isSecretUncoveredPath(rawPath: string): boolean {
  const normalized = (normalizeUncoveredPath(rawPath) ?? rawPath.trim()).replaceAll('\\', '/')
  if (isSecretPathName(normalized)) return true
  const base = normalized.split('/').at(-1)?.toLowerCase() ?? ''
  return base.endsWith('.key') || CLI_LOGIN_NAMES.has(base) || CLI_DATABASE.test(base)
}

/** Folds sequential whole-file edits (`prev.newText === next.oldText`) while keeping disjoint snippet replacements apart. */
export function foldUncoveredDiffs(diffs: readonly FileDiff[]): FileDiff[] {
  if (diffs.length <= 1) return [...diffs]
  const folded: FileDiff[] = []
  for (const diff of diffs) {
    const prev = folded.at(-1)
    if (!prev) {
      folded.push(diff)
      continue
    }
    const nextPrev = previousState(diff)
    if (diff.oldText !== undefined && prev.newText === diff.oldText) {
      folded[folded.length - 1] = {
        path: prev.path,
        ...(prev.oldText !== undefined ? { oldText: prev.oldText } : {}),
        ...(prev.previous !== undefined ? { previous: prev.previous } : {}),
        newText: diff.newText,
      }
    } else if (nextPrev === 'none') {
      const firstPrev = previousState(prev)
      folded[folded.length - 1] =
        firstPrev === 'none'
          ? { path: prev.path, previous: 'none', newText: diff.newText }
          : {
              path: prev.path,
              ...(prev.oldText !== undefined ? { oldText: prev.oldText } : {}),
              ...(prev.previous !== undefined ? { previous: prev.previous } : {}),
              newText: diff.newText,
            }
    } else {
      folded.push(diff)
    }
  }
  return folded
}

/** Computes status and added/removed line counts from folded diffs using WeakMap-cached rolling LCS counts (zero hunk allocation). */
export function foldedDiffSummary(folded: readonly FileDiff[]): { status: ChangeStatus; add: number; del: number } {
  if (folded.length === 1) {
    const only = folded[0]!
    const prev = previousState(only)
    const counts = diffCounts(only)
    return {
      status: prev === 'none' ? 'A' : 'M',
      add: counts.added,
      del: prev === 'text' || prev === 'none' ? counts.removed : 0,
    }
  }
  let add = 0
  let del = 0
  for (const part of folded) {
    const counts = diffCounts(part)
    const prev = previousState(part)
    add += counts.added
    if (prev === 'text' || prev === 'none') del += counts.removed
  }
  return { status: 'M', add, del }
}

/**
 * Filters `messages` to only user turn boundaries and tool messages bearing `diffs`, so assistant streaming text/thinking
 * deltas and non-edit tool calls preserve reference equality in callers.
 */
export function filterEditTurnMessages(messages: readonly Message[], previous?: readonly Message[]): readonly Message[] {
  const next: Message[] = []
  let sawUser = false
  for (const message of messages) {
    if (message.role === 'user' && !message.steered) {
      sawUser = true
      next.push(message)
    } else if (message.role === 'tool' && (message.tool?.diffs?.length ?? 0) > 0) {
      next.push(message)
    }
  }
  if (!sawUser && messages[0] && next[0] !== messages[0]) {
    next.unshift(messages[0])
  }
  if (previous && previous.length === next.length && next.every((item, index) => item === previous[index])) {
    return previous
  }
  return next
}
