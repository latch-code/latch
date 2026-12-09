import { mkdir, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { syncDirectory, writeFileAtomic, type AtomicWriteFs } from './atomic.ts'
import { sha256Hex } from './digest.ts'

/**
 * A store of sessions as one file each, beside a small index, in place of one file holding every session.
 *
 * Layout under `directory`: `index.json` holds the order of the sessions and the state that belongs to no single
 * session (the caller's header); `sessions/<name>.json` holds one session (`sessionFileName`). Every file is replaced
 * atomically (`writeFileAtomic`: temporary file, fsync, rename), so each one reads as some complete version.
 *
 * Commit order, and what a crash at each point leaves:
 *
 * 1. The changed sessions' files, then one fsync of `sessions/`. A crash here leaves sessions listed by the index at
 *    their new or their old version, each complete, and a new session's file that no index lists yet.
 * 2. The index, only when its text changed (a session added or removed, or the header). A crash before its rename
 *    leaves the previous index: the new sessions are not on record.
 * 3. The files of the sessions the new index no longer lists. A crash here leaves files no index lists.
 *
 * The invariant: the index lists only sessions whose file was durable before it, so whatever the index says about a
 * session (its place, and whatever the caller keeps there, such as a creation receipt) has that session's state on disk.
 * State that must commit together with a session (its prompt receipts) is kept in the session's own file. A file that no
 * index lists was never acknowledged, or belongs to a session already removed: opening removes it, as the single file's
 * rename never published such a state. A new store writes an empty index before its first session file, so session
 * files without an index are damage, which opening refuses. Changes to several sessions in one commit land session by
 * session, each file at its old or its new version.
 */

const LAYOUT = 1
const INDEX = 'index.json'
const SESSIONS = 'sessions'
const SESSION_FILE = /^(?:[a-z0-9][a-z0-9_-]{7,127}|=[0-9a-f]{64})\.json$/u
/** Sessions read or written at once. */
const PARALLEL = 8

export interface SessionFilesOptions {
  /** The layout's own directory, created 0700. */
  directory: string
  /** The single file this layout replaces, migrated on the first open and kept beside it as `<name>.migrated`. */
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
  /** Where the legacy file was moved, when this open finished migrating it. */
  migratedTo?: string
}

export interface SessionFilesCommit {
  /** Sessions that may have changed, serialized: a session whose file already holds this text is not written again. */
  sessions: ReadonlyArray<readonly [id: string, state: string]>
  /** Every session's ID, in order. A session it leaves out is removed after the index. */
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

async function inBatches<T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += PARALLEL) {
    const settled = await Promise.allSettled(items.slice(start, start + PARALLEL).map(each))
    const failed = settled.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

interface Index {
  order: string[]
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
  const migratedFrom = 'migratedFrom' in value ? value.migratedFrom : undefined
  if (migratedFrom !== undefined && typeof migratedFrom !== 'string') throw new SessionFilesError('corrupt', `${INDEX}: invalid marker`)
  if (!('state' in value)) throw new SessionFilesError('corrupt', `${INDEX}: no state`)
  return { order, ...(migratedFrom === undefined ? {} : { migratedFrom }), state: value.state }
}

function indexText(order: readonly string[], state: string, migratedFrom?: string): string {
  const marker = migratedFrom === undefined ? '' : `,"migratedFrom":${JSON.stringify(migratedFrom)}`
  return `{"layout":${LAYOUT},"order":${JSON.stringify(order)}${marker},"state":${state}}\n`
}

function sessionText(id: string, state: string): string {
  return `{"id":${JSON.stringify(id)},"state":${state}}\n`
}

export function sessionFiles(options: SessionFilesOptions): SessionFiles {
  const { directory, legacyFile, prefix = '.session-', emptyHeader, fs } = options
  const indexFile = join(directory, INDEX)
  const sessionsDir = join(directory, SESSIONS)
  const pathOf = (id: string): string => join(sessionsDir, sessionFileName(id))
  /** Every listed session, held ones included, as the index on disk has them. */
  let listed: string[] = []
  const held = new Set<string>()
  /** SHA-256 of each listed session's file text, and of the index, as on disk. */
  const digests = new Map<string, string>()
  let indexDigest: string | undefined
  let headerState: string | undefined
  let sessionsDirReady = false
  let opened = false

  async function ensureSessionsDir(): Promise<void> {
    if (sessionsDirReady) return
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
    sessionsDirReady = true
  }

  async function writeSessions(entries: ReadonlyArray<readonly [string, string]>): Promise<void> {
    if (!entries.length) return
    await ensureSessionsDir()
    await inBatches(entries, ([id, text]) => writeFileAtomic(pathOf(id), text, { prefix, syncParent: false, ...(fs ? { fs } : {}) }))
    await syncDirectory(sessionsDir)
  }

  /** Removes our own files in `sessions/` that no index lists: unacknowledged sessions, removed ones and temporary files. */
  async function removeUnlisted(keep: ReadonlySet<string>): Promise<void> {
    let names: string[]
    try {
      names = await readdir(sessionsDir)
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return
      throw error
    }
    sessionsDirReady = true
    const ours = (name: string) => (name.startsWith(prefix) && name.endsWith('.tmp')) || SESSION_FILE.test(name)
    await inBatches(
      names.filter(name => ours(name) && !keep.has(name)),
      async name => {
        await unlink(join(sessionsDir, name)).catch(error => {
          if (codeOf(error) !== 'ENOENT') throw error
        })
      },
    )
  }

  async function anySessionFile(): Promise<boolean> {
    try {
      return (await readdir(sessionsDir)).some(name => SESSION_FILE.test(name))
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return false
      throw error
    }
  }

  /** Moves the migrated legacy file aside under a name no earlier backup has, and makes the move durable. */
  async function retireLegacy(): Promise<string> {
    let target = `${legacyFile}.migrated`
    for (let n = 2; (await readText(target).catch(() => '')) !== undefined; n++) target = `${legacyFile}.migrated.${n}`
    await rename(legacyFile, target)
    await syncDirectory(dirname(legacyFile))
    return target
  }

  return {
    async open<H, S>(parsers: SessionFilesParsers<H, S>): Promise<SessionFilesLoaded<H, S>> {
      if (opened) throw new Error('Session files are already open')
      opened = true
      await mkdir(directory, { recursive: true, mode: 0o700 })
      let index = await readText(indexFile)
      const legacy = await readText(legacyFile)
      let migratedTo: string | undefined
      if (legacy !== undefined) {
        const legacyDigest = sha256Hex(legacy)
        if (index === undefined) {
          // First open after the single file, or again after a crash before the migration's index: no session file is on
          // record without an index, so whatever an earlier attempt left is written again from the legacy file.
          let parts: ReturnType<SessionFilesParsers<H, S>['legacy']>
          try {
            parts = parsers.legacy(legacy)
          } catch (error) {
            throw new SessionFilesError('corrupt', messageOf(error))
          }
          await removeUnlisted(new Set())
          await writeSessions(parts.sessions.map(([id, state]) => [id, sessionText(id, state)] as const))
          index = indexText(
            parts.sessions.map(([id]) => id),
            parts.header,
            legacyDigest,
          )
          await writeFileAtomic(indexFile, index, { prefix, ...(fs ? { fs } : {}) })
        } else if (parseIndex(index).migratedFrom !== legacyDigest) {
          // The legacy file changed after the migration (an older version ran here again and wrote it), or appeared
          // beside a store that never came from it. Neither side is newer for certain, so neither is chosen.
          throw new SessionFilesError(
            'conflict',
            `${legacyFile} and ${directory} both hold sessions; move the one you do not want out of the data directory and start again`,
          )
        }
        // The index on disk records this very file: its sessions are all in the layout, and the file is only a backup.
        migratedTo = await retireLegacy()
      }
      if (index === undefined) {
        if (await anySessionFile())
          throw new SessionFilesError('corrupt', `${INDEX} is missing beside session files; restore it or move ${SESSIONS}/ aside`)
        return { sessions: [], held: [] }
      }
      const parsed = parseIndex(index)
      let header: H
      try {
        header = parsers.header(parsed.state)
      } catch (error) {
        throw new SessionFilesError('corrupt', `${INDEX}: ${messageOf(error)}`)
      }
      const read = new Map<string, S>()
      const heldBack: SessionFilesLoaded<H, S>['held'] = []
      await inBatches(parsed.order, async id => {
        const text = await readText(pathOf(id))
        if (text === undefined) {
          heldBack.push({ id, reason: 'missing' })
          return
        }
        let value: unknown
        try {
          value = JSON.parse(text)
        } catch {
          heldBack.push({ id, reason: 'unreadable' })
          return
        }
        try {
          if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== id || !('state' in value))
            throw new Error('Session envelope mismatch')
          read.set(id, parsers.session(id, value.state))
        } catch {
          heldBack.push({ id, reason: 'invalid' })
          return
        }
        digests.set(id, sha256Hex(text))
      })
      await removeUnlisted(new Set(parsed.order.map(sessionFileName)))
      listed = parsed.order
      for (const { id } of heldBack) held.add(id)
      indexDigest = sha256Hex(index)
      headerState = undefined
      return {
        header,
        sessions: parsed.order.flatMap(id => (read.has(id) ? [[id, read.get(id)!] as [string, S]] : [])),
        held: heldBack.toSorted((a, b) => parsed.order.indexOf(a.id) - parsed.order.indexOf(b.id)),
        ...(migratedTo === undefined ? {} : { migratedTo }),
      }
    },

    async commit(commit) {
      if (!opened) throw new Error('Session files are not open')
      // Held sessions keep their place at the end; nothing writes or removes their files.
      const order = [...commit.order.filter(id => !held.has(id)), ...listed.filter(id => held.has(id))]
      const members = new Set(order)
      if (members.size !== order.length) throw new Error('Duplicate session in the order')
      const writes: Array<readonly [string, string]> = []
      const written = new Map<string, string>()
      for (const [id, state] of commit.sessions) {
        if (held.has(id)) throw new Error('A held session is never written')
        if (!members.has(id)) throw new Error('A written session must be listed')
        const text = sessionText(id, state)
        const digest = sha256Hex(text)
        if (digests.get(id) === digest) continue
        writes.push([id, text])
        written.set(id, digest)
      }
      const removed = listed.filter(id => !members.has(id))
      if (commit.header !== undefined) headerState = commit.header
      if (headerState === undefined && (removed.length || order.length !== listed.length || order.some((id, i) => listed[i] !== id)))
        throw new Error('A new order needs the header state')
      const nextIndex = headerState === undefined ? undefined : indexText(order, headerState)
      const nextDigest = nextIndex === undefined ? indexDigest : sha256Hex(nextIndex)
      if (indexDigest === undefined && writes.length) {
        // The first session of a new store: an index comes first, so that no session file is ever without one.
        const empty = indexText([], emptyHeader)
        await writeFileAtomic(indexFile, empty, { prefix, ...(fs ? { fs } : {}) })
        indexDigest = sha256Hex(empty)
      }
      await writeSessions(writes)
      for (const [id, digest] of written) digests.set(id, digest)
      if (nextIndex !== undefined && nextDigest !== indexDigest) {
        await writeFileAtomic(indexFile, nextIndex, { prefix, ...(fs ? { fs } : {}) })
        indexDigest = nextDigest
      }
      listed = order
      // Past the index the removal is on record: a file left by a failed unlink is removed by the next open.
      for (const id of removed) {
        digests.delete(id)
        await unlink(pathOf(id)).catch(() => {})
      }
    },
  }
}
