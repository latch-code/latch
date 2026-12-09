// The file mechanics the usage records share: one append-only 0600 JSONL file per month of the Host computer's own time,
// strict lines read one at a time, and months removed once they end more than 90 days back. The gateway's ledger and the
// record of own-login turns both keep their lines this way.
import { createReadStream } from 'node:fs'
import { open, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { z } from 'zod'

export const DAY_MS = 86_400_000
/** How long a use stays on record. */
export const USAGE_KEEP_DAYS = 90
/** Lines read for one summary; a period with more says so. */
const MAX_READ_LINES = 400_000
const MAX_LINE_CHARS = 4096

/** `YYYY-MM` of a time, in the Host computer's own time: where a month begins and ends for the records and for budgets. */
export function monthOf(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/** The first instant of a month, and of the month after it, in the Host computer's own time. */
function monthBounds(month: string): { start: number; end: number } {
  const [year, index] = month.split('-').map(Number) as [number, number]
  return { start: new Date(year, index - 1, 1).getTime(), end: new Date(year, index, 1).getTime() }
}

export const hostTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

const missing = (error: unknown): boolean => !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'

/** The months from `start`'s to `to`'s, oldest first. */
function monthsBetween(start: number, to: number): string[] {
  const months: string[] = []
  for (let month = monthOf(start); month <= monthOf(to);) {
    months.push(month)
    month = monthOf(monthBounds(month).end)
  }
  return months
}

/**
 * A file whose last line a crash cut short gets its newline, so the next line is a line of its own. `ended` holds the
 * files already looked at by this process.
 */
export async function closeLastLine(path: string, ended: Set<string>): Promise<void> {
  if (ended.has(path)) return
  let handle
  try {
    handle = await open(path, 'r+')
  } catch (error) {
    if (missing(error)) ended.add(path)
    return
  }
  try {
    // A file from before, or one somebody copied in: the record's own mode again before it is read or added to.
    await handle.chmod(0o600)
    const { size } = await handle.stat()
    if (size > 0) {
      const last = Buffer.alloc(1)
      await handle.read(last, 0, 1, size - 1)
      if (last[0] !== 0x0a) await handle.write('\n', size)
    }
    ended.add(path)
  } finally {
    await handle.close()
  }
}

/** Appends one line to a 0600 file; resolves with the file's size after it. */
export async function appendLine(path: string, value: unknown): Promise<number> {
  const handle = await open(path, 'a', 0o600)
  try {
    await handle.appendFile(`${JSON.stringify(value)}\n`)
    return (await handle.stat()).size
  } finally {
    await handle.close()
  }
}

/**
 * Every line of a file that `schema` accepts, one at a time, until `each` returns false; resolves with how many could
 * not be read. A missing file has none.
 */
export async function scanLines<T>(path: string, schema: z.ZodType<T>, each: (line: T) => boolean | void): Promise<number> {
  let skipped = 0
  const stream = createReadStream(path, { encoding: 'utf8' })
  try {
    for await (const text of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!text) continue
      let parsed: unknown
      try {
        parsed = text.length > MAX_LINE_CHARS ? undefined : JSON.parse(text)
      } catch {
        parsed = undefined
      }
      const line = schema.safeParse(parsed)
      if (!line.success) skipped++
      else if (each(line.data) === false) break
    }
  } catch (error) {
    if (!missing(error)) skipped++
  } finally {
    stream.destroy()
  }
  return skipped
}

/** One validated line of `text`, or `undefined` when it cannot be read; the same rules as `scanLines`. */
function lineOf<T>(text: string, schema: z.ZodType<T>): T | undefined {
  let parsed: unknown
  try {
    parsed = text.length > MAX_LINE_CHARS ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
  const line = schema.safeParse(parsed)
  return line.success ? deepFreeze(line.data) : undefined
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}

/**
 * The lines of a file already read, by path: the files only ever grow by whole lines, so a later read parses only
 * what was appended since. Kept while the same file (device, inode, creation time) has not shrunk and still ends where
 * the lines read last ended; anything else reads it again from the start. Lines are frozen, as every reader shares them.
 */
interface ReadFile {
  schema: z.ZodType<unknown>
  dev: number
  ino: number
  birthtimeMs: number
  /** Bytes up to the end of the last whole line read. */
  size: number
  lines: unknown[]
  skipped: number
}
const readFiles = new Map<string, ReadFile>()
/**
 * Lines kept over all files; past it the files read least recently go first. A file with more lines, or more bytes, is
 * not kept at all: it is read as a stream that keeps only the lines a query asks for (`readMonths`).
 */
const readCacheLimits = { lines: 200_000, fileBytes: 64 << 20 }
/** Files found too large to keep, by path, while the same file (device, inode, creation time) has not shrunk. */
const largeFiles = new Map<string, { dev: number; ino: number; birthtimeMs: number; size: number }>()
const LARGE_FILES_LIMIT = 64
/** An unterminated stretch longer than this is no line the records write: it counts once as unreadable, and is dropped. */
const MAX_PENDING_BYTES = 1 << 20

function cachedLines(): number {
  let total = 0
  for (const file of readFiles.values()) total += file.lines.length
  return total
}

/** Forgets every file read so far; for tests. */
export function forgetReadFiles(): void {
  readFiles.clear()
  largeFiles.clear()
}

/** Lines kept for later reads, over all files; for tests. */
export function keptReadLines(): number {
  return cachedLines()
}

/** Sets how many lines, and how large a file, are kept for later reads; for tests. Resolves the previous limits. */
export function setReadCacheLimits(limits: { lines: number; fileBytes: number }): { lines: number; fileBytes: number } {
  const previous = { ...readCacheLimits }
  Object.assign(readCacheLimits, limits)
  return previous
}

function markLarge(path: string, info: { dev: number; ino: number; birthtimeMs: number; size: number }): void {
  readFiles.delete(path)
  largeFiles.delete(path)
  largeFiles.set(path, { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs, size: info.size })
  if (largeFiles.size > LARGE_FILES_LIMIT) largeFiles.delete(largeFiles.keys().next().value!)
}

/**
 * A file's whole lines that `schema` accepts, with how many could not be read, parsing only what was appended since
 * the last read of the same file. An unterminated last line (being appended, or cut short) is read every time and
 * kept with none, as the next read finds it whole or with the newline `closeLastLine` gave it. Undefined for a file
 * too large to keep (`readCacheLimits`), which the caller reads as a stream instead: it is never held whole.
 */
async function fileLines<T>(path: string, schema: z.ZodType<T>): Promise<{ lines: readonly T[]; skipped: number } | undefined> {
  let info
  try {
    info = await stat(path, { bigint: false })
  } catch (error) {
    readFiles.delete(path)
    largeFiles.delete(path)
    return { lines: [], skipped: missing(error) ? 0 : 1 }
  }
  const large = largeFiles.get(path)
  if (large) {
    // The files only grow: one too large stays so until it is replaced or shortened.
    if (large.dev === info.dev && large.ino === info.ino && large.birthtimeMs === info.birthtimeMs && large.size <= info.size) return
    largeFiles.delete(path)
  }
  if (info.size > readCacheLimits.fileBytes) {
    markLarge(path, info)
    return
  }
  let known = readFiles.get(path)
  if (
    known
    && (known.schema !== schema
      || known.dev !== info.dev
      || known.ino !== info.ino
      || known.birthtimeMs !== info.birthtimeMs
      || known.size > info.size)
  )
    known = undefined
  if (known && known.size > 0 && !(await endsLine(path, known.size))) known = undefined
  const lines = known ? (known.lines as T[]).slice() : []
  let skipped = known?.skipped ?? 0
  let size = known?.size ?? 0
  let tail: T | undefined
  let tailSkipped = 0
  if (info.size > size) {
    const stream = createReadStream(path, { start: size })
    let pending: Buffer[] = []
    let pendingBytes = 0
    // Past `MAX_PENDING_BYTES` without a newline the line's bytes are no longer held, only counted.
    let dropping = false
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        let start = 0
        for (let index = chunk.indexOf(0x0a); index !== -1; index = chunk.indexOf(0x0a, start)) {
          const piece = chunk.subarray(start, index)
          if (dropping) skipped++
          else {
            const text = (pending.length ? Buffer.concat([...pending, piece]) : piece).toString('utf8').replace(/\r$/u, '')
            const line = text ? lineOf(text, schema) : undefined
            if (line !== undefined) {
              lines.push(line)
              if (lines.length > readCacheLimits.lines) {
                markLarge(path, info)
                return
              }
            } else if (text) skipped++
          }
          size += pendingBytes + piece.length + 1
          pending = []
          pendingBytes = 0
          dropping = false
          start = index + 1
        }
        const rest = chunk.subarray(start)
        pendingBytes += rest.length
        if (dropping || !rest.length) continue
        pending.push(rest)
        if (pendingBytes > MAX_PENDING_BYTES) {
          dropping = true
          pending = []
        }
      }
    } catch (error) {
      readFiles.delete(path)
      return { lines, skipped: skipped + (missing(error) ? 0 : 1) }
    } finally {
      stream.destroy()
    }
    if (dropping) tailSkipped = 1
    else if (pending.length) {
      const text = Buffer.concat(pending).toString('utf8')
      tail = lineOf(text, schema)
      if (tail === undefined && text) tailSkipped = 1
    }
  }
  readFiles.delete(path)
  readFiles.set(path, { schema, dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs, size, lines, skipped })
  for (const [oldest] of readFiles) {
    if (cachedLines() <= readCacheLimits.lines || oldest === path) break
    readFiles.delete(oldest)
  }
  return { lines: tail === undefined ? lines : [...lines, tail], skipped: skipped + tailSkipped }
}

