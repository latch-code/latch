import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { constants, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import { syncDirectory } from './atomic.ts'
import { blockingSection, timedSync } from './blocking.ts'
import {
  codeOf,
  inBatches,
  readText,
  sessionDirectory,
  SessionHeld,
  type SessionStoreLoaded,
  type SessionStoreOptions,
  type SessionStoreParsers,
} from './session-directory.ts'

/**
 * A store of sessions as one append-only log each, `sessions/<name>.jsonl`, beside an index (`sessionDirectory`): a
 * commit costs what changed in the session, not what the session holds. Every line is a JSON array:
 *
 *     ["latch-session",1,"<session id>"]
 *     ["h","<key>",<json>]   a head record, which replaces the earlier one of that key
 *     ["b","<key>",<json>]   a body record, likewise
 *     ["d","<key>"]          a body record is gone
 *     ["c",{"n":<rows>,"h":{"<head key>":[offset,length],…},"b":<offset>,"l":<bytes>,"s":<crc32>}]
 *
 * A commit is its records and one `c` line, written at the end of the last acknowledged commit and synced before it is
 * acknowledged. `b` is where the commit begins and `s` the CRC-32 of its bytes up to that number; `h` says where every
 * current head record lies, so opening reads the end of the file and nothing else; `l` counts the first line and the
 * current records, which is what cleaning keeps.
 *
 * What follows the last commit that checks out is a commit nobody was told of: opening ignores it and the next write cuts
 * it. A failed sync says nothing about what reached the disk, so a failed commit is cut and written again whole. New
 * files (a first commit, a session in the old form, a cleaned log) are written beside the old one and renamed, in several
 * commits when they are large: all but the last have -1 for `n`, and opening never stops at one of those.
 */

const LAYOUT = 2
/** How much of a file's end opening reads first, and how much of a file is read at a time. */
const TAIL_BYTES = 64 * 1024
const CHUNK_BYTES = 1024 * 1024
/** The most one commit of a new file holds, so that checking one never takes long. */
const PIECE_BYTES = 4 * 1024 * 1024
/** Logs whose file stays open, with the places of their records, for the next commit. */
const OPEN_LOGS = 32
/** How long a slice of work may hold the event loop. */
const SLICE_MS = 4
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
const WRITE = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)
/** Plain, so that a line's kind and key are read without parsing it. */
const KEY = /^[\w:./-]{1,200}$/u
const COMMIT = Buffer.from('["c",')
const COMMIT_CHECK = /"b":(\d+),"l":\d+,"s":(\d+)\}\]\n$/u

/** Where a record's line lies, its line break included. */
type Place = readonly [offset: number, length: number]

/** Records by key, each as one line of JSON text; without a text the record is gone. */
export type LogRecords = Iterable<readonly [key: string, text: string | undefined]>

export interface LogCommit {
  head: LogRecords
  /** Read as it is written, in slices: what it yields must not change meanwhile. */
  body: LogRecords
  /** The caller's own count, which opening gives back. */
  rows: number
}

/** A session at opening: the head records of its log, or the state in its file of the form `sessionFiles` writes. */
export type LogRecord = { head: ReadonlyMap<string, string>; rows: number } | { old: unknown }

export interface SessionLogsOptions extends SessionStoreOptions {
  /** Hears where the end of a log went that was cut although it held a whole commit, one that does not check out. */
  kept?: (path: string) => void
}

