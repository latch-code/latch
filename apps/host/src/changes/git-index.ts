// Read-only parser for `.git/index` (versions 2, 3 and 4) matching `BranchReader`'s non-following, bounded, TOCTOU-checked
// file reading model. Never executes hooks, filters or Git subprocesses. Used by `gitPairs()` to short-circuit
// unchanged tracked files directly to their blob OID without opening or hashing them on a cold cache.
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const MAX_INDEX_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 1_000_000
const CACHE_LIMIT = 16
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const EMPTY_SHA1_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
const EMPTY_SHA256_BLOB = '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'

const unchanged = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

export interface GitIndexEntry {
  ctimeSec: number
  ctimeNsec: number
  mtimeSec: number
  mtimeNsec: number
  dev: number
  ino: number
  mode: number
  fileSize: number
  oid: string
}

export interface ParsedGitIndex {
  version: 2 | 3 | 4
  /** `.git/index` file's mtime in nanoseconds, for racily-clean checks. */
  mtimeNs: bigint
  /** Stage-0 regular file entries without assume-valid / extended skip flags, keyed by UTF-8 relative path. */
  entries: ReadonlyMap<string, GitIndexEntry>
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8.decode(bytes)
  } catch {
    return undefined
  }
}

/**
 * Pure parser for a Git index buffer (v2/v3/v4). Returns `undefined` if the version is unsupported, the file uses a
 * split-index (`link` extension), or framing/bounds are invalid so callers safely fall back to content hashing.
 */
export function parseGitIndex(
  buf: Buffer,
  format: 'sha1' | 'sha256',
  mtimeNs: bigint,
  maxEntries = DEFAULT_MAX_ENTRIES,
): ParsedGitIndex | undefined {
  const oidLen = format === 'sha256' ? 32 : 20
  if (buf.length < 12 + oidLen) return undefined
  if (buf[0] !== 0x44 || buf[1] !== 0x49 || buf[2] !== 0x52 || buf[3] !== 0x43) return undefined
  const version = buf.readUInt32BE(4)
  if (version !== 2 && version !== 3 && version !== 4) return undefined
  const count = buf.readUInt32BE(8)
  if (count > maxEntries) return undefined
  const end = buf.length - oidLen
  const fixedLen = 40 + oidLen + 2
  const entries = new Map<string, GitIndexEntry>()
  const conflicted = new Set<string>()
  let offset = 12
  let prevPath: Uint8Array = Buffer.alloc(0)

  for (let i = 0; i < count; i++) {
    const entryStart = offset
    if (entryStart + fixedLen > end) return undefined
    const ctimeSec = buf.readUInt32BE(entryStart)
    const ctimeNsec = buf.readUInt32BE(entryStart + 4)
    const mtimeSec = buf.readUInt32BE(entryStart + 8)
    const mtimeNsec = buf.readUInt32BE(entryStart + 12)
    const dev = buf.readUInt32BE(entryStart + 16)
    const ino = buf.readUInt32BE(entryStart + 20)
    const mode = buf.readUInt32BE(entryStart + 24)
    const fileSize = buf.readUInt32BE(entryStart + 36)
    const oid = buf.subarray(entryStart + 40, entryStart + 40 + oidLen).toString('hex')
    const flags = buf.readUInt16BE(entryStart + 40 + oidLen)
    offset = entryStart + fixedLen

    const assumeValid = (flags & 0x8000) !== 0
    const extended = (flags & 0x4000) !== 0
    const stage = (flags >>> 12) & 0x3
    let extFlags = 0
    if (extended) {
      if (version === 2 || offset + 2 > end) return undefined
      extFlags = buf.readUInt16BE(offset)
      offset += 2
    }

    let pathBytes: Uint8Array
    if (version === 4) {
      if (offset >= end) return undefined
      let byte = buf[offset++]!
      let strip = byte & 0x7f
      while (byte & 0x80) {
        if (offset >= end || strip > 1_000_000) return undefined
        byte = buf[offset++]!
        strip = ((strip + 1) << 7) | (byte & 0x7f)
      }
      if (strip > prevPath.length) return undefined
      const nul = buf.indexOf(0, offset)
      if (nul < 0 || nul >= end) return undefined
      const suffix = buf.subarray(offset, nul)
      const prefixLen = prevPath.length - strip
      if (prefixLen === 0) {
        pathBytes = suffix
      } else {
        const joined = Buffer.allocUnsafe(prefixLen + suffix.length)
        joined.set(prevPath.subarray(0, prefixLen), 0)
        joined.set(suffix, prefixLen)
        pathBytes = joined
      }
      prevPath = pathBytes
      offset = nul + 1
    } else {
      const nul = buf.indexOf(0, offset)
      if (nul < 0 || nul >= end) return undefined
      pathBytes = buf.subarray(offset, nul)
      const entryLen = (nul - entryStart + 1 + 7) & ~7
      offset = entryStart + entryLen
      if (offset > end) return undefined
    }

    const path = decodeUtf8(pathBytes)
    if (!path) continue
    if (stage !== 0) {
      conflicted.add(path)
      entries.delete(path)
      continue
    }
    if (!conflicted.has(path) && !assumeValid && extFlags === 0 && (mode === 0o100644 || mode === 0o100755)) {
      entries.set(path, { ctimeSec, ctimeNsec, mtimeSec, mtimeNsec, dev, ino, mode, fileSize, oid })
    }
  }

  // Validate extension framing and bail out on split-index (`link`), whose entries are deltas against a shared index.
  while (offset < end) {
    if (offset + 8 > end) return undefined
    const sig = buf.toString('latin1', offset, offset + 4)
    const extSize = buf.readUInt32BE(offset + 4)
    offset += 8 + extSize
    if (offset > end) return undefined
    if (sig === 'link') return undefined
  }
  if (offset !== end) return undefined

  return { version, mtimeNs, entries }
}

