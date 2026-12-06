import { createHash } from 'node:crypto'
import type { TaskDetail } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { taskTextExceeds } from './task-content.ts'

const PAGE_UNITS = 12_000
const MAX_NATIVE_BODY = 1_048_576
/** A long session opens on its newest messages. Well below the native cap, because every live update reads it again. */
const WINDOW_BYTES = 393_216

function invalid(): never {
  throw new AppError(400, 'transcript-page-invalid', '会话记录页码无效。')
}

function pageNumber(value: string): number {
  if (!/^(?:0|[1-9][0-9]{0,9})$/u.test(value)) invalid()
  return Number(value)
}

function changed(): never {
  throw new AppError(409, 'transcript-page-changed', '这条记录已变化，请重新打开。')
}

/** A cut in UTF-16 units can land inside a surrogate pair. Both adjacent pages move the cut in the same direction. */
function boundary(value: string, index: number): number {
  const unit = value.charCodeAt(index),
    previous = value.charCodeAt(index - 1)
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? index + 1 : index
}

/** No index selects the ordinary body or its fallback. A state page contains the non-message fields. */
export function transcriptRow(query: URLSearchParams): number | 'latest' | undefined {
  const row = query.get('row')
  return row === null || row === 'state' ? undefined : row === 'latest' ? 'latest' : pageNumber(row)
}

/**
 * The newest messages that fit beside the rest of the detail, as an ordinary detail. `messageWindow.start` counts the
 * earlier messages left out; they stay readable one by one. Undefined when even the rest of the detail does not fit.
 */
function tailWindow(shown: TaskDetail, sync: { instanceId: string; revision: number }): string | undefined {
  const total = shown.messages.length
  let used = Buffer.byteLength(JSON.stringify({ ...shown, messages: [], messageWindow: { start: total, total }, sync }))
  if (used > WINDOW_BYTES) return undefined
  let start = total
  while (start > 0) {
    const size = Buffer.byteLength(JSON.stringify(shown.messages[start - 1])) + 1
    if (used + size > WINDOW_BYTES) break
    used += size
    start--
  }
  const window = start > 0 ? { messageWindow: { start, total } } : {}
  return JSON.stringify({ ...shown, messages: shown.messages.slice(start), ...window, sync })
}

/**
 * The first open returns the usual detail when it fits, otherwise its newest messages (`window=tail` asks for those
 * directly), and a page of the latest message only when neither fits. Other reads project only the requested row.
 */
export function transcriptResponse(
  detail: TaskDetail,
  project: (detail: TaskDetail) => TaskDetail,
  instanceId: string,
  revision: number,
  query: URLSearchParams,
  match: string | undefined,
  selected?: { index: number; count: number },
): string {
  const row = query.get('row')
  const fields = query.get('fields') ?? 'text'
  const part = pageNumber(query.get('part') ?? '0')
  const tail = query.get('window')
  if (fields !== 'text' && fields !== 'details') invalid()
  if (tail !== null && (tail !== 'tail' || row !== null)) invalid()
  if (!row && (part || fields !== 'text' || match)) invalid()
  const count = selected?.count ?? detail.messages.length
  if (row === null) {
    // Size decisions must only depend on content the device is allowed to see.
    const shown = project(detail)
    const sync = { instanceId, revision }
    if (tail === null && count <= 10_000 && !taskTextExceeds(shown, MAX_NATIVE_BODY)) {
      const body = JSON.stringify({ ...shown, sync })
      if (Buffer.byteLength(body) <= MAX_NATIVE_BODY) return body
    }
    const windowed = tailWindow(shown, sync)
    if (windowed !== undefined) return windowed
  }
  const index = selected?.index ?? (row === 'state' ? -1 : row === null || row === 'latest' ? count - 1 : pageNumber(row))
  if (index >= count) changed()
  let value: string, identity: string, role: string
  if (index < 0) {
    const { messages: _messages, ...state } = project({ ...detail, messages: [] })
    value = JSON.stringify(state, null, 2)
    identity = 'state'
    role = 'state'
  } else {
    const message = project({ ...detail, messages: [detail.messages[selected ? 0 : index]!], approvals: [] }).messages[0]!
    const { text, ...details } = message
    value = fields === 'text' ? text : JSON.stringify(details, null, 2)
    identity = message.id
    role = message.role
  }
  const parts = Math.max(1, Math.ceil(value.length / PAGE_UNITS))
  if (part >= parts) changed()
  // Only multi-part values need an identity for continuation. Bind the exact record, field and projected content.
  const version =
    parts > 1
      ? createHash('sha256')
          .update(JSON.stringify([instanceId, detail.summary.id, identity, fields]))
          .update(value, 'utf16le')
          .digest('hex')
      : undefined
  if (part > 0 && !match) invalid()
  if (match && (!version || match !== '"' + version + '"')) changed()
  const start = boundary(value, part * PAGE_UNITS)
  const end = boundary(value, Math.min(value.length, (part + 1) * PAGE_UNITS))
  const slice = value.slice(start, end)
  // A legacy JS string may contain an isolated surrogate. Swift can display its reversible JSON spelling.
  const escaped = /[\uD800-\uDFFF]/u.test(slice)
  return JSON.stringify({
    bodyFormat: 'transcript-v1',
    instanceId,
    sessionId: detail.summary.id,
    revision,
    index,
    count,
    role,
    fields,
    part,
    parts,
    version,
    ...(escaped ? { encoding: 'json-string' } : {}),
    text: escaped ? JSON.stringify(slice) : slice,
  })
}
