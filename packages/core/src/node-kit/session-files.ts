import { webcrypto } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { syncDirectory, writeFileAtomic, type AtomicWriteFs } from './atomic.ts'
import { blockingSection, timedSync } from './blocking.ts'
import { sha256Hex } from './digest.ts'

/**
 * A store of sessions as one file each, beside a small index, in place of one file holding every session.
 *
 * Layout under `directory`: `index.json` holds the order of the sessions, the sessions removed whose file may still be
 * there (`removed`) and the state that belongs to no single session (the caller's header); `sessions/<name>.json` holds
 * one session (`sessionFileName`). Every file is replaced atomically (`writeFileAtomic`: temporary file, fsync, rename),
 * so each one reads as some complete version.
 *
 * Commit order, and what a crash at each point leaves:
 *
 * 1. The changed sessions' files, then one fsync of `sessions/`. A crash here leaves sessions listed by the index at
 *    their new or their old version, each complete, and a new session's file that no index lists yet.
 * 2. The index, only when its text changed (a session added or removed, or the header). A crash before its rename
 *    leaves the previous index: the new sessions are not on record.
 * 3. The files of the sessions the new index no longer lists, which it names under `removed`. A crash here leaves files
 *    the index names as removed.
 *
 * The invariant: the index lists only sessions whose file was durable before it, so whatever the index says about a
 * session (its place, and whatever the caller keeps there, such as a creation receipt) has that session's state on disk.
 * State that must commit together with a session (its prompt receipts) is kept in the session's own file.
 *
 * Opening reads and checks everything (the index, every listed session, and the caller's `verify` of the two together)
 * before it changes any file: a store that does not check out is refused with every file as it was. Only then does it
 * tidy `sessions/`: our temporary files go, so do the files of sessions the index or the caller records as removed; any
 * other session file no index lists (a session whose index never landed, or one an index lost) is moved aside to
 * `unlisted/`, never deleted. A new store writes an empty index before its first session file, so session files without
 * an index are damage, which opening refuses. Changes to several sessions in one commit land session by session, each
 * file at its old or its new version.
 *
 * The single legacy file is migrated on the first open and deleted once the layout is durable and reads back as exactly
 * what it was migrated to; until then it stays, so a migration a crash stopped starts again from it. No copy of it is
 * kept: a backup would keep every session removed afterwards. Backups an earlier version left (`<name>.migrated`) go too.
 */

const LAYOUT = 1
const INDEX = 'index.json'
const SESSIONS = 'sessions'
/** Where opening moves session files that no index lists. */
export const UNLISTED_SESSIONS = 'unlisted'
const SESSION_FILE = /^(?:[a-z0-9][a-z0-9_-]{7,127}|=[0-9a-f]{64})\.json$/u
/** Sessions read or written at once. */
const PARALLEL = 8
/**
 * UTF-16 code units of a text, bytes of a state that comes encoded. Reading the length avoids encoding or counting the
 * small files twice.
 */
const LARGE_SESSION_LENGTH = 8 * 1024 * 1024
/**
 * Bytes of small sessions kept encoded for their write in one commit. A session past it is encoded again when its file
 * is written, so a commit of many sessions holds no more at once than the writes in flight.
 */
const ENCODED_AHEAD = 64 * 1024 * 1024

/**
 * A session's state, serialized: its JSON text, or the UTF-8 bytes of that text in pieces, which are joined as they are.
 * A caller that keeps the bytes of what did not change passes pieces, and nothing is encoded again.
 */
export type SessionState = string | readonly Uint8Array[]

export interface SessionFilesOptions {
  /** The layout's own directory, created 0700. */
  directory: string
  /** The single file this layout replaces, migrated on the first open and deleted once the layout is verified. */
  legacyFile: string
  /** Prefix of temporary files, which opening removes from `sessions/`. */
  prefix?: string
  /**
   * The header state of a store with no session, serialized: the first commit writes an index with it before any session
   * file, so a session file never exists without an index and a missing index beside session files is damage.
   */
  emptyHeader: string
  /** Writes go through these; tests pass their own to stop a commit part way. */
  fs?: AtomicWriteFs
}