export interface SessionLogs {
  /** Reads the head records of every session. `verify` may read bodies, and a session whose body fails is held back. */
  open<H, S>(parsers: SessionStoreParsers<H, S, LogRecord, LogCommit>): Promise<SessionStoreLoaded<H, S>>
  /**
   * Gives the current body records in the order of the file. A log that does not check out is held back: `false`. Once the
   * store is open, a file that cannot be read now (no handle left, an input error) throws instead: nothing is known of it.
   */
  body(id: string, each: (key: string, text: string) => void): Promise<boolean>
  /** As `body`, at once: holds the event loop for as long as it takes. */
  bodyNow(id: string, each: (key: string, text: string) => void): boolean
  /**
   * As `body`, for the records `choose` names by what `look` said of them. `look` is given every record, also one that a
   * later one of the same key replaces.
   */
  pick<T>(
    id: string,
    look: (key: string, json: Buffer) => T,
    choose: (seen: ReadonlyMap<string, T>) => Iterable<string>,
    each: (key: string, text: string) => void,
  ): Promise<boolean>
  /** Appends what changed; the first commit of a session without a log takes the whole session. Answers the bytes written. */
  commit(id: string, commit: LogCommit): Promise<number>
  /**
   * Writes the index: the sessions in order, without those whose first commit has not landed, and the header. The files
   * of sessions that `order` does not name go after it.
   */
  index(order: readonly string[], header?: string): Promise<void>
  /** Whether the log is worth cleaning: while nobody works in the session, or in any case. */
  wantsCleaning(id: string): 'idle' | 'now' | undefined
  /** Writes the log again without what is out of date. `signal` stops it, and the log stays as it is. */
  clean(id: string, signal?: AbortSignal): Promise<void>
  /** Whether the index on disk lists the session, and whether it may: its file is durable. */
  isListed(id: string): boolean
  has(id: string): boolean
  /** Sessions whose file is still in the old form. */
  old(): readonly string[]
  /** Sessions whose file is left as it is; `hold` adds one whose records the caller cannot read. */
  held(): ReadonlyMap<string, string>
  hold(id: string): void
  /** Bytes of each session's current records, or of its file in the old form. */
  sizes(): ReadonlyMap<string, number>
  close(): Promise<void>
}

interface Log {
  /** The end of the last acknowledged commit: where the next one goes, and all that is read of the file. */
  good: number
  live: number
  rows: number
  heads: ReadonlyMap<string, Place>
  body?: Map<string, Place>
  handle?: FileHandle
  /** The file goes on past `good`: as it was found, or after a failed write of this process. */
  tail?: 'found' | 'failed'
  /** Its rename may not be durable, so nothing may be acknowledged in it: the next commit writes a new file. */
  rewrite?: true
}

function firstLine(id: string): Buffer {
  return Buffer.from(`["latch-session",1,${JSON.stringify(id)}]\n`)
}

/** A body record's own JSON, out of its line. */
const jsonOf = (key: string, line: Buffer): Buffer => line.subarray(key.length + 8, line.length - 2)

const isCommit = (line: Buffer): boolean => line.subarray(0, COMMIT.length).equals(COMMIT)

/** The CRC-32 a commit line should name: `crc` of the records before it, and its own bytes up to that number. */
const sumOf = (line: Buffer, crc: number): number => crc32(line.subarray(0, line.lastIndexOf(':') + 1), crc)

/** Whether a whole commit line lies in these bytes, which begin where a line does. A record may hold the same letters. */
function holdsCommit(bytes: Buffer): boolean {
  let start = 0
  for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
    if (isCommit(bytes.subarray(start, end))) return true
    start = end + 1
  }
  return false
}

async function readAt(handle: FileHandle, from: number, to: number, into?: Buffer): Promise<Buffer> {
  const bytes = into?.subarray(0, to - from) ?? Buffer.allocUnsafe(to - from)
  let done = 0
  while (done < bytes.length) {
    const { bytesRead } = await handle.read(bytes, done, bytes.length - done, from + done)
    if (bytesRead === 0) throw new SessionHeld('unreadable', 'The file ends early')
    done += bytesRead
  }
  return bytes
}

async function writeAt(handle: FileHandle, bytes: Buffer, from: number): Promise<void> {
  let done = 0
  while (done < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, from + done)
    if (bytesWritten === 0) throw new Error('The file takes no more bytes')
    done += bytesWritten
  }
}

/** Lets the event loop go on between slices of a long piece of work, and reports each slice. */
function slices(label: Parameters<typeof blockingSection>[0]) {
  let since = performance.now()
  let done = blockingSection(label)
  let units = 0
  return {
    add(count: number): boolean {
      units += count
      return performance.now() - since >= SLICE_MS
    },
    async next(): Promise<void> {
      done(units)
      await nextTurn()
      since = performance.now()
      done = blockingSection(label)
      units = 0
    },
    end: () => done(units),
  }
}

/** Calls `each` with the whole lines of these bytes, which begin at `at`, and answers how many bytes they take. */
function wholeLines(bytes: Buffer, at: number, each: (line: Buffer, offset: number) => void): number {
  let start = 0
  for (let stop = bytes.indexOf(10); stop >= 0; stop = bytes.indexOf(10, start)) {
    each(bytes.subarray(start, stop + 1), at + start)
    start = stop + 1
  }
  return start
}

