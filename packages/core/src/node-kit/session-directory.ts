import { mkdir, readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { nodeFs, syncDirectory, writeFileAtomic, type AtomicWriteFs } from './atomic.ts'
import { timedSync } from './blocking.ts'
import { sha256Hex } from './digest.ts'

/**
 * The directory of a store that keeps one file per session beside a small index: everything the two forms of a
 * session's file share (`sessionFiles`: one JSON file, replaced whole; `sessionLogs`: appended records).
 *
 * `index.json` holds the order of the sessions, the sessions removed whose file may still be there (`removed`) and the
 * state that belongs to no single session (the caller's header); `sessions/` holds the sessions' files
 * (`sessionFileName`). The index is replaced atomically.
 *
 * Commit order, and what a crash at each point leaves:
 *
 * 1. The sessions' files. A crash here leaves sessions listed by the index at their new or their old version, each
 *    complete, and a new session's file that no index lists yet.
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
 * an index are damage, which opening refuses.
 *
 * The single legacy file is migrated on the first open and deleted once the layout is durable and reads back as exactly
 * what it was migrated to; until then it stays, so a migration a crash stopped starts again from it. No copy of it is
 * kept: a backup would keep every session removed afterwards. Backups an earlier version left (`<name>.migrated`) go too.
 */

const INDEX = 'index.json'
const SESSIONS = 'sessions'
/** Where session files that no index lists go. */
export const UNLISTED_SESSIONS = 'unlisted'
/** Sessions read or written at once. */
const PARALLEL = 8

export interface SessionStoreOptions {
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
  /** File operations go through these; tests pass their own to fail one or to stop a commit part way. */
  fs?: AtomicWriteFs
}

export type HeldReason = 'missing' | 'unreadable' | 'invalid'

export interface SessionStoreLoaded<H, S> {
  /** Absent when nothing was ever written. */
  header?: H
  sessions: Array<[id: string, state: S]>
  /**
   * Listed sessions whose file is missing or does not read back. Their files stay exactly as they are and are never
   * written or removed; the index keeps listing them, so a later version that reads them finds them in place.
   */
  held: Array<{ id: string; reason: HeldReason }>
  /** Session files no index listed, as moved to `unlisted/` by this open. */
  unlisted: string[]
  /** This open finished migrating the legacy file and deleted it. */
  migrated?: true
}

/** `Record`: a session as its file has it; `State`: a session as the caller writes it. */
export interface SessionStoreParsers<H, S, Record, State> {
  /** The index's header state. Throwing refuses the whole store. */
  header(state: unknown): H
  /** One session. Throwing holds that session back (`SessionStoreLoaded.held`). */
  session(id: string, record: Record): S
  /**
   * The legacy single file, validated as a whole (throwing refuses the store and keeps the file), split into the header
   * state, serialized, and each session's state, in order.
   */
  legacy(text: string): { header: string; sessions: ReadonlyArray<readonly [id: string, state: State]> }
  /**
   * The header and the sessions read, checked together before opening changes any file: throwing refuses the store and
   * leaves every file as it was (a receipt that names a session the index does not list is such damage). `removed`: the
   * sessions the header records as removed, whose files opening may delete if any are left.
   */
  verify(
    loaded: Pick<SessionStoreLoaded<H, S>, 'sessions' | 'held'> & { header: H },
  ): { removed: Iterable<string> } | Promise<{ removed: Iterable<string> }>
}

/** `corrupt`: the index or the legacy file does not read back. `conflict`: the legacy file and the layout disagree. */
export class SessionFilesError extends Error {
  readonly reason: 'corrupt' | 'conflict'
  constructor(reason: 'corrupt' | 'conflict', message: string) {
    super(message)
    this.reason = reason
  }
}

/** Why a session is held back, thrown by what reads its file. */
export class SessionHeld extends Error {
  readonly reason: HeldReason
  constructor(reason: HeldReason, message: string = reason) {
    super(message)
    this.reason = reason
  }
}

const PLAIN_ID = /^[a-z0-9][a-z0-9_-]{7,127}$/u

/**
 * A session's file name: the ID itself when it is long and plain enough to be one on every file system (lower case, so
 * no two IDs share a name on a case-insensitive one, and never a reserved Windows name), its SHA-256 otherwise.
 */
function sessionStem(id: string): string {
  return PLAIN_ID.test(id) ? id : `=${sha256Hex(id)}`
}

export function sessionFileName(id: string): string {
  return `${sessionStem(id)}.json`
}

/** As `sessionFileName`, for a session kept as a log (`sessionLogs`). */
export function sessionLogName(id: string): string {
  return `${sessionStem(id)}.jsonl`
}

export function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined
    throw error
  }
}

