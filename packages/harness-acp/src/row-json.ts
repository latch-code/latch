/**
 * A session's file is written whole whenever the session changes, and nearly all of it is rows that did not. The bytes of
 * a row's JSON are remembered here, so that a write serializes and encodes what changed and copies the rest.
 *
 * Only a row that cannot change is remembered. Stored rows are frozen once a reader has seen them and replaced by a copy
 * to be edited (rows.ts), so the object of a frozen row stands for its content. A row that is not frozen all the way
 * down, or holds anything but plain data, is serialized again on every write, as every row was before.
 */

/** UTF-8 bytes of remembered rows over all sessions: little beside the sessions themselves, which stay in memory whole. */
const ROW_BYTES_LIMIT = 128 * 1024 * 1024

const COMMA = Buffer.from(',')
const encoder = new TextEncoder()

/** The remembered bytes of one session's rows, by the row's object. */
export type RowBytes = WeakMap<object, Uint8Array>

interface Remembered {
  rows: RowBytes
  bytes: number
}

/** The sessions whose rows are remembered. The least recently written go first once all hold more than `limit` bytes. */
export class RowBytesBySession {
  private readonly entries = new Map<string, Remembered>()
  private readonly limit: number
  private held = 0

  constructor(limit = ROW_BYTES_LIMIT) {
    this.limit = limit
  }

  /** The session's rows, which makes it the most recently written. One not remembered yet starts only when `start` is set. */
  rows(sessionId: string, start: boolean): RowBytes | undefined {
    let entry = this.entries.get(sessionId)
    if (!entry && !start) return undefined
    entry ??= { rows: new WeakMap(), bytes: 0 }
    this.entries.delete(sessionId)
    this.entries.set(sessionId, entry)
    return entry.rows
  }

  /** What the rows of the session just written weigh. Other sessions are forgotten past the limit, never this one. */
  weigh(sessionId: string, bytes: number): void {
    const entry = this.entries.get(sessionId)
    if (!entry) return
    this.held += bytes - entry.bytes
    entry.bytes = bytes
    for (const [oldest, { bytes: freed }] of this.entries) {
      if (this.held <= this.limit || oldest === sessionId) return
      this.entries.delete(oldest)
      this.held -= freed
    }
  }

  forget(sessionId: string): void {
    this.held -= this.entries.get(sessionId)?.bytes ?? 0
    this.entries.delete(sessionId)
  }

  sessions(): Iterable<string> {
    return this.entries.keys()
  }
}

/**
 * Whether nothing `JSON.stringify` reads of this value can change: plain objects and arrays, frozen all the way down.
 * Asked only after the value was serialized, so it holds no cycle and is no deeper than that went.
 */
function immutable(value: object): boolean {
  if (!Object.isFrozen(value)) return false
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) if (!immutableMember(value[index])) return false
    return true
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return false
  for (const key in value) if (!immutableMember(Reflect.get(value, key))) return false
  return true
}

function immutableMember(member: unknown): boolean {
  return typeof member === 'object' ? member === null || immutable(member) : typeof member !== 'function'
}

function hasToJson(value: object): boolean {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function'
}

export interface SessionJson {
  /** Joined as they are, the UTF-8 bytes of the text. */
  pieces: Uint8Array[]
  /** Characters serialized for this text: what was remembered is not among them. */
  chars: number
  /** Bytes of the rows in it that are remembered from now on. */
  remembered: number
}

/**
 * The UTF-8 bytes of `head + JSON.stringify(task) + tail`, with the members of `task.messages` taken from `rows` where
 * they are remembered and remembered there where they can be. Byte for byte what encoding that text gives: a member's
 * own JSON text is the same wherever it stands, and no text here ends inside a surrogate pair.
 */
export function sessionJson(task: object, rows: RowBytes, head: string, tail: string): SessionJson {
  const pieces: Uint8Array[] = []
  let text = head
  let chars = 0
  let remembered = 0
  const flush = (): void => {
    if (!text) return
    chars += text.length
    pieces.push(text === ',' ? COMMA : Buffer.from(text, 'utf8'))
    text = ''
  }
  const messages: unknown = (task as { messages?: unknown }).messages
  if (hasToJson(task) || !Array.isArray(messages) || hasToJson(messages)) text += JSON.stringify(task)
  else {
    text += '{'
    let separator = ''
    for (const [key, value] of Object.entries(task)) {
      if (key !== 'messages') {
        // A member `JSON.stringify` leaves out of an object.
        const json = JSON.stringify(value)
        if (json === undefined) continue
        text += `${separator}${JSON.stringify(key)}:${json}`
        separator = ','
        continue
      }
      text += `${separator}"messages":[`
      separator = ','
      for (let index = 0; index < messages.length; index++) {
        if (index > 0) text += ','
        const row: unknown = messages[index]
        const held = typeof row === 'object' && row !== null ? row : undefined
        let bytes = held && rows.get(held)
        if (!bytes) {
          // `null` is what an array holds in the place of a member that has no JSON text.
          const json = JSON.stringify(row) ?? 'null'
          if (!held || !immutable(held)) {
            text += json
            continue
          }
          chars += json.length
          // Its own allocation: `Buffer.from` cuts a short text out of a shared pool, which a remembered row would keep.
          bytes = encoder.encode(json)
          rows.set(held, bytes)
        }
        flush()
        pieces.push(bytes)
        remembered += bytes.length
      }
      text += ']'
    }
    text += '}'
  }
  text += tail
  flush()
  return { pieces, chars, remembered }
}
