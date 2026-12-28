import type {
  ChangedFile,
  ChangeHunk,
  ChangeList,
  FileChangeDetail,
  FileDiff,
  Message,
  TaskSummary,
  TurnChanges,
} from '@latch-code/protocol'
import { appliedDiffs, turnsOf, type Turn } from '../../conversation.ts'
import { matchTurnChanges } from '../../conversation/turnChanges.ts'
import { diffLines, previousState, type PreviousState } from '../../diff.ts'
import { foldUncoveredDiffs, foldedDiffSummary, inferHomePrefix, isSecretUncoveredPath, normalizeUncoveredPath } from './uncoveredPaths.ts'

export { foldUncoveredDiffs, isSecretUncoveredPath } from './uncoveredPaths.ts'

/** Synthetic client-only roots for recorded tool edits outside the Host's folder snapshots. Real folder IDs exclude `@`. */
export const OUTSIDE_CHANGE_ROOT = '@outside'
export const IGNORED_CHANGE_ROOT = '@ignored'

export const isUncoveredRoot = (root: string): boolean => root === OUTSIDE_CHANGE_ROOT || root === IGNORED_CHANGE_ROOT
export const isUncoveredFile = (file: Pick<ChangedFile, 'root'>): boolean => isUncoveredRoot(file.root)

const WHOLE_FILE_CONTEXT = 100_000
const LARGE_DIFF_CHARS = 1024 * 1024

interface NormalizedFolder {
  id: string
  path: string
}

function sessionFolders(summary: Pick<TaskSummary, 'folders' | 'cwd'>): { folders: NormalizedFolder[]; homePrefix?: string | undefined } {
  const raw = summary.folders?.length ? summary.folders : summary.cwd ? [{ id: 'default', path: summary.cwd }] : []
  const folders = raw.flatMap(folder => {
    const path = normalizeUncoveredPath(folder.path)
    if (!path) return []
    return [{ id: folder.id, path: path === '/' ? '/' : path.replace(/\/+$/u, '') }]
  })
  return { folders, homePrefix: inferHomePrefix(folders) }
}

const toolFolderCache = new WeakMap<Message, string | null>()

function selectedFolderOf(message: Message, folders: readonly NormalizedFolder[]): NormalizedFolder | undefined {
  let folderId = toolFolderCache.get(message)
  if (folderId === undefined) {
    folderId = null
    const rawInput = message.tool?.input
    if (rawInput) {
      try {
        const input: unknown = JSON.parse(rawInput)
        if (input && typeof input === 'object' && 'folder' in input && typeof (input as { folder?: unknown }).folder === 'string') {
          folderId = (input as { folder: string }).folder
        }
      } catch {
        /* Unstructured tool input falls back to the primary folder. */
      }
    }
    toolFolderCache.set(message, folderId)
  }
  return (folderId ? folders.find(folder => folder.id === folderId) : undefined) ?? folders[0]
}

function matchFolder(normalized: string, sortedFolders: readonly NormalizedFolder[]): { rootId: string; relativePath: string } | undefined {
  for (const folder of sortedFolders) {
    if (folder.path === '/') {
      if (normalized.startsWith('/') && normalized.length > 1) return { rootId: folder.id, relativePath: normalized.slice(1) }
      continue
    }
    if (normalized.startsWith(`${folder.path}/`) && normalized.length > folder.path.length + 1) {
      return { rootId: folder.id, relativePath: normalized.slice(folder.path.length + 1) }
    }
  }
  return undefined
}

function classifyEditPath(
  rawPath: string,
  sortedFolders: readonly NormalizedFolder[],
  selectedFolder: NormalizedFolder | undefined,
  homePrefix: string | undefined,
): { kind: 'outside' | 'inside'; key: string; relativePath?: string; rootId?: string } {
  const trimmed = rawPath.trim()
  const isTilde = trimmed === '~' || trimmed.startsWith('~/')
  const isAbsoluteLike = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(trimmed) || /^file:\/\//iu.test(trimmed)
  if (isTilde || isAbsoluteLike) {
    const normalized = normalizeUncoveredPath(trimmed, homePrefix)
    if (!normalized) return { kind: 'outside', key: trimmed }
    const inside = matchFolder(normalized, sortedFolders)
    if (inside) return { kind: 'inside', key: normalized, rootId: inside.rootId, relativePath: inside.relativePath }
    return { kind: 'outside', key: normalized }
  }
  const relativeCollapsed = normalizeUncoveredPath(trimmed)
  if (relativeCollapsed === undefined) {
    const resolved = selectedFolder
      ? normalizeUncoveredPath(selectedFolder.path === '/' ? `/${trimmed}` : `${selectedFolder.path}/${trimmed}`, homePrefix)
      : undefined
    return { kind: 'outside', key: resolved ?? trimmed }
  }
  if (!selectedFolder) return { kind: 'outside', key: relativeCollapsed }
  return {
    kind: 'inside',
    key: selectedFolder.path === '/' ? `/${relativeCollapsed}` : `${selectedFolder.path}/${relativeCollapsed}`,
    rootId: selectedFolder.id,
    relativePath: relativeCollapsed,
  }
}

