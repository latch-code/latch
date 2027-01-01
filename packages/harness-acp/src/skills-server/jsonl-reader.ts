import { constants, type Stats } from 'node:fs'
import { chmod, mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic, type AtomicWriteOptions } from '@latch-code/core/node-kit'

/** Where the Host has read up to: lines handed over and the byte just past the last of them. */
export interface ProposalCursor {
  line: number
  offset: number
}

export interface RawJsonlRow {
  index: number
  end: number
  text: string
  oversized?: boolean
}

/** Whether `stat` describes a regular, single-link, owner-only (`0600`) file belonging to this OS user. */
export function isPrivateRegularFile(stat: Stats): boolean {
  const uid = process.getuid?.()
  return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && (uid === undefined || stat.uid === uid)
}

/** Writes `value` as JSON into a `0700` private session directory via atomic `0600` replacement. */
export async function writePrivateJson(
  directory: string,
  name: string,
  value: unknown,
  options?: Pick<AtomicWriteOptions, 'durable'>,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  await writeFileAtomic(join(directory, name), JSON.stringify(value), options)
}

/**
 * Empties `dataFile` (and removes `answersFile`) once every complete line up to `offset` was taken, while no server
 * writes to it. Refuses anything other than an owner-only single-link regular file matching `offset`.
 */
export async function clearTakenJsonl(directory: string, dataFile: string, answersFile: string, offset: number): Promise<boolean> {
  if (offset <= 0) return false
  try {
    const file = await open(join(directory, dataFile), constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!isPrivateRegularFile(stat) || stat.size !== offset) return false
      await file.truncate(0)
      await rm(join(directory, answersFile), { force: true })
      return true
    } finally {
      await file.close()
    }
  } catch {
    return false
  }
}

/** Appends one JSON line to an owner-only single-link regular file in `directory`, bounded by `maxBytes`. */
export async function appendPrivateJsonl(directory: string, name: string, payload: unknown, maxBytes = 512 * 1024): Promise<void> {
  const file = await open(
    join(directory, name),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  )
  try {
    const stat = await file.stat()
    if (!isPrivateRegularFile(stat) || stat.size > maxBytes) return
    await file.write(`${JSON.stringify(payload)}\n`)
  } finally {
    await file.close()
  }
}

/**
 * The complete lines of one of the session's private JSONL files after `from`, read without following symlinks, FIFOs,
 * devices or hard links, into a bounded buffer. Lines exceeding `limits.line` bytes are flagged `oversized` without
 * decoding or parsing so a single huge line cannot bypass the per-line cap.
 */
export async function readLines(
  directory: string,
  name: string,
  from: ProposalCursor,
  limits: { count: number; line: number; bytes: number },
): Promise<RawJsonlRow[]> {
  if (from.line >= limits.count) return []
  let chunk: Buffer
  try {
    const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!isPrivateRegularFile(stat) || stat.size > limits.bytes + limits.line || stat.size <= from.offset) return []
      const buffer = Buffer.alloc(Math.min(stat.size - from.offset, limits.bytes + limits.line))
      let count = 0
      while (count < buffer.length) {
        const read = await file.read(buffer, count, buffer.length - count, from.offset + count)
        if (!read.bytesRead) break
        count += read.bytesRead
      }
      chunk = buffer.subarray(0, buffer.subarray(0, count).lastIndexOf(0x0a) + 1)
    } finally {
      await file.close()
    }
  } catch {
    return []
  }
  const rows: RawJsonlRow[] = []
  let line = from.line,
    offset = from.offset
  // Split as bytes, so the offset counts what is on disk even where a line is not valid UTF-8.
  for (let begin = 0, end = chunk.indexOf(0x0a); end >= 0; begin = end + 1, end = chunk.indexOf(0x0a, begin)) {
    if (line >= limits.count) break
    const byteLength = end - begin + 1
    offset += byteLength
    if (byteLength > limits.line) rows.push({ index: line++, end: offset, text: '', oversized: true })
    else rows.push({ index: line++, end: offset, text: chunk.subarray(begin, end).toString('utf8') })
  }
  return rows
}