export async function inBatches<T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += PARALLEL) {
    const settled = await Promise.allSettled(items.slice(start, start + PARALLEL).map(each))
    const failed = settled.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

interface Index {
  layout: number
  order: string[]
  /** Sessions removed by an earlier commit whose file was not known to be gone when this index was written. */
  removed: string[]
  migratedFrom?: string
  state: unknown
}

function parseIndex(text: string, newest: number): Index {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new SessionFilesError('corrupt', `${INDEX}: ${messageOf(error)}`)
  }
  const layout = typeof value === 'object' && value !== null && 'layout' in value ? value.layout : undefined
  if (typeof value !== 'object' || value === null || typeof layout !== 'number' || !(layout >= 1 && layout <= newest))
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
  return { layout, order, removed, ...(migratedFrom === undefined ? {} : { migratedFrom }), state: value.state }
}

/** What the two forms of a session's file do differently while a store is opened. */
export interface SessionForm<Record, State> {
  /** Reads one session; `SessionHeld` holds it back. */
  read(id: string): Promise<Record>
  /** Writes the legacy file's sessions, durably. */
  write(sessions: ReadonlyArray<readonly [id: string, state: State]>): Promise<void>
  /** Whether the session's file reads back as exactly this state. */
  holds(id: string, state: State): Promise<boolean>
}