interface TurnEditGroup {
  path: string
  key: string
  kind: 'outside' | 'inside'
  rootId?: string | undefined
  relativePath?: string | undefined
  diffs: FileDiff[]
}

function collectTurnEdits(
  replies: readonly Message[],
  folders: readonly NormalizedFolder[],
  sortedFolders: readonly NormalizedFolder[],
  homePrefix: string | undefined,
): TurnEditGroup[] {
  const groups = new Map<string, TurnEditGroup>()
  for (const message of replies) {
    if (message.role !== 'tool') continue
    const diffs = appliedDiffs(message)
    if (!diffs.length) continue
    const selected = selectedFolderOf(message, folders)
    for (const diff of diffs) {
      if (!diff.path) continue
      const classified = classifyEditPath(diff.path, sortedFolders, selected, homePrefix)
      const existing = groups.get(classified.key)
      if (existing) {
        existing.diffs.push(diff)
      } else {
        groups.set(classified.key, {
          path: diff.path,
          key: classified.key,
          kind: classified.kind,
          rootId: classified.rootId,
          relativePath: classified.relativePath,
          diffs: [diff],
        })
      }
    }
  }
  return [...groups.values()]
}

function hashFoldedVersion(path: string, folded: readonly FileDiff[]): string {
  let h1 = 0xdeadbeef ^ path.length
  let h2 = 0x41c6ce57 ^ folded.length
  const feed = (text: string) => {
    h1 ^= text.length
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index)
      h1 = Math.imul(h1 ^ code, 2654435761)
      h2 = Math.imul(h2 ^ code, 1597334677)
    }
  }
  feed(path)
  for (const item of folded) {
    feed('\0')
    feed(item.previous ?? '')
    feed('\0')
    feed(item.oldText ?? '\u0001')
    feed('\0')
    feed(item.newText)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `uncovered:${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`
}

export interface UncoveredFileEntry {
  file: ChangedFile
  readonly detail: FileChangeDetail
  readDetail(): FileChangeDetail
  /** Disjoint recorded diffs when sequential edits could not fold into a single whole-file diff. */
  disjointDiffs?: readonly FileDiff[]
  /** Warning state when the single folded diff had `unavailable` or `unknown` previous content. */
  previous?: PreviousState
  /** True when `list.notCovered` named the path but no `FileDiff` was available in `messages`. */
  missingDiff?: true
}