/** Whether the byte just before `offset` is a newline: the file still ends a line where it did. */
async function endsLine(path: string, offset: number): Promise<boolean> {
  let handle
  try {
    handle = await open(path, 'r')
    const byte = Buffer.alloc(1)
    const { bytesRead } = await handle.read(byte, 0, 1, offset - 1)
    return bytesRead === 1 && byte[0] === 0x0a
  } catch {
    return false
  } finally {
    await handle?.close()
  }
}

/**
 * The lines dated in `[from, to]` (never older than 90 days) of the monthly files `path` names, at most
 * `MAX_READ_LINES`, with how many could not be read. A month small enough to keep parses only what was appended since
 * the last read; a larger one is streamed, holding only the lines asked for and stopping at the limit.
 */
export async function readMonths<T extends { at: string }>(
  path: (month: string) => string,
  schema: z.ZodType<T>,
  from: number,
  to: number,
  now: number,
): Promise<{ lines: T[]; skipped: number; truncated: boolean }> {
  const start = Math.max(from, now - USAGE_KEEP_DAYS * DAY_MS)
  const result = { lines: [] as T[], skipped: 0, truncated: false }
  for (const month of monthsBetween(start, to)) {
    const file = await fileLines(path(month), schema)
    if (!file) {
      result.skipped += await scanLines(path(month), schema, line => {
        const at = Date.parse(line.at)
        if (at < start || at > to) return true
        if (result.lines.length >= MAX_READ_LINES) {
          result.truncated = true
          return false
        }
        result.lines.push(line)
        return true
      })
      if (result.truncated) return result
      continue
    }
    result.skipped += file.skipped
    for (const line of file.lines) {
      const at = Date.parse(line.at)
      if (at < start || at > to) continue
      if (result.lines.length >= MAX_READ_LINES) {
        result.truncated = true
        return result
      }
      result.lines.push(line)
    }
  }
  return result
}

/**
 * Removes the files of `directory` whose month `monthOfName` reads ended more than 90 days before `now`; a file it
 * reads no month from is left alone. Resolves with the months removed.
 */
export async function pruneMonths(directory: string, monthOfName: (name: string) => string | undefined, now: number): Promise<string[]> {
  const oldest = now - USAGE_KEEP_DAYS * DAY_MS
  const removed: string[] = []
  for (const name of await readdir(directory).catch(() => [])) {
    const month = monthOfName(name)
    if (!month || monthBounds(month).end > oldest) continue
    await unlink(join(directory, name)).catch(() => {})
    removed.push(month)
  }
  return removed
}