/** Calls `each` with every line of the first `end` bytes. */
async function eachLine(handle: FileHandle, end: number, each: (line: Buffer, offset: number) => void): Promise<void> {
  let at = 0
  let size = CHUNK_BYTES
  while (at < end) {
    const bytes = await readAt(handle, at, Math.min(end, at + size))
    const read = timedSync('store.load.hash', () => wholeLines(bytes, at, each), bytes.length)
    if (read === 0 && at + size >= end) throw new SessionHeld('unreadable', 'A line has no end')
    size = read === 0 ? size * 2 : CHUNK_BYTES
    at += read
  }
}

/** Calls `each` with the lines at these places, in the order of the file. */
async function eachRecord(
  handle: FileHandle,
  places: ReadonlyMap<string, Place>,
  label: 'store.load.parse' | 'store.write.encode',
  each: (key: string, line: Buffer) => void | Promise<void>,
): Promise<void> {
  const sorted = [...places].toSorted(([, a], [, b]) => a[0] - b[0])
  for (let next = 0; next < sorted.length;) {
    const from = sorted[next]![1][0]
    let last = next
    while (last + 1 < sorted.length && sorted[last + 1]![1][0] + sorted[last + 1]![1][1] - from <= CHUNK_BYTES) last++
    const [offset, length] = sorted[last]![1]
    const bytes = await readAt(handle, from, offset + length)
    const slice = slices(label)
    for (; next <= last; next++) {
      const [key, [at, size]] = sorted[next]!
      const wait = each(key, bytes.subarray(at - from, at - from + size))
      if (wait) await wait
      if (slice.add(size)) await slice.next()
    }
    slice.end()
  }
}

/** What the lines of a log say, taken one after the other: where its current body records are (`end`). */
function scanner(look?: (key: string, json: Buffer) => void) {
  const body = new Map<string, Place>()
  let begin = 0
  let crc = 0
  return {
    line(line: Buffer, offset: number): void {
      if (isCommit(line)) {
        const check = COMMIT_CHECK.exec(line.toString('latin1', Math.max(0, line.length - 100)))
        if (!check || Number(check[1]) !== begin || Number(check[2]) !== sumOf(line, crc))
          throw new SessionHeld('invalid', 'A commit does not check out')
        begin = offset + line.length
        crc = 0
        return
      }
      crc = crc32(line, crc)
      const kind = line[2]
      if (kind !== 0x62 && kind !== 0x64) return
      // `["b","<key>",` or `["d","<key>"]`
      const key = line.toString('latin1', 6, line.indexOf(0x22, 6))
      if (kind === 0x64) body.delete(key)
      else {
        body.set(key, [offset, line.length])
        look?.(key, jsonOf(key, line))
      }
    },
    /** What was read counts only once every commit up to `good` has checked out. */
    end(good: number): Map<string, Place> {
      if (begin !== good) throw new SessionHeld('invalid', 'The last commit has no end')
      return body
    },
  }
}

async function scan(handle: FileHandle, good: number, look?: (key: string, json: Buffer) => void): Promise<Map<string, Place>> {
  const lines = scanner(look)
  await eachLine(handle, good, lines.line)
  return lines.end(good)
}

interface CommitLine {
  n: number
  h: Record<string, Place>
  b: number
  l: number
  s: number
}

function parseCommit(line: Buffer, at: number): CommitLine | undefined {
  const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
  try {
    const { n, h, b, l, s } = (JSON.parse(line.toString('utf8')) as [string, CommitLine])[1]
    if (![n, b, l, s].every(whole) || b > at) return undefined
    for (const place of Object.values(h)) if (!whole(place[0]) || !whole(place[1]) || place[0] + place[1] > at) return undefined
    return { n, h, b, l, s }
  } catch {
    return undefined
  }
}

/** The last commit that checks out, looked for from the end of the file, and where it ends. */
async function lastCommit(handle: FileHandle, size: number): Promise<{ commit: CommitLine; good: number } | undefined> {
  for (let window = TAIL_BYTES; ; window *= 2) {
    const from = Math.max(0, size - window)
    const bytes = await readAt(handle, from, size)
    for (let end = bytes.lastIndexOf(10); end > 0;) {
      const start = bytes.lastIndexOf(10, end - 1) + 1
      if (start === 0) break
      const line = bytes.subarray(start, end + 1)
      if (isCommit(line)) {
        const commit = parseCommit(line, from + start)
        if (commit) {
          let crc = 0
          // One buffer for all of it: a Host that starts checks the last commit of every session.
          const chunk = commit.b < from ? Buffer.allocUnsafe(Math.min(CHUNK_BYTES, from + start - commit.b)) : undefined
          for (let at = commit.b; at < from + start; at += CHUNK_BYTES) {
            const stop = Math.min(from + start, at + CHUNK_BYTES)
            crc = crc32(at >= from ? bytes.subarray(at - from, stop - from) : await readAt(handle, at, stop, chunk), crc)
          }
          if (sumOf(line, crc) === commit.s) return { commit, good: from + end + 1 }
        }
      }
      end = start - 1
    }
    if (from === 0) return undefined
  }
}

