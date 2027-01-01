import { webcrypto } from 'node:crypto'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic.ts'
import { blockingSection, timedSync } from './blocking.ts'
import { sha256Hex } from './digest.ts'
import {
  inBatches,
  readText,
  sessionDirectory,
  SessionHeld,
  type SessionStoreLoaded,
  type SessionStoreOptions,
  type SessionStoreParsers,
} from './session-directory.ts'

/**
 * A store of sessions as one file each, `sessions/<name>.json`, beside an index (`sessionDirectory`, which also says what
 * a crash leaves). Every file is replaced atomically (`writeFileAtomic`: temporary file, fsync, rename), so each one reads
 * as some complete version. Changes to several sessions in one commit land session by session.
 */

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

export interface SessionFilesCommit {
  /** Sessions that may have changed, serialized: a session whose file already holds this state is not written again. */
  sessions: ReadonlyArray<readonly [id: string, state: SessionState]>
  /** Every session's ID, in order. A session it leaves out is removed after the index, which names it as removed. */
  order: readonly string[]
  /** The header state, when it may have changed; the last one written stays otherwise. */
  header?: string
}

export interface SessionFiles {
  open<H, S>(parsers: SessionStoreParsers<H, S, unknown, string>): Promise<SessionStoreLoaded<H, S>>
  commit(commit: SessionFilesCommit): Promise<void>
  /** Writes a single already-listed session file atomically without serializing behind unrelated sessions or `index.json`. */
  commitSession(id: string, state: string): Promise<void>
  /** Bytes of each readable session's file, as last read or written. */
  sizes(): ReadonlyMap<string, number>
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

/** `layout` and the session's own file are what this store has written since its first version. */
export function sessionFiles(options: SessionStoreOptions): SessionFiles {
  const store = sessionDirectory(options, 1, ['.json'])
  /** SHA-256 of each listed session's file text, as on disk. */
  const digests = new Map<string, string>()
  const sizes = new Map<string, number>()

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
    return writeFileAtomic(store.pathOf(id), content, { prefix: store.prefix, syncParent: false, fs: store.fs })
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
      await store.ensureSessionsDir()
      await inBatches(small, ([id, data]) => replaceSession(id, data))
    }
    // Encode each large session once. Hash and write it before allocating bytes for the next one.
    for (const [id, data] of large) {
      const bytes = encoded(id, data)
      const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex')
      if (digests.get(id) === digest) continue
      await store.ensureSessionsDir()
      await replaceSession(id, bytes)
      written.set(id, digest)
    }
    if (small.length || written.size) await store.syncSessionsDir()
    return written
  }

  return {
    open: parsers =>
      store.open(
        { ...parsers, session: (id, state) => timedSync('store.load.schema', () => parsers.session(id, state), sizes.get(id) ?? 0) },
        {
          async read(id) {
            const text = await readText(store.pathOf(id))
            if (text === undefined) throw new SessionHeld('missing')
            let value: unknown
            try {
              value = timedSync('store.load.parse', () => JSON.parse(text) as unknown, text.length)
            } catch {
              throw new SessionHeld('unreadable')
            }
            if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== id || !('state' in value))
              throw new SessionHeld('invalid')
            digests.set(id, hashed(id, text, 'store.load.hash').digest)
            return value.state
          },
          write: async sessions =>
            void (await writeSessions(
              sessions.map(([id, state]) => [id, sessionText(id, state)]),
              false,
            )),
          holds: async (id, state) => (await readText(store.pathOf(id))) === sessionText(id, state),
        },
      ),

    async commit(commit) {
      const index = store.nextIndex(commit.order, commit.header)
      const sessions = commit.sessions.map(([id, state]) => {
        store.assertWritable(id)
        if (!index.members.has(id)) throw new Error('A written session must be listed')
        return [id, sessionData(id, state)] as const
      })
      if (sessions.length) await store.prepare()
      for (const [id, digest] of await writeSessions(sessions, true)) digests.set(id, digest)
      await index.write(async id => {
        digests.delete(id)
        sizes.delete(id)
        await store.removeSession(id)
      })
    },

    async commitSession(id, state) {
      store.assertWritable(id)
      if (!store.listed().includes(id)) throw new Error('A written session must be listed')
      const text = sessionText(id, state)
      if (text.length >= LARGE_SESSION_LENGTH) {
        const bytes = encoded(id, text)
        const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex')
        if (digests.get(id) === digest) return
        await store.ensureSessionsDir()
        await replaceSession(id, bytes)
        await store.syncSessionsDir()
        digests.set(id, digest)
        return
      }
      const { bytes, digest } = hashed(id, text, 'store.write.hash')
      if (digests.get(id) === digest) return
      await store.ensureSessionsDir()
      await replaceSession(id, bytes)
      await store.syncSessionsDir()
      digests.set(id, digest)
    },

    sizes: () => sizes,
  }
}
