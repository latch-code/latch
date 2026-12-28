import { isFileMention, type FileDiff, type FileOpenTarget, type TaskDetail } from '@latch-code/protocol'
import { appliedDiffs } from '../conversation.ts'
import { shownToolTitle } from '../conversation/toolTitles.ts'
import { defineCopy } from '../core/i18n.ts'
import { inferHomePrefix, isSecretUncoveredPath, normalizeUncoveredPath } from '../panel/changes/uncoveredPaths.ts'

const FILE_HISTORY_COPY = defineCopy(
  { projectFolder: '项目文件夹', toolEdit: '工具修改' },
  { projectFolder: 'Project folder', toolEdit: 'Tool edit' },
)
export interface FileHistory {
  root: string
  folder: string
  path: string
  target: FileOpenTarget
  currentTurnId?: string
  entries: Array<{ id: string; toolId: string; tool: string; turnId?: string; at?: string; diff: FileDiff }>
}
export function fileHistories(detail: Pick<TaskDetail, 'summary' | 'messages'>): FileHistory[] {
  const folders = (
    detail.summary.folders?.length ? detail.summary.folders : detail.summary.cwd ? [{ id: 'default', path: detail.summary.cwd }] : []
  ).flatMap(folder => {
    const path = normalizeUncoveredPath(folder.path)
    return path ? [{ id: folder.id, path: path === '/' ? '/' : path.replace(/\/+$/u, '') }] : []
  })
  const sortedFolders = folders.toSorted((a, b) => b.path.length - a.path.length)
  const homePrefix = inferHomePrefix(folders)
  const groups = new Map<string, FileHistory>()
  let turnId: string | undefined
  for (const message of detail.messages) {
    if (message.role === 'user' && !message.steered) turnId = message.id
    if (message.role !== 'tool') continue
    const diffs = appliedDiffs(message)
    if (!diffs.length) continue
    let selected: (typeof folders)[number] | undefined = folders[0]
    try {
      const input: unknown = JSON.parse(message.tool?.input ?? '{}')
      if (input && typeof input === 'object' && 'folder' in input) selected = folders.find(folder => folder.id === input.folder)
    } catch {
      /* Old tool records need not have structured input. */
    }
    for (const [index, diff] of diffs.entries()) {
      const trimmed = diff.path.trim()
      const absolute =
        trimmed.startsWith('/')
        || /^[A-Za-z]:[\\/]/u.test(trimmed)
        || /^file:\/\//iu.test(trimmed)
        || trimmed === '~'
        || trimmed.startsWith('~/')
      const path = normalizeUncoveredPath(
        absolute ? trimmed : selected ? (selected.path === '/' ? `/${trimmed}` : `${selected.path}/${trimmed}`) : '',
        homePrefix,
      )
      if (!path) continue
      const root = sortedFolders.find(folder =>
        folder.path === '/' ? path.startsWith('/') && path.length > 1 : path.startsWith(`${folder.path}/`),
      )
      if (!root) continue
      const relative = root.path === '/' ? path.slice(1) : path.slice(root.path.length + 1)
      if (!isFileMention({ root: root.id, path: relative })) continue
      const key = `${root.id}\n${relative}`
      const history = groups.get(key) ?? {
        root: root.id,
        folder: root.path.split('/').at(-1) || FILE_HISTORY_COPY.projectFolder,
        path: relative,
        target: { sessionId: detail.summary.id, reference: relative, rootId: root.id, view: 'changes' as const },
        entries: [],
      }
      history.entries.push({
        id: `${message.id}:${index}`,
        toolId: message.id,
        ...(turnId ? { turnId } : {}),
        tool: message.tool?.toolTitle
          ? shownToolTitle(message.tool.toolTitle, message.toolName)
          : (message.tool?.title ?? FILE_HISTORY_COPY.toolEdit),
        ...(message.startedAt ? { at: message.startedAt } : {}),
        diff,
      })
      groups.set(key, history)
    }
  }
  for (const history of groups.values()) history.currentTurnId = turnId
  return [...groups.values()]
}

/**
 * Finds the recorded edit history for a specific tool call's diff. Files inside the session's frozen roots reuse
 * `fileHistories` (and can switch to Host preview); recorded edits outside those roots stay diff-only and transient.
 */