/** A commit being put together, or several of a new file. What it changes applies once it is on disk (`landed`). */
class Draft {
  readonly heads: Map<string, Place>
  readonly body = new Map<string, Place | undefined>()
  private readonly before: ReadonlyMap<string, Place>
  private parts: Buffer[] = []
  private crc = 0
  live: number
  /** Where the commit begins, and how much it holds so far. */
  begin: number
  bytes = 0

  /** Goes on after `log`, or starts a new file. */
  constructor(id: string, log?: Log) {
    this.heads = new Map(log?.heads)
    this.before = log?.body ?? new Map()
    this.live = log?.live ?? 0
    this.begin = log?.good ?? 0
    if (!log) {
      const line = firstLine(id)
      this.live = line.length
      this.push(line)
    }
  }

  private push(line: Buffer): void {
    this.parts.push(line)
    this.crc = crc32(line, this.crc)
    this.bytes += line.length
  }

  /** `line`: the record as it stands in a log, for one that is copied. */
  put(kind: 'h' | 'b', key: string, line: Buffer | undefined): void {
    if (!KEY.test(key)) throw new Error(`A record has an invalid key: ${key.slice(0, 200)}`)
    const before = kind === 'h' ? this.heads.get(key) : this.body.has(key) ? this.body.get(key) : this.before.get(key)
    this.live -= before?.[1] ?? 0
    if (!line) {
      if (kind === 'h') this.heads.delete(key)
      else if (before) {
        this.body.set(key, undefined)
        this.push(Buffer.from(`["d","${key}"]\n`))
      }
      return
    }
    const place = [this.begin + this.bytes, line.length] as const
    if (kind === 'h') this.heads.set(key, place)
    else this.body.set(key, place)
    this.live += line.length
    this.push(line)
  }

  async putAll(kind: 'h' | 'b', records: LogRecords, each?: () => Promise<void> | undefined): Promise<void> {
    const slice = slices('store.write.stringify')
    for (const [key, text] of records) {
      if (text?.includes('\n')) throw new Error('A record is not one line')
      this.put(kind, key, text === undefined ? undefined : Buffer.from(`["${kind}","${key}",${text}]\n`, 'utf8'))
      const wait = each?.()
      if (wait) await wait
      if (slice.add(text?.length ?? 0)) await slice.next()
    }
    slice.end()
  }

  /** Ends the commit: its bytes, `c` line included, and where they go. */
  seal(rows: number): { bytes: Buffer; at: number } {
    const at = this.begin
    const line = Buffer.from(`["c",{"n":${rows},"h":${JSON.stringify(Object.fromEntries(this.heads))},"b":${at},"l":${this.live},"s":`)
    const bytes = Buffer.concat([...this.parts, line, Buffer.from(`${sumOf(line, this.crc)}}]\n`)])
    this.parts = []
    this.crc = 0
    this.bytes = 0
    this.begin = at + bytes.length
    return { bytes, at }
  }
}