export interface SessionFilesParsers<H, S> {
  /** The index's header state. Throwing refuses the whole store. */
  header(state: unknown): H
  /** One session's state. Throwing holds that session back (`SessionFilesLoaded.held`). */
  session(id: string, state: unknown): S
  /**
   * The legacy single file, validated as a whole (throwing refuses the store and keeps the file), split into the header
   * state and each session's state, serialized as `commit` takes them, in order.
   */
  legacy(text: string): { header: string; sessions: ReadonlyArray<readonly [id: string, state: string]> }
  /**
   * The header and the sessions read, checked together before opening changes any file: throwing refuses the store and
   * leaves every file as it was (a receipt that names a session the index does not list is such damage). `removed`: the
   * sessions the header records as removed, whose files opening may delete if any are left.
   */
  verify(loaded: Omit<SessionFilesLoaded<H, S>, 'unlisted' | 'migrated'> & { header: H }): { removed: Iterable<string> }
}

export interface SessionFilesLoaded<H, S> {
  /** Absent when nothing was ever written. */
  header?: H
  sessions: Array<[id: string, state: S]>
  /**
   * Listed sessions whose file is missing or does not read back. Their files stay exactly as they are and are never
   * written or removed; the index keeps listing them, so a later version that reads them finds them in place.
   */
  held: Array<{ id: string; reason: 'missing' | 'unreadable' | 'invalid' }>
  /** Session files no index listed, as moved to `unlisted/` by this open. */
  unlisted: string[]
  /** This open finished migrating the legacy file and deleted it. */
  migrated?: true
}

export interface SessionFilesCommit {
  /** Sessions that may have changed, serialized: a session whose file already holds this state is not written again. */
  sessions: ReadonlyArray<readonly [id: string, state: SessionState]>
  /** Every session's ID, in order. A session it leaves out is removed after the index, which names it as removed. */
  order: readonly string[]
  /** The header state, when it may have changed; the last one written stays otherwise. */
  header?: string
}

/** `corrupt`: the index or the legacy file does not read back. `conflict`: the legacy file and the layout disagree. */
export class SessionFilesError extends Error {
  readonly reason: 'corrupt' | 'conflict'
  constructor(reason: 'corrupt' | 'conflict', message: string) {
    super(message)
    this.reason = reason
  }
}

export interface SessionFiles {
  open<H, S>(parsers: SessionFilesParsers<H, S>): Promise<SessionFilesLoaded<H, S>>
  commit(commit: SessionFilesCommit): Promise<void>
  /** Writes a single already-listed session file atomically without serializing behind unrelated sessions or `index.json`. */
  commitSession(id: string, state: string): Promise<void>
  /** Bytes of each readable session's file, as last read or written. */
  sizes(): ReadonlyMap<string, number>
}

/**
 * A session's file name: the ID itself when it is long and plain enough to be one on every file system (lower case, so
 * no two IDs share a name on a case-insensitive one, and never a reserved Windows name), its SHA-256 otherwise.
 */
export function sessionFileName(id: string): string {
  return /^[a-z0-9][a-z0-9_-]{7,127}$/u.test(id) ? `${id}.json` : `=${sha256Hex(id)}.json`
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined
    throw error
  }
}

async function removeFile(path: string): Promise<void> {
  await unlink(path).catch(error => {
    if (codeOf(error) !== 'ENOENT') throw error
  })
}

async function inBatches<T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += PARALLEL) {
    const settled = await Promise.allSettled(items.slice(start, start + PARALLEL).map(each))
    const failed = settled.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

interface Index {
  order: string[]
  /** Sessions removed by an earlier commit whose file was not known to be gone when this index was written. */
  removed: string[]
  migratedFrom?: string
  state: unknown
}

function parseIndex(text: string): Index {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new SessionFilesError('corrupt', `${INDEX}: ${messageOf(error)}`)
  }
  if (typeof value !== 'object' || value === null || !('layout' in value) || value.layout !== LAYOUT)
    throw new SessionFilesError('corrupt', `${INDEX}: unknown layout`)
  const order = 'order' in value ? value.order : undefined
  if (!Array.isArray(order) || !order.every(id => typeof id === 'string') || new Set(order).size !== order.length)
    throw new SessionFilesError('corrupt', `${INDEX}: invalid order`)
  const removed = 'removed' in value ? value.removed : []
  if (!Array.isArray(removed) || !removed.every(id => typeof id === 'string' && !order.includes(id)))
    throw new SessionFilesError('corrupt', `${INDEX}: invalid removals`)
  const migratedFrom = 'migratedFrom' in value ? value.migratedFrom : undefined
  if (migratedFrom !== undefined && typeof migratedFrom !== 'string') throw new SessionFilesError('corrupt', `${INDEX}: invalid marker`)
  if (!('state' in value)) throw new SessionFilesError('corrupt', `${INDEX}: no state`)
  return { order, removed, ...(migratedFrom === undefined ? {} : { migratedFrom }), state: value.state }
}