/** `layout`: the one this store writes; it reads every earlier one. `suffixes`: of the session files it may find. */
export function sessionDirectory(options: SessionStoreOptions, layout: number, suffixes: readonly string[]) {
  const { directory, legacyFile, prefix = '.session-', emptyHeader } = options
  const fs: Required<AtomicWriteFs> = { ...nodeFs, ...options.fs }
  const indexFile = join(directory, INDEX)
  const sessionsDir = join(directory, SESSIONS)
  const unlistedDir = join(directory, UNLISTED_SESSIONS)
  const pathOf = (id: string, suffix = suffixes[0]): string => join(sessionsDir, `${sessionStem(id)}${suffix}`)
  const isSessionFile = (name: string): boolean =>
    suffixes.some(suffix => name.endsWith(suffix) && /^(?:[a-z0-9][a-z0-9_-]{7,127}|=[0-9a-f]{64})$/u.test(name.slice(0, -suffix.length)))
  /** Every listed session, held ones included, as the index on disk has them. */
  let listed: string[] = []
  const held = new Map<string, HeldReason>()
  /** The index's `removed` on disk, and which of those sessions' files are known to be gone since it was written. */
  let removedOnDisk: string[] = []
  let unlinked = new Set<string>()
  /** The header state the index on disk has, and the last one a commit gave. */
  let headerOnDisk = emptyHeader
  let headerState = emptyHeader
  /** The layout of the index on disk; none before a new store's first. */
  let layoutOnDisk: number | undefined
  /**
   * Whether the index on disk is, but for its order and header, what this store writes: not for a new store, after a
   * write that may not have landed, in an earlier layout, or while it carries the marker of a migration.
   */
  let indexCurrent = false
  let sessionsDirReady = false
  let opened = false
  let dirSyncActive: Promise<void> | undefined
  let dirSyncQueued: Promise<void> | undefined

  function indexText(order: readonly string[], state: string, removed: readonly string[], migratedFrom?: string): string {
    const gone = removed.length ? `,"removed":${JSON.stringify(removed)}` : ''
    const marker = migratedFrom === undefined ? '' : `,"migratedFrom":${JSON.stringify(migratedFrom)}`
    return `{"layout":${layout},"order":${JSON.stringify(order)}${gone}${marker},"state":${state}}\n`
  }

  async function writeIndex(order: string[], state: string, removed: string[]): Promise<void> {
    const text = timedSync(
      'store.write.index',
      () => indexText(order, state, removed),
      result => result.length,
    )
    // A rename can land although the sync after it fails, so a failed write leaves it unknown what is on disk.
    indexCurrent = false
    await writeFileAtomic(indexFile, text, { prefix, fs })
    indexCurrent = true
    layoutOnDisk = layout
    headerOnDisk = state
    listed = order
    removedOnDisk = removed
    unlinked = new Set()
  }

  /**
   * Group-commit directory fsync for `sessions/`: concurrent renames share a single follow-up `syncDirectory` that
   * starts strictly after each caller's rename completed, preserving full crash durability while avoiding serial fsync
   * pileups across parallel sessions.
   */
  function syncSessionsDir(): Promise<void> {
    if (!dirSyncActive) {
      const run = syncDirectory(sessionsDir, fs).finally(() => {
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

  async function removeFile(path: string): Promise<void> {
    await fs.unlink(path).catch(error => {
      if (codeOf(error) !== 'ENOENT') throw error
    })
  }

  /** Deletes a session's file, in whatever form it is there. */
  async function removeSession(id: string): Promise<void> {
    for (const suffix of suffixes) await removeFile(pathOf(id, suffix))
  }

  async function sessionNames(): Promise<string[] | undefined> {
    try {
      return await readdir(sessionsDir)
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return undefined
      throw error
    }
  }

  /** A path in `unlisted/` for `name` that nothing there has yet. */
  async function unlistedPath(name: string): Promise<string> {
    await mkdir(unlistedDir, { recursive: true, mode: 0o700 })
    const taken = new Set(await readdir(unlistedDir))
    let free = name
    for (let n = 2; taken.has(free); n++) free = `${name}.${n}`
    return join(unlistedDir, free)
  }

  /**
   * After the whole store checked out: removes our temporary files and the files of sessions on record as removed
   * (`removable`), and moves every other session file the index does not list aside. Answers what it moved.
   */
  async function tidy(removable: ReadonlySet<string>): Promise<string[]> {
    const names = await sessionNames()
    if (names === undefined) {
      for (const id of removedOnDisk) unlinked.add(id)
      return []
    }
    sessionsDirReady = true
    const namesOf = (id: string): string[] => suffixes.map(suffix => `${sessionStem(id)}${suffix}`)
    const keep = new Set(listed.flatMap(namesOf))
    const removableNames = new Set([...removable].flatMap(namesOf))
    const moved: string[] = []
    let changed = false
    for (const name of names) {
      if (keep.has(name)) continue
      const temporary = name.startsWith(prefix) && name.endsWith('.tmp')
      if (!temporary && !isSessionFile(name)) continue
      if (temporary || removableNames.has(name)) await removeFile(join(sessionsDir, name))
      else {
        const target = await unlistedPath(name)
        await fs.rename(join(sessionsDir, name), target)
        moved.push(target)
      }
      changed = true
    }
    for (const id of removedOnDisk) unlinked.add(id)
    if (changed) await syncDirectory(sessionsDir, fs)
    if (moved.length) await syncDirectory(unlistedDir, fs)
    return moved.toSorted()
  }

  /** Deletes the backups `<legacyFile>.migrated[.n]` that earlier versions kept beside a migrated layout. */
  async function removeBackups(): Promise<void> {
    const parent = dirname(legacyFile)
    const backup = new RegExp(`^${basename(legacyFile).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\.migrated(?:\\.[0-9]+)?$`, 'u')
    const names = (await readdir(parent).catch(() => [] as string[])).filter(name => backup.test(name))
    if (!names.length) return
    for (const name of names) await removeFile(join(parent, name))
    await syncDirectory(parent, fs)
  }

  /**
   * Migrates the legacy file, or finishes a migration a crash stopped, and deletes it once every session file and the
   * index read back as exactly what the migration writes. Answers the index's text.
   */
  async function migrate<State>(
    legacy: string,
    index: string | undefined,
    parse: (text: string) => { header: string; sessions: ReadonlyArray<readonly [id: string, state: State]> },
    form: Pick<SessionForm<unknown, State>, 'write' | 'holds'>,
  ): Promise<string> {
    const legacyDigest = sha256Hex(legacy)
    // The legacy file changed after the migration (an older version ran here again and wrote it), or appeared beside a
    // store that never came from it. Neither side is newer for certain, so neither is chosen.
    if (index !== undefined && parseIndex(index, layout).migratedFrom !== legacyDigest)
      throw new SessionFilesError(
        'conflict',
        `${legacyFile} and ${directory} both hold sessions; move the one you do not want out of the data directory and start again`,
      )
    let parts: ReturnType<typeof parse>
    try {
      parts = timedSync('store.migrate', () => parse(legacy), legacy.length)
    } catch (error) {
      throw new SessionFilesError('corrupt', messageOf(error))
    }
    const expected = indexText(
      parts.sessions.map(([id]) => id),
      parts.header,
      [],
      legacyDigest,
    )
    if (index === undefined) {
      // First open after the single file, or again after a crash before the migration's index: no session file is on
      // record without an index, so whatever an earlier attempt left is written again from the legacy file.
      await ensureSessionsDir()
      await form.write(parts.sessions)
      await writeFileAtomic(indexFile, expected, { prefix, fs })
      index = expected
    }
    // The index on disk records this very file. The file goes only once the layout holds every byte of it.
    let differs = index !== expected
    for (const [id, state] of parts.sessions) if (!differs && !(await form.holds(id, state))) differs = true
    if (differs) throw new SessionFilesError('corrupt', `${directory} does not read back as the migration of ${legacyFile}, which is kept`)
    await fs.unlink(legacyFile)
    await syncDirectory(dirname(legacyFile), fs)
    return index
  }

  return {
    fs,
    prefix,
    sessionsDir,
    held,
    pathOf,
    syncSessionsDir,
    ensureSessionsDir,
    removeFile,
    removeSession,
    unlistedPath,
    listed: (): readonly string[] => listed,

    /** Throws unless the store is open and the session's file may be written. */
    assertWritable(id: string): void {
      if (!opened) throw new Error('Session files are not open')
      if (held.has(id)) throw new Error('A held session is never written')
    },

    /**
     * Before the first session file: an empty index for a new store, so that no session file is ever without one, and the
     * index in this layout for one in an earlier, so that a version that knows only that one refuses the directory.
     */
    isPrepared: (): boolean => layoutOnDisk === layout,
    async prepare(): Promise<void> {
      await ensureSessionsDir()
      if (layoutOnDisk !== layout) await writeIndex(listed, headerOnDisk, removedOnDisk)
    },

    async open<H, S, Record, State>(
      parsers: SessionStoreParsers<H, S, Record, State>,
      form: SessionForm<Record, State>,
    ): Promise<SessionStoreLoaded<H, S>> {
      if (opened) throw new Error('Session files are already open')
      opened = true
      await mkdir(directory, { recursive: true, mode: 0o700 })
      let index = await readText(indexFile)
      const legacy = await readText(legacyFile)
      if (legacy !== undefined) index = await migrate(legacy, index, text => parsers.legacy(text), form)
      if (index === undefined) {
        if ((await sessionNames())?.some(isSessionFile))
          throw new SessionFilesError('corrupt', `${INDEX} is missing beside session files; restore it or move ${SESSIONS}/ aside`)
        return { sessions: [], held: [], unlisted: [] }
      }
      const text = index
      const parsed = timedSync('store.load.index', () => parseIndex(text, layout), text.length)
      let header: H
      try {
        header = timedSync('store.load.index', () => parsers.header(parsed.state), text.length)
      } catch (error) {
        throw new SessionFilesError('corrupt', `${INDEX}: ${messageOf(error)}`)
      }
      const read = new Map<string, S>()
      await inBatches(parsed.order, async id => {
        try {
          const record = await form.read(id)
          read.set(id, parsers.session(id, record))
        } catch (error) {
          held.set(id, error instanceof SessionHeld ? error.reason : 'invalid')
        }
      })
      const sessions = parsed.order.flatMap(id => (read.has(id) ? [[id, read.get(id)!] as [string, S]] : []))
      const heldBack = () => parsed.order.flatMap(id => (held.has(id) ? [{ id, reason: held.get(id)! }] : []))
      // Everything is checked before any file changes: a store refused here is left exactly as it was.
      let removed: Iterable<string>
      try {
        removed = (await timedSync('store.load.assemble', () => parsers.verify({ header, sessions, held: heldBack() }), sessions.length))
          .removed
      } catch (error) {
        throw new SessionFilesError('corrupt', messageOf(error))
      }
      listed = parsed.order
      removedOnDisk = parsed.removed
      layoutOnDisk = parsed.layout
      indexCurrent = parsed.layout === layout && parsed.migratedFrom === undefined
      headerOnDisk = headerState = JSON.stringify(parsed.state)
      const unlisted = await tidy(new Set([...parsed.removed, ...removed]))
      await removeBackups()
      return { header, sessions, held: heldBack(), unlisted, ...(legacy === undefined ? {} : { migrated: true as const }) }
    },

    /**
     * Takes the next order and header from memory; what it returns writes the index when that changed it, and then
     * removes the files of the sessions it no longer lists. A session left out of `order` is removed; held ones keep
     * their place at the end. A failed write leaves the index as it was known, so the next commit writes it again.
     */
    nextIndex(
      nextOrder: readonly string[],
      header: string | undefined,
    ): { members: ReadonlySet<string>; write(remove: (id: string) => Promise<void>): Promise<void> } {
      if (!opened) throw new Error('Session files are not open')
      const order = [...nextOrder.filter(id => !held.has(id)), ...listed.filter(id => held.has(id))]
      const members = new Set(order)
      if (members.size !== order.length) throw new Error('Duplicate session in the order')
      if (header !== undefined) headerState = header
      const state = headerState
      return {
        members,
        async write(remove) {
          const removed = listed.filter(id => !members.has(id))
          // Only a change to the order or the header writes the index; it then drops the removals known to be complete.
          if (!indexCurrent || state !== headerOnDisk || order.length !== listed.length || order.some((id, i) => listed[i] !== id))
            await writeIndex(order, state, [...new Set([...removedOnDisk.filter(id => !unlinked.has(id) && !members.has(id)), ...removed])])
          // Past the index the removal is on record: a file left by a failed unlink is removed by the next open.
          for (const id of removed)
            await remove(id).then(
              () => unlinked.add(id),
              () => {},
            )
        },
      }
    },
  }
}