export function recordedFileHistory(
  detail: Pick<TaskDetail, 'summary' | 'messages'>,
  messageId: string,
  diffIndex: number,
): { history: FileHistory; insideRoot: boolean } | undefined {
  const entryId = `${messageId}:${diffIndex}`
  const inside = fileHistories(detail).find(file => file.entries.some(entry => entry.id === entryId))
  if (inside) return { history: inside, insideRoot: true }
  const source = detail.messages.find(message => message.id === messageId && message.role === 'tool')
  const targetDiff = source ? appliedDiffs(source)[diffIndex] : undefined
  if (!targetDiff || isSecretUncoveredPath(targetDiff.path)) return undefined
  const targetKey = normalizeUncoveredPath(targetDiff.path) ?? targetDiff.path
  let turnId: string | undefined
  const entries: FileHistory['entries'] = []
  for (const message of detail.messages) {
    if (message.role === 'user' && !message.steered) turnId = message.id
    if (message.role !== 'tool') continue
    for (const [index, diff] of appliedDiffs(message).entries()) {
      if ((normalizeUncoveredPath(diff.path) ?? diff.path) !== targetKey) continue
      entries.push({
        id: `${message.id}:${index}`,
        toolId: message.id,
        ...(turnId ? { turnId } : {}),
        tool: message.tool?.toolTitle
          ? shownToolTitle(message.tool.toolTitle, message.toolName)
          : (message.tool?.title ?? FILE_HISTORY_COPY.toolEdit),
        ...(message.startedAt ? { at: message.startedAt } : {}),
        diff,
      })
    }
  }
  if (entries.length === 0) return undefined
  return {
    insideRoot: false,
    history: {
      root: '',
      folder: '',
      path: targetDiff.path,
      target: { sessionId: detail.summary.id, reference: targetDiff.path, view: 'changes' },
      ...(turnId ? { currentTurnId: turnId } : {}),
      entries,
    },
  }
}

/** Recorded tool-edit histories for paths outside the session's frozen folders, excluding secret-looking filenames. */
export function outsideFileHistories(
  detail: Pick<TaskDetail, 'summary' | 'messages'>,
  precomputedInside?: readonly FileHistory[],
): FileHistory[] {
  const inside = precomputedInside ?? fileHistories(detail)
  const insideEntries = new Set(inside.flatMap(file => file.entries.map(entry => entry.id)))
  const groups = new Map<string, FileHistory>()
  let turnId: string | undefined
  for (const message of detail.messages) {
    if (message.role === 'user' && !message.steered) turnId = message.id
    if (message.role !== 'tool') continue
    const diffs = appliedDiffs(message)
    if (!diffs.length) continue
    for (const [index, diff] of diffs.entries()) {
      const entryId = `${message.id}:${index}`
      if (insideEntries.has(entryId) || !diff.path) continue
      const key = normalizeUncoveredPath(diff.path) ?? diff.path
      if (isSecretUncoveredPath(key)) continue
      const history = groups.get(key) ?? {
        root: '',
        folder: '',
        path: diff.path,
        target: { sessionId: detail.summary.id, reference: diff.path, view: 'changes' as const },
        entries: [],
      }
      history.entries.push({
        id: entryId,
        toolId: message.id,
        ...(turnId ? { turnId } : {}),
        tool: message.tool?.toolTitle
          ? shownToolTitle(message.tool.toolTitle, message.toolName)
          : (message.tool?.title ?? FILE_HISTORY_COPY.toolEdit),
        ...(message.startedAt ? { at: message.startedAt } : {}),
        diff,
      })
      groups.set(key, history)
    }
  }
  for (const history of groups.values()) history.currentTurnId = turnId
  return [...groups.values()]
}

function userTurnMessageId(detail: Pick<TaskDetail, 'summary' | 'messages'>, turnId: string | undefined): string | undefined {
  if (!turnId) return undefined
  const direct = detail.messages.find(
    message => message.role === 'user' && !message.steered && (message.turnId === turnId || message.id === turnId),
  )
  if (direct) return direct.id
  if (detail.summary.runId === turnId) {
    return detail.messages.findLast(message => message.role === 'user' && !message.steered)?.id
  }
  return undefined
}

/**
 * Resolves a recorded file history by path (for 打开改动 when the session uses per-file history rather than the 改动 tab),
 * matching inside-root files first and outside-root tool edits as `insideRoot: false` (`recordedOnly`).
 */
export function recordedFileHistoryForPath(
  detail: Pick<TaskDetail, 'summary' | 'messages'>,
  reference: string,
  rootId?: string,
  turnId?: string,
): { history: FileHistory; insideRoot: boolean; focus?: { entryId: string; messageId: string; diffIndex: number } } | undefined {
  const pickFocus = (history: FileHistory) => {
    const wantedTurn = userTurnMessageId(detail, turnId)
    const entry = (wantedTurn ? history.entries.findLast(item => item.turnId === wantedTurn) : undefined) ?? history.entries.at(-1)
    if (!entry) return undefined
    const diffIndex = Number(entry.id.slice(entry.toolId.length + 1))
    return { entryId: entry.id, messageId: entry.toolId, diffIndex: Number.isFinite(diffIndex) ? diffIndex : 0 }
  }
  const insideHistories = fileHistories(detail)
  const inside = insideHistories.find(file => (rootId === undefined || file.root === rootId) && file.path === reference)
  if (inside) {
    const focus = pickFocus(inside)
    return { history: inside, insideRoot: true, ...(focus ? { focus } : {}) }
  }
  if (rootId !== undefined || isSecretUncoveredPath(reference)) return undefined
  const wantedKey = normalizeUncoveredPath(reference) ?? reference
  const outside = outsideFileHistories(detail, insideHistories).find(
    file => file.path === reference || (normalizeUncoveredPath(file.path) ?? file.path) === wantedKey,
  )
  if (!outside) return undefined
  const focus = pickFocus(outside)
  return { history: outside, insideRoot: false, ...(focus ? { focus } : {}) }
}