/**
 * Whether a work-tree regular file's `lstat` matches its `.git/index` stat cache AND is strictly older than
 * `.git/index` (not racily clean), so its content hash equals `entry.oid` without opening or reading the file.
 */
export function matchesIndexStat(entry: GitIndexEntry, info: BigIntStats, indexMtimeNs: bigint, format: 'sha1' | 'sha256'): boolean {
  if (!info.isFile() || info.isSymbolicLink()) return false
  if (info.size < 0n || info.size >= 0x1_0000_0000n) return false
  if (Number(info.size) !== entry.fileSize) return false
  if (entry.fileSize === 0 && entry.oid !== (format === 'sha256' ? EMPTY_SHA256_BLOB : EMPTY_SHA1_BLOB)) return false
  if (Number(info.ino & 0xffff_ffffn) !== entry.ino) return false
  if (entry.dev !== 0 && Number(info.dev & 0xffff_ffffn) !== entry.dev) return false

  const fileMtimeSec = info.mtimeNs / 1_000_000_000n
  const fileMtimeNsec = Number(info.mtimeNs % 1_000_000_000n)
  const fileCtimeSec = info.ctimeNs / 1_000_000_000n
  const fileCtimeNsec = Number(info.ctimeNs % 1_000_000_000n)
  const indexMtimeSec = indexMtimeNs / 1_000_000_000n
  if (Number(fileMtimeSec) !== entry.mtimeSec || Number(fileCtimeSec) !== entry.ctimeSec) return false

  const indexHasSubsec = indexMtimeNs % 1_000_000_000n !== 0n
  if (entry.mtimeNsec !== 0 && indexHasSubsec) {
    if (fileMtimeNsec !== entry.mtimeNsec) return false
    if (info.mtimeNs >= indexMtimeNs) return false
  } else {
    if (fileMtimeSec >= indexMtimeSec) return false
  }
  if (entry.ctimeNsec !== 0 && indexHasSubsec) {
    if (fileCtimeNsec !== entry.ctimeNsec) return false
    if (info.ctimeNs >= indexMtimeNs) return false
  } else {
    if (fileCtimeSec >= indexMtimeSec) return false
  }
  return true
}

/**
 * Safely reads `<gitdir>/index` without following symlinks or blocking on FIFOs, verifying the file did not change
 * while read. Returns `undefined` when missing, oversized, non-regular, or unparseable.
 */
async function readIndexFile(indexPath: string): Promise<{ data: Buffer; info: BigIntStats } | undefined> {
  if (constants.O_NOFOLLOW === undefined) return undefined
  let before: BigIntStats
  try {
    before = await lstat(indexPath, { bigint: true })
  } catch {
    return undefined
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 12n || before.size > BigInt(MAX_INDEX_BYTES))
    return undefined
  let fd: Awaited<ReturnType<typeof open>>
  try {
    fd = await open(indexPath, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return undefined
  }
  try {
    const opened = await fd.stat({ bigint: true })
    if (!unchanged(before, opened)) return undefined
    const size = Number(opened.size)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const result = await fd.read(buffer, offset, size - offset, offset)
      if (!result.bytesRead) return undefined
      offset += result.bytesRead
    }
    if (!unchanged(opened, await fd.stat({ bigint: true }))) return undefined
    return { data: buffer, info: opened }
  } catch {
    return undefined
  } finally {
    await fd.close()
  }
}

interface CachedIndex {
  sig: string
  parsed: ParsedGitIndex | undefined
}

/** Bounded LRU cache of parsed `.git/index` maps validated against `.git/index`'s `(dev, ino, size, mtimeNs, ctimeNs)`. */
export class GitIndexCache {
  private readonly cache = new Map<string, CachedIndex>()
  private readonly limit: number
  constructor(limit = CACHE_LIMIT) {
    this.limit = limit
  }

  async read(gitdir: string, format: 'sha1' | 'sha256', maxEntries = DEFAULT_MAX_ENTRIES): Promise<ParsedGitIndex | undefined> {
    const indexPath = join(gitdir, 'index')
    let info: BigIntStats
    try {
      info = await lstat(indexPath, { bigint: true })
    } catch {
      return undefined
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size < 12n || info.size > BigInt(MAX_INDEX_BYTES))
      return undefined
    const sig = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${maxEntries}`
    const key = `${gitdir}\0${format}`
    const cached = this.cache.get(key)
    if (cached && cached.sig === sig) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return cached.parsed
    }
    const read = await readIndexFile(indexPath)
    if (!read) return undefined
    const parsed = parseGitIndex(read.data, format, read.info.mtimeNs, maxEntries)
    const readSig = `${read.info.dev}:${read.info.ino}:${read.info.size}:${read.info.mtimeNs}:${read.info.ctimeNs}:${maxEntries}`
    this.cache.delete(key)
    this.cache.set(key, { sig: readSig, parsed })
    while (this.cache.size > this.limit) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    return parsed
  }
}