function buildUncoveredEntry(
  scope: ChangeList['scope'],
  turnId: string | undefined,
  path: string,
  kind: 'outside' | 'inside',
  diffs: readonly FileDiff[],
): UncoveredFileEntry {
  const root = kind === 'outside' ? OUTSIDE_CHANGE_ROOT : IGNORED_CHANGE_ROOT
  const baseDetail = (file: ChangedFile, extra: Partial<FileChangeDetail> = {}): FileChangeDetail => ({
    scope,
    ...(turnId ? { turnId } : {}),
    file,
    ...extra,
  })
  const eager = (
    file: ChangedFile,
    detail: FileChangeDetail,
    extra: Omit<UncoveredFileEntry, 'file' | 'detail' | 'readDetail'> = {},
  ): UncoveredFileEntry => ({
    file,
    detail,
    readDetail: () => detail,
    ...extra,
  })

  if (isSecretUncoveredPath(path)) {
    const file: ChangedFile = { root, path, status: 'M', secret: true }
    return eager(file, baseDetail(file))
  }
  if (!diffs.length) {
    const file: ChangedFile = { root, path, status: 'M' }
    return eager(file, baseDetail(file), { missingDiff: true })
  }
  const folded = foldUncoveredDiffs(diffs)
  if (folded.some(diff => (diff.oldText?.length ?? 0) > LARGE_DIFF_CHARS || diff.newText.length > LARGE_DIFF_CHARS)) {
    const file: ChangedFile = { root, path, status: 'M', large: true }
    return eager(file, baseDetail(file))
  }

  const revision = hashFoldedVersion(path, folded)
  const { status, add, del } = foldedDiffSummary(folded)
  const file: ChangedFile = { root, path, status, add, del }

  if (folded.length === 1) {
    const only = folded[0]!
    const prev = previousState(only)
    let cached: FileChangeDetail | undefined
    const readDetail = (): FileChangeDetail => {
      if (!cached) {
        const hunks: ChangeHunk[] = diffLines(only.oldText, only.newText, WHOLE_FILE_CONTEXT).hunks
        cached = baseDetail(file, { revision, ...(hunks.length ? { hunks } : {}) })
      }
      return cached
    }
    return {
      file,
      get detail() {
        return readDetail()
      },
      readDetail,
      ...(prev === 'unavailable' || prev === 'unknown' ? { previous: prev } : {}),
    }
  }

  let cached: FileChangeDetail | undefined
  const readDetail = (): FileChangeDetail => {
    if (!cached) {
      const searchHunks: ChangeHunk[] = []
      for (const part of folded) {
        searchHunks.push(...diffLines(part.oldText, part.newText, 3).hunks)
      }
      cached = baseDetail(file, { revision, ...(searchHunks.length ? { hunks: searchHunks } : {}) })
    }
    return cached
  }
  return {
    file,
    get detail() {
      return readDetail()
    },
    readDetail,
    disjointDiffs: folded,
  }
}

export interface MergedUncoveredChanges {
  list: ChangeList | undefined
  uncoveredById: ReadonlyMap<string, UncoveredFileEntry>
  uncoveredCountByTurn: ReadonlyMap<string, number>
  needsOlderTurns: boolean
}

const EMPTY_UNCOVERED = new Map<string, UncoveredFileEntry>()
const EMPTY_COUNTS = new Map<string, number>()

function coveredBySnapshot(group: TurnEditGroup, coveredFiles: readonly ChangedFile[]): boolean {
  return coveredFiles.some(
    file =>
      file.path === group.path
      || file.path === group.key
      || (group.kind === 'inside' && group.rootId === file.root && group.relativePath === file.path),
  )
}

/**
 * Merges tool-recorded edits outside the Host's folder snapshot (`list.notCovered` and outside-folder `tool.diffs`)
 * into the `改动` tab's view without granting undo, restore or live disk access outside the session's frozen folders.
 */
