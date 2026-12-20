// The changes routes' answers: what 改动 draws, and what 撤销本轮, 恢复 and the discards report.
import type { FileMention } from './file-refs.ts'
import type { FileKind } from './files.ts'

/**
 * `turn`: one turn's start against its end, or against now while it runs. `session`: the oldest retained turn's start
 * against now. `uncommitted`: the work tree against HEAD. `base`: the work tree against where the branch left main.
 */
export type ChangeScope = 'turn' | 'session' | 'uncommitted' | 'base'
export const CHANGE_SCOPES: readonly ChangeScope[] = ['turn', 'session', 'uncommitted', 'base']

/** Added, modified, deleted, or renamed (the same content at a new path). */
export type ChangeStatus = 'A' | 'M' | 'D' | 'R'

export interface ChangedFile {
  /** The session folder's ID. */
  root: string
  /** Relative to the folder, `/`-separated. */
  path: string
  /** R only: the path before. */
  oldPath?: string
  status: ChangeStatus
  /** Changed lines; absent when the content is not shown (binary, large, secret, not retained) or was not counted. */
  add?: number
  del?: number
  /** Turn and session scopes: part of the change came from a command, not from the agent's own edits (「由命令修改」). */
  byCommand?: true
  /** Session scope: changed between turns, by the person or another program. */
  byUser?: true
  /** Session scope: the file holds what the person saved with 编辑 in Latch (「你的修改」). */
  byPerson?: true
  binary?: true
  /** Over 1 MB on a side: shown as one line with 打开文件. */
  large?: true
  /** May hold a secret: listed by path only, never its content. */
  secret?: true
  /** Turn and session scopes: a side was not kept (too large, or not readable in time), so it cannot be shown or restored. */
  notRetained?: true
  /** The executable bit changed. */
  modeChanged?: true
  /** Git scopes: Git marks this file as unmerged (「U」). */
  conflicted?: true
}

export interface ChangeTotals {
  files: number
  add: number
  del: number
}

/** Why 撤销本轮 or 恢复 cannot run now. */
export type UndoBlock =
  /** A turn of the session is running. */
  | 'running'
  /** The turn has not settled (it was interrupted and is not recorded yet). */
  | 'not-settled'
  /** One of its files changed after the turn ended: 「之后又改过这些文件」. */
  | 'changed-since'
  /** The turn changed no file. */
  | 'no-changes'
  /** Undo: already undone. Redo: not undone. */
  | 'undone'
  | 'not-undone'
  /** No file of the turn can go back: each has a side that was not kept. */
  | 'not-retained'
export type Availability = { available: true } | { available: false; reason: UndoBlock }

export interface ChangeList {
  scope: ChangeScope
  /** Turn scope: the turn shown. */
  turnId?: string
  files: ChangedFile[]
  totals: ChangeTotals
  /** Turn scope: the turn is still running (or was interrupted), so its start is compared with now. */
  running?: true
  /** The record does not cover every file: a folder was too large to walk in time, or the list reached its limit. */
  partial?: true
  /** Turn scope: the turn's changes were undone (「已撤销本轮改动 · 恢复」). */
  undone?: true
  /** Turn scope: whether 撤销本轮 and 恢复 can run now. */
  undo?: Availability
  redo?: Availability
  /** Turn scope: files the turn's own edits name that no snapshot covers, so no undo reaches them. */
  notCovered?: string[]
  /** Base scope: the branch compared against. */
  base?: string
  /** Git scopes: folders that are not the top of a Git work tree, so they have no such changes. */
  notGit?: string[]
  /** Git scopes: a repository of the session is in the middle of something, so its uncommitted changes cannot be discarded. */
  conflict?: GitConflict
  /** Turn and session scopes: sessions that ran in the same folder meanwhile, so the attribution may be off. */
  otherSessions?: string[]
  /** Why the scope has nothing to show. */
  unavailable?: ChangeUnavailable
}
/** What Git is in the middle of; `unmerged`: conflicted files with none of the others under way (a stash that did not apply). */
export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'unmerged'
export interface GitConflict {
  operation: GitOperation
  /** Files Git marks as unmerged, over every repository of the session. */
  files: number
}
export type ChangeUnavailable =
  /** Turn and session scopes: no turn of this session was recorded. */
  | 'no-turns'
  /** No session folder is the top of a Git work tree. */
  | 'not-git'
  /** Git is not installed where the Host looks for it. */
  | 'git-missing'
  /** Git did not answer in time or reported an error. */
  | 'git-failed'
  /** The repository has no commit yet. */
  | 'no-head'
  /** Base scope: HEAD is not on a branch, is on main itself, or there is no main to compare with. */
  | 'no-base'

export type ChangeLineKind = 'context' | 'add' | 'remove'
export interface ChangeLine {
  kind: ChangeLineKind
  text: string
  oldLine?: number
  newLine?: number
  /** Turn scope: this added or removed line came from a command, not from the agent's own edits. */
  byCommand?: true
}
export interface ChangeHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: ChangeLine[]
}

export type ChangedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export interface ChangedImageSide {
  mime: ChangedImageMime
  bytes: number
  /** SHA-256 of the image's bytes, in hex. */
  digest?: string
  /** Absent only when the request named `digest` as an image the client already holds. */
  base64?: string
}

export interface FileChangeDetail {
  scope: ChangeScope
  turnId?: string
  file: ChangedFile
  /** Host digest of the file and hunk details as returned for this context. */
  revision?: string
  /** Absent when the content is not shown: binary, large, secret or not retained. */
  hunks?: ChangeHunk[]
  /** Verified raster image bytes (<= 1 MiB, non-secret) for visual side-by-side and swipe comparison. */
  images?: { before?: ChangedImageSide; after?: ChangedImageSide }
}