export function sessionLogs(options: SessionLogsOptions): SessionLogs {
  const store = sessionDirectory(options, LAYOUT, ['.jsonl', '.json'])
  const { fs } = store
  const logs = new Map<string, Log>()
  /** Sessions with a file in the old form, and its size. One that has a log as well loses it once the log checked out. */
  const old = new Map<string, number>()
  /** Logs whose file and places are at hand, the one written last at the end. */
  const open = new Set<string>()
  /** What each session's file is being used for, one thing at a time; the index has a place of its own. */
  const lanes = new Map<string, Promise<unknown>>()
  const INDEX_LANE = ''
  /** Sessions in both forms whose log checked out before anything may be changed. */
  const checked = new Set<string>()
  let isOpen = false

  function inLane<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (lanes.get(id) ?? Promise.resolve()).then(work)
    const settled = run.catch(() => {})
    lanes.set(id, settled)
    void settled.then(() => {
      if (lanes.get(id) === settled) lanes.delete(id)
    })
    return run
  }

  async function shut(id: string, log: Log | undefined): Promise<void> {
    open.delete(id)
    const handle = log?.handle
    if (!log || !handle) return
    delete log.handle
    await handle.close().catch(() => {})
  }

  /** Keeps this log at hand, and lets go of those written longest ago. */
  async function keepOpen(id: string): Promise<void> {
    open.delete(id)
    open.add(id)
    for (const other of open) {
      if (open.size <= OPEN_LOGS) return
      if (other === id || lanes.has(other)) continue
      const idle = logs.get(other)
      delete idle?.body
      await shut(other, idle)
    }
  }

  /** The log's file, open for writing, with the places of its records. */
  async function opened(id: string, log: Log): Promise<{ handle: FileHandle; body: Map<string, Place> }> {
    log.handle ??= await fs.open(store.pathOf(id), WRITE)
    log.body ??= await scan(log.handle, log.good)
    await keepOpen(id)
    return { handle: log.handle, body: log.body }
  }

  /** Ends the file at the last acknowledged commit. */
  async function cut(id: string, log: Log, handle: FileHandle): Promise<void> {
    if (!log.tail) return
    if (log.tail === 'found') {
      const bytes = await readAt(handle, log.good, (await handle.stat()).size)
      // It holds the end of a commit, which someone may have been told of: damage, and not a write a crash stopped.
      if (holdsCommit(bytes)) {
        const path = await store.unlistedPath(basename(store.pathOf(id)))
        const copy = await fs.open(path, 'wx', 0o600)
        try {
          await writeAt(copy, bytes, 0)
          await copy.sync()
        } finally {
          await copy.close()
        }
        await syncDirectory(dirname(path), fs)
        options.kept?.(path)
      }
    }
    await handle.truncate(log.good)
    delete log.tail
  }

  /** Deletes the file in the old form of a session whose log checked out. One that stays goes at the next opening. */
  async function dropOld(id: string): Promise<void> {
    if (!old.has(id)) return
    await store.removeFile(store.pathOf(id, '.json')).then(
      () => old.delete(id),
      () => {},
    )
  }

  /**
   * Writes the session's log anew: the current records of `log`, when there is one, and then what `commit` changes.
   * Answers the bytes written, or undefined when `signal` stopped it.
   */
  async function rewrite(id: string, log: Log | undefined, commit?: LogCommit, signal?: AbortSignal): Promise<number | undefined> {
    await store.ensureSessionsDir()
    const source = log && (await opened(id, log))
    if (source) await cut(id, log, source.handle)
    const rows = commit?.rows ?? log!.rows
    const temporary = join(store.sessionsDir, `${store.prefix}${randomUUID()}.tmp`)
    const handle = await fs.open(temporary, 'wx', 0o600)
    const draft = new Draft(id)
    const piece = async (count = -1): Promise<void> => {
      signal?.throwIfAborted()
      const { bytes, at } = draft.seal(count)
      await writeAt(handle, bytes, at)
    }
    const full = () => (draft.bytes >= PIECE_BYTES ? piece() : undefined)
    try {
      try {
        if (source)
          await eachRecord(source.handle, source.body, 'store.write.encode', (key, line) => {
            draft.put('b', key, line)
            return full()
          })
        if (commit) await draft.putAll('b', commit.body, full)
        // The last commit is the one opening checks: it holds little more than the head records.
        if (draft.bytes > TAIL_BYTES) await piece()
        if (source) await eachRecord(source.handle, log.heads, 'store.write.encode', (key, line) => draft.put('h', key, line))
        if (commit) await draft.putAll('h', commit.head)
        await piece(rows)
        await handle.sync()
      } finally {
        await handle.close()
      }
      // Windows does not replace a file that is open.
      await shut(id, log)
      await fs.rename(temporary, store.pathOf(id))
    } catch (error) {
      await store.removeFile(temporary).catch(() => {})
      if (signal?.aborted) return undefined
      throw error
    }
    const body = new Map<string, Place>()
    for (const [key, place] of draft.body) if (place) body.set(key, place)
    const next: Log = { good: draft.begin, live: draft.live, rows, heads: draft.heads, body, rewrite: true }
    logs.set(id, next)
    await keepOpen(id)
    await store.syncSessionsDir()
    if (old.has(id)) {
      const check = await fs.open(store.pathOf(id), READ)
      try {
        await scan(check, next.good)
      } finally {
        await check.close()
      }
      await dropOld(id)
    }
    delete next.rewrite
    return next.good
  }

  async function append(id: string, log: Log, commit: LogCommit): Promise<number> {
    const { handle, body } = await opened(id, log)
    try {
      await cut(id, log, handle)
      const draft = new Draft(id, log)
      await draft.putAll('b', commit.body)
      await draft.putAll('h', commit.head)
      if (draft.bytes === 0 && commit.rows === log.rows && draft.heads.size === log.heads.size) return 0
      const { bytes, at } = draft.seal(commit.rows)
      log.tail = 'failed'
      await writeAt(handle, bytes, at)
      await handle.datasync()
      delete log.tail
      for (const [key, place] of draft.body)
        if (place) body.set(key, place)
        else body.delete(key)
      Object.assign(log, { good: draft.begin, live: draft.live, rows: commit.rows, heads: draft.heads })
      await dropOld(id)
      return bytes.length
    } catch (error) {
      // The next attempt opens the file again, whatever became of this handle.
      await shut(id, log)
      throw error
    }
  }

  async function read(id: string): Promise<LogRecord> {
    const path = store.pathOf(id)
    let handle: FileHandle
    try {
      handle = await fs.open(path, READ)
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw new SessionHeld('unreadable')
      const text = await readText(store.pathOf(id, '.json'))
      if (text === undefined) throw new SessionHeld('missing')
      let value: unknown
      try {
        value = timedSync('store.load.parse', () => JSON.parse(text) as unknown, text.length)
      } catch {
        throw new SessionHeld('unreadable')
      }
      if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== id || !('state' in value))
        throw new SessionHeld('invalid')
      old.set(id, Buffer.byteLength(text))
      return { old: value.state }
    }
    try {
      const { size } = await handle.stat()
      const first = firstLine(id)
      if (size < first.length || !(await readAt(handle, 0, first.length)).equals(first)) throw new SessionHeld('invalid')
      const last = await lastCommit(handle, size)
      if (!last) throw new SessionHeld('unreadable')
      const { commit, good } = last
      const heads = new Map(Object.entries(commit.h))
      const head = new Map<string, string>()
      await eachRecord(handle, heads, 'store.load.parse', (key, line) => {
        const text = line.toString('utf8')
        const start = `["h","${key}",`
        if (!text.startsWith(start) || !text.endsWith(']\n')) throw new SessionHeld('invalid')
        head.set(key, text.slice(start.length, -2))
      })
      logs.set(id, { good, live: commit.l, rows: commit.n, heads, ...(size > good ? { tail: 'found' as const } : {}) })
      const before = await fs.open(store.pathOf(id, '.json'), READ).catch(() => undefined)
      if (before) {
        old.set(id, 0)
        await before.close()
      }
      return { head, rows: commit.n }
    } finally {
      await handle.close()
    }
  }

  /**
   * Holds back a session whose log is damaged: `false`. A file that could not be read says nothing of what it holds: once
   * the store is open its error goes to whoever asked, and the next read tries again.
   */
  function damaged(id: string, error: unknown): false {
    if (isOpen && codeOf(error) !== undefined) throw error
    store.held.set(id, 'invalid')
    return false
  }

  /** Reads a session's log in its lane, and answers whether it read back. */
  const reading = (id: string, read: (log: Log, handle: FileHandle) => Promise<void>): Promise<boolean> =>
    inLane(id, async () => {
      const log = logs.get(id)
      if (!log || store.held.has(id)) return false
      let handle: FileHandle | undefined
      try {
        handle = log.handle ?? (await fs.open(store.pathOf(id), READ))
        await read(log, handle)
      } catch (error) {
        return damaged(id, error)
      } finally {
        if (handle !== log.handle) await handle?.close()
      }
      if (isOpen) await dropOld(id)
      else checked.add(id)
      return true
    })

  const logsStore: SessionLogs = {
    async open(parsers) {
      const loaded = await store.open(parsers, {
        read,
        write: sessions => inBatches(sessions, async ([id, state]) => void (await rewrite(id, undefined, state))),
        async holds(id, state) {
          const expected = new Map([...state.head].map(([key, text]) => [`h ${key}`, text]))
          for (const [key, text] of state.body) expected.set(`b ${key}`, text)
          const record = await read(id)
          if (!('head' in record) || record.rows !== state.rows) return false
          const same = (key: string, text: string): void => {
            if (expected.get(key) === text) expected.delete(key)
            else expected.set('differs', '')
          }
          for (const [key, text] of record.head) same(`h ${key}`, text)
          return (await logsStore.body(id, (key, text) => same(`b ${key}`, text))) && expected.size === 0
        },
      })
      isOpen = true
      for (const id of checked) if (!store.held.has(id)) await dropOld(id)
      return loaded
    },

    body: (id, each) =>
      reading(id, async (log, handle) => {
        const places = log.body ?? (await scan(handle, log.good))
        await eachRecord(handle, places, 'store.load.parse', (key, line) => each(key, jsonOf(key, line).toString('utf8')))
      }),

    bodyNow(id, each) {
      const log = logs.get(id)
      if (!log || store.held.has(id)) return false
      try {
        const file = openSync(store.pathOf(id), READ)
        let bytes: Buffer
        try {
          bytes = readFileSync(file)
        } finally {
          closeSync(file)
        }
        const places = (end: number): Map<string, Place> => {
          const lines = scanner()
          wholeLines(bytes.subarray(0, end), 0, lines.line)
          return lines.end(end)
        }
        let found: Map<string, Place>
        try {
          found = places(log.good)
        } catch {
          // A cleaned log may have taken this one's place a moment ago: the same records, and nothing after them.
          found = places(bytes.length)
        }
        for (const [key, [at, length]] of found) each(key, jsonOf(key, bytes.subarray(at, at + length)).toString('utf8'))
        return true
      } catch (error) {
        return damaged(id, error)
      }
    },

    pick: (id, look, choose, each) =>
      reading(id, async (log, handle) => {
        const seen = new Map<string, ReturnType<typeof look>>()
        const places = await scan(handle, log.good, (key, json) => void seen.set(key, look(key, json)))
        for (const key of seen.keys()) if (!places.has(key)) seen.delete(key)
        const wanted = new Map<string, Place>()
        for (const key of choose(seen)) wanted.set(key, places.get(key)!)
        await eachRecord(handle, wanted, 'store.load.parse', (key, line) => each(key, jsonOf(key, line).toString('utf8')))
      }),

    async commit(id, commit) {
      store.assertWritable(id)
      if (!store.isPrepared()) await inLane(INDEX_LANE, () => store.prepare())
      return inLane(id, async () => {
        const log = logs.get(id)
        return log && !log.rewrite ? append(id, log, commit) : (await rewrite(id, log, commit))!
      })
    },

    async index(order, header) {
      const wanted = new Set(order)
      const next = store.nextIndex(
        order.filter(id => logsStore.has(id)),
        header,
      )
      const unknown = [...logs.keys(), ...old.keys()].filter(id => !wanted.has(id) && !store.held.has(id))
      await inLane(INDEX_LANE, async () => {
        await next.write(forget)
        // A session given up before the index ever listed it.
        for (const id of unknown) if (logs.has(id)) await forget(id)
      })
    },

    wantsCleaning(id) {
      const log = logs.get(id)
      if (!log || log.rewrite || store.held.has(id)) return undefined
      if (log.good > 4 * log.live + 64 * 1024 * 1024) return 'now'
      return log.good > 2 * log.live + 1024 * 1024 ? 'idle' : undefined
    },

    clean: (id, signal) =>
      inLane(id, async () => {
        const log = logs.get(id)
        if (log && !signal?.aborted) await rewrite(id, log, undefined, signal)
      }),

    isListed: id => store.listed().includes(id),
    has: id => old.has(id) || (logs.has(id) && (!logs.get(id)!.rewrite || store.listed().includes(id))),
    old: () => [...old.keys()].filter(id => !logs.has(id) && !store.held.has(id)),
    held: () => store.held,
    hold: id => void store.held.set(id, 'invalid'),
    sizes: () => new Map([...old, ...[...logs].map(([id, log]) => [id, log.live] as const)]),

    async close() {
      await Promise.all(lanes.values())
      for (const [id, log] of logs) await shut(id, log)
    },
  }

  function forget(id: string): Promise<void> {
    return inLane(id, async () => {
      await shut(id, logs.get(id))
      logs.delete(id)
      await store.removeSession(id)
      old.delete(id)
    })
  }

  return logsStore
}