function indexText(order: readonly string[], state: string, removed: readonly string[], migratedFrom?: string): string {
  const gone = removed.length ? `,"removed":${JSON.stringify(removed)}` : ''
  const marker = migratedFrom === undefined ? '' : `,"migratedFrom":${JSON.stringify(migratedFrom)}`
  return `{"layout":${LAYOUT},"order":${JSON.stringify(order)}${gone}${marker},"state":${state}}\n`
}

function sessionText(id: string, state: string): string {
  return `{"id":${JSON.stringify(id)},"state":${state}}\n`
}

const SESSION_END = Buffer.from('}\n')

/** A session's file: a text for a state that is one, the pieces of the same file for a state in pieces. */
function sessionData(id: string, state: SessionState): SessionState {
  if (typeof state === 'string') return sessionText(id, state)
  return [Buffer.from(`{"id":${JSON.stringify(id)},"state":`, 'utf8'), ...state, SESSION_END]
}

/** What `LARGE_SESSION_LENGTH` is compared with. */
function lengthOf(data: SessionState): number {
  if (typeof data === 'string') return data.length
  let bytes = 0
  for (const piece of data) bytes += piece.length
  return bytes
}

export function sessionFiles(options: SessionFilesOptions): SessionFiles {
  const { directory, legacyFile, prefix = '.session-', emptyHeader, fs } = options
  const indexFile = join(directory, INDEX)
  const sessionsDir = join(directory, SESSIONS)
  const unlistedDir = join(directory, UNLISTED_SESSIONS)
  const pathOf = (id: string): string => join(sessionsDir, sessionFileName(id))
  /** Every listed session, held ones included, as the index on disk has them. */
  let listed: string[] = []
  const held = new Set<string>()
  /** The index's `removed` on disk, and which of those sessions' files are known to be gone since it was written. */
  let removedOnDisk: string[] = []
  let unlinked = new Set<string>()
  /** SHA-256 of each listed session's file text, and of the index, as on disk. */
  const digests = new Map<string, string>()
  const sizes = new Map<string, number>()
  let indexDigest: string | undefined
  let headerState: string | undefined
  // Keep a failed header write pending if the next commit only supplies session files.
  let headerPending = false
  let sessionsDirReady = false
  let opened = false
  let dirSyncActive: Promise<void> | undefined
  let dirSyncQueued: Promise<void> | undefined

  /**
   * Group-commit directory fsync for `sessions/`: concurrent renames share a single follow-up `syncDirectory` that
   * starts strictly after each caller's rename completed, preserving full crash durability while avoiding serial fsync
   * pileups across parallel sessions.
   */
  function syncSessionsDir(): Promise<void> {
    if (!dirSyncActive) {
      const run = syncDirectory(sessionsDir).finally(() => {
        if (dirSyncActive === run) dirSyncActive = undefined
      })
      dirSyncActive = run
      return run
    }
    if (!dirSyncQueued) {
      const queued = dirSyncActive
        .catch(() => {})
        .then(() => {
          dirSyncQueued = undefined
          return syncSessionsDir()
        })
      dirSyncQueued = queued
    }
    return dirSyncQueued
  }

  async function ensureSessionsDir(): Promise<void> {
    if (sessionsDirReady) return
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
    sessionsDirReady = true
  }

  /** A session's file as bytes, whose size is noted on the way, and their SHA-256. */
  function hashed(id: string, data: SessionState, label: 'store.load.hash' | 'store.write.hash'): { bytes: Buffer; digest: string } {
    const done = blockingSection(label)
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.concat(data)
    const digest = sha256Hex(bytes)
    sizes.set(id, bytes.length)
    done(bytes.length)
    return { bytes, digest }
  }

  function encoded(id: string, data: SessionState): Buffer<ArrayBuffer> {
    const bytes = timedSync(
      'store.write.encode',
      () => (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.concat(data)),
      result => result.length,
    )
    sizes.set(id, bytes.length)
    return bytes
  }

  function replaceSession(id: string, data: SessionState | Uint8Array): Promise<void> {
    // A later file or the directory sync can fail after this rename. A retry must recheck the attempted file.
    digests.delete(id)
    const content = typeof data === 'string' || data instanceof Uint8Array ? data : Buffer.concat(data)
    return writeFileAtomic(pathOf(id), content, { prefix, syncParent: false, ...(fs ? { fs } : {}) })
  }

  async function writeSessions(
    entries: ReadonlyArray<readonly [string, SessionState]>,
    changedOnly: boolean,
  ): Promise<Map<string, string>> {
    const small: Array<readonly [string, SessionState | Uint8Array]> = []
    const large: Array<readonly [string, SessionState]> = []
    const written = new Map<string, string>()
    let ahead = 0
    for (const entry of entries) {
      const [id, data] = entry
      if (!changedOnly) {
        small.push(entry)
      } else if (lengthOf(data) >= LARGE_SESSION_LENGTH) {
        large.push(entry)
      } else {
        const { bytes, digest } = hashed(id, data, 'store.write.hash')
        if (digests.get(id) === digest) continue
        // The bytes that were hashed are the ones written, so the file's text is encoded once.
        ahead += bytes.length
        small.push(ahead <= ENCODED_AHEAD ? [id, bytes] : entry)
        written.set(id, digest)
      }
    }
    if (small.length) {
      await ensureSessionsDir()
      await inBatches(small, ([id, data]) => replaceSession(id, data))
    }
    // Encode each large session once. Hash and write it before allocating bytes for the next one.
    for (const [id, data] of large) {
      const bytes = encoded(id, data)
      const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex')
      if (digests.get(id) === digest) continue
      await ensureSessionsDir()
      await replaceSession(id, bytes)
      written.set(id, digest)
    }
    if (small.length || written.size) await syncSessionsDir()
    return written
  }

  async function sessionNames(): Promise<string[] | undefined> {
    try {
      return await readdir(sessionsDir)
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return undefined
      throw error
    }
  }

  /** Moves `name` out of `sessions/` into `unlisted/`, under a name nothing there has yet, and answers where to. */
  async function setAside(name: string): Promise<string> {
    await mkdir(unlistedDir, { recursive: true, mode: 0o700 })
    let target = join(unlistedDir, name)
    for (let n = 2; (await readText(target).catch(() => '')) !== undefined; n++) target = join(unlistedDir, `${name}.${n}`)
    await rename(join(sessionsDir, name), target)
    return target
  }

  /**
   * After the whole store checked out: removes our temporary files and the files of sessions on record as removed
   * (`removable`), and moves every other session file that `keep` does not name aside. Answers what it moved.
   */
  async function tidy(keep: ReadonlySet<string>, removable: ReadonlySet<string>): Promise<string[]> {
    const names = await sessionNames()
    if (names === undefined) {
      for (const id of removedOnDisk) unlinked.add(id)
      return []
    }
    sessionsDirReady = true
    const removableNames = new Map<string, string>()
    for (const id of removable) if (!keep.has(sessionFileName(id))) removableNames.set(sessionFileName(id), id)
    const present = new Set(names)
    const moved: string[] = []
    let changed = false
    await inBatches(
      names.filter(name => !keep.has(name)),
      async name => {
        if (name.startsWith(prefix) && name.endsWith('.tmp')) {
          await removeFile(join(sessionsDir, name))
          changed = true
        } else if (SESSION_FILE.test(name)) {
          const id = removableNames.get(name)
          if (id === undefined) moved.push(await setAside(name))
          else {
            await removeFile(join(sessionsDir, name))
            unlinked.add(id)
          }
          changed = true
        }
      },
    )
    for (const id of removedOnDisk) if (!present.has(sessionFileName(id))) unlinked.add(id)
    if (changed) await syncDirectory(sessionsDir)
    if (moved.length) await syncDirectory(unlistedDir)
    return moved.toSorted()
  }

  async function anySessionFile(): Promise<boolean> {
    return (await sessionNames())?.some(name => SESSION_FILE.test(name)) ?? false
  }

  /** Deletes the backups `<legacyFile>.migrated[.n]` that earlier versions kept beside a migrated layout. */
  async function removeBackups(): Promise<void> {
    const parent = dirname(legacyFile)
    const backup = new RegExp(`^${basename(legacyFile).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\.migrated(?:\\.[0-9]+)?$`, 'u')
    const names = (await readdir(parent).catch(() => [] as string[])).filter(name => backup.test(name))
    if (!names.length) return
    for (const name of names) await removeFile(join(parent, name))
    await syncDirectory(parent)
  }

  /**
   * Migrates the legacy file, or finishes a migration a crash stopped, and deletes it once every session file and the
   * index read back as exactly what the migration writes. Answers the index's text.
   */
  async function migrate<H, S>(legacy: string, index: string | undefined, parsers: SessionFilesParsers<H, S>): Promise<string> {
    const legacyDigest = sha256Hex(legacy)
    // The legacy file changed after the migration (an older version ran here again and wrote it), or appeared beside a
    // store that never came from it. Neither side is newer for certain, so neither is chosen.
    if (index !== undefined && parseIndex(index).migratedFrom !== legacyDigest)
      throw new SessionFilesError(
        'conflict',
        `${legacyFile} and ${directory} both hold sessions; move the one you do not want out of the data directory and start again`,
      )
    let parts: ReturnType<SessionFilesParsers<H, S>['legacy']>
    try {
      parts = timedSync('store.migrate', () => parsers.legacy(legacy), legacy.length)
    } catch (error) {
      throw new SessionFilesError('corrupt', messageOf(error))
    }
    const sessions = parts.sessions.map(([id, state]) => [id, sessionText(id, state)] as const)
    const expected = indexText(
      parts.sessions.map(([id]) => id),
      parts.header,
      [],
      legacyDigest,
    )
    if (index === undefined) {
      // First open after the single file, or again after a crash before the migration's index: no session file is on
      // record without an index, so whatever an earlier attempt left is written again from the legacy file.
      await writeSessions(sessions, false)
      await writeFileAtomic(indexFile, expected, { prefix, ...(fs ? { fs } : {}) })
      index = expected
    }
    // The index on disk records this very file. The file goes only once the layout holds every byte of it.
    let differs = index !== expected
    for (const [id, text] of sessions) if (!differs && (await readText(pathOf(id))) !== text) differs = true
    if (differs) throw new SessionFilesError('corrupt', `${directory} does not read back as the migration of ${legacyFile}, which is kept`)
    await unlink(legacyFile)
    await syncDirectory(dirname(legacyFile))
    return index
  }

  return {
    async open<H, S>(parsers: SessionFilesParsers<H, S>): Promise<SessionFilesLoaded<H, S>> {
      if (opened) throw new Error('Session files are already open')
      opened = true
      await mkdir(directory, { recursive: true, mode: 0o700 })
      let index = await readText(indexFile)
      const legacy = await readText(legacyFile)
      if (legacy !== undefined) index = await migrate(legacy, index, parsers)
      if (index === undefined) {
        if (await anySessionFile())
          throw new SessionFilesError('corrupt', `${INDEX} is missing beside session files; restore it or move ${SESSIONS}/ aside`)
        return { sessions: [], held: [], unlisted: [] }
      }
      const text = index
      const parsed = timedSync('store.load.index', () => parseIndex(text), text.length)
      let header: H
      try {
        header = timedSync('store.load.index', () => parsers.header(parsed.state), text.length)
      } catch (error) {
        throw new SessionFilesError('corrupt', `${INDEX}: ${messageOf(error)}`)
      }
      const read = new Map<string, S>()
      const heldBack: SessionFilesLoaded<H, S>['held'] = []
      const fileDigests = new Map<string, string>()
      await inBatches(parsed.order, async id => {
        const text = await readText(pathOf(id))
        if (text === undefined) {
          heldBack.push({ id, reason: 'missing' })
          return
        }
        let value: unknown
        try {
          value = timedSync('store.load.parse', () => JSON.parse(text) as unknown, text.length)
        } catch {
          heldBack.push({ id, reason: 'unreadable' })
          return
        }
        try {
          if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== id || !('state' in value))
            throw new Error('Session envelope mismatch')
          const { state } = value
          read.set(
            id,
            timedSync('store.load.schema', () => parsers.session(id, state), text.length),
          )
        } catch {
          heldBack.push({ id, reason: 'invalid' })
          return
        }
        fileDigests.set(id, hashed(id, text, 'store.load.hash').digest)
      })
      const loaded = {
        header,
        sessions: parsed.order.flatMap(id => (read.has(id) ? [[id, read.get(id)!] as [string, S]] : [])),
        held: heldBack.toSorted((a, b) => parsed.order.indexOf(a.id) - parsed.order.indexOf(b.id)),
      }
      // Everything is checked before any file changes: a store refused here is left exactly as it was.
      let removed: Iterable<string>
      try {
        removed = timedSync('store.load.assemble', () => parsers.verify(loaded).removed, loaded.sessions.length)
      } catch (error) {
        throw new SessionFilesError('corrupt', messageOf(error))
      }
      listed = parsed.order
      for (const { id } of heldBack) held.add(id)
      for (const [id, digest] of fileDigests) digests.set(id, digest)
      removedOnDisk = parsed.removed
      indexDigest = sha256Hex(index)
      headerState = undefined
      const unlisted = await tidy(new Set(parsed.order.map(sessionFileName)), new Set([...parsed.removed, ...removed]))
      await removeBackups()
      return { ...loaded, unlisted, ...(legacy === undefined ? {} : { migrated: true as const }) }
    },

    async commit(commit) {
      if (!opened) throw new Error('Session files are not open')
      // Held sessions keep their place at the end; nothing writes or removes their files.
      const order = [...commit.order.filter(id => !held.has(id)), ...listed.filter(id => held.has(id))]
      const members = new Set(order)
      if (members.size !== order.length) throw new Error('Duplicate session in the order')
      const sessions = commit.sessions.map(([id, state]) => {
        if (held.has(id)) throw new Error('A held session is never written')
        if (!members.has(id)) throw new Error('A written session must be listed')
        return [id, sessionData(id, state)] as const
      })
      const reordered = order.length !== listed.length || order.some((id, i) => listed[i] !== id)
      const removed = reordered ? listed.filter(id => !members.has(id)) : []
      if (commit.header !== undefined && commit.header !== headerState) {
        headerState = commit.header
        headerPending = true
      }
      if (headerState === undefined && reordered) throw new Error('A new order needs the header state')
      // Only a change to the order or the header writes the index; it then drops the removals known to be complete.
      let nextIndex: string | undefined
      let nextRemoved = removedOnDisk
      if (headerState !== undefined && (headerPending || reordered)) {
        const done = blockingSection('store.write.index')
        const unchanged = indexText(order, headerState, removedOnDisk)
        if (removed.length || sha256Hex(unchanged) !== indexDigest) {
          nextRemoved = [...new Set([...removedOnDisk.filter(id => !unlinked.has(id) && !members.has(id)), ...removed])]
          nextIndex = indexText(order, headerState, nextRemoved)
        }
        done(unchanged.length)
      }
      if (indexDigest === undefined && sessions.length) {
        // The first session of a new store: an index comes first, so that no session file is ever without one.
        const empty = indexText([], emptyHeader, [])
        await writeFileAtomic(indexFile, empty, { prefix, ...(fs ? { fs } : {}) })
        indexDigest = sha256Hex(empty)
      }
      const written = await writeSessions(sessions, true)
      for (const [id, digest] of written) digests.set(id, digest)
      if (nextIndex !== undefined && sha256Hex(nextIndex) !== indexDigest) {
        await writeFileAtomic(indexFile, nextIndex, { prefix, ...(fs ? { fs } : {}) })
        indexDigest = sha256Hex(nextIndex)
        removedOnDisk = nextRemoved
        unlinked = new Set()
      }
      headerPending = false
      listed = order
      // Past the index the removal is on record: a file left by a failed unlink is removed by the next open.
      for (const id of removed) {
        digests.delete(id)
        sizes.delete(id)
        if (
          await unlink(pathOf(id)).then(
            () => true,
            error => codeOf(error) === 'ENOENT',
          )
        )
          unlinked.add(id)
      }
    },

    async commitSession(id, state) {
      if (!opened) throw new Error('Session files are not open')
      if (held.has(id)) throw new Error('A held session is never written')
      if (!listed.includes(id)) throw new Error('A written session must be listed')
      const text = sessionText(id, state)
      if (text.length >= LARGE_SESSION_LENGTH) {
        const bytes = encoded(id, text)
        const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex')
        if (digests.get(id) === digest) return
        await ensureSessionsDir()
        await replaceSession(id, bytes)
        await syncSessionsDir()
        digests.set(id, digest)
        return
      }
      const { bytes, digest } = hashed(id, text, 'store.write.hash')
      if (digests.get(id) === digest) return
      await ensureSessionsDir()
      await replaceSession(id, bytes)
      await syncSessionsDir()
      digests.set(id, digest)
    },

    sizes: () => sizes,
  }
}