export interface ChangePatch {
  scope: ChangeScope
  turnId?: string
  /** A unified diff `git apply` accepts; paths carry the folder ID first when the session has several folders. */
  text: string
  files: number
  /** Files left out: binary, large, secret or not retained. */
  omitted: number
  /** The patch reached its size limit; later files are missing. */
  truncated?: true
}

export interface TurnChanges {
  turnId: string
  startedAt: string
  settledAt?: string
  state: 'running' | 'settled' | 'interrupted'
  /** Files the turn changed; unknown until it settles. */
  files?: number
  undone?: true
  /** An undo or redo of this turn is still to be told to the engine, with the next message. */
  notePending?: true
  /** Sessions that ran in the same folder during this turn, so its attribution may be off. */
  otherSessions?: string[]
}

/** A file an undo, redo or discard left as it was, and why. */
export interface NotRestoredFile extends FileMention {
  /** `not-retained`: its content was not kept. `secret`: it may hold a secret, so it is neither written nor removed. `folder-missing`: its folder is gone. */
  reason: 'not-retained' | 'secret' | 'folder-missing'
}

/** What 撤销本轮 or 恢复 did; a retry with the same `requestId` gets the same receipt with `replay`. */
export interface ChangeReceipt {
  sessionId: string
  turnId: string
  requestId: string
  action: 'undo' | 'redo'
  /** Files written back. */
  restored: number
  /** Files removed because the other side had none. */
  removed: number
  /** Files left as they are; `notRestored` names the first of them. */
  skipped: number
  notRestored: NotRestoredFile[]
  /** Files the turn's own edits name that no snapshot covers (outside the session's folders, or ignored): never restored. */
  notCovered: string[]
  /** The next message tells the engine, whose memory of the turn is not undone (「下一条消息会告诉 Codex」). */
  noteNextTurn: boolean
  at: string
  replay?: true
}

export interface DiscardResult {
  restored: number
  removed: number
  skipped: number
  notRestored: NotRestoredFile[]
  noteNextTurn: boolean
}

/**
 * What discarding uncommitted changes would do, for the confirmation it needs: nothing brings the files back. The
 * confirmed request carries `planHash`, and is refused once the files no longer match it.
 */
export interface DiscardPreview {
  restore: number
  remove: number
  skipped: number
  planHash: string
  /** The files it would delete, the first of them. */
  removes: FileMention[]
  notRestored: NotRestoredFile[]
  /** The sentence the confirmation shows: it says what is deleted, and that this cannot be undone. */
  warning: string
}

/**
 * Why 从这里编辑 cannot also put the files back to before that message. The rules are 撤销本轮's, over every turn from that
 * message on: `not-recorded`, a turn among them has no record (none was kept, or it is older than the retained turns);
 * `partial`, a record may miss files; `changed-since`, a file changed after its last turn or between two of them.
 */
export type RewindBlock = 'running' | 'not-recorded' | 'not-settled' | 'partial' | 'changed-since' | 'no-changes' | 'not-retained'

/** A file 退回 writes or removes. */
export interface RewindFile extends FileMention {
  /** Removed: it did not exist before that message. */
  remove?: true
}

/** What putting the files back to before a message would do, for the confirmation it needs; `planHash` confirms it. */
export type RewindPreview =
  | {
      available: true
      restore: number
      remove: number
      skipped: number
      planHash: string
      /** The files it writes or removes, the first of them. */
      files: RewindFile[]
      notRestored: NotRestoredFile[]
      /** Files the turns' own edits name that no snapshot covers: never put back. */
      notCovered: string[]
    }
  | { available: false; reason: RewindBlock }

/** What putting the files back did; a retry with the same `requestId` gets the same receipt with `replay`. */
export interface RewindReceipt {
  sessionId: string
  messageId: string
  requestId: string
  restored: number
  removed: number
  skipped: number
  notRestored: NotRestoredFile[]
  notCovered: string[]
  at: string
  replay?: true
}

/** Opens the note a message carries after an undo, so the conversation and the engine read the same words. */
export const CHANGE_NOTE_PREFIX = '[Latch] '

/** Splits the note an undo added from what the person wrote. */
export function splitChangeNote(text: string): { note?: string; text: string } {
  if (!text.startsWith(CHANGE_NOTE_PREFIX)) return { text }
  const end = text.indexOf('\n\n')
  return end < 0 ? { note: text, text: '' } : { note: text.slice(0, end), text: text.slice(end + 2) }
}

/** A file created by one of a session's turns, with its current state on disk for the 生成文件 panel. */
export interface SessionOutputFile {
  root: string
  path: string
  kind?: FileKind
  size?: number
  /** Matched by `.gitignore` in a Git repository and not tracked by Git. */
  gitIgnored?: true
  /** Present as a regular file inside the folder right now. */
  exists: boolean
  /** Modified after the turn created it, so automatic cleanup leaves it alone. */
  changedSince?: true
  /** Verified unchanged since creation and safe to remove. */
  removable: boolean
  /** Assistant message ID that recorded this creation. */
  messageId: string
  /** 1-based user turn number in the session. */
  turnIndex: number
  /** Changes record turn ID when matched. */
  turnId?: string
}

export interface SessionOutputsList {
  files: SessionOutputFile[]
}

export interface OutputsCleanupSkipped extends FileMention {
  reason: 'changed-since' | 'not-retained' | 'secret' | 'folder-missing'
}

export interface OutputsCleanupPreview {
  remove: number
  bytes: number
  skipped: number
  planHash: string
  removes: FileMention[]
  notRemoved: OutputsCleanupSkipped[]
}

export interface OutputsCleanupResult {
  removed: number
  bytes: number
  skipped: number
  notRemoved: OutputsCleanupSkipped[]
  replay?: true
}