export function mergeUncoveredChanges(
  list: ChangeList | undefined,
  turns: readonly TurnChanges[],
  summary: Pick<TaskSummary, 'id' | 'runId' | 'folders' | 'cwd'>,
  messages: readonly Message[],
): MergedUncoveredChanges {
  const { folders, homePrefix } = sessionFolders(summary)
  const sortedFolders = folders.toSorted((a, b) => b.path.length - a.path.length)
  const messageTurns = turnsOf(messages as Message[])
  const matchedRecords = matchTurnChanges(messageTurns, turns, summary.runId)
  const turnByKey = new Map(messageTurns.map(turn => [turn.key, turn]))
  const turnByRunId = new Map<string, Turn>()
  for (const [turnKey, record] of matchedRecords) {
    const turn = turnByKey.get(turnKey)
    if (turn) turnByRunId.set(record.turnId, turn)
  }
  for (const turn of messageTurns) {
    if (turn.user?.turnId && !turnByRunId.has(turn.user.turnId)) turnByRunId.set(turn.user.turnId, turn)
  }

  const uncoveredCountByTurn = new Map<string, number>()
  for (const record of turns) {
    if (list?.scope === 'turn' && list.turnId === record.turnId && !list.running && list.notCovered) {
      uncoveredCountByTurn.set(record.turnId, list.notCovered.length)
      continue
    }
    const matched = turnByRunId.get(record.turnId)
    if (!matched) continue
    const groups = collectTurnEdits(matched.replies, folders, sortedFolders, homePrefix)
    const count = record.state === 'settled' && record.files === 0 ? groups.length : groups.filter(group => group.kind === 'outside').length
    if (count > 0) uncoveredCountByTurn.set(record.turnId, count)
  }

  if (!list || (list.scope !== 'turn' && list.scope !== 'session') || (list.unavailable && list.unavailable !== 'no-turns')) {
    return {
      list,
      uncoveredById: EMPTY_UNCOVERED,
      uncoveredCountByTurn: uncoveredCountByTurn.size ? uncoveredCountByTurn : EMPTY_COUNTS,
      needsOlderTurns: false,
    }
  }

  const entries: UncoveredFileEntry[] = []
  let needsOlderTurns = false

  if (list.scope === 'turn') {
    const activeTurn =
      (list.turnId ? turnByRunId.get(list.turnId) : undefined)
      ?? (list.unavailable === 'no-turns' || !list.turnId ? messageTurns.at(-1) : undefined)
    if (list.turnId && !activeTurn && (list.notCovered?.length ?? 0) > 0) {
      needsOlderTurns = true
    }
    const groups = activeTurn ? collectTurnEdits(activeTurn.replies, folders, sortedFolders, homePrefix) : []
    const settled = !list.running && list.unavailable !== 'no-turns'
    if (settled) {
      const usedKeys = new Set<string>()
      for (const path of list.notCovered ?? []) {
        const classified = classifyEditPath(path, sortedFolders, folders[0], homePrefix)
        const match = groups.find(group => group.path === path || group.key === classified.key)
        if (match) usedKeys.add(match.key)
        entries.push(buildUncoveredEntry(list.scope, list.turnId, path, match?.kind ?? classified.kind, match?.diffs ?? []))
      }
      // Historical records written before `~/` and `file://` expansion in Host attribution may omit those outside paths.
      for (const group of groups) {
        const raw = group.path.trim()
        if (usedKeys.has(group.key) || group.kind !== 'outside' || (!raw.startsWith('~/') && !/^file:\/\//iu.test(raw))) continue
        if (coveredBySnapshot(group, list.files)) continue
        usedKeys.add(group.key)
        entries.push(buildUncoveredEntry(list.scope, list.turnId, group.path, 'outside', group.diffs))
      }
    } else {
      for (const group of groups) {
        if (group.kind !== 'outside' || coveredBySnapshot(group, list.files)) continue
        entries.push(buildUncoveredEntry(list.scope, list.turnId, group.path, 'outside', group.diffs))
      }
    }
    if (list.turnId && entries.length > 0) {
      uncoveredCountByTurn.set(list.turnId, entries.length)
    }
  } else {
    // Session scope: include outside-folder tool edits across all loaded turns of the session.
    const allReplies = messageTurns.flatMap(turn => turn.replies)
    for (const group of collectTurnEdits(allReplies, folders, sortedFolders, homePrefix)) {
      if (group.kind !== 'outside' || coveredBySnapshot(group, list.files)) continue
      entries.push(buildUncoveredEntry(list.scope, undefined, group.path, 'outside', group.diffs))
    }
  }

  if (!entries.length) {
    return {
      list,
      uncoveredById: EMPTY_UNCOVERED,
      uncoveredCountByTurn: uncoveredCountByTurn.size ? uncoveredCountByTurn : EMPTY_COUNTS,
      needsOlderTurns,
    }
  }

  const uncoveredById = new Map<string, UncoveredFileEntry>()
  let extraAdd = 0
  let extraDel = 0
  for (const entry of entries) {
    uncoveredById.set(`${entry.file.root}\n${entry.file.path}`, entry)
    extraAdd += entry.file.add ?? 0
    extraDel += entry.file.del ?? 0
  }
  const files = [...list.files, ...entries.map(entry => entry.file)]
  const totals = {
    files: files.length,
    add: list.totals.add + extraAdd,
    del: list.totals.del + extraDel,
  }
  const notCovered = list.notCovered?.length ? list.notCovered : list.scope === 'turn' ? entries.map(entry => entry.file.path) : undefined
  const { unavailable: _cleared, ...withoutUnavailable } = list
  const mergedList: ChangeList = {
    ...(list.unavailable === 'no-turns' ? withoutUnavailable : list),
    files,
    totals,
    ...(notCovered ? { notCovered } : {}),
    ...(list.scope === 'turn' && !list.undo ? { undo: { available: false, reason: 'no-changes' } } : {}),
  }
  return { list: mergedList, uncoveredById, uncoveredCountByTurn, needsOlderTurns }
}
